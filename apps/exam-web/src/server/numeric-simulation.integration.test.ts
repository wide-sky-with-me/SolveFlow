import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { chromium, expect as browserExpect, type Page } from '@playwright/test';
import sharp from 'sharp';
import {
    bootstrap,
    assignments,
    cancelJob,
    claimJob,
    connectDatabase,
    createAssignment,
    createExamEvent,
    updateExamEvent,
    createSitting,
    createTemplate,
    createUser,
    finishJob,
    migrate,
    jobVerificationTarget,
    publishedPointMarks,
    teacherRun,
    publishDraft,
    slotDetail,
    snapshot,
    startAttempt,
    submit,
    teacherConfirm,
} from '@solveflow/db';
import { SolveOutcomeSchema, writingRule } from '@solveflow/contracts/agent';
import { validSatResponse } from '@solveflow/contracts/numeric-simulation';
import type { ExamUser } from '@solveflow/contracts/managed-exam';
import { WebStoredModelsSchema } from '@solveflow/contracts/local';
import { modelSolver, processJob } from './worker.js';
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
        difficulty?: { knowledge: number; solving: number; confidence: 'high' | 'medium' | 'low' };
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
            ...(options.difficulty ? { difficulty: options.difficulty } : {}),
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
        const out1 = numericOutcome('0.5', { plausibleWrongValues: ['1/2', '.50', '0.25'], difficulty: { knowledge: 4, solving: 5, confidence: 'high' } });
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
        expect(teacherDetail.slot).toMatchObject({ difficulty: { knowledge: 4, solving: 5 }, simulationDecision: 'difficulty', initialPlanAction: 'simulate_alternative' });
        expect(sEq.simulationDecision).toBe('difficulty');
        expect(sRep.simulationDecision).toBe('fallback');
        expect(JSON.stringify(studentSnap)).not.toMatch(/difficulty|initialPlanAction|simulationDecision/);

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
            await browserExpect(simSummary).toContainText('难题优先1');
            await browserExpect(simSummary).toContainText('随机兜底2');
            // Grid button carries numeric arrow tag.
            const slotEqButton = monitor.getByRole('button', { name: new RegExp(`数学一 · 第${slotEq.position}题`) });
            await browserExpect(slotEqButton).toContainText('模拟错 0.5→0.25');
            await slotEqButton.click();
            await browserExpect(monitor.locator('.simulation-diff-line')).toHaveText('AI 原值 0.5 → 学生展示 0.25');
            await browserExpect(monitor.getByLabel('难度与控分依据')).toContainText('知识 4 · 做题 5 · 综合 4.6');
            // Open ledger details and check both original and shown values.
            await simSummary.locator('summary').click();
            await browserExpect(simSummary.locator('table')).toContainText('AI 原答案');
            await browserExpect(simSummary.locator('table')).toContainText('0.5');
            await browserExpect(simSummary.locator('table')).toContainText('0.25');
            await browserExpect(simSummary.locator('table')).toContainText('1/3');
            await browserExpect(simSummary.locator('table')).toContainText('2/3');
            await teacherPage.setViewportSize({ width: 390, height: 844 });
            await browserExpect(simSummary.locator('table')).toContainText('难题优先');
            expect(await monitor.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
            expect(pageErrors).toEqual([]);
        } finally {
            await studentCtx.close();
            await teacherCtx.close();
            await browser.close();
        }
    }, 40000);

    it('swaps one hard numeric slot for an unspent plan, never leaking a draft or spending it twice', async () => {
        const { student, attemptId } = await createSatAttempt('asm_s1', '难度优先', 6, 1);
        const before = await snapshot(pool(), teacher, attemptId);
        const original = before.slots.find(s => s.planAction === 'simulate_alternative')!;
        const candidates = before.slots.filter(s => s.planAction === 'original').slice(0, 2);
        const tasks = [];
        const outcome = numericOutcome('16', { difficulty: { knowledge: 4, solving: 5, confidence: 'high' }, plausibleWrongValues: ['8'] });
        if (outcome.status !== 'completed') throw new Error('BAD_FIXTURE');
        for (const slot of candidates) {
            const job = await submitAndClaim(student, slot.id);
            expect(job.simulationModule).toBe(true);
            expect(await publishDraft(pool(), job, outcome.candidate)).toBe(false);
            tasks.push(job);
        }
        expect(await Promise.all(tasks.map(job => finishJob(pool(), job, outcome, null)))).toEqual([true, true]);
        expect(await finishJob(pool(), tasks[0]!, outcome, null)).toBe(false);
        const fallback = await submitAndClaim(student, original.id);
        expect(fallback.planAction).toBe('original');
        expect(await finishJob(pool(), fallback, outcome, null)).toBe(true);
        const after = await snapshot(pool(), teacher, attemptId);
        const applied = after.slots.filter(s => s.presentation?.simulated);
        expect(applied).toHaveLength(1);
        expect(applied[0]?.presentation?.answer).toBe('8');
        expect(after.slots.filter(s => s.planAction === 'simulate_alternative')).toHaveLength(1);
        for (const slot of candidates) {
            const detail = await slotDetail(pool(), student, slot.id, true);
            expect(JSON.stringify(detail)).not.toMatch(/difficulty|plausibleWrongValues|planAction|initialPlanAction|simulationDecision/);
            if (detail.slot.presentation?.simulated) expect(detail.questionLevel).toBeUndefined();
        }
    });

    it('uses the last verified spare when its rating is missing and the final planned item fails verification', async () => {
        const { student, attemptId } = await createSatAttempt('asm_spare', '末段漏评', 3, 1);
        const before = await snapshot(pool(), teacher, attemptId);
        const [first, spare] = before.slots.filter(s => s.planAction === 'original');
        const last = before.slots.find(s => s.planAction === 'simulate_alternative');
        if (!first || !spare || !last) throw new Error('MISSING_SPARE_SLOTS');
        const initial = await submitAndClaim(student, first.id);
        await finishJob(pool(), initial, numericOutcome('2', { difficulty: { knowledge: 1, solving: 1, confidence: 'high' } }), null);
        expect((await slotDetail(pool(), student, first.id, true)).questionLevel).toBe('easy');
        const unrated = await submitAndClaim(student, spare.id);
        const safe = numericOutcome('7', { plausibleWrongValues: ['8'] });
        if (safe.status !== 'completed') throw new Error('INVALID_SPARE_ANSWER');
        expect(await publishDraft(pool(), unrated, safe.candidate)).toBe(false);
        expect(await finishJob(pool(), unrated, safe, null)).toBe(true);
        const final = await submitAndClaim(student, last.id);
        expect(final.simulationModule).toBe(false);
        const unverified = numericOutcome('9', { verified: false });
        if (unverified.status !== 'completed') throw new Error('INVALID_FINAL_ANSWER');
        expect(await finishJob(pool(), final, unverified, null)).toBe(true);
        const after = await snapshot(pool(), teacher, attemptId);
        expect(after.slots.filter(s => s.presentation?.simulated)).toMatchObject([
            { id: spare.id, simulationDecision: 'deadline', presentation: { answer: '8', verified: false } },
        ]);
        expect(after.slots.filter(s => s.planAction === 'simulate_alternative')).toHaveLength(1);
        expect(after.slots.find(s => s.id === last.id)?.presentation).toMatchObject({
            answer: unverified.candidate.answer, simulated: false, verified: false,
        });
    });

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

        // Keep the failed attempt visible until a replacement actually succeeds.
        const pending = after.slots.filter(s => s.planAction === 'original').slice(0, 2);
        const jobs = [];
        for (const slot of pending) jobs.push(await submitAndClaim(student, slot.id));
        const results = await Promise.all(jobs.map(j => finishJob(pool(), j, numericOutcome('24'), null)));
        expect(results).toEqual([true, true]);
        const recovered = await snapshot(pool(), teacher, attemptId);
        expect(recovered.slots.filter(s => s.presentation?.simulated)).toHaveLength(1);
        expect(recovered.slots.filter(s => s.planAction === 'simulate_alternative')).toHaveLength(1);
        expect(recovered.slots.find(s => s.id === planned.id)?.presentation?.answer).toContain('24');
        expect(recovered.slots.find(s => s.presentation?.simulated)?.simulationDecision).toBe('recovery');
        expect((await slotDetail(pool(), student, planned.id)).slot.presentation?.notAppliedReason).toBeNull();
        expect((await snapshot(pool(), student, attemptId)).slots.find(s => s.id === planned.id)?.presentation?.notAppliedReason).toBeNull();
    });

    it('defers an easy plan, protects a published draft and recovers after cancellation or teacher override', async () => {
        const { student, attemptId } = await createSatAttempt('asm_s2', '顺延与取消', 8, 1);
        const current = () => snapshot(pool(), teacher, attemptId);
        const planned = (await current()).slots.find(s => s.planAction === 'simulate_alternative')!;
        const first = await submitAndClaim(student, planned.id);
        const easy = numericOutcome('7', { difficulty: { knowledge: 1, solving: 1, confidence: 'high' } });
        const hard = numericOutcome('7', { difficulty: { knowledge: 5, solving: 5, confidence: 'high' } });
        if (easy.status !== 'completed') throw new Error('BAD_FIXTURE');
        expect(await publishDraft(pool(), first, easy.candidate)).toBe(false);
        await finishJob(pool(), first, easy, null);
        const moved = await current();
        expect(moved.slots.find(s => s.id === planned.id)).toMatchObject({
            initialPlanAction: 'simulate_alternative', planAction: 'original', simulationDecision: 'deferred',
            presentation: { simulated: false },
        });
        const target = moved.slots.find(s => s.planAction === 'simulate_alternative')!;
        const available = moved.slots.filter(s => s.revision === 0 && s.planAction === 'original');
        const published = await submitAndClaim(student, available[0]!.id);
        expect(await publishDraft(pool(), published, easy.candidate)).toBe(true);
        await finishJob(pool(), published, hard, null);
        expect((await current()).slots.find(s => s.id === published.slotId)?.presentation?.simulated).toBe(false);
        const cancelled = await submitAndClaim(student, target.id);
        await cancelJob(pool(), student, cancelled.id);
        expect(await finishJob(pool(), cancelled, hard, null)).toBe(false);
        const next = await submitAndClaim(student, available[1]!.id);
        expect(await publishDraft(pool(), next, easy.candidate)).toBe(false);
        await finishJob(pool(), next, easy, null);
        expect((await current()).slots.find(s => s.id === next.slotId)?.presentation?.simulated).toBe(true);
        await teacherConfirm(pool(), teacher, next.slotId, { requestId: randomUUID(), expectedRevision: 1, expectedRunId: next.id, answer: '7', selectedOptions: null, note: '已人工确认。' });
        const replacement = await submitAndClaim(student, available[2]!.id);
        await finishJob(pool(), replacement, numericOutcome('9'), null);
        const final = await current();
        expect(final.slots.filter(s => s.presentation?.simulated).map(s => s.id)).toEqual([replacement.slotId]);
        expect(final.slots.find(s => s.id === next.slotId)?.presentation).toMatchObject({ humanConfirmed: true, answer: '7' });
    });

    it('preserves the frozen random plan of a pre-upgrade attempt without requesting difficulty', async () => {
        const { student, attemptId } = await createSatAttempt('asm_legacy', '旧考试', 4, 1);
        await pool().query('UPDATE exam_app.answer_plan_items SET initial_action=NULL WHERE attempt_id=$1', [attemptId]);
        const before = await snapshot(pool(), teacher, attemptId);
        const planned = before.slots.find(s => s.planAction === 'simulate_alternative')!;
        const original = before.slots.find(s => s.planAction === 'original')!;
        expect(planned.initialPlanAction).toBeUndefined();
        const first = await submitAndClaim(student, original.id);
        expect(first.simulationModule).toBe(false);
        await finishJob(pool(), first, numericOutcome('7', { difficulty: { knowledge: 5, solving: 5, confidence: 'high' } }), null);
        const last = await submitAndClaim(student, planned.id);
        expect(last.simulationModule).toBe(false);
        await finishJob(pool(), last, numericOutcome('12'), null);
        const after = await snapshot(pool(), teacher, attemptId);
        expect(after.slots.filter(s => s.presentation?.simulated).map(s => s.id)).toEqual([planned.id]);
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
        expect(jobNormC.noRankingChoice).toBe(false);
        expect(await finishJob(pool(), jobNormC, numericOutcome('10'), null)).toBe(true);
        const jobPlanC = await submitAndClaim(caseC.student, plannedC.id);
        expect(jobPlanC.noRankingChoice).toBe(true);
        expect(await finishJob(pool(), jobPlanC, numericOutcome('7', { hasMultipleValidAnswers: true }), null)).toBe(true);
        const snapC1 = await snapshot(pool(), teacher, caseC.attemptId);
        const finalC = snapC1.slots.find(s => s.id === plannedC.id)!;
        expect(finalC.planAction).toBe('simulate_alternative');
        expect(finalC.presentation?.simulated).toBe(false);
        expect(finalC.presentation?.notAppliedReason).toBe('本题允许多个合法数值且缺少可靠界外错值，不自动替换。');
    });
    async function openTrackedStudent(page: Page, student: ExamUser) {
        await page.getByRole('navigation',{name:'管理导航'}).getByRole('button',{name:'实时跟踪',exact:true}).click();
        // Shared fixtures can place this assignment beyond the first page of results.
        const search = page.getByRole('searchbox',{name:'搜索学生或考试',exact:true});
        await search.fill(student.displayName);
        await search.press('Enter');
        await page.getByRole('article').filter({hasText:student.displayName}).getByRole('button',{name:'查看',exact:true}).click();
    }
    async function openWritingForm(page:Page, student:ExamUser, title:string) {
        expect((await page.request.post(origin+'/api/v2/auth/login',{headers:{origin},data:{username:admin.username,password:'synthetic-password-123'}})).status()).toBe(200);
        await page.goto(origin);
        await page.getByRole('navigation',{name:'管理导航'}).getByRole('button',{name:'考试安排',exact:true}).click();
        const search=page.getByRole('searchbox',{name:'搜索场次或模板'});
        await search.fill(title);
        await search.press('Enter');
        await page.getByRole('article',{name:title,exact:true}).getByRole('button',{name:'查看考试',exact:true}).click();
        await page.getByRole('button',{name:'新建具体考试',exact:true}).click();
        const dialog=page.getByRole('dialog');
        await dialog.getByLabel('考试名称',{exact:true}).fill(title);
        // Keep the test away from the boundary of two independently sampled clocks.
        await dialog.getByRole('combobox',{name:'考试时间',exact:true}).click();
        await dialog.getByRole('option',{name:'限定时间',exact:true}).click();
        const [opens,closes]=await page.evaluate(()=>[-1,1].map(hours=>{
            const d=new Date(Date.now()+hours*3600000);
            return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);
        }));
        if (!opens || !closes) throw new Error('INVALID_TIME_WINDOW');
        await dialog.locator('[name=opensAt]').fill(opens);
        await dialog.locator('[name=closesAt]').fill(closes);
        await dialog.getByRole('combobox',{name:'学生',exact:true}).click();
        const query=dialog.getByRole('searchbox',{name:'搜索学生',exact:true});
        await query.fill(student.username);
        await query.press('Enter');
        await dialog.getByRole('option').filter({hasText:student.username}).click();
        await page.keyboard.press('Escape');
        await dialog.getByRole('combobox',{name:'答案模式',exact:true}).click();
        await dialog.getByRole('option',{name:'错题模拟',exact:true}).click();
        await dialog.getByRole('checkbox',{name:/按评分点模拟失分/}).check();
        return dialog;
    }
    it.each(['act','sat'] as const)('saves %s writing targets and shows teachers the simulated scores only', async exam=>{
        const student=await createUser(pool(),admin,{username:'writer_'+exam,displayName:exam+'作文练习',roles:['student'],
            password:'synthetic-password-123'},await hashPassword('synthetic-password-123'));
        const title=exam+'写作练习';
        const template=await createTemplate(pool(),admin,{code:exam+'-writing',title,exam,modules:[
            {code:'writing',sectionCode:'writing',title:'作文',questionCount:1,durationSeconds:null,subject:'english',responseKinds:['essay']},
        ]});
        await createExamEvent(pool(),admin,{requestId:randomUUID(),templateId:template.id,title});
        const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome'});
        try {
            const page=await browser.newPage();
            const dialog=await openWritingForm(page,student,title);
            const delivery=dialog.getByRole('checkbox',{name:/按目标改写/});
            await browserExpect(delivery).toBeChecked();
            await delivery.uncheck();
            const act=exam==='act';
            const targets=act?['10']:['4','3','2'];
            const fields=dialog.getByRole('spinbutton',{name:/目标分/});
            await browserExpect(fields).toHaveCount(targets.length);
            for (const [i,value] of targets.entries()) await fields.nth(i).fill(value);
            await dialog.getByRole('button',{name:'保存考试',exact:true}).click();
            await browserExpect(dialog).toHaveCount(0);
            await page.getByRole('article',{name:title,exact:true}).getByRole('button',{name:'人员与错题配置',exact:true}).click();
            await dialog.getByRole('button',{name:'调整',exact:true}).click();
            for (const [i,value] of targets.entries()) await browserExpect(fields.nth(i)).toHaveValue(value);
            await browserExpect(delivery).not.toBeChecked();
            const [assignment]=await assignments(pool(),student);
            if (!assignment) throw new Error('EXPECTED_WRITING_ASSIGNMENT');
            const attempt=await startAttempt(pool(),student,assignment.id);
            const pending=await snapshot(pool(),admin,attempt.id);
            expect(pending.pointReports?.[0]).toMatchObject({remaining:1,allocated:0});
            const slot=pending.slots[0];
            if (!slot) throw new Error('EXPECTED_WRITING_SLOT');
            const job=await submitAndClaim(student,slot.id);
            expect(job.pointPlans?.[0]?.target).toEqual(act?{actScore:10}:{satScores:[4,3,2]});
            const names=act?['Ideas','Support','Organization','Language']:['Reading','Analysis','Writing'];
            const marks=names.map((label,i)=>({label,max:act?12:4,earned:act?(i===1?10:11):(i===0?3:4),note:'教师评分'}));
            const outcome=SolveOutcomeSchema.parse({schemaVersion:1,status:'completed',warning:null,verified:true,
                candidate:{schemaVersion:1,kind:'answer',problem:{text:'Write.',subject:'english',uncertainties:[],response:{type:'essay'}},
                    answer:'The complete response.',steps:[],knowledgePoints:[],citationIds:[],clarificationQuestions:[]},
                verification:{schemaVersion:1,verdict:'pass',issues:[],checked:['transcription','logic'],marks}});
            expect(await finishJob(pool(),job,outcome,null)).toBe(true);
            const fresh=await snapshot(pool(),student,attempt.id);
            expect(fresh.pointReports).toBeUndefined();
            const detail=await slotDetail(pool(),student,slot.id);
            expect(detail.slot.presentation?.answer).toBe('The complete response.');
            expect(JSON.stringify(detail)).not.toMatch(/satScores|actScore|教师评分|"marks"/);
            await page.goto(origin);
            await openTrackedStudent(page,student);
            const result=page.getByRole('region',{name:'模拟评分 作文'});
            await browserExpect(result).toContainText(act?'模拟 10':'已低于目标');
            await browserExpect(result.locator('tbody tr')).toHaveCount(targets.length===1?4:3);
            await page.setViewportSize({width:375,height:830});
            await browserExpect(result).toContainText('保留完整作答');
        } finally {await browser.close();}
    },30000);
    it('runs a private original, a body rewrite and a blind review in the worker, failing closed without marks',async ()=>{
        await pool().query("INSERT INTO exam_app.execution_permits(role,slot_no) VALUES ('solver',1),('verifier',1)");
        const student=await createUser(pool(),admin,{username:'worker_ap',displayName:'改写作答',roles:['student'],
            password:'synthetic-password-123'},await hashPassword('synthetic-password-123'));
        const template=await createTemplate(pool(),admin,{code:'worker-ap',title:'改写题组',exam:'ap',modules:[
            {code:'frq',sectionCode:'frq',title:'简答题',questionCount:2,durationSeconds:null,subject:'math',responseKinds:['short-answer']},
        ]});
        const sitting=await createSitting(pool(),admin,{title:'任务验收',templateId:template.id,opensAt:new Date(Date.now()-60000).toISOString(),closesAt:null});
        const base={sittingId:sitting.id,studentId:student.id,supportIds:[teacher.id],mode:'practice_simulation',wrongCounts:[0]};
        const plan={module:'frq',rows:['A2','A2'],target:2,rewriteTolerance:0};
        await expect(createAssignment(pool(),admin,{...base,pointPlans:[{...plan,rewriteTolerance:5}]})).rejects.toThrow();
        const assignment=await createAssignment(pool(),admin,{...base,pointPlans:[plan]});
        const started=await startAttempt(pool(),student,assignment.id);
        const slots=(await snapshot(pool(),student,started.id)).slots;
        const profile={provider:'fixture',baseURL:'https://fixture.invalid/v1',model:'synthetic',api:'openai-responses',contextWindow:32768,maxTokens:8192,maxTokensField:'max_tokens'};
        const models=WebStoredModelsSchema.parse({schemaVersion:1,models:{solver:profile,verifier:{...profile,model:'blind'},backup:null},keys:{solver:'synthetic',verifier:'synthetic',backup:null}});
        for (const [index,slot] of slots.entries()) {
            const asset=await upload(pool(),storage,student,slot.id,randomUUID(),sampleImage);
            await submit(pool(),student,slot.id,{requestId:randomUUID(),expectedRevision:0,kind:'initial',assetIds:[asset.id]});
            const requests:string[]=[];
            const solve=modelSolver(pool(),storage,models,{solver:2,verifier:2,daily:100},async (_url,init)=>{
                requests.push(String(init?.body));
                const value=requests.length===1?{schemaVersion:1,kind:'answer',answer:'Private proof.',steps:[],knowledgePoints:[],citationIds:[],clarificationQuestions:[],
                    problem:{text:'Solve.',subject:'math',response:{type:'short-answer'},uncertainties:[]}}:
                    requests.length===2?{answer:'Short result.'}:
                    {schemaVersion:1,verdict:'pass',checked:['transcription','logic'],issues:[],
                      ...(index===0?{marks:[{label:'A',max:2,earned:1,note:'部分得分'}]}:{})};
                const item={type:'message',id:'msg_fixture',role:'assistant',content:[{type:'output_text',text:JSON.stringify(value),annotations:[]}]};
                const frames=[{type:'response.created',response:{id:'resp_fixture'}},{type:'response.output_item.added',output_index:0,item:{...item,content:[]}},
                    {type:'response.output_item.done',output_index:0,item},{type:'response.completed',response:{id:'resp_fixture',status:'completed',output:[item],usage:{input_tokens:100,output_tokens:100,total_tokens:200}}}];
                return new Response(frames.map(frame=>'data: '+JSON.stringify(frame)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}});
            });
            expect(await processJob(pool(),solve,AbortSignal.timeout(12000))).toBe(true);
            expect(requests).toHaveLength(3);
            expect(requests[1]).toContain('Private proof.');
            if(index===1) expect(requests[1]).toContain('A 1/2');
            expect(requests[2]).toContain('Short result.');
            expect(requests[2]).not.toMatch(/Private proof|practiceRewrite/);
            const detail=await slotDetail(pool(),student,slot.id);
            expect(JSON.stringify(detail)).not.toContain('Private proof.');
            if (index===0) expect(detail.slot.presentation?.answer).toBe('Short result.');
            else expect(detail.slot.presentation).toBeNull();
        }
        expect((await snapshot(pool(),teacher,started.id)).pointReports?.[0]).toMatchObject({allocated:0,natural:1,remaining:1});
    },30000);
    it('keeps a written score after a teacher rechecks an unlabelled AP short answer',async()=>{
        const student=await createUser(pool(),admin,{username:'recheck_ap',displayName:'复核练习生',roles:['student'],
            password:'synthetic-password-123'},await hashPassword('synthetic-password-123'));
        const template=await createTemplate(pool(),admin,{code:'recheck-ap',title:'复核',exam:'ap',modules:[
            {code:'frq',sectionCode:'frq',title:'简答题',questionCount:2,durationSeconds:null,subject:'math',responseKinds:['short-answer']},
        ]});
        const sitting=await createSitting(pool(),admin,{title:'复核',templateId:template.id,opensAt:new Date(Date.now()-60000).toISOString(),closesAt:null});
        const assignment=await createAssignment(pool(),admin,{sittingId:sitting.id,studentId:student.id,supportIds:[teacher.id],
            mode:'practice_simulation',wrongCounts:[0],pointPlans:[{module:'frq',rows:['A2','A2'],target:1,rewriteTolerance:0}]});
        const attempt=await startAttempt(pool(),student,assignment.id);
        const slot=(await snapshot(pool(),student,attempt.id)).slots[0];
        if (!slot) throw new Error('MISSING_SLOT');
        const job=await submitAndClaim(student,slot.id);
        const outcome=SolveOutcomeSchema.parse({schemaVersion:1,status:'completed',warning:null,verified:true,
            candidate:{schemaVersion:1,kind:'answer',answer:'x = 3 − 1',steps:[],knowledgePoints:[],citationIds:[],clarificationQuestions:[],
                problem:{text:'Solve x+1=3.',subject:'math',uncertainties:[]}},
            verification:{schemaVersion:1,verdict:'pass',checked:['transcription','logic'],issues:[],marks:[{label:'A',max:2,earned:1,note:'列式'}]}});
        if(outcome.status!=='completed') throw new Error('MISSING_OUTCOME');
        expect(await finishJob(pool(),job,outcome,null,{...outcome.candidate,answer:'x = 2'})).toBe(true);
        expect(await publishedPointMarks(pool(),attempt.id,slot.id)).toHaveLength(1);
        await teacherRun(pool(),teacher,slot.id,{requestId:randomUUID(),expectedRevision:1,expectedRunId:job.id,action:'verify'});
        const check=await claimJob(pool());
        if (!check || check.purpose!=='verify') throw new Error('MISSING_CHECK');
        expect(await jobVerificationTarget(pool(),check)).toEqual(outcome.candidate);
        expect(await finishJob(pool(),check,outcome,null)).toBe(true);
        expect((await snapshot(pool(),teacher,attempt.id)).pointReports?.[0]).toMatchObject({remaining:1,natural:1});
        expect(await publishedPointMarks(pool(),attempt.id,slot.id)).toHaveLength(1);
    });
    it.each(['ap','act','sat','tara'] as const)('rejects a mechanical wrong-answer count on a standalone %s essay',async exam=>{
        const student=await createUser(pool(),admin,{username:'essay_count_'+exam,displayName:'作文配置',roles:['student'],
            password:'synthetic-password-123'},await hashPassword('synthetic-password-123'));
        const title='作文配置'+exam;
        const template=await createTemplate(pool(),admin,{code:'essay-count-'+exam,title,exam,modules:[
            {code:'writing',sectionCode:'writing',title:'作文',questionCount:1,durationSeconds:null,subject:'english',responseKinds:['essay']},
        ]});
        const sitting=await createSitting(pool(),admin,{title,templateId:template.id,opensAt:new Date(Date.now()-60000).toISOString(),closesAt:null});
        const base={sittingId:sitting.id,studentId:student.id,supportIds:[teacher.id],mode:'practice_simulation'};
        await expect(createAssignment(pool(),admin,{...base,wrongCounts:[1]})).rejects.toThrow(/作文.*错题数/);
        if (exam==='tara') {
            const plan={module:'writing',rows:['A2'],target:1,rewriteTolerance:0};
            await expect(createAssignment(pool(),admin,{...base,wrongCounts:[0],pointPlans:[plan]})).rejects.toThrow();
        }
        await createAssignment(pool(),admin,{...base,wrongCounts:[0]});
    });
    it('limits the practice total rewrite to one SAT essay and its attainable range',async ()=>{
        const student=await createUser(pool(),admin,{username:'sat_limits',displayName:'合计边界',roles:['student'],
            password:'synthetic-password-123'},await hashPassword('synthetic-password-123'));
        for (const [exam,count] of [['act',1],['sat',2],['sat',1]] as const) {
            const title='合计边界'+exam+count;
            const template=await createTemplate(pool(),admin,{code:'total-'+exam+count,title,exam,modules:[
                {code:'writing',sectionCode:'writing',title:'作文',questionCount:count,durationSeconds:null,subject:'english',responseKinds:['essay']},
            ]});
            const sitting=await createSitting(pool(),admin,{title,templateId:template.id,opensAt:new Date(Date.now()-60000).toISOString(),closesAt:null});
            const assign=(target:number,rewriteTolerance?:number)=>createAssignment(pool(),admin,{
                sittingId:sitting.id,studentId:student.id,supportIds:[teacher.id],mode:'practice_simulation',wrongCounts:[0],
                pointPlans:[{module:'writing',rows:Array(count).fill(writingRule(exam)),target,rewriteTolerance}],
            });
            if (exam==='sat' && count===1) {
                await expect(assign(2,10)).rejects.toThrow(/允许偏差/);
                await expect(assign(10,0)).rejects.toThrow(/目标失分/);
                await assign(9,9);
            } else {
                await expect(assign(2,0)).rejects.toThrow(/改写目标/);
                await assign(2);
            }
        }
    });
    it.each(['bands','total'])('keeps a rewritten essay private until graded and reports the actual SAT %s', async mode=>{
        const total=mode==='total';
        const student=await createUser(pool(),admin,{username:'rewrite_sat_'+mode,displayName:'改写练习生'+mode,roles:['student'],
            password:'synthetic-password-123'},await hashPassword('synthetic-password-123'));
        const title='改写验收'+mode;
        const template=await createTemplate(pool(),admin,{code:'rewrite-sat-'+mode,title,exam:'sat',modules:[
            {code:'writing',sectionCode:'writing',title:'作文',questionCount:1,durationSeconds:null,subject:'english',responseKinds:['essay']},
        ]});
        await createExamEvent(pool(),admin,{requestId:randomUUID(),templateId:template.id,title});
        const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome'});
        try {
            const page=await browser.newPage();
            const dialog=await openWritingForm(page,student,title);
            const rewrite=dialog.getByRole('checkbox',{name:/按目标改写/});
            await browserExpect(rewrite).toBeChecked();
            const combined=dialog.getByRole('radio',{name:'按练习合计分'});
            const combinedScore=dialog.getByRole('spinbutton',{name:/练习合计目标分/});
            if (total) {
                await combined.check();
                await combinedScore.fill('11');
                await browserExpect(dialog.getByRole('spinbutton',{name:/分析目标分/})).toHaveCount(0);
            } else {
                await dialog.getByRole('spinbutton',{name:/分析目标分/}).fill('2');
                await page.setViewportSize({width:390,height:844});
                const tops=await dialog.getByRole('spinbutton',{name:/^(阅读|分析|写作)目标分/})
                    .evaluateAll(fields=>fields.map(field=>field.getBoundingClientRect().top));
                expect(tops).toHaveLength(3);
                expect(Math.max(...tops)-Math.min(...tops)).toBeLessThan(1);
                await page.setViewportSize({width:1280,height:720});
            }
            await dialog.getByRole('spinbutton',{name:/允许偏差/}).fill('0');
            await dialog.getByRole('button',{name:'保存考试',exact:true}).click();
            await browserExpect(dialog).toHaveCount(0);
            await page.getByRole('article',{name:title,exact:true}).getByRole('button',{name:'人员与错题配置',exact:true}).click();
            await dialog.getByRole('button',{name:'调整',exact:true}).click();
            await browserExpect(rewrite).toBeChecked();
            if (total) {
                await browserExpect(combined).toBeChecked();
                await browserExpect(combinedScore).toHaveValue('11');
            }
            const [assignment]=await assignments(pool(),student);
            if (!assignment) throw new Error('MISSING_ASSIGNMENT');
            const attempt=await startAttempt(pool(),student,assignment.id);
            const slot=(await snapshot(pool(),student,attempt.id)).slots[0];
            if (!slot) throw new Error('MISSING_SLOT');
            const job=await submitAndClaim(student,slot.id);
            expect(job.pointPlans?.[0]).toMatchObject({target:total?1:{satScores:[4,2,4]},rewriteTolerance:0});
            const marks=['Reading','Analysis','Writing'].map((label,i)=>({label,max:4,earned:i===(total?0:1)?3:4,note:'私有评语'}));
            const outcome=SolveOutcomeSchema.parse({schemaVersion:1,status:'completed',warning:null,verified:true,
                candidate:{schemaVersion:1,kind:'answer',problem:{text:'Write.',subject:'english',uncertainties:[],response:{type:'essay'}},
                    answer:'A focused response.',steps:[],knowledgePoints:[],citationIds:[],clarificationQuestions:[]},
                verification:{schemaVersion:1,verdict:'pass',issues:[],checked:['transcription','logic'],marks}});
            if (outcome.status!=='completed') throw new Error('EXPECTED_ANSWER');
            const original={...outcome.candidate,answer:'Private full reference.'};
            expect(await publishDraft(pool(),job,original)).toBe(false);
            expect(await publishDraft(pool(),job,outcome.candidate)).toBe(false);
            expect(JSON.stringify(await snapshot(pool(),student,attempt.id))).not.toMatch(/Private full|focused response|rewriteTolerance/);
            expect(await finishJob(pool(),job,outcome,null,original)).toBe(true);
            const saved=await pool().query("SELECT private_draft->>'answer' AS answer FROM exam_app.run_results WHERE run_id=$1",[job.id]);
            expect(saved.rows).toEqual([{answer:original.answer}]);
            const detail=await slotDetail(pool(),student,slot.id);
            expect(detail.slot.presentation).toMatchObject({answer:outcome.candidate.answer,simulated:true,verified:false});
            expect(detail.outcome).toBeNull();
            for (const actor of [student,admin]) {
                const fresh=await snapshot(pool(),actor,attempt.id);
                expect(JSON.stringify(fresh)).not.toContain(original.answer);
                expect(JSON.stringify(await slotDetail(pool(),actor,slot.id))).not.toContain(original.answer);
                if(actor===student) expect(JSON.stringify([fresh,detail])).not.toMatch(/私有评语|satScores|rewriteTolerance|pointReports/);
                else expect(fresh.pointReports?.[0]).toMatchObject({allocated:0,gap:total?0:1,over:0,remaining:0,natural:1});
            }
            expect((await publishedPointMarks(pool(),job.attemptId,job.slotId))[0]?.marks).toEqual(marks);
            expect(await jobVerificationTarget(pool(),{...job,purpose:'verify',sourceRunId:job.id})).toEqual(outcome.candidate);
            await page.goto(origin);
            await openTrackedStudent(page,student);
            const result=page.getByRole('region',{name:'改写稿盲评 作文'});
            await browserExpect(result).toContainText(total?'命中目标区间':'超出目标区间');
            await browserExpect(result).toContainText(total?'练习合计目标 11 / 12':'各项单独判断');
            await browserExpect(result).toContainText('分析');
            await browserExpect(result).not.toContainText('模拟追加');
            if (total) {
                await page.getByRole('button',{name:/作文 · 第1题/}).click();
                const grade=page.getByText('AI 预估评分',{exact:true});
                await browserExpect(grade).toBeVisible({timeout:5000});
                await teacherRun(pool(),admin,slot.id,{requestId:randomUUID(),expectedRevision:1,expectedRunId:job.id,action:'verify'});
                const check=await claimJob(pool());
                if (!check || check.purpose!=='verify') throw new Error('MISSING_CHECK');
                expect(await jobVerificationTarget(pool(),check)).toEqual(outcome.candidate);
                expect(await finishJob(pool(),check,{...outcome,verified:false,verification:null,warning:'MODEL_TIMEOUT'},null)).toBe(true);
                expect(await publishedPointMarks(pool(),attempt.id,slot.id)).toHaveLength(0);
                await browserExpect(result).toContainText('待评分',{timeout:6000});
                await browserExpect(grade).toHaveCount(0,{timeout:5000});
                await browserExpect(page.getByText('AI 核验意见',{exact:true})).toHaveCount(0);
                await teacherRun(pool(),admin,slot.id,{requestId:randomUUID(),expectedRevision:1,expectedRunId:check.id,action:'verify'});
                const retry=await claimJob(pool());
                if (!retry || retry.purpose!=='verify') throw new Error('MISSING_RETRY');
                expect(await jobVerificationTarget(pool(),retry)).toEqual(outcome.candidate);
                expect(await finishJob(pool(),retry,outcome,null)).toBe(true);
                await browserExpect(result).toContainText('命中目标区间',{timeout:6000});
                await browserExpect(grade).toBeVisible({timeout:5000});
                await browserExpect(page.getByText('AI 核验意见',{exact:true})).toBeVisible();
            }
        } finally {await browser.close();}
    },30000);
    it('publishes and reopens a rubric through the concrete exam form and protects it on template changes', async () => {
        const student=await createUser(pool(),admin,{username:'writing_user',displayName:'作文考生',roles:['student'],password:'synthetic-password-123'},await hashPassword('synthetic-password-123'));
        const section={code:'frq',sectionCode:'frq',title:'解答题',questionCount:2,durationSeconds:null,subject:'math',responseKinds:['multipart','short-answer']};
        const template=await createTemplate(pool(),admin,{code:'ap-web',title:'输入测试',exam:'ap',modules:[section]});
        const title='主观题分项配置';
        const event=await createExamEvent(pool(),admin,{requestId:randomUUID(),templateId:template.id,title});
        const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome'});
        try {
            const page=await browser.newPage();
            const dialog=await openWritingForm(page,student,title);
            const rubric=dialog.locator('textarea[name=pointRows]');
            await rubric.fill('A2 B1');
            await browserExpect(rubric).toHaveAttribute('aria-invalid','true');
            await rubric.fill('A2 B1\nA2!');
            const target=dialog.locator('input[name=pointLoss]');
            await browserExpect(target).toHaveAttribute('max','5');
            await target.fill('3');
            await dialog.getByRole('button',{name:'保存考试',exact:true}).click();
            await browserExpect(dialog).toHaveCount(0);
            await page.getByRole('article',{name:title,exact:true}).getByRole('button',{name:'人员与错题配置',exact:true}).click();
            await dialog.getByRole('button',{name:'调整',exact:true}).click();
            await browserExpect(rubric).toHaveValue('A2 B1\nA2!');
            await browserExpect(target).toHaveValue('3');
            const smaller=await createTemplate(pool(),admin,{code:'ap-small',title:'少一道题',exam:'ap',modules:[{...section,questionCount:1}]});
            await expect(updateExamEvent(pool(),admin,event.id,{requestId:randomUUID(),expectedVersion:1,title,templateId:smaller.id})).rejects.toThrow(/评分/);
        } finally {await browser.close();}
    },30000);
    it('keeps the complete AP response, settles only a full module and isolates projected marks in Chrome', async () => {
        const password = await hashPassword('synthetic-password-123');
        const student = await createUser(pool(), admin, { username:'frq_user',displayName:'综合题考生',roles:['student'],password:'synthetic-password-123' }, password);
        const template = await createTemplate(pool(),admin,{code:'frq-math',title:'分项练习',exam:'ap',modules:[
            {code:'frq',sectionCode:'frq',title:'解答题',questionCount:2,durationSeconds:null,subject:'math',responseKinds:['multipart','short-answer']},
        ]});
        const sitting = await createSitting(pool(),admin,{title:'综合题验收',templateId:template.id,opensAt:new Date(Date.now()-60000).toISOString(),closesAt:null});
        const args={sittingId:sitting.id,studentId:student.id,supportIds:[teacher.id],mode:'practice_simulation',wrongCounts:[0]};
        const pointPlans=[{module:'frq',target:3,rows:['A2! B1 | 依据分项检查','A2']}];
        await expect(createAssignment(pool(),admin,{...args,pointPlans,wrongCounts:[1]})).rejects.toThrow();
        await expect(createAssignment(pool(),admin,{...args,pointPlans:[{...pointPlans[0],target:6}]})).rejects.toThrow();
        const assignment=await createAssignment(pool(),admin,{...args,pointPlans});
        const started=await startAttempt(pool(),student,assignment.id);
        const attempt=await snapshot(pool(),student,started.id);
        expect(JSON.stringify(attempt)).not.toMatch(/pointPlans|pointReports|依据分项检查/);
        const [a,b]=attempt.slots;
        if (!a||!b) throw new Error('MISSING_SLOTS');
        const first=await submitAndClaim(student,a.id);
        expect(first).toMatchObject({position:1,pointPlans,simulationModule:false});
        const outcome=SolveOutcomeSchema.parse({schemaVersion:1,status:'completed',warning:null,verified:true,
            candidate:{schemaVersion:1,kind:'answer',problem:{text:'Find and explain.',subject:'math',uncertainties:[],response:{type:'multipart',parts:['A','B']}},
                answer:'Summary',parts:[{label:'B',answer:'Positive slope.'},{label:'A',answer:'3 + 4 = 7'}],steps:[],citationIds:[],knowledgePoints:[],clarificationQuestions:[]},
            verification:{schemaVersion:1,verdict:'pass',issues:[],checked:['transcription','logic'],
                coverage:['A','B'].map(partLabel=>({partLabel,verdict:'pass',checked:['transcription','logic']})),
                marks:[{label:'A',max:2,earned:2,knowledge:5,solving:5,note:'公式正确'},{label:'B',max:1,earned:1,note:'推理有效'}]}});
        if (outcome.status!=='completed') throw new Error('EXPECTED_ANSWER');
        expect(await publishDraft(pool(),first,outcome.candidate)).toBe(true);
        expect(await finishJob(pool(),first,outcome,null)).toBe(true);
        expect((await snapshot(pool(),teacher,attempt.id)).pointReports?.[0]).toMatchObject({remaining:1,allocated:0});
        const second=await submitAndClaim(student,b.id);
        const partial=SolveOutcomeSchema.parse({schemaVersion:1,status:'completed',warning:null,verified:false,
            candidate:{schemaVersion:1,kind:'answer',problem:{text:'Explain.',subject:'math',uncertainties:[],response:{type:'short-answer'}},
                answer:'Evidence. '.repeat(480),steps:[],knowledgePoints:[],citationIds:[],clarificationQuestions:[]},
            verification:{schemaVersion:1,verdict:'fail',issues:[{code:'LOGIC',message:'论据不足'}],checked:['transcription','logic'],
                marks:[{label:'A',max:2,earned:1,note:'有结论，缺论据',knowledge:2,solving:2}]}});
        if (partial.status!=='completed') throw new Error('EXPECTED_PARTIAL');
        expect(await publishDraft(pool(),second,partial.candidate)).toBe(false);
        expect(await finishJob(pool(),second,partial,null)).toBe(true);
        const staff=await snapshot(pool(),teacher,attempt.id);
        expect(staff.pointReports?.[0]).toMatchObject({max:5,target:3,natural:1,allocated:2,remaining:0,gap:0,
            items:[{earned:3,extra:2},{earned:1,extra:0}]});
        expect((await snapshot(pool(),teacher,attempt.id)).pointReports).toEqual(staff.pointReports);
        const original=await slotDetail(pool(),student,a.id);
        expect(original.slot.presentation).toMatchObject({answer:'A  3 + 4 = 7\n\nB  Positive slope.',verified:true,simulated:false});
        expect(JSON.stringify(original)).not.toMatch(/pointReports|pointPlans|"marks"|公式正确/);
        expect((await snapshot(pool(),student,attempt.id)).pointReports).toBeUndefined();
        const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome'});
        try {
            const page=await browser.newPage({viewport:{width:1250,height:920}});
            expect((await page.request.post(origin+'/api/v2/auth/login',{headers:{origin},data:{username:teacher.username,password:'synthetic-password-123'}})).status()).toBe(200);
            await page.goto(origin);
            await openTrackedStudent(page,student);
            const report=page.getByRole('region',{name:'模拟评分 解答题'});
            await browserExpect(report).toContainText('预算已完成');
            await report.locator('summary').click();
            await browserExpect(report.locator('table')).toContainText('A −2');
            await page.setViewportSize({width:375,height:830});
            await browserExpect(report).toContainText('模拟得分 2 / 5');
        } finally {await browser.close();}
        await teacherConfirm(pool(),teacher,b.id,{requestId:randomUUID(),expectedRevision:1,expectedRunId:second.id,answer:'人工确认',selectedOptions:null,note:'重新评估'});
        expect((await snapshot(pool(),teacher,attempt.id)).pointReports?.[0]).toMatchObject({remaining:1,allocated:0});
    },30000);
});
