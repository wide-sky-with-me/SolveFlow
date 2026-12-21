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
    publishDraft,
    removePendingMaterial,
    slotDetail,
    snapshot,
    startAttempt,
    studentRun,
    submit,
} from '@solveflow/db';
import { SolveOutcomeSchema, type Difficulty } from '@solveflow/contracts/agent';
import { buildCatalogTemplate } from '@solveflow/contracts/exam-catalog';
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

function choiceOutcome(answer: string, selected: string, text = 'Synthetic choice question', options: { subject?: string; difficulty?: Difficulty } = {}) {
    return SolveOutcomeSchema.parse({
        schemaVersion: 1,
        status: 'completed',
        verified: true,
        warning: null,
        verification: { schemaVersion: 1, verdict: 'pass', checked: ['transcription', 'logic'], issues: [] },
        candidate: {
            schemaVersion: 1,
            kind: 'answer',
            difficulty: options.difficulty,
            problem: {
                text,
                subject: options.subject ?? 'math',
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

    it('negotiates static variants without caching mutable entry points or private sessions', async () => {
        const get = (path: string, encoding: string, method = 'GET') =>
            fetch(origin + path, { method, headers: { 'accept-encoding': encoding } });
        const html = await get('/', 'identity');
        expect(html.headers.get('cache-control')).toBe('no-store');
        const markup = await html.text();
        expect(markup).toContain('role="status">正在连接…');
        const entry = /src="(\/main-[A-Z0-9]+\.js)"/.exec(markup)?.[1];
        if (!entry) throw new Error('MISSING_BROWSER_ENTRY');
        const plain = await (await get(entry, 'identity')).text();
        expect(plain.length).toBeGreaterThan(0);
        for (const [accept, expected] of [['br,gzip', 'br'], ['br;q=0,gzip', 'gzip'], ['gzip;q=0.8,br;q=0.5', 'gzip']] as const) {
            const response = await get(entry, accept);
            expect(response.headers.get('content-encoding')).toBe(expected);
            expect(response.headers.get('vary')).toContain('Accept-Encoding');
            expect(response.headers.get('cache-control')).toContain('immutable');
            expect(await response.text()).toBe(plain);
        }
        const head = await get(entry, 'br', 'HEAD');
        expect(head.headers.get('content-encoding')).toBe('br');
        expect(await head.text()).toBe('');
        expect((await get(entry, 'br;q=0, gzip;q=0')).headers.has('content-encoding')).toBe(false);
        expect((await get(entry + '.br', 'br')).status).toBe(404);
        expect((await get('/appearance-boot.js', 'br')).headers.get('cache-control')).toBe('no-cache');
        const session = await get('/api/v2/session', 'br');
        expect(session.status).toBe(401);
        expect(session.headers.get('cache-control')).toBe('no-store');
        expect(session.headers.has('content-encoding')).toBe(false);
    });

    it('loads workspaces only after login and recovers a failed chunk without repeating login', async () => {
        const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
        try {
            const page = await browser.newPage({ viewport: { width: 320, height: 680 }, reducedMotion: 'reduce' });
            const scripts: string[] = [];
            let logins = 0;
            page.on('request', request => {
                const path = new URL(request.url()).pathname;
                if (path.endsWith('.js')) scripts.push(path);
                if (path === '/api/v2/auth/login') logins++;
            });
            await page.route('**/admin-*.js', route => route.abort(), { times: 1 });
            await page.goto(origin);
            const password = page.getByLabel('密码', { exact: true });
            await browserExpect(password).toHaveAttribute('type', 'password');
            expect(scripts.some(path => /^\/(admin|student-workspace|rich-text)-/.test(path))).toBe(false);
            // Measure parsed bytes independently of the negotiated wire encoding.
            const loginScripts = await page.evaluate(() => performance.getEntriesByType('resource')
                .filter((item): item is PerformanceResourceTiming => item instanceof PerformanceResourceTiming && new URL(item.name).pathname.endsWith('.js'))
                .reduce((total, item) => total + item.decodedBodySize, 0));
            expect(loginScripts).toBeGreaterThan(0);
            expect(loginScripts).toBeLessThan(500_000);
            expect(await page.locator('.login-card').evaluate(node => getComputedStyle(node).animationName)).toBe('none');
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            await page.getByLabel('用户名').fill('admin');
            await password.fill('synthetic-password-123');
            await page.getByRole('button', { name: '显示密码' }).click();
            await browserExpect(password).toHaveAttribute('type', 'text');
            await page.getByRole('button', { name: '隐藏密码' }).click();
            await browserExpect(password).toHaveAttribute('type', 'password');
            await page.getByRole('button', { name: '登录', exact: true }).click();
            await page.getByRole('button', { name: '重新加载', exact: true }).click();
            await browserExpect(page.getByRole('button', { name: '展开导航' })).toBeVisible();
            expect(logins).toBe(1);
            expect(scripts.some(path => path.startsWith('/student-workspace-'))).toBe(false);
        } finally { await browser.close(); }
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

    it.each([
        ['act-enhanced', 'english', 'reading'],
        ['esat', 'math-1', 'physics'],
        ['tmua', 'paper-1', 'paper-2'],
        ['tara', 'critical-thinking', 'problem-solving'],
        ['ap-calculus-ab-2027', 'mcq-a', 'mcq-b'],
    ])('keeps difficulty selection and fallback independent across %s modules', async (code, first, second) => {
        const catalog = buildCatalogTemplate({ code, esatSubjects: code === 'esat' ? ['physics'] : [] });
        const template = await createTemplate(pool(), admin, catalog);
        const sitting = await createSitting(pool(), admin, {
            title: catalog.title, templateId: template.id, opensAt: new Date(Date.now() - 60000).toISOString(), closesAt: null,
        });
        const password = randomUUID();
        const learner = await createUser(pool(), admin, {
            username: 'modules_' + catalog.exam, displayName: '合成考生', password, roles: ['student'],
        }, await hashPassword(password));
        const assignment = await createAssignment(pool(), admin, {
            sittingId: sitting.id, studentId: learner.id, supportIds: [], mode: 'practice_simulation',
            wrongCounts: catalog.modules.map(m => m.code === first || m.code === second ? 1 : 0),
        });
        const attempt = await startAttempt(pool(), learner, assignment.id);
        const before = await snapshot(pool(), admin, attempt.id);
        function findSlot(moduleCode: string, planned: boolean) {
            const moduleId = before.modules.find(m => m.code === moduleCode)?.id;
            const slot = before.slots.find(s => s.moduleId === moduleId && s.planAction === (planned ? 'simulate_alternative' : 'original'));
            if (!slot) throw new Error('MISSING_CATALOG_SLOT');
            return slot;
        }
        async function answer(slotId: string, confidence?: Difficulty['confidence']) {
            const asset = await upload(pool(), storage, learner, slotId, randomUUID(), imageA);
            await submit(pool(), learner, slotId, { requestId: randomUUID(), expectedRevision: 0, kind: 'initial', assetIds: [asset.id] });
            const job = await claimJob(pool());
            if (!job || job.slotId !== slotId) throw new Error('EXPECTED_JOB_FOR_SLOT');
            expect(job.simulationModule).toBe(confidence !== undefined);
            const outcome = choiceOutcome('A', 'A', 'Synthetic module question', {
                subject: job.module.subject,
                ...(confidence ? { difficulty: { knowledge: 4, solving: 5, confidence } } : {}),
            });
            if (outcome.status !== 'completed') throw new Error('EXPECTED_CHOICE_ANSWER');
            expect(await publishDraft(pool(), job, outcome.candidate)).toBe(confidence === undefined);
            expect(await finishJob(pool(), job, outcome, null)).toBe(true);
        }
        const hard = findSlot(first, false), released = findSlot(first, true), fallback = findSlot(second, true);
        await answer(hard.id, 'high');
        await answer(released.id);
        await answer(fallback.id, 'low');
        const after = await snapshot(pool(), admin, attempt.id);
        expect(after.slots.filter(s => s.presentation?.simulated).map(s => s.id)).toEqual([hard.id, fallback.id]);
        expect(after.slots.find(s => s.id === hard.id)).toMatchObject({ initialPlanAction: 'original', simulationDecision: 'difficulty' });
        expect(after.slots.find(s => s.id === released.id)).toMatchObject({ planAction: 'original', presentation: { answer: 'A', verified: true } });
        expect(after.slots.find(s => s.id === fallback.id)).toMatchObject({ initialPlanAction: 'simulate_alternative', simulationDecision: 'fallback' });
        for (const slot of [hard, fallback]) {
            const detail = await slotDetail(pool(), learner, slot.id);
            expect(detail.outcome).toBeNull();
            expect(detail.slot.presentation).toMatchObject({ answer: expect.stringMatching(/^[BCD]$/), verified: false });
            expect(JSON.stringify(detail)).not.toMatch(/difficulty|planAction|initialPlanAction|simulationDecision|originalSelectedOptions/);
        }
    });

    it.each([[1, false], [2, false], [3, false], [3, true]] as const)(
        'respects frozen simulation version %i for an easy choice and rerun (omitted type: %s)', async (version, omitType) => {
        const password = randomUUID();
        const learner = await createUser(pool(), admin, {
            username: 'draft_policy_' + version + (omitType ? '_implicit' : ''), displayName: '顺延考生', password, roles: ['student'],
        }, await hashPassword(password));
        const template = await createTemplate(pool(), admin, buildCatalogTemplate({ code: 'tmua' }));
        const sitting = await createSitting(pool(), admin, {
            title: '顺延测试', templateId: template.id, opensAt: new Date(Date.now() - 60000).toISOString(), closesAt: null,
        });
        const assignment = await createAssignment(pool(), admin, {
            sittingId: sitting.id, studentId: learner.id, supportIds: [], mode: 'practice_simulation', wrongCounts: [1, 0],
        });
        const attempt = await startAttempt(pool(), learner, assignment.id);
        if (version < 3) await pool().query('UPDATE exam_app.answer_plans SET simulation_version=$2 WHERE attempt_id=$1', [attempt.id, version]);
        const state = () => snapshot(pool(), admin, attempt.id);
        const planned = (await state()).slots.find(s => s.planAction === 'simulate_alternative');
        if (!planned) throw new Error('MISSING_PLANNED_SLOT');
        const asset = await upload(pool(), storage, learner, planned.id, randomUUID(), imageA);
        await submit(pool(), learner, planned.id, { requestId: randomUUID(), expectedRevision: 0, kind: 'initial', assetIds: [asset.id] });
        const job = await claimJob(pool());
        if (!job || job.slotId !== planned.id) throw new Error('MISSING_JOB');
        expect(job.simulationVersion).toBe(version);
        expect(job.noRankingChoice).toBe(false);
        const difficulty: Difficulty = { knowledge: 1, solving: 1, confidence: 'high' };
        const easy = choiceOutcome('A', 'A', 'Synthetic easy item', { difficulty });
        if (easy.status !== 'completed') throw new Error('INVALID_TEST_ITEM');
        if (omitType) delete easy.candidate.problem.response;
        const published = await Promise.all([
            publishDraft(pool(), job, easy.candidate),
            publishDraft(pool(), job, easy.candidate),
        ]);
        const provisional = await state();
        await finishJob(pool(), job, easy, null);
        expect(published).toEqual([version >= 2, version >= 2]);
        expect(provisional.slots.filter(s => s.planAction === 'simulate_alternative')).toHaveLength(1);
        expect(provisional.slots.find(s => s.id === planned.id)?.draft?.answer).toBe(version >= 2 ? 'A' : undefined);
        const moved = await state();
        expect(moved.slots.find(s => s.id === planned.id)).toMatchObject({ simulationDecision: 'deferred', planAction: 'original' });
        const target = moved.slots.find(s => s.planAction === 'simulate_alternative');
        if (!target || target.moduleId !== planned.moduleId) throw new Error('TOKEN_LOST');
        await studentRun(pool(), learner, planned.id, { requestId: randomUUID(), expectedRevision: 1, expectedRunId: job.id });
        const retry = await claimJob(pool());
        if (!retry || retry.slotId !== planned.id) throw new Error('MISSING_RETRY');
        await finishJob(pool(), retry, choiceOutcome('A', 'A'), null);
        if (version >= 2) {
            expect(retry.priorDifficulty).toEqual(difficulty);
            expect((await slotDetail(pool(), admin, planned.id)).slot.difficulty).toEqual(difficulty);
            const replacement = await upload(pool(), storage, learner, planned.id, randomUUID(), imageC);
            await submit(pool(), learner, planned.id, { requestId: randomUUID(), expectedRevision: 1, kind: 'retake', assetIds: [replacement.id] });
            const retake = await claimJob(pool());
            if (!retake || retake.slotId !== planned.id) throw new Error('MISSING_RETAKE');
            expect(retake.priorDifficulty).toBeNull();
            const uncertain = choiceOutcome('B', 'B', 'Unclear diagram', { difficulty: { ...difficulty, solving: 5 } });
            if (uncertain.status !== 'completed') throw new Error('INVALID_TEST_ITEM');
            uncertain.candidate.problem.uncertainties.push('Diagram partly obscured');
            await finishJob(pool(), retake, uncertain, null);
            expect((await slotDetail(pool(), admin, planned.id)).slot.difficulty).toEqual({
                knowledge: 1, solving: 5, confidence: 'low',
            });
            expect(uncertain.candidate.difficulty?.confidence).toBe('high');
        }
        const next = await upload(pool(), storage, learner, target.id, randomUUID(), imageB);
        await submit(pool(), learner, target.id, { requestId: randomUUID(), expectedRevision: 0, kind: 'initial', assetIds: [next.id] });
        const last = await claimJob(pool());
        if (!last || last.slotId !== target.id) throw new Error('MISSING_RECIPIENT');
        const fallback = choiceOutcome('A', 'A');
        if (fallback.status !== 'completed') throw new Error('INVALID_TEST_ITEM');
        if (omitType) delete fallback.candidate.problem.response;
        await finishJob(pool(), last, fallback, null);
        expect((await state()).slots.filter(s => s.presentation?.simulated).map(s => s.id)).toEqual([target.id]);
    });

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
        try {
            const mediaRes = await service.app.request(origin + `/api/v2/media/${tImg1.id}?view=thumbnail`, { headers: { cookie: stLogin.cookie } });
            expect(mediaRes.status).toBe(200);
        } finally {
            const logoutRes = await service.app.request(origin + '/api/v2/auth/logout', { method: 'POST', headers: { origin, cookie: stLogin.cookie } });
            expect(logoutRes.status).toBe(200);
        }
    });

    it('keeps SharedMaterialsDialog open on file-picker cancel, drag-out backdrop, busy double-Escape, per-photo retry, and nested teacher monitor', async () => {
        const browser = await chromium.launch({ executablePath: process.env.SOLVEFLOW_TEST_CHROME ?? '/usr/bin/google-chrome' });
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', e => errors.push(e.message));
        try {
            expect((await context.request.post(origin + '/api/v2/auth/login', { headers: { origin }, data: { username: student.username, password: 'synthetic-password-123' } })).status()).toBe(200);
            await page.goto(origin);
            await page.getByRole('button', { name: '共享材料', exact: true }).click();
            const dialog = page.getByRole('dialog', { name: '共享材料（一图/多图补多题）', exact: true });
            const dialogDom = page.locator('dialog.shared-materials-dialog');
            await browserExpect(dialog).toBeVisible();

            // 1. Cancelling the camera/file picker dispatches a bubbling `cancel` event on <input type="file"> in browsers.
            const cameraChooserPromise = page.waitForEvent('filechooser');
            await dialog.getByRole('button', { name: '拍照添加', exact: true }).click();
            const cameraChooser = await cameraChooserPromise;
            expect(cameraChooser.isMultiple()).toBe(false);
            await dialog.locator('input[type="file"]').evaluate(el => {
                el.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: false }));
            });
            await browserExpect(dialog).toBeVisible();

            // 2. Dragging pointer from inside the dialog to the backdrop must NOT close it.
            const box = await dialog.boundingBox();
            expect(box).not.toBeNull();
            await page.mouse.move(box!.x + box!.width / 2, box!.y + 24);
            await page.mouse.down();
            await page.mouse.move(Math.max(4, box!.x - 20), Math.max(4, box!.y - 20));
            await page.mouse.up();
            await browserExpect(dialog).toBeVisible();

            // 3. Select 2 photos via album, then cancel a second album picker -> dialog stays open with photos intact.
            const albumAddPromise = page.waitForEvent('filechooser');
            await dialog.getByRole('button', { name: '相册选择（可多选）', exact: true }).click();
            const albumAdd = await albumAddPromise;
            expect(albumAdd.isMultiple()).toBe(true);
            await albumAdd.setFiles([
                { name: 'material-1.jpg', mimeType: 'image/jpeg', buffer: imageA },
                { name: 'material-2.jpg', mimeType: 'image/jpeg', buffer: imageB },
            ]);
            await browserExpect(dialog.locator('.shared-thumb')).toHaveCount(2);

            const albumCancel = page.waitForEvent('filechooser');
            await dialog.getByRole('button', { name: '相册选择（可多选）', exact: true }).click();
            await albumCancel;
            await dialog.locator('input[type="file"]').evaluate(el => {
                el.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: false }));
            });
            await browserExpect(dialog).toBeVisible();
            await browserExpect(dialog.locator('.shared-thumb')).toHaveCount(2);

            // 4. Per-photo mode: newly added photo starts unbound; unbinding all + switching back to group mode does NOT resurrect stale groupSlotIds.
            await dialog.getByRole('button', { name: '逐图独立绑定', exact: true }).click();
            const albumThird = page.waitForEvent('filechooser');
            await dialog.getByRole('button', { name: '相册选择（可多选）', exact: true }).click();
            await (await albumThird).setFiles({ name: 'material-3.jpg', mimeType: 'image/jpeg', buffer: imageC });
            await browserExpect(dialog.locator('.shared-thumb')).toHaveCount(3);
            await browserExpect(dialog.locator('.shared-thumb').nth(2)).toContainText('待选题');
            await dialog.getByRole('button', { name: '移除第3张共享材料', exact: true }).click();
            await browserExpect(dialog.locator('.shared-thumb')).toHaveCount(2);

            // Clear both photos' bindings, switch back to group mode -> should remain 0 selected (no stale resurrection).
            await dialog.getByRole('button', { name: '清空本模块', exact: true }).click();
            await dialog.locator('.shared-thumb-select').nth(1).click();
            await dialog.getByRole('button', { name: '清空本模块', exact: true }).click();
            await dialog.getByRole('button', { name: /整组同绑/ }).click();
            await browserExpect(dialog.locator('.shared-slot-btn.selected')).toHaveCount(0);

            // 5. Switch back to per-photo mode, bind photo 1 -> slot 1, photo 2 -> slot 2.
            // Intercept 2nd image upload once with delayed 503: test double-Escape during busy + retry keeps photo 2 binding intact!
            await dialog.getByRole('button', { name: '逐图独立绑定', exact: true }).click();
            await dialog.locator('.shared-thumb-select').nth(0).click();
            await dialog.locator('.shared-slot-btn').nth(0).click();
            await dialog.locator('.shared-thumb-select').nth(1).click();
            await dialog.locator('.shared-slot-btn').nth(1).click();
            await browserExpect(dialog.locator('.shared-thumb').nth(1)).toContainText('图 2 · 1题');

            let uploadCalls = 0;
            let releaseFailure: (() => void) | null = null;
            const secondUploadStarted = new Promise<void>(resolve => {
                void page.route('**/api/v2/attempts/*/materials/images', async route => {
                    uploadCalls++;
                    if (uploadCalls === 2) {
                        resolve();
                        await new Promise<void>(done => { releaseFailure = done; });
                        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: '临时服务繁忙' }) });
                        return;
                    }
                    await route.continue();
                });
            });

            await dialog.getByRole('button', { name: '保存共享材料', exact: true }).click();
            await secondUploadStarted;
            // While busy, progress label is shown, close button is disabled, and pressing Escape twice must NOT close the native dialog.
            await browserExpect(dialog.locator('.shared-summary')).toContainText('上传第 2/2 张…');
            await browserExpect(dialog.getByRole('button', { name: '关闭', exact: true })).toBeDisabled();
            await page.keyboard.press('Escape');
            await page.keyboard.press('Escape');
            await browserExpect(dialog).toBeVisible();
            expect(await dialogDom.evaluate(el => (el as HTMLDialogElement).open)).toBe(true);

            releaseFailure!();
            await browserExpect(dialog).toContainText('临时服务繁忙');
            // Unauthenticated shared-materials request must be rejected with 401 before checking solver availability.
            expect((await service.app.request(origin + `/api/v2/attempts/${attemptId}/shared-materials`, {
                method: 'POST',
                headers: { origin, 'content-type': 'application/json' },
                body: JSON.stringify({ requestId: randomUUID(), items: [] }),
            })).status).toBe(401);

            // Photo 2 must still be bound (not lost to '待选题'), and retrying saves cleanly without 400.
            await browserExpect(dialog.locator('.shared-thumb').nth(1)).toContainText('图 2 · 1题');
            await browserExpect(dialog.getByRole('button', { name: '保存共享材料', exact: true })).toBeEnabled();
            await page.unroute('**/api/v2/attempts/*/materials/images');

            // Ambiguous 503 on /shared-materials freezes bindings and replays the exact same requestId on '同步并重试'.
            const seenRequestIds: string[] = [];
            let sharedCalls = 0;
            await page.route('**/api/v2/attempts/*/shared-materials', async route => {
                sharedCalls++;
                const body = JSON.parse(route.request().postData() ?? '{}') as { requestId?: string };
                if (body.requestId) seenRequestIds.push(body.requestId);
                if (sharedCalls === 1) {
                    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: '暂时不可用' }) });
                    return;
                }
                await route.continue();
            });
            await dialog.getByRole('button', { name: '保存共享材料', exact: true }).click();
            await browserExpect(dialog).toContainText('保存结果暂未确认');
            await browserExpect(dialog.getByRole('button', { name: '同步并重试', exact: true })).toBeEnabled();
            await browserExpect(dialog.getByRole('button', { name: '拍照添加', exact: true })).toBeDisabled();
            await dialog.getByRole('button', { name: '同步并重试', exact: true }).click();
            await browserExpect(dialogDom).toHaveCount(0);
            await page.unroute('**/api/v2/attempts/*/shared-materials');
            expect(seenRequestIds).toHaveLength(2);
            expect(seenRequestIds[0]).toBe(seenRequestIds[1]);

            // 6. Mobile viewport (390x844): verify no-zoom 16px/44px select, sticky footer, single scroll, horizontal thumbs, draft ImageViewer preview, and Escape unmount/reset.
            await page.setViewportSize({ width: 390, height: 844 });
            await page.getByRole('button', { name: '共享材料', exact: true }).click();
            await browserExpect(dialog).toBeVisible();
            const addBeforeEsc = page.waitForEvent('filechooser');
            await dialog.getByRole('button', { name: '相册选择（可多选）', exact: true }).click();
            await (await addBeforeEsc).setFiles({ name: 'temp.jpg', mimeType: 'image/jpeg', buffer: imageA });
            await browserExpect(dialog.locator('.shared-thumb')).toHaveCount(1);

            const mobileMetrics = await dialog.evaluate(el => {
                const select = el.querySelector('.shared-range-bar select');
                const thumbs = el.querySelector('.shared-thumbs');
                const grid = el.querySelector('.shared-slot-grid');
                const body = el.querySelector('.dialog-body');
                const footer = el.querySelector('.dialog-foot');
                const bodyRect = body?.getBoundingClientRect();
                const footRect = footer?.getBoundingClientRect();
                return {
                    selectFontSize: select ? getComputedStyle(select).fontSize : '',
                    selectHeight: select ? select.getBoundingClientRect().height : 0,
                    thumbsWrap: thumbs ? getComputedStyle(thumbs).flexWrap : '',
                    gridOverflowY: grid ? getComputedStyle(grid).overflowY : '',
                    footerPinnedBelowBody: !!bodyRect && !!footRect && footRect.top >= bodyRect.bottom - 1,
                };
            });
            expect(mobileMetrics.selectFontSize).toBe('16px');
            expect(mobileMetrics.selectHeight).toBeGreaterThanOrEqual(44);
            expect(mobileMetrics.thumbsWrap).toBe('nowrap');
            expect(mobileMetrics.gridOverflowY).toBe('visible');
            expect(mobileMetrics.footerPinnedBelowBody).toBe(true);

            // Clicking a draft thumbnail in group mode opens local ImageViewer; Escape closes ONLY ImageViewer.
            await dialog.getByRole('button', { name: '预览第1张共享材料', exact: true }).click();
            const viewer = page.getByRole('dialog', { name: '题图', exact: true });
            await browserExpect(viewer).toBeVisible();
            await page.keyboard.press('Escape');
            await browserExpect(page.locator('dialog.image-viewer')).toHaveCount(0);
            await browserExpect(dialog).toBeVisible();

            // Pressing Escape on SharedMaterialsDialog truly unmounts DOM and reopening resets draft.
            await page.keyboard.press('Escape');
            await browserExpect(dialogDom).toHaveCount(0);
            await page.getByRole('button', { name: '共享材料', exact: true }).click();
            await browserExpect(dialog).toBeVisible();
            await browserExpect(dialog.locator('.shared-thumb')).toHaveCount(0);
            await page.keyboard.press('Escape');
            await browserExpect(dialogDom).toHaveCount(0);
            await page.setViewportSize({ width: 1280, height: 900 });

            const studentOut = await context.request.post(origin + '/api/v2/auth/logout', { headers: { origin } });
            expect(studentOut.status()).toBe(200);

            // 7. Teacher nested dialog (Monitor -> SharedMaterialsDialog): file cancel keeps BOTH dialogs open, Escape closes only inner dialog.
            expect((await context.request.post(origin + '/api/v2/auth/login', { headers: { origin }, data: { username: teacher.username, password: 'synthetic-password-123' } })).status()).toBe(200);
            await page.goto(origin);
            await page.getByRole('navigation', { name: '管理导航' }).getByRole('button', { name: '实时跟踪', exact: true }).click();
            await page.getByRole('article').filter({ hasText: student.displayName }).getByRole('button', { name: '查看', exact: true }).click();
            const monitor = page.getByRole('dialog', { name: student.displayName, exact: true });
            await browserExpect(monitor).toBeVisible();
            await monitor.getByRole('button', { name: '共享材料', exact: true }).click();
            await browserExpect(dialog).toBeVisible();

            const teacherChooser = page.waitForEvent('filechooser');
            await dialog.getByRole('button', { name: '拍照添加', exact: true }).click();
            await teacherChooser;
            await dialog.locator('input[type="file"]').evaluate(el => {
                el.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: false }));
            });
            await browserExpect(dialog).toBeVisible();
            await browserExpect(monitor).toBeVisible();

            await page.keyboard.press('Escape');
            await browserExpect(dialogDom).toHaveCount(0);
            await browserExpect(monitor).toBeVisible();
            expect(errors).toEqual([]);
        } finally {
            await context.request.post(origin + '/api/v2/auth/logout', { headers: { origin } }).catch(() => {});
            await context.close();
            await browser.close();
        }
    }, 45000);
});
