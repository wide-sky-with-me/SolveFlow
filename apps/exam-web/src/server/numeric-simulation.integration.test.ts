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
    slotDetail,
    snapshot,
    startAttempt,
    submit,
} from '@solveflow/db';
import { SolveOutcomeSchema } from '@solveflow/contracts/agent';
import { validSatResponse } from '@solveflow/contracts/numeric-simulation';
import type { ExamUser } from '@solveflow/contracts/managed-exam';
import { createExamService, hashPassword } from './service.js';
import { LocalExamStorage } from './storage.js';
import { upload } from './images.js';

const url = process.env.SOLVEFLOW_EXAM_TEST_DATABASE_URL;
if (url && (new URL(url).hostname !== '127.0.0.1' || !/^\/solveflow_exam_test_[a-f0-9]{12}$/.test(new URL(url).pathname)))
    throw new Error('ISOLATED_DATABASE_REQUIRED');
const db = url ? connectDatabase(url) : null;
function pool() { if (!db) throw new Error('NO_DATABASE'); return db.pool; }

let admin: ExamUser, teacher: ExamUser;
let root = '', origin = '';
let sampleImage: Buffer;
let storage: LocalExamStorage;
let service: ReturnType<typeof createExamService>;
let server: Server;

function numericOutcome(
    value: string,
    options: {
        verified?: boolean;
        satSpr?: boolean;
        hasMultipleValidAnswers?: boolean;
        plausibleWrongValues?: string[];
        text?: string;
    } = {},
) {
    const verified = options.verified ?? true;
    const response = options.satSpr === false ? { type: 'numeric' as const } : { type: 'numeric' as const, numericFormat: 'sat-spr' as const };
    return SolveOutcomeSchema.parse({
        schemaVersion: 1,
        status: 'completed',
        verified,
        warning: null,
        verification: verified
            ? { schemaVersion: 1, verdict: 'pass', checked: ['transcription', 'arithmetic'], issues: [] }
            : { schemaVersion: 1, verdict: 'unknown', checked: ['transcription'], issues: [{ code: 'REVIEW_INCOMPLETE', message: '未完成算术复核' }] },
        candidate: {
            schemaVersion: 1,
            kind: 'answer',
            problem: { text: options.text ?? 'Solve for x.', subject: 'math', response, uncertainties: [] },
            responseValue: value,
            ...(options.hasMultipleValidAnswers !== undefined ? { hasMultipleValidAnswers: options.hasMultipleValidAnswers } : {}),
            ...(options.plausibleWrongValues ? { plausibleWrongValues: options.plausibleWrongValues } : {}),
            answer: `经过代入与化简，最终结果是 ${value}。`,
            steps: [],
            knowledgePoints: [],
            citationIds: [],
            clarificationQuestions: [],
        },
    });
}

async function createSatAttempt(username: string, displayName: string, questionCount: number, wrongCount: number) {
    const password = await hashPassword('synthetic-password-123');
    const student = await createUser(pool(), admin, { username, displayName, password: 'synthetic-password-123', roles: ['student'] }, password);
    const template = await createTemplate(pool(), admin, {
        code: `sat-num-${username.replaceAll('_', '-')}`,
        title: `SAT 数值控分模板 ${username}`,
        exam: 'sat',
        modules: [{ code: 'math', title: '数学一', sectionCode: 'math', questionCount, durationSeconds: null }],
    });
    const sitting = await createSitting(pool(), admin, {
        title: `SAT 场次 ${username}`,
        templateId: template.id,
        opensAt: new Date(Date.now() - 60000).toISOString(),
        closesAt: null,
    });
    const assignment = await createAssignment(pool(), admin, {
        sittingId: sitting.id,
        studentId: student.id,
        supportIds: [teacher.id],
        mode: 'practice_simulation',
        wrongCounts: [wrongCount],
    });
    const attempt = await startAttempt(pool(), student, assignment.id);
    return { student, attemptId: attempt.id };
}

async function submitAndClaim(student: ExamUser, slotId: string) {
    const asset = await upload(pool(), storage, student, slotId, randomUUID(), sampleImage);
    await submit(pool(), student, slotId, { requestId: randomUUID(), expectedRevision: 0, kind: 'initial', assetIds: [asset.id] });
    const job = await claimJob(pool());
    if (!job || job.slotId !== slotId) throw new Error('EXPECTED_JOB_FOR_SLOT');
    return job;
}

describe.skipIf(!url)('numeric fill-in-the-blank score control (Plan B)', () => {
    beforeAll(async () => {
        await migrate(pool());
        root = await mkdtemp(join(tmpdir(), 'solveflow-numeric-sim-'));
        storage = new LocalExamStorage(root);
        const password = await hashPassword('synthetic-password-123');
        admin = await bootstrap(pool(), 'admin', '合成管理员', password);
        teacher = await createUser(pool(), admin, { username: 'support_num', displayName: '负责老师N', password: 'synthetic-password-123', roles: ['support'] }, password);
        sampleImage = await sharp({ create: { width: 420, height: 280, channels: 3, background: '#f8fafc' } }).jpeg().toBuffer();

        service = createExamService({
            pool: pool(),
            storage,
            origin: 'http://127.0.0.1:3199',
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

    it('filters equivalent/tolerance/SAT-length traps, applies model & Plan A fallback, isolates student view, and renders cleanly in Chrome', async () => {
        const { student, attemptId } = await createSatAttempt('num_s1', '填空考生甲', 6, 3);
        const initialStaff = await snapshot(pool(), teacher, attemptId);
        const planned = initialStaff.slots.filter(s => s.planAction === 'simulate_alternative');
        const normal = initialStaff.slots.find(s => s.planAction === 'original');
        expect(planned).toHaveLength(3);
        expect(normal).toBeDefined();
        const [slotEq, slotRepeat, slotFallback] = planned;
        if (!slotEq || !slotRepeat || !slotFallback || !normal) throw new Error('MISSING_SLOTS');

        // Normal slot claims with planAction = original.
        const normalJob = await submitAndClaim(student, normal.id);
        expect(normalJob.planAction).toBe('original');
        const normalOutcome = numericOutcome('15', { plausibleWrongValues: ['10', '20'] });
        expect(await finishJob(pool(), normalJob, normalOutcome, null)).toBe(true);

        // Slot 1: model gives equivalence trap (1/2, .50) + SAT length trap (123456) + valid distractor (0.25).
        const job1 = await submitAndClaim(student, slotEq.id);
        expect(job1.planAction).toBe('simulate_alternative');
        const out1 = numericOutcome('0.5', { plausibleWrongValues: ['1/2', '.50', '0.25'] });
        // Draft must stay suppressed on simulate_alternative slots.
        if (out1.status === 'completed' && out1.candidate.kind === 'answer') {
            expect(await publishDraft(pool(), job1, out1.candidate)).toBe(false);
        }
        expect(await finishJob(pool(), job1, out1, null)).toBe(true);

        // Slot 2: repeating-decimal truncation traps (0.333, .3333) rejected, genuine wrong fraction 2/3 selected.
        const job2 = await submitAndClaim(student, slotRepeat.id);
        expect(await finishJob(pool(), job2, numericOutcome('1/3', { plausibleWrongValues: ['0.333', '.3333', '2/3'] }), null)).toBe(true);

        // Slot 3: no model distractors -> Plan A fallback keeps probability 0.35 strictly inside (0, 1) and SAT-SPR valid.
        const job3 = await submitAndClaim(student, slotFallback.id);
        expect(await finishJob(pool(), job3, numericOutcome('0.35'), null)).toBe(true);

        // Verify staff projection has originalResponseValue & simulated shown value.
        const staffSnap = await snapshot(pool(), teacher, attemptId, { answerValues: true });
        const sEq = staffSnap.slots.find(s => s.id === slotEq.id)!;
        const sRep = staffSnap.slots.find(s => s.id === slotRepeat.id)!;
        const sFb = staffSnap.slots.find(s => s.id === slotFallback.id)!;
        const sNorm = staffSnap.slots.find(s => s.id === normal.id)!;

        expect(sNorm.presentation?.simulated).toBe(false);
        expect(sNorm.presentation?.verified).toBe(true);
        expect(sNorm.presentation?.responseValue).toBe('15');

        expect(sEq.presentation).toMatchObject({ answer: '0.25', selectedOptions: null, simulated: true, verified: false, notAppliedReason: null });
        expect(sEq.presentation?.responseValue).toBeUndefined();
        expect(sEq.originalResponseValue).toBe('0.5');

        expect(sRep.presentation).toMatchObject({ answer: '2/3', selectedOptions: null, simulated: true, verified: false, notAppliedReason: null });
        expect(sRep.originalResponseValue).toBe('1/3');

        expect(sFb.presentation?.simulated).toBe(true);
        expect(sFb.originalResponseValue).toBe('0.35');
        const fbVal = sFb.presentation!.answer;
        expect(validSatResponse(fbVal)).toBe(true);
        expect(fbVal).not.toBe('0.35');
        expect(Number(fbVal)).toBeGreaterThan(0);
        expect(Number(fbVal)).toBeLessThan(1);

        // Verify student snapshot & detail leak ZERO simulation metadata or true original value.
        const studentSnap = await snapshot(pool(), student, attemptId, { answerValues: true });
        for (const id of [slotEq.id, slotRepeat.id, slotFallback.id]) {
            const slot = studentSnap.slots.find(s => s.id === id)!;
            expect(slot.planAction).toBeUndefined();
            expect(slot.originalSelectedOptions).toBeUndefined();
            expect(slot.originalResponseValue).toBeUndefined();
            expect(slot.presentation?.responseValue).toBeUndefined();
        }
        const studentDetail = await slotDetail(pool(), student, slotEq.id);
        expect(studentDetail.outcome).toBeNull();
        expect(studentDetail.slot.planAction).toBeUndefined();
        expect(studentDetail.slot.originalResponseValue).toBeUndefined();

        const teacherDetail = await slotDetail(pool(), teacher, slotEq.id);
        expect(teacherDetail.slot.originalResponseValue).toBe('0.5');

        // Real Chrome E2E: verify BOTH student view (clean .answer-fill, no derivation/leak) and teacher Monitor view.
        const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
        const studentCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const teacherCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const studentPage = await studentCtx.newPage();
        const teacherPage = await teacherCtx.newPage();
        const pageErrors: string[] = [];
        studentPage.on('pageerror', e => pageErrors.push('student:' + e.message));
        teacherPage.on('pageerror', e => pageErrors.push('teacher:' + e.message));
        try {
            // Student login & inspect simulated numeric slot in Chrome (single active attempt auto-enters).
            expect((await studentCtx.request.post(origin + '/api/v2/auth/login', { headers: { origin }, data: { username: student.username, password: 'synthetic-password-123' } })).status()).toBe(200);
            await studentPage.goto(origin);
            await studentPage.getByRole('button', { name: '总览', exact: true }).click();
            const overview = studentPage.getByRole('region', { name: '本节答案总览' });
            const slotEqOverviewBtn = overview.getByRole('button', { name: `第${slotEq.position}题`, exact: true });
            await browserExpect(slotEqOverviewBtn.locator('.section-answer-value')).toHaveText('0.25');
            await slotEqOverviewBtn.click();
            const currentAnswer = studentPage.locator('.current-answer');
            await browserExpect(currentAnswer.locator('.answer-fill')).toHaveText('0.25');
            await browserExpect(currentAnswer).not.toContainText('经过代入与化简');
            await browserExpect(currentAnswer).not.toContainText('0.5');

            // Teacher login & inspect Monitor summary, grid tag, ledger table, and detail diff line.
            expect((await teacherCtx.request.post(origin + '/api/v2/auth/login', { headers: { origin }, data: { username: teacher.username, password: 'synthetic-password-123' } })).status()).toBe(200);
            await teacherPage.goto(origin);
            await teacherPage.getByRole('navigation', { name: '管理导航' }).getByRole('button', { name: '实时跟踪', exact: true }).click();
            await teacherPage.getByRole('article').filter({ hasText: student.displayName }).getByRole('button', { name: '查看', exact: true }).click();
            const monitor = teacherPage.getByRole('dialog', { name: student.displayName, exact: true });
            const simSummary = monitor.getByRole('region', { name: '控分落实情况' });
            await browserExpect(simSummary).toContainText('计划错3');
            await browserExpect(simSummary).toContainText('已生效3');
            await browserExpect(simSummary).toContainText('未生效0');
            // Grid button carries numeric arrow tag.
            const slotEqButton = monitor.getByRole('button', { name: new RegExp(`数学一 · 第${slotEq.position}题`) });
            await browserExpect(slotEqButton).toContainText('模拟错 0.5→0.25');
            await slotEqButton.click();
            await browserExpect(monitor.locator('.simulation-diff-line')).toHaveText('AI 原值 0.5 → 学生展示 0.25');
            // Open ledger details and check both original and shown values.
            await simSummary.locator('summary').click();
            await browserExpect(simSummary.locator('table')).toContainText('AI 原答案');
            await browserExpect(simSummary.locator('table')).toContainText('0.5');
            await browserExpect(simSummary.locator('table')).toContainText('0.25');
            await browserExpect(simSummary.locator('table')).toContainText('1/3');
            await browserExpect(simSummary.locator('table')).toContainText('2/3');
            expect(pageErrors).toEqual([]);
        } finally {
            await studentCtx.close();
            await teacherCtx.close();
            await browser.close();
        }
    }, 40000);

    it('refuses to simulate unverified numeric answers without silently deferring quota', async () => {
        const { student, attemptId } = await createSatAttempt('num_s2', '填空考生乙', 4, 1);
        const before = await snapshot(pool(), teacher, attemptId);
        const planned = before.slots.find(s => s.planAction === 'simulate_alternative')!;
        const job = await submitAndClaim(student, planned.id);
        expect(await finishJob(pool(), job, numericOutcome('24', { verified: false, plausibleWrongValues: ['12', '48'] }), null)).toBe(true);

        const after = await snapshot(pool(), teacher, attemptId);
        const updated = after.slots.find(s => s.id === planned.id)!;
        expect(updated.planAction).toBe('simulate_alternative');
        expect(updated.presentation?.simulated).toBe(false);
        expect(updated.presentation?.answer).toContain('24');
        expect(updated.presentation?.notAppliedReason).toBe('原答案尚未通过核验，不自动替换数值。');
        expect(after.slots.filter(s => s.planAction === 'simulate_alternative')).toHaveLength(1);
    });

    it('handles multi-answer numeric questions: applies valid out-of-range distractor, defers quota when unphotographed slot exists, or reports reason when exhausted', async () => {
        // Case A: valid out-of-range model distractor -> simulates directly without deferring.
        const caseA = await createSatAttempt('num_s3a', '多解考生A', 3, 1);
        const snapA0 = await snapshot(pool(), teacher, caseA.attemptId);
        const slotA = snapA0.slots.find(s => s.planAction === 'simulate_alternative')!;
        const jobA = await submitAndClaim(caseA.student, slotA.id);
        expect(await finishJob(pool(), jobA, numericOutcome('7', { hasMultipleValidAnswers: true, plausibleWrongValues: ['2', '3'] }), null)).toBe(true);
        const snapA1 = await snapshot(pool(), teacher, caseA.attemptId);
        const afterA = snapA1.slots.find(s => s.id === slotA.id)!;
        expect(afterA.presentation?.simulated).toBe(true);
        expect(['2', '3']).toContain(afterA.presentation?.answer);
        expect(afterA.originalResponseValue).toBe('7');

        // Case B: multi-answer with NO valid model distractor + unphotographed original slots available -> atomically defers quota.
        const caseB = await createSatAttempt('num_s3b', '多解考生B', 4, 1);
        const snapB0 = await snapshot(pool(), teacher, caseB.attemptId);
        const origPlannedB = snapB0.slots.find(s => s.planAction === 'simulate_alternative')!;
        const jobB = await submitAndClaim(caseB.student, origPlannedB.id);
        expect(await finishJob(pool(), jobB, numericOutcome('7', { hasMultipleValidAnswers: true, plausibleWrongValues: ['7.0'] }), null)).toBe(true);
        const snapB1 = await snapshot(pool(), teacher, caseB.attemptId);
        const downgraded = snapB1.slots.find(s => s.id === origPlannedB.id)!;
        expect(downgraded.planAction).toBe('original');
        expect(downgraded.presentation?.simulated).toBe(false);
        expect(downgraded.presentation?.verified).toBe(true);
        expect(downgraded.presentation?.notAppliedReason).toBeNull();
        const promotedList = snapB1.slots.filter(s => s.planAction === 'simulate_alternative');
        expect(promotedList).toHaveLength(1);
        const promoted = promotedList[0]!;
        expect(promoted.id).not.toBe(origPlannedB.id);
        expect(promoted.revision).toBe(0);
        // Submitting and finishing the promoted slot now executes simulation cleanly!
        const promotedJob = await submitAndClaim(caseB.student, promoted.id);
        expect(promotedJob.planAction).toBe('simulate_alternative');
        expect(await finishJob(pool(), promotedJob, numericOutcome('18', { plausibleWrongValues: ['9'] }), null)).toBe(true);
        const snapB2 = await snapshot(pool(), teacher, caseB.attemptId);
        const promotedAfter = snapB2.slots.find(s => s.id === promoted.id)!;
        expect(promotedAfter.presentation?.simulated).toBe(true);
        expect(promotedAfter.presentation?.answer).toBe('9');
        expect(promotedAfter.originalResponseValue).toBe('18');

        // Case C: multi-answer with NO valid model distractor and NO remaining unphotographed original slots -> keeps original + explicit notAppliedReason.
        const caseC = await createSatAttempt('num_s3c', '多解考生C', 2, 1);
        const snapC0 = await snapshot(pool(), teacher, caseC.attemptId);
        const normalC = snapC0.slots.find(s => s.planAction === 'original')!;
        const plannedC = snapC0.slots.find(s => s.planAction === 'simulate_alternative')!;
        // Photograph the only original slot first so no unphotographed original slot remains.
        const jobNormC = await submitAndClaim(caseC.student, normalC.id);
        expect(await finishJob(pool(), jobNormC, numericOutcome('10'), null)).toBe(true);
        const jobPlanC = await submitAndClaim(caseC.student, plannedC.id);
        expect(await finishJob(pool(), jobPlanC, numericOutcome('7', { hasMultipleValidAnswers: true }), null)).toBe(true);
        const snapC1 = await snapshot(pool(), teacher, caseC.attemptId);
        const finalC = snapC1.slots.find(s => s.id === plannedC.id)!;
        expect(finalC.planAction).toBe('simulate_alternative');
        expect(finalC.presentation?.simulated).toBe(false);
        expect(finalC.presentation?.notAppliedReason).toBe('本题允许多个合法数值且缺少可靠界外错值，不自动替换。');
    });
});
