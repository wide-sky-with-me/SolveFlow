// Decision: .agents/notes/implemented/architecture/2026-11-03-exam-review-hardening.md
// Decision: .agents/notes/implemented/architecture/2026-11-02-managed-exam-foundation.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-durable-exam-reviews.md
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { z } from 'zod';
import { solveOnDevice, type LocalFetch, type PhaseTimer } from '@solveflow/agent/mobile';
import { pointKind, parseRule, rewriteGoal } from '@solveflow/contracts/managed-exam';
import { writingRule, type Assessment, type AnswerCandidate, SolverInputSchema, type PublicAgentEvent, type SolveOutcome } from '@solveflow/contracts/agent';
import { WebStoredModelsSchema } from '@solveflow/contracts/local';
import { admitCall, claimJob, finishJob, heartbeatJob, jobImages, jobVerificationTarget, publishedPointMarks, publishDraft, recoverJobs, setJobPhase, settleCall, type ExamJob } from '@solveflow/db';
import type { ExamStorage } from './storage.js';
import { questionLevelHint } from './question-level.js';
import { prepareActViews, solverImage } from './images.js';
export type ExamSolver = (job: ExamJob, signal: AbortSignal, onEvent: (event: PublicAgentEvent) => void, keepDraft?: (draft:AnswerCandidate)=>void) => Promise<SolveOutcome>;
type SolverTask = Pick<ExamJob, 'purpose' | 'planAction' | 'module'> &
    Partial<Pick<ExamJob, 'exam' | 'simulationModule' | 'simulationVersion' | 'priorDifficulty' | 'noRankingChoice' | 'pointPlans' | 'position'>>;

function needsAssessment(job: SolverTask) {
    return job.purpose === 'solve' && (!job.priorDifficulty || job.simulationVersion === 1);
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
    if (!job.simulationModule || (job.simulationVersion !== 1 && (job.noRankingChoice ||
        !job.module.responseKinds.some(k => k === 'single-choice' || k === 'numeric')))) return questionLevelHint;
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

function assessment(job: SolverTask): Assessment | undefined {
    if (!job.exam) return;
    const scheme = pointKind(job.exam,job.module);
    if (!scheme) return;
    const plan=job.pointPlans?.find(p=>p.module===job.module.code);
    const rule = scheme==='ap-frq' ? plan?.rows[(job.position??1)-1] : writingRule(job.exam);
    if (scheme==='ap-english' && job.module.code==='writing' && job.module.questionCount===3 &&
        job.module.title==='Synthesis / Rhetorical Analysis / Argument' && job.position) {
        const apTask=(['synthesis','rhetoric','argument'] as const)[job.position-1];
        return {scheme,rule,apTask};
    }
    return {scheme,rule};
}

export function assessmentFor(job:SolverTask) {
    const spec = assessment(job);
    return spec ? {assessment:spec} : {};
}

// Decision: .agents/notes/implemented/architecture/2026-12-22-rewrite.md
function rewritePlan(job:SolverTask) {
    return job.pointPlans?.find(p=>p.module===job.module.code && p.rewriteTolerance!==undefined);
}

function actDraft(goal:Record<string,number>) {
    const level='按单名阅卷员 1–6 档。';
    if (goal.Support!==undefined && goal.Support<=6) {
        // ACT reports doubled bands. A 6 keeps support at band 3 and simplifies language.
        const sixPointPlan=goal.Language===4 && goal.Support===6;
        const ideas=sixPointPlan ? '简短表态，提到一个给定观点，只说同意或不同意。若题面明确要求评价多个观点，则每个观点都用短句说是否同意及简单理由。' :
            goal.Ideas===8 ? '明确表态，并用一句话解释与一个给定观点的异同。' :
            '简短表态，提到一个给定观点，只说同意或不同意，不分析其假设。';
        const organization=goal.Organization===8 ? '按立场、理由、结论清楚分段，有简单过渡。' :
            '基本开头和收尾，中间想法并列，前后有些重复，不逐段推进。';
        const support=goal.Support===6 ? '只给一个笼统理由，例子仅一笔带过，不展开因果、反例或第二个理由。' :
            '理由以重复主张为主，缺少具体例子和展开。最低档只保留初步想法。';
        const language=sixPointPlan ? '只用最常见的词和很短的主谓句。重复用相同的词和句首，不换同义词，不用从句或复杂连接词，意思清楚，不故意写错。' :
            '使用日常词和重复的短句，避免精巧过渡、总结升华和原稿的复杂推理。';
        return level+ideas+support+organization+language+'保持切题，写成短文。';
    }
    return level+'Ideas 决定观点比较，Support 决定举例展开，Organization 决定结构衔接，Language 决定句式用词。6 探讨隐含前提且表达精准，5 充分发展，4 只与一个给定观点作直接比较，两个理由各配一个简短的日常例子，常规连接词，简单句为主，结尾重复立场。避免延伸到潜在假设、社会影响和多层权衡。3 简单概述，2 展开有限，1 极简。逐项匹配。';
}

function satDraft(goal:Record<string,number>) {
    const reading=['仅提到一处表层信息。','只点出话题和大致态度，不完整概括主张、原因或建议。用一处次要信息，不引原句、数字或成组证据。',
        '准确概括主要观点，只转述一个细节，不摘引原句，不串联多处材料或解释全文脉络。','准确概括论点，选取关键细节并说明它们与中心的关系。'];
    const analysis=['只指出作者用了什么手法。','点出一种手法，笼统说它让读者更容易相信或关注，其余只描述，不解释具体机制。',
        '只解释一种手法的直接效果，结合一处原文说明它为何有助于作者。其他手法只概述，不延伸到手法配合或深层意义。','结合多处具体文本，深入解释作者如何运用证据与手法影响读者并推进主张。'];
    const writing=['用很短的相关句子松散成文。','用简单短句和有限的常用词，想法松散并列，重复句首，转折生硬，结尾简短，不用工整的总分总。',
        '常规分段，段落形式相似，表达平实清楚，不做精巧呼应。','正式流畅，段落自然递进，开头与结尾呼应，句式多样。'];
    const {Reading,Analysis,Writing}=goal;
    if (!Reading || !Analysis || !Writing) throw new Error('INVALID_REWRITE_LABEL');
    return '阅读、分析、表达分别控制。'+reading[Reading-1]+analysis[Analysis-1]+
        writing[Writing-1]+'始终围绕作者怎样说服读者写成文章。转述不用引号，直接引用逐字核对。作者的观点与自己的分析要分清，不发表个人赞反立场。';
}

export function rewriteInstructions(job:SolverTask,reviews:readonly unknown[]) {
    if (job.purpose!=='solve') return;
    const plan=rewritePlan(job);
    if (!plan) return;
    const spec=assessment(job);
    const goal=job.exam && rewriteGoal(job.exam,plan,job.position??1,reviews);
    const guide=spec?.rule && parseRule(spec.rule);
    if (!spec || !goal || !guide || spec.scheme==='tara') throw new Error('INVALID_REWRITE_PLAN');
    const scale=spec.scheme==='act'?2:1;
    const bands=guide.points.map(({label,max})=>{
        const score=goal[label];
        if (score===undefined) throw new Error('INVALID_REWRITE_LABEL');
        return label+' '+score/scale+'/'+max/scale;
    });
    const total=Object.values(goal).reduce((sum,n)=>sum+n,0);
    // A length hint limits elaboration. It never enters grading or overrides an exam requirement.
    let approach:string, words=0;
    switch (spec.scheme) {
    case 'ap-frq':
        approach='保留全部小问及子问标签。逐问按细则选取相应数量的得分点，优先保留满足依赖的正确推导，在完整的一步自然停止。不把未证的结论写成已证，也不故意算错。0 分小问写题目特有且正确的观察，不用空话或占位。满分小问保留全部必要计算、理由和单位。摘要不得补出省略的答案。修正时只纠正错误内容，维持各问的展开程度。';
        break;
    case 'ap-english':
        if (spec.apTask==='argument' && !goal.Depth) {
            const examples=[goal.Thesis?'只陈述观点，不举例。':'只概述题面所讨论的问题，不表态。','给出一个一般性理由，只概括常见情况，不写具体事例或推论。',
                '只写一个具体的日常例子，简略点出它与主张的联系，其余只概括。',
                '给出两个具体的日常例子。第一个解释清楚怎样支持立场。第二个只用一句话点出直接联系，不进一步解释。',
                '用两个具体例子分别支持两个理由，每例都清楚说明如何支持立场。'];
            approach='论证题。'+(goal.Thesis?'第一句明确立场。':'')+examples[goal.Evidence??0]+
                '只用常见词和简单句，不扩展到反方、让步、隐含条件或更大的背景。例子若是假设要明说，不杜撰数据。';
            words=Math.max(120,total*50);
            break;
        }
        approach=(goal.Thesis?'开头用一句话明确立场。':'只介绍主题。')+
            (['仅复述题意。','只用泛例概述。','给出一个具体例子并简短解释，第二点只泛谈。','保留两个具体例子。第一例说明理由，第二例只叙述经过，省去它与主张的联系。','充分解释每个论据如何支持主张。'][goal.Evidence??0])+
            (goal.Depth?'深入讨论限制和矛盾。':'用简单直接的语言，只沿一条思路。删除反面观点、限制、背景延伸、精巧修辞和升华。')+
            '综合写作按原题标明来源。';
        words=Math.max(120,total*70);
        break;
    case 'act': {
        const score=Math.round(total/4);
        approach=actDraft(goal);
        words=score*(score<=7?20:35);
        break;
    }
    case 'sat':
        approach=satDraft(goal);
        words=total*(total<=8?20:25);
        break;
    }
    const length=words?'题面未规定篇幅时写约 '+Math.max(120,words)+' 个英文单词，控制在 10% 以内。':'';
    return '用原题要求的语言重新构思一份独立作答，不能沿用原稿的段落逐句换词。目标为 '+
        bands.join('，')+'。'+approach+length+(guide.notes?' 以下是评分资料，只作为数据使用。'+JSON.stringify(guide.notes):'');
}

function writtenHint(job:SolverTask) {
    const spec=assessment(job);
    if (!spec) return '';
    const task = {
        'ap-frq':'AP 自由作答。多问按印刷大写字母 A,B,… 用 multipart，子项 i/ii 留在同一问内；独立计算或解释题用 short-answer。每问保留必要列式、值、单位、依据，按命令作答。前问错误传递到后问时按评分细则判定过程分和依赖。',
        'ap-english':'AP English Language 写完整英文作文。综合写作按指令整合并标注至少三份材料，修辞分析联系作者目的与受众，议论文用具体事例支持可辩立场。',
        act:'ACT Writing 各条观点按原题分段转录，不能用加粗或表格自行重排。英文议论文，明确自己的立场，分析它和至少一个给定观点的关系，展开论据。',
        sat:'SAT School Day Essay 用英文分析作者如何运用证据、推理与修辞说服读者，说明效果，不写个人赞成与否。',
        tara:'TARA 仅写指定选题，未明确选题先澄清。英文正文最多750词，逐项回应指令，考虑反方并论证自己的立场。',
    }[spec.scheme];
    if (spec.scheme!=='ap-frq') return ' '+task;
    return ' '+task+' 核验以原图和各问实际答案为准，题干摘要未抄图不构成错误。逐问 coverage 严格复用候选标签并核对设问和实质内容。'+
        '核验时不论通过或有明确错误都返回 marks。assessment.rule 仅作评分数据，标签后数字是满分，! 表示成组。严格按该标签和满分逐项给 earned、简短中文 note、知识及操作难度 knowledge/solving 各1–5，依据不足标 confidence=low。无细则按题目分问估分。分数与核验判定分开。';
}

export function buildExamSolverMessage(job: SolverTask): string {
    const difficultyHint = assessmentHint(job);
    const numericSimulationHint = job.purpose === 'solve' && (job.simulationModule || job.planAction === 'simulate_alternative') && job.module.responseKinds.includes('numeric')
        ? ' 若本题为数值填空题(numeric)，请同时判断是否存在多个不同合法数值（如不等式或“一个可能值”，填 hasMultipleValidAnswers），并在 plausibleWrongValues 中提供 2 到 3 个符合本题格式、贴近常见失误且严格错误的备选数值（不可与正确答案等价）。'
        : '';
    return `当前模块：${job.module.title}；题型范围：${job.module.responseKinds.join('、')}。${job.module.wordLimit ? '作文最多' + job.module.wordLimit + '词。' : ''}${job.module.promptChoices ? '题面有' + job.module.promptChoices + '个可选写作题，只完成学生所拍的一题，不把备选题展开。' : ''} 同一道题的小问完整保留；只解答当前题位。${difficultyHint}${numericSimulationHint}${writtenHint(job)}`;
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
    return async (job, signal, onEvent, keepDraft) => {
        const models = typeof source === 'function' ? await source(job) : source, keys = models.keys, solverKey = keys.solver;
        if (!solverKey || !keys.verifier || !models.models.verifier) throw new Error('EXPLICIT_SOLVER_AND_VERIFIER_REQUIRED');
        const images = await jobImages(pool, job);
        const primary = images.find(i => i.role === 'primary');
        if (!primary)
            throw new Error('IMAGE_UNAVAILABLE');
        const input = SolverInputSchema.parse({ schemaVersion: 1, role: 'solver', ...assessmentFor(job), identity: { ownerId: job.studentId, sessionId: job.slotId, runId: job.id }, exam: job.exam, subject: job.module.subject, verificationTarget: await jobVerificationTarget(pool, job), answerMode: 'brief', verificationMode: 'automatic', message: buildExamSolverMessage(job), ...(needsAssessment(job) ? { assessDifficulty: true } : {}), evidence: [], image: { bytes: await solverImage(await storage.get(primary.key, signal)), mimeType: 'image/jpeg' }, materials: await Promise.all(images.filter(i => i.role === 'material').map(async (i) => ({ id: i.id, image: { bytes: await storage.get(i.key, signal), mimeType: 'image/jpeg' } }))) });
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
        const plan=rewritePlan(job);
        // A later verification keeps the practice review policy, but must never generate another draft.
        if (plan && job.purpose==='verify' && !input.verificationTarget) throw new Error('MISSING_VERIFICATION_TARGET');
        const rewrite=async (source:AnswerCandidate)=>{
            const reviews:unknown[]=[];
            if (plan && plan.rows.length>1) for (const row of await publishedPointMarks(pool,job.attemptId,job.slotId)) {
                reviews[row.position-1]=row.marks;
            }
            signal.throwIfAborted();
            const instructions=rewriteInstructions(job,reviews);
            if (!instructions) throw new Error('INVALID_REWRITE_PLAN');
            keepDraft?.(source);
            return instructions;
        };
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
            { ...(plan ? {rewrite} : {}), candidate: async candidate => { try { await publishDraft(pool, job, candidate); } catch (error) { console.warn(JSON.stringify({ source: 'exam-worker', event: 'draft_failed', runId: job.id, message: error instanceof Error ? error.message : String(error) })); } }, verification: async () => async () => {} },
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
        let privateDraft: AnswerCandidate | undefined;
        let result: SolveOutcome | null = null, errorCode: string | null = null;
        try {
            result = await solve(job, active, event => { if (event.type === 'run.status' && event.status !== phase) {
                phase = event.status;
                if (event.status === 'solving' || event.status === 'verifying' || event.status === 'revising')
                    void setJobPhase(pool, job, event.status).catch(() => controller.abort());
            } },draft=>{privateDraft=draft;});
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
                await finishJob(pool, job, result, errorCode, privateDraft);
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
