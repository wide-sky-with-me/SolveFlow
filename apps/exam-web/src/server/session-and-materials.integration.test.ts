import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { chromium, expect as browserExpect } from '@playwright/test';
import sharp from 'sharp';
import {
    attachSharedMaterials,
    bootstrap,
    claimJob,
    connectDatabase,
    createAssignment,
    createSitting,
    createTemplate,
    createUser,
    finishJob,
    migrate,
    removePendingMaterial,
    slotDetail,
    snapshot,
    startAttempt,
    submit,
} from '@solveflow/db';
import { SolveOutcomeSchema } from '@solveflow/contracts/agent';
import { ExamForceLogoutResultSchema, ExamSharedMaterialsResultSchema, type ExamUser } from '@solveflow/contracts/managed-exam';
import { createExamService, hashPassword } from './service.js';
import { LocalExamStorage } from './storage.js';
import { upload, uploadAttemptMaterial } from './images.js';
import { collectGarbage } from './maintenance.js';

const url = process.env.SOLVEFLOW_EXAM_TEST_DATABASE_URL;
if (url && (new URL(url).hostname !== '127.0.0.1' || !/^\/solveflow_exam_test_[a-f0-9]{12}$/.test(new URL(url).pathname)))
    throw new Error('ISOLATED_DATABASE_REQUIRED');
const db = url ? connectDatabase(url) : null;
function pool() { if (!db) throw new Error('NO_DATABASE'); return db.pool; }

let admin: ExamUser, teacher: ExamUser, outsiderTeacher: ExamUser, student: ExamUser;
let root = '', origin = '', attemptId = '';
let imageA: Buffer, imageB: Buffer, imageC: Buffer;
let storage: LocalExamStorage;
let service: ReturnType<typeof createExamService>;
let server: Server;

function choiceOutcome(answer: string, selected: string, text = 'Synthetic choice question') {
    return SolveOutcomeSchema.parse({
        schemaVersion: 1,
        status: 'completed',
        verified: true,
        warning: null,
        verification: { schemaVersion: 1, verdict: 'pass', checked: ['transcription', 'logic'], issues: [] },
        candidate: {
            schemaVersion: 1,
            kind: 'answer',
            problem: {
                text,
                subject: 'math',
                response: { type: 'single-choice' },
                options: [
                    { label: 'A', text: 'Option A' },
                    { label: 'B', text: 'Option B' },
                    { label: 'C', text: 'Option C' },
                    { label: 'D', text: 'Option D' },
                ],
                optionsComplete: true,
                uncertainties: [],
            },
            selectedOptions: [selected],
            answer,
            steps: [],
            knowledgePoints: [],
            citationIds: [],
            clarificationQuestions: [],
        },
    });
}

function numericOutcome(value: string, text = 'Synthetic numeric question', verified = true) {
    return SolveOutcomeSchema.parse({
        schemaVersion: 1,
        status: 'completed',
        verified,
        warning: null,
        verification: verified ? { schemaVersion: 1, verdict: 'pass', checked: ['transcription', 'logic'], issues: [] } : { schemaVersion: 1, verdict: 'unknown', checked: ['transcription'], issues: [{ code: 'REVIEW_INCOMPLETE', message: '未完成运算复核' }] },
        candidate: {
            schemaVersion: 1,
            kind: 'answer',
            problem: { text, subject: 'math', response: { type: 'numeric' }, uncertainties: [] },
            responseValue: value,
            answer: `结果是 ${value}`,
            steps: [],
            knowledgePoints: [],
            citationIds: [],
            clarificationQuestions: [],
        },
    });
}

async function login(username: string) {
    const res = await service.app.request(origin + '/api/v2/auth/login', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', 'x-test-ip': randomUUID() },
        body: JSON.stringify({ username, password: 'synthetic-password-123' }),
    });
    return { res, setCookie: res.headers.get('set-cookie') ?? '', cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' };
}

describe.skipIf(!url)('single-session, sliding expiry, staff simulation visibility, shared materials and multiline math', () => {
    beforeAll(async () => {
        await migrate(pool());
        root = await mkdtemp(join(tmpdir(), 'solveflow-session-materials-'));
        storage = new LocalExamStorage(root);
        const password = await hashPassword('synthetic-password-123');
        admin = await bootstrap(pool(), 'admin', '合成管理员', password);
        teacher = await createUser(pool(), admin, { username: 'support_a', displayName: '负责老师A', password: 'synthetic-password-123', roles: ['support'] }, password);
        outsiderTeacher = await createUser(pool(), admin, { username: 'support_b', displayName: '其他老师B', password: 'synthetic-password-123', roles: ['support'] }, password);
        student = await createUser(pool(), admin, { username: 'sim_student', displayName: '测试考生甲', password: 'synthetic-password-123', roles: ['student'] }, password);
        const template = await createTemplate(pool(), admin, {
            code: 'sim-shared-test',
            title: '综合验收模板',
            exam: 'sat',
            modules: [{ code: 'math', title: '数学一', sectionCode: 'math', questionCount: 6, durationSeconds: null }],
        });
        const sitting = await createSitting(pool(), admin, {
            title: '2026-12-05 综合验收场次',
            templateId: template.id,
            opensAt: new Date(Date.now() - 60000).toISOString(),
            closesAt: null,
        });
        const assignment = await createAssignment(pool(), admin, {
            sittingId: sitting.id,
            studentId: student.id,
            supportIds: [teacher.id],
            mode: 'practice_simulation',
            wrongCounts: [2],
        });
        attemptId = (await startAttempt(pool(), student, assignment.id)).id;
        imageA = await sharp({ create: { width: 480, height: 320, channels: 3, background: '#fafafa' } }).jpeg().toBuffer();
        imageB = await sharp({ create: { width: 460, height: 300, channels: 3, background: '#f0f6ff' } }).jpeg().toBuffer();
        imageC = await sharp({ create: { width: 440, height: 280, channels: 3, background: '#fff7ed' } }).jpeg().toBuffer();

        service = createExamService({
            pool: pool(),
            storage,
            origin: 'http://127.0.0.1:3190',
            publicDir: join(process.cwd(), 'apps/exam-web/dist/public'),
            clientAddress: req => req.headers.get('x-test-ip') ?? '127.0.0.1',
        });
        const started = serve({ hostname: '127.0.0.1', port: 0, fetch: req => service.app.fetch(req) });
        if (!(started instanceof Server)) throw new Error('NO_SERVER');
        server = started;
        await new Promise<void>(resolve => server.listening ? resolve() : server.once('listening', () => resolve()));
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('NO_PORT');
        origin = `http://127.0.0.1:${addr.port}`;
        service.close();
        service = createExamService({
            pool: pool(),
            storage,
            origin,
            publicDir: join(process.cwd(), 'apps/exam-web/dist/public'),
            clientAddress: req => req.headers.get('x-test-ip') ?? '127.0.0.1',
        });
    });

    afterAll(async () => {
        server?.closeAllConnections();
        await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
        service?.close();
        if (root) await rm(root, { recursive: true, force: true });
        await db?.close();
    });

    it('enforces student single-session lock, 24h idle sliding renewal, staff force-logout and auth audit logs', async () => {
        const first = await login(student.username);
        expect(first.res.status).toBe(200);
        expect(first.setCookie).toContain('Max-Age=86400');

        // Second concurrent login for the same student must be rejected with 409 SESSION_OCCUPIED.
        const second = await login(student.username);
        expect(second.res.status).toBe(409);
        const occupiedBody = await second.res.json() as { code: string };
        expect(occupiedBody.code).toBe('SESSION_OCCUPIED');

        // Staff (admin & teacher) can hold multiple concurrent sessions.
        const adminA = await login(admin.username);
        const adminB = await login(admin.username);
        expect(adminA.res.status).toBe(200);
        expect(adminB.res.status).toBe(200);

        // Sliding 24h idle expiry: backdate last_seen_at and expires_at, then call /api/v2/session.
        await pool().query(`UPDATE exam_app.auth_sessions SET last_seen_at=now()-interval '10 seconds', expires_at=now()+interval '1 hour' WHERE user_id=$1 AND revoked_at IS NULL`, [student.id]);
        const refreshed = await service.app.request(origin + '/api/v2/session', { headers: { cookie: first.cookie } });
        expect(refreshed.status).toBe(200);
        expect(refreshed.headers.get('set-cookie') ?? '').toContain('Max-Age=86400');
        const refreshedJson = await refreshed.json() as { expiresAt: string };
        const hoursLeft = (Date.parse(refreshedJson.expiresAt) - Date.now()) / 3600000;
        expect(hoursLeft).toBeGreaterThan(23.5);

        // Unauthorized outsider teacher cannot force-logout the student.
        const outsiderLogin = await login(outsiderTeacher.username);
        expect((await service.app.request(origin + `/api/v2/admin/users/${student.id}/logout`, { method: 'POST', headers: { origin, cookie: outsiderLogin.cookie } })).status).toBe(404);

        // Assigned support teacher CAN force-logout the student; old session immediately returns 401 and student can re-login.
        const teacherLogin = await login(teacher.username);
        const forced = await service.app.request(origin + `/api/v2/admin/users/${student.id}/logout`, { method: 'POST', headers: { origin, cookie: teacherLogin.cookie } });
        expect(forced.status).toBe(200);
        expect(ExamForceLogoutResultSchema.parse(await forced.json())).toEqual({ ok: true, revokedCount: 1 });
        expect((await service.app.request(origin + '/api/v2/session', { headers: { cookie: first.cookie } })).status).toBe(401);

        const relogin = await login(student.username);
        expect(relogin.res.status).toBe(200);

        // Explicit logout releases the lock immediately and writes auth.logout audit log.
        const out = await service.app.request(origin + '/api/v2/auth/logout', { method: 'POST', headers: { origin, cookie: relogin.cookie } });
        expect(out.status).toBe(200);
        const third = await login(student.username);
        expect(third.res.status).toBe(200);

        // Idle past 24 hours expires the session with 401.
        await pool().query(`UPDATE exam_app.auth_sessions SET created_at=now()-interval '25 hours', last_seen_at=now()-interval '25 hours', expires_at=now()-interval '1 hour' WHERE user_id=$1 AND revoked_at IS NULL`, [student.id]);
        expect((await service.app.request(origin + '/api/v2/session', { headers: { cookie: third.cookie } })).status).toBe(401);

        // Audit logs recorded login, force-logout, and logout permanently.
        const actions = (await pool().query<{ action: string }>(`SELECT action FROM exam_app.audit_logs WHERE action IN ('auth.login','auth.logout','auth.force-logout')`)).rows.map(r => r.action);
        expect(actions).toContain('auth.login');
        expect(actions).toContain('auth.logout');
        expect(actions).toContain('auth.force-logout');
    });

    it('projects simulation plan only to authorized staff, never to student, and shows multiline math + staff UI in Chrome', async () => {
        const studentSnap = await snapshot(pool(), student, attemptId);
        expect(studentSnap.simulation).toBe(true);
        expect(studentSnap.slots.every(s => s.planAction === undefined && s.originalSelectedOptions === undefined)).toBe(true);

        const teacherSnap = await snapshot(pool(), teacher, attemptId);
        const planned = teacherSnap.slots.filter(s => s.planAction === 'simulate_alternative');
        expect(planned).toHaveLength(2);
        const [simChoiceSlot, simNumericSlot] = planned;
        if (!simChoiceSlot || !simNumericSlot) throw new Error('NO_PLANNED_SLOTS');

        // Student slot detail must not leak planAction.
        const studentDet = await slotDetail(pool(), student, simChoiceSlot.id);
        expect(studentDet.slot.planAction).toBeUndefined();

        // Complete planned single-choice slot with multiline compact display math table in problem text.
        const tablePrompt = [
            'The table shows values of $x$ and $f(x)$:',
            '',
            '$$\\begin{array}{c|c}',
            'x & f(x)\\\\\\hline',
            '0 & 6\\\\',
            '1 & 3',
            '\\end{array}$$',
            '',
            'For the function $f$, which equation defines $f$?',
        ].join('\n');
        const asset1 = await upload(pool(), storage, student, simChoiceSlot.id, randomUUID(), imageA);
        await submit(pool(), student, simChoiceSlot.id, { requestId: randomUUID(), expectedRevision: 0, kind: 'initial', assetIds: [asset1.id] });
        const job1 = await claimJob(pool());
        expect(job1?.slotId).toBe(simChoiceSlot.id);
        expect(await finishJob(pool(), job1!, choiceOutcome('A', 'A', tablePrompt), null)).toBe(true);

        // Complete second planned slot as unverified numeric -> simulation refuses to perturb unverified baseline, notAppliedReason recorded.
        const asset2 = await upload(pool(), storage, student, simNumericSlot.id, randomUUID(), imageB);
        await submit(pool(), student, simNumericSlot.id, { requestId: randomUUID(), expectedRevision: 0, kind: 'initial', assetIds: [asset2.id] });
        const job2 = await claimJob(pool());
        expect(job2?.slotId).toBe(simNumericSlot.id);
        expect(await finishJob(pool(), job2!, numericOutcome('42', 'Synthetic numeric question', false), null)).toBe(true);

        const staffAfter = await snapshot(pool(), teacher, attemptId);
        const choiceAfter = staffAfter.slots.find(s => s.id === simChoiceSlot.id)!;
        const numericAfter = staffAfter.slots.find(s => s.id === simNumericSlot.id)!;
        expect(choiceAfter.presentation?.simulated).toBe(true);
        expect(choiceAfter.originalSelectedOptions).toEqual(['A']);
        expect(choiceAfter.presentation?.selectedOptions?.[0]).not.toBe('A');
        expect(numericAfter.presentation?.simulated).toBe(false);
        expect(numericAfter.presentation?.notAppliedReason).toContain('核验');

        // Student snapshot still strips originalSelectedOptions & planAction.
        const studentAfter = await snapshot(pool(), student, attemptId);
        expect(studentAfter.slots.find(s => s.id === simChoiceSlot.id)?.planAction).toBeUndefined();
        expect(studentAfter.slots.find(s => s.id === simChoiceSlot.id)?.originalSelectedOptions).toBeUndefined();

        // Real Chrome verification: teacher Monitor shows simulation summary, notAppliedReason, and clean KaTeX table rendering.
        const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', e => errors.push(e.message));
        try {
            expect((await context.request.post(origin + '/api/v2/auth/login', { headers: { origin }, data: { username: teacher.username, password: 'synthetic-password-123' } })).status()).toBe(200);
            await page.goto(origin);
            await page.getByRole('navigation', { name: '管理导航' }).getByRole('button', { name: '实时跟踪', exact: true }).click();
            await page.getByRole('article').filter({ hasText: student.displayName }).getByRole('button', { name: '查看', exact: true }).click();
            const monitor = page.getByRole('dialog', { name: student.displayName, exact: true });
            const simSummary = monitor.getByRole('region', { name: '控分落实情况' });
            await browserExpect(simSummary).toContainText('计划错2');
            await browserExpect(simSummary).toContainText('已生效1');
            await browserExpect(simSummary).toContainText('未生效1');
            await monitor.getByRole('button', { name: new RegExp(`数学一 · 第${simChoiceSlot.position}题`) }).click();
            await browserExpect(monitor.locator('.simulation-diff-line')).toContainText('AI 原选 A → 学生展示');
            // Verify multiline compact display math table + 4 inline formulas rendered with KaTeX (5 total) and zero .katex-error!
            await browserExpect(monitor.locator('.question-content .katex')).toHaveCount(5);
            expect(await monitor.locator('.question-content .katex-error').count()).toBe(0);
            await browserExpect(monitor.locator('.question-content')).toContainText('For the function');
            // Check unapplied numeric slot renders notAppliedReason explicitly.
            await monitor.getByRole('button', { name: new RegExp(`数学一 · 第${simNumericSlot.position}题`) }).click();
            await browserExpect(monitor.locator('.simulation-not-applied')).toContainText('控分未生效');
            expect(errors).toEqual([]);
        } finally {
            await context.close();
            await browser.close();
        }
    }, 35000);

    it('supports multi-photo initial capture, 1-to-many & many-to-many shared materials, pre-attach merge, GC protection and teacher assist', async () => {
        const before = await snapshot(pool(), student, attemptId);
        const unphotographed = before.slots.filter(s => s.revision === 0);
        expect(unphotographed.length).toBeGreaterThanOrEqual(4);
        const [slotMulti, slotPreA, slotPreB, slotPreC] = unphotographed;
        if (!slotMulti || !slotPreA || !slotPreB || !slotPreC) throw new Error('INSUFFICIENT_SLOTS');

        // 1. Multi-photo initial submission (primary + material in a single initial revision).
        const initPrimary = await upload(pool(), storage, student, slotMulti.id, randomUUID(), imageA);
        const initExtra = await upload(pool(), storage, student, slotMulti.id, randomUUID(), imageB);
        await submit(pool(), student, slotMulti.id, {
            requestId: randomUUID(),
            expectedRevision: 0,
            kind: 'initial',
            assetIds: [initPrimary.id, initExtra.id],
        });
        const afterMulti = await snapshot(pool(), student, attemptId);
        const multiSlot = afterMulti.slots.find(s => s.id === slotMulti.id)!;
        expect(multiSlot.revision).toBe(1);
        expect(multiSlot.images).toHaveLength(2);
        expect(multiSlot.images.map(i => i.role)).toEqual(['primary', 'material']);

        // 2. 1-to-many shared material (1 uploaded image -> 1 photographed slot + 2 unphotographed slots).
        const shared1 = await uploadAttemptMaterial(pool(), storage, student, attemptId, randomUUID(), imageC);
        const sharedResult = ExamSharedMaterialsResultSchema.parse(await attachSharedMaterials(pool(), student, attemptId, {
            requestId: randomUUID(),
            items: [{ assetIds: [shared1.id], slotIds: [slotMulti.id, slotPreA.id, slotPreB.id] }],
        }));
        expect(sharedResult.queuedSlotIds).toEqual([slotMulti.id]);
        expect(sharedResult.preattachedSlotIds.sort()).toEqual([slotPreA.id, slotPreB.id].sort());

        // Single shared asset stored once in media_assets (source + model + thumbnail = 3 rows for that family).
        const familyCount = Number((await pool().query(`SELECT count(*) AS n FROM exam_app.media_assets WHERE id=(SELECT parent_asset_id FROM exam_app.media_assets WHERE id=$1) OR parent_asset_id=(SELECT parent_asset_id FROM exam_app.media_assets WHERE id=$1)`, [shared1.id])).rows[0]?.n ?? 0);
        expect(familyCount).toBe(3);

        // GC must NOT delete an older pre-attached material while still referenced by slot_pending_materials.
        await pool().query(`UPDATE exam_app.media_assets SET created_at=now()-interval '48 hours' WHERE id=$1 OR id=(SELECT parent_asset_id FROM exam_app.media_assets WHERE id=$1) OR parent_asset_id=(SELECT parent_asset_id FROM exam_app.media_assets WHERE id=$1)`, [shared1.id]);
        await collectGarbage(pool(), storage);
        const stillReady = Number((await pool().query(`SELECT count(*) AS n FROM exam_app.media_assets WHERE id=$1 AND state='ready'`, [shared1.id])).rows[0]?.n ?? 0);
        expect(stillReady).toBe(1);

        // 3. When student submits initial photo for slotPreA, pre-attached shared1 merges automatically and clears pendingMaterials.
        const preAPrimary = await upload(pool(), storage, student, slotPreA.id, randomUUID(), imageA);
        await submit(pool(), student, slotPreA.id, {
            requestId: randomUUID(),
            expectedRevision: 0,
            kind: 'initial',
            assetIds: [preAPrimary.id],
        });
        const mergedSnap = await snapshot(pool(), student, attemptId);
        const mergedSlotA = mergedSnap.slots.find(s => s.id === slotPreA.id)!;
        expect(mergedSlotA.revision).toBe(1);
        expect(mergedSlotA.images.map(i => i.id)).toEqual([preAPrimary.id, shared1.id]);
        expect(mergedSlotA.pendingMaterials).toEqual([]);

        // 4. Removing a pending material from unphotographed slotPreB works cleanly.
        await removePendingMaterial(pool(), student, slotPreB.id, shared1.id);
        const afterRemove = await snapshot(pool(), student, attemptId);
        expect(afterRemove.slots.find(s => s.id === slotPreB.id)?.pendingMaterials).toEqual([]);

        // 5. Teacher-assisted many-to-many shared materials: teacher uploads 2 images and attaches them across photographed + unphotographed slots.
        const tImg1 = await uploadAttemptMaterial(pool(), storage, teacher, attemptId, randomUUID(), imageB);
        const tImg2 = await uploadAttemptMaterial(pool(), storage, teacher, attemptId, randomUUID(), imageC);
        const teacherRes = await attachSharedMaterials(pool(), teacher, attemptId, {
            requestId: randomUUID(),
            items: [
                { assetIds: [tImg1.id, tImg2.id], slotIds: [slotPreB.id] },
                { assetIds: [tImg2.id], slotIds: [slotPreC.id, slotPreA.id] },
            ],
        });
        expect(teacherRes.queuedSlotIds).toEqual([slotPreA.id]);
        expect(teacherRes.preattachedSlotIds.sort()).toEqual([slotPreB.id, slotPreC.id].sort());

        // Student can read the teacher-uploaded pre-attached media asset via HTTP /api/v2/media/:id.
        const stLogin = await login(student.username);
        expect(stLogin.res.status).toBe(200);
        const mediaRes = await service.app.request(origin + `/api/v2/media/${tImg1.id}?view=thumbnail`, { headers: { cookie: stLogin.cookie } });
        expect(mediaRes.status).toBe(200);
        await service.app.request(origin + '/api/v2/auth/logout', { method: 'POST', headers: { origin, cookie: stLogin.cookie } });
    });
});
