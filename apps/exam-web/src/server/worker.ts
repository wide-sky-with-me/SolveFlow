// Decision: .agents/notes/implemented/architecture/2026-11-03-exam-review-hardening.md
// Decision: .agents/notes/implemented/architecture/2026-11-02-managed-exam-foundation.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-durable-exam-reviews.md
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { z } from 'zod';
import { solveOnDevice, type LocalFetch, type PhaseTimer } from '@solveflow/agent/mobile';
import { SolverInputSchema, type PublicAgentEvent, type SolveOutcome } from '@solveflow/contracts/agent';
import { WebStoredModelsSchema } from '@solveflow/contracts/local';
import { admitCall, claimJob, finishJob, heartbeatJob, jobImages, jobVerificationTarget, publishDraft, recoverJobs, setJobPhase, settleCall, type ExamJob } from '@solveflow/db';
import type { ExamStorage } from './storage.js';
import { prepareActViews, solverImage } from './images.js';
export type ExamSolver = (job: ExamJob, signal: AbortSignal, onEvent: (event: PublicAgentEvent) => void) => Promise<SolveOutcome>;
type SolverTask = Pick<ExamJob, 'purpose' | 'planAction' | 'module'> &
    Partial<Pick<ExamJob, 'exam' | 'simulationModule' | 'simulationVersion' | 'priorDifficulty' | 'noRankingChoice'>>;

function needsAssessment(job: SolverTask) {
    if (job.purpose !== 'solve' || !job.simulationModule) return false;
    if (job.simulationVersion === 1) return true;
    return !job.priorDifficulty && !job.noRankingChoice &&
        job.module.responseKinds.some(k => k === 'single-choice' || k === 'numeric');
}

function solvingRubric({ exam, module: m }: SolverTask) {
    if (exam === 'tmua') return '代入/常规变形/多步推理/隐含条件/构造证明';
    if (exam === 'tara') return '明示/单步/多条件/隐含假设/反例排除强干扰';
    if (exam === 'esat') return '识记/套公式/组合运算/模型迁移/多约束综合';
    if (exam === 'ap') return '识记/概念应用/多步运算/跨概念推断/综合建模';
    if (exam === 'act' && m.sectionCode === 'science') return '读图/比较/跨图计算/控制变量/假设冲突';
    if (exam === 'act' && m.sectionCode === 'english') return '拼写/单条语法/句法辨析/语境修辞/全篇意图';
    if (m.subject === 'english') return '常用词/局部规则/跨句证据定位/抽象词义或复杂句法/多证据强干扰';
    return '直读/一步计算/多步变形/隐含约束建模/非常规综合';
}

// Decision: .agents/notes/implemented/architecture/2026-12-19-simulation-v3.md
function knowledgeRubric({ exam, module: m }: SolverTask) {
    if (exam === 'tmua') return '常识/课内公式/专门定理/定理迁移/非常规构造';
    if (exam === 'tara') return '常识/基本关系/逻辑规则/规则迁移/复合逻辑体系';
    if (m.subject === 'english') return '日常词义/基础语法/学术词或句法/罕见义或语法例外/专业术语';
    if (exam === 'act' && m.sectionCode === 'science') return '常识/读图基础/实验原理/跨模型/非常规综合';
    if (m.subject === 'math') return '常识/基础代数/专项公式/跨概念/非常规构造';
    if (exam === 'esat') return '题内给全/单项课内概念或公式/专项定律/跨单元/非常规理论';
    return '常识/基本定义或公式/专项定律/跨概念/非常规理论';
}

function assessmentHint(job: SolverTask) {
    if (!needsAssessment(job)) return '';
    if (job.simulationVersion === 1)
        return ' 在正确解答之外，以本考试普通考生为参照，给出顶层 difficulty。knowledge 衡量知识深度和迁移，solving 衡量推理、运算、干扰与证据整合。分别取整数 1（直接）、2（常规）、3（组合）、4（复杂）、5（非常规综合）。confidence 表示评估把握，图像模糊不提高难度，把握不足填 low。';
    const satReading = job.exam === 'sat' && job.module.subject === 'english';
    if (job.simulationVersion === 3) {
        if (satReading)
            return ' 顶层difficulty按限时普通SAT考生独立评1至5。knowledge只看决定答案的词义或语法：日常/基础/学术/生僻或例外/专业。solving看排除最强干扰所需：直读/单规则/跨句或多步/近义或嵌套/多证据冲突。图糊或存疑填confidence=low。免解释。';
        if (job.exam === 'sat' || (job.exam === 'act' && job.module.sectionCode === 'reading')) {
            const knowledge = job.exam === 'act' ? '日常词/基础语法/学术词义/罕见义/术语' : knowledgeRubric(job);
            return ` 顶层difficulty普通考生1至5。knowledge最低：${knowledge}。solving：${solvingRubric(job)}。图糊或存疑confidence=low。`;
        }
        return ` 顶层difficulty按限时普通考生各评1至5。knowledge取解题最低必需知识，不计步骤，临界取低：${knowledgeRubric(job)}。solving按必要步骤与干扰：${solvingRubric(job)}。图糊或存疑填confidence=low，免解释。`;
    }
    if (satReading)
        return ' 顶层difficulty按限时普通SAT考生独立评两项，各取1至5级。knowledge按必要词义或语法门槛分日常/基础/学术/罕见/专业。solving按最难必要步骤分明示/单条规则/跨句推断/近义辨析或嵌套句法/多证据强干扰。图糊或把握不足填confidence=low，无需解释。';
    return ` 顶层difficulty按普通考生评knowledge知识门槛、solving最短解法与干扰，各按1至5级：${solvingRubric(job)}。confidence不确定填low，图糊不加分。无需解释。`;
}

export function buildExamSolverMessage(job: SolverTask): string {
    const difficultyHint = assessmentHint(job);
    const numericSimulationHint = job.purpose === 'solve' && (job.simulationModule || job.planAction === 'simulate_alternative') && job.module.responseKinds.includes('numeric')
        ? ' 若本题为数值填空题(numeric)，请同时判断是否存在多个不同合法数值（如不等式或“一个可能值”，填 hasMultipleValidAnswers），并在 plausibleWrongValues 中提供 2 到 3 个符合本题格式、贴近常见失误且严格错误的备选数值（不可与正确答案等价）。'
        : '';
    return `当前模块：${job.module.title}；题型范围：${job.module.responseKinds.join('、')}。${job.module.wordLimit ? '作文最多' + job.module.wordLimit + '词。' : ''}${job.module.promptChoices ? '题面有' + job.module.promptChoices + '个可选写作题，只完成学生所拍的一题，不把备选题展开。' : ''} 同一道题的小问完整保留；只解答当前题位。${difficultyHint}${numericSimulationHint}`;
}
function callError(signal: AbortSignal, status?: number) {
    const reason: unknown = signal.reason;
    if (signal.aborted) {
        if (reason instanceof Error && ['MODEL_FIRST_CONTENT_TIMEOUT','MODEL_STREAM_IDLE_TIMEOUT'].includes(reason.message)) return reason.message;
        return 'MODEL_PHASE_ABORTED';
    }
    return status && status >= 400 ? 'HTTP_' + status : 'MODEL_NETWORK_ERROR';
}
export function modelSolver(pool: Pool, storage: ExamStorage, source: z.infer<typeof WebStoredModelsSchema> | ((job: ExamJob) => Promise<z.infer<typeof WebStoredModelsSchema>>), limits: {
    solver: number;
    verifier: number;
    daily: number;
}, network: typeof fetch = fetch, schedule?: PhaseTimer): ExamSolver {
    if (typeof source !== 'function' && (!source.keys.solver || !source.keys.verifier || !source.models.verifier))
        throw new Error('EXPLICIT_SOLVER_AND_VERIFIER_REQUIRED');
    return async (job, signal, onEvent) => {
        const models = typeof source === 'function' ? await source(job) : source, keys = models.keys, solverKey = keys.solver;
        if (!solverKey || !keys.verifier || !models.models.verifier) throw new Error('EXPLICIT_SOLVER_AND_VERIFIER_REQUIRED');
        const images = await jobImages(pool, job);
        const primary = images.find(i => i.role === 'primary');
        if (!primary)
            throw new Error('IMAGE_UNAVAILABLE');
        const input = SolverInputSchema.parse({ schemaVersion: 1, role: 'solver', identity: { ownerId: job.studentId, sessionId: job.slotId, runId: job.id }, exam: job.exam, subject: job.module.subject, verificationTarget: await jobVerificationTarget(pool, job), answerMode: 'brief', verificationMode: 'automatic', message: buildExamSolverMessage(job), ...(needsAssessment(job) ? { assessDifficulty: true } : {}), evidence: [], image: { bytes: await solverImage(await storage.get(primary.key, signal)), mimeType: 'image/jpeg' }, materials: await Promise.all(images.filter(i => i.role === 'material').map(async (i) => ({ id: i.id, image: { bytes: await storage.get(i.key, signal), mimeType: 'image/jpeg' } }))) });
        let dispatchRole: 'solver' | 'verifier' = 'solver';
        let activeProgress: { errorCode: string | null } | undefined;
        const report = (event: PublicAgentEvent) => { if (event.type === 'run.status') {
            dispatchRole = event.status === 'verifying' ? 'verifier' : 'solver';
        } onEvent(event); };
        const transport: LocalFetch = Object.assign(async (url: Parameters<LocalFetch>[0], init?: RequestInit, onDispatch?: () => void) => {
            const requestSignal = AbortSignal.any([signal, ...init?.signal ? [init.signal] : []]);
            requestSignal.throwIfAborted();
            const profile = z.object({ model: z.string().min(1).max(200) }).parse(typeof init?.body === 'string' ? JSON.parse(init.body) : null).model;
            const role = dispatchRole;
            let callId: string | null = null;
            while (!callId) {
                requestSignal.throwIfAborted();
                callId = await admitCall(pool, job, role, profile, limits);
                if (!callId)
                    await delay(300, undefined, { signal: requestSignal });
            }
            const ticket = callId;
            const started = Date.now();
            const progress: { errorCode: string | null } = {errorCode: null};
            activeProgress = progress;
            let settled = false, httpStatus: number | undefined;
            const done = async (success: boolean) => {
                if (settled) return;
                settled = true;
                const errorCode = success ? null : progress.errorCode ?? callError(requestSignal, httpStatus);
                await settleCall(pool, ticket, success, errorCode);
                if (activeProgress === progress) activeProgress = undefined;
                const endpoint = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
                console.warn(JSON.stringify({source:'exam-worker',event:'model_call_finished',runId:job.id,callId:ticket,role,model:profile,provider:new URL(endpoint).hostname,durationMs:Math.max(0,Date.now()-started),httpStatus: httpStatus ?? null,errorCode}));
            };
            try {
                requestSignal.throwIfAborted();
                onDispatch?.();
                const response = await network(url, { ...init, signal: requestSignal });
                httpStatus = response.status;
                // Hold the permit until the response stream finishes, not just response headers.
                if (!response.body) {
                    await done(response.ok);
                    return response;
                }
                const reader = response.body.getReader();
                const stream = new ReadableStream<Uint8Array>({ async pull(controller) { try {
                        const next = await reader.read();
                        if (next.done) {
                            await done(response.ok);
                            controller.close();
                            reader.releaseLock();
                        }
                        else
                            controller.enqueue(next.value);
                    }
                    catch (error) {
                        try { await done(false); controller.error(error); }
                        finally { reader.releaseLock(); }
                    } }, async cancel() { try {
                        await reader.cancel();
                    }
                    finally {
                        try { await done(false); }
                        finally { reader.releaseLock(); }
                    } } });
                return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
            }
            catch (error) {
                await done(false);
                throw error;
            }
        }, {defersDispatch:true});
        return solveOnDevice(input, { ...models.models, schemaVersion: 1 }, { ...keys, solver: solverKey }, transport, signal, report,
            row => {
                // The SDK replaces abort reasons. Capture the trusted phase diagnostic
                // before abort, scoped to this call so late settlement cannot relabel a takeover.
                if (activeProgress && row.event === 'failure') {
                    if (row.reason === 'first_content_timeout') activeProgress.errorCode = 'MODEL_FIRST_CONTENT_TIMEOUT';
                    else if (row.reason === 'stream_idle') activeProgress.errorCode = 'MODEL_STREAM_IDLE_TIMEOUT';
                }
                console.warn(JSON.stringify({ source: 'exam-worker', ...row }));
            }, schedule,
            // Show the solver answer while verification still runs; finishJob or cancelJob
            // removes the draft, and the snapshot only exposes it for the unfinished run.
            { candidate: async candidate => { try { await publishDraft(pool, job, candidate); } catch (error) { console.warn(JSON.stringify({ source: 'exam-worker', event: 'draft_failed', runId: job.id, message: error instanceof Error ? error.message : String(error) })); } }, verification: async () => async () => {} },
            prepareActViews);
    };
}
export async function processJob(pool: Pool, solve: ExamSolver, signal: AbortSignal) {
    const job = await claimJob(pool);
    if (!job)
        return false;
    const controller = new AbortController();
    const active = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(6 * 60000)]);
    let checking = false;
    const heartbeat = setInterval(() => { if (checking)
        return; checking = true; void heartbeatJob(pool, job).then(ok => { if (!ok)
        controller.abort(); }).catch(() => controller.abort()).finally(() => checking = false); }, 5000);
    let phase: string | undefined;
    try {
        let result: SolveOutcome | null = null, errorCode: string | null = null;
        try {
            result = await solve(job, active, event => { if (event.type === 'run.status' && event.status !== phase) {
                phase = event.status;
                if (event.status === 'solving' || event.status === 'verifying' || event.status === 'revising')
                    void setJobPhase(pool, job, event.status).catch(() => controller.abort());
            } });
            active.throwIfAborted();
        } catch (error) {
            if (controller.signal.aborted || signal.aborted) return true;
            result = null;
            errorCode = error instanceof Error && error.message.includes('额度') ? 'QUOTA_EXCEEDED' : 'SOLVE_FAILED';
        }
        // Retry the same result, never the paid solve. Every write still checks the current lease/revision.
        const saving = AbortSignal.any([signal, controller.signal]);
        for (let attempt = 0; ; attempt++) {
            saving.throwIfAborted();
            try {
                await finishJob(pool, job, result, errorCode);
                break;
            } catch (error) {
                if (attempt >= 3 || saving.aborted) throw error;
                await delay(250 * 2 ** attempt, undefined, { signal: saving });
            }
        }
    }
    finally {
        clearInterval(heartbeat);
    }
    return true;
}
export function createWakeup() {
    const waiters = new Set<() => void>();
    let pending = false;
    return {
        notify() {
            if (!waiters.size) {
                pending = true;
                return;
            }
            pending = false;
            for (const wake of [...waiters]) {
                waiters.delete(wake);
                wake();
            }
        },
        wait(ms: number, signal: AbortSignal) {
            if (signal.aborted)
                return Promise.reject(signal.reason ?? new Error('ABORTED'));
            if (pending) {
                pending = false;
                return Promise.resolve();
            }
            return new Promise<void>((resolve, reject) => {
                const done = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); waiters.delete(done); resolve(); };
                const onAbort = () => { clearTimeout(timer); waiters.delete(done); reject(signal.reason ?? new Error('ABORTED')); };
                const timer = setTimeout(done, ms);
                waiters.add(done);
                signal.addEventListener('abort', onAbort, { once: true });
            });
        },
    };
}
export async function workerLoop(pool: Pool, solve: ExamSolver, signal: AbortSignal, concurrency: number, waitIdle?: (ms: number, signal: AbortSignal) => Promise<void>) {
    const workers = Array.from({ length: concurrency }, async () => { while (!signal.aborted) {
        try {
            const worked = await processJob(pool, solve, signal);
            if (!worked)
                await (waitIdle ? waitIdle(500, signal) : delay(500, undefined, { signal }));
        }
        catch {
            if (!signal.aborted) {
                console.error(JSON.stringify({ event: 'exam.worker.failed', code: 'WORKER_UNAVAILABLE' }));
                await delay(1000, undefined, { signal }).catch(() => { });
            }
        }
    } });
    let recoveryBusy = false;
    const recovery = setInterval(() => { if (recoveryBusy)
        return; recoveryBusy = true; void recoverJobs(pool).catch(() => console.error(JSON.stringify({ event: 'exam.recovery.failed' }))).finally(() => recoveryBusy = false); }, 10000);
    try {
        await recoverJobs(pool);
        await Promise.all(workers);
    }
    finally {
        clearInterval(recovery);
    }
}
