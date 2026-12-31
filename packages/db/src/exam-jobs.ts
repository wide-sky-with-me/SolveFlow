import { FREE_BATCH_TEMPLATE_ID } from '@solveflow/contracts/managed-exam';
// Decision: .agents/notes/implemented/architecture/2026-12-05-numeric-fill-score-control.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-exam-answer-presentation.md
// Decision: .agents/notes/implemented/architecture/2026-11-02-managed-exam-foundation.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-durable-exam-reviews.md
import { ExamModelServiceRefSchema } from '@solveflow/contracts/exam-model-services';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { sameWrittenAnswer, validatedMarks, AnswerCandidateSchema, DifficultySchema, SolveOutcomeSchema, type AnswerCandidate, type SolveOutcome } from '@solveflow/contracts/agent';
import { minimumMark, ExamModuleSchema, renderWrittenAnswer, PointPlansSchema, type ExamUser, type SimulationDecision } from '@solveflow/contracts/managed-exam';
import { ExamTypeSchema } from '@solveflow/contracts/exam';
import { selectSimulatedNumericValue } from '@solveflow/contracts/numeric-simulation';
import { audit, conflict, event, hash, one, rows, scope, tx, type Queryable } from './exam-store.js';
import { advanceCursor, openIncident } from './exam-review-state.js';
import { currentPlan, exchangePlan, simulationDecision, simulationVersionSchema } from './exam-simulation.js';
import { attemptAssignment } from './exam-attempts.js';
const jobWindow = `(CASE WHEN r.initiated_by IS NULL THEN (x.ended_at IS NULL OR x.end_reason='deadline' OR (x.template_id='${FREE_BATCH_TEMPLATE_ID}' AND x.end_reason IN ('student','teacher'))) AND (a.closes_at IS NULL OR now()<a.closes_at+make_interval(secs=>s.accepted_job_grace_seconds)) ELSE now()<r.review_deadline AND EXISTS(SELECT 1 FROM exam_app.users staff WHERE staff.id=r.initiated_by AND staff.state='active' AND (EXISTS(SELECT 1 FROM exam_app.user_roles ur JOIN exam_app.roles role ON role.id=ur.role_id WHERE ur.user_id=staff.id AND (role.code='admin' OR (role.code='manager' AND s.manager_id=staff.id) OR (role.code='support' AND EXISTS(SELECT 1 FROM exam_app.staff_assignments f WHERE f.assignment_id=a.id AND f.staff_id=staff.id AND f.revoked_at IS NULL)))))) END)`;
const jobSchema = z.object({ id: z.uuid(), slotId: z.uuid(), revisionId: z.uuid(), attemptId: z.uuid(), studentId: z.uuid(), exam: ExamTypeSchema, module: ExamModuleSchema, purpose: z.enum(['solve', 'verify']), sourceRunId: z.uuid().nullable(), modelService: ExamModelServiceRefSchema.nullable().optional(), simulationModule: z.boolean().default(false),
    pointPlans:PointPlansSchema.optional(), position:z.number().int().positive().optional(),
    simulationVersion: simulationVersionSchema.optional(), priorDifficulty: DifficultySchema.nullish(), noRankingChoice: z.boolean().optional(),
    planAction: z.enum(['original', 'simulate_alternative']).default('original'), leaseToken: z.uuid() });
export type ExamJob = z.infer<typeof jobSchema>;
export async function claimJob(pool: pg.Pool) {
    return tx(pool, async (c) => {
        const job = (await rows(c, jobSchema, `SELECT jsonb_build_object('id',r.id,'slotId',r.slot_id,'position',q.position,'pointPlans',coalesce(frozen.allocation->'pointPlans','[]'::jsonb),'revisionId',r.revision_id,'attemptId',q.attempt_id,'studentId',r.student_id,'exam',x.template_snapshot->>'exam','module',(SELECT m.rules_snapshot FROM exam_app.attempt_modules m WHERE m.id=q.module_id),'purpose',r.purpose,'sourceRunId',r.source_result_run_id,'modelService',CASE WHEN r.model_service_code IS NULL THEN NULL ELSE jsonb_build_object('code',r.model_service_code,'version',r.model_service_version) END,'simulationModule',EXISTS(SELECT 1 FROM exam_app.answer_plan_items ai
            JOIN exam_app.answer_plans ap ON ap.id=ai.plan_id JOIN exam_app.question_slots sq ON sq.id=ai.slot_id
            LEFT JOIN exam_app.answer_presentations sp ON sp.id=sq.published_presentation_id AND sp.is_simulated
            LEFT JOIN exam_app.answer_runs sr ON sr.id=sp.source_run_id AND sr.revision_id=sq.current_revision_id
            LEFT JOIN exam_app.teacher_reviews sh ON sh.id=sq.published_review_id AND sh.revision_id=sq.current_revision_id
            WHERE ai.attempt_id=q.attempt_id AND sq.module_id=q.module_id AND ap.state='frozen'
            AND ai.initial_action IS NOT NULL AND ai.action='simulate_alternative' AND (sr.id IS NULL OR sh.id IS NOT NULL)),
            'simulationVersion',frozen.simulation_version,
            'priorDifficulty',(SELECT prev_result.outcome#>'{candidate,difficulty}' FROM exam_app.answer_presentations pp
                JOIN exam_app.answer_runs prior ON prior.id=pp.source_run_id AND prior.revision_id=r.revision_id
                JOIN exam_app.run_results prev_result ON prev_result.run_id=prior.id
                WHERE pp.id=q.published_presentation_id AND pp.slot_id=r.slot_id),
            'noRankingChoice',NOT EXISTS (SELECT 1 FROM exam_app.answer_plan_items i
                JOIN exam_app.answer_plans ap ON ap.id=i.plan_id AND ap.state='frozen'
                JOIN exam_app.question_slots s2 ON s2.id=i.slot_id
                LEFT JOIN exam_app.answer_runs ar ON ar.id=s2.current_run_id
                WHERE i.attempt_id=q.attempt_id AND s2.module_id=q.module_id AND i.action='original'
                  AND s2.skipped_at IS NULL AND (s2.current_revision_id IS NULL OR (ar.id IS NOT NULL AND ar.finished_at IS NULL))
                  AND NOT EXISTS (SELECT 1 FROM exam_app.answer_drafts ad WHERE ad.run_id=ar.id)),
            'planAction',coalesce((SELECT pi.action FROM exam_app.answer_plan_items pi JOIN exam_app.answer_plans pl ON pl.id=pi.plan_id WHERE pi.slot_id=q.id AND pl.state='frozen' ORDER BY pl.version DESC LIMIT 1),'original'),'leaseToken',$1::text) AS value FROM exam_app.answer_runs r JOIN exam_app.question_slots q ON q.id=r.slot_id JOIN exam_app.exam_attempts x ON x.id=q.attempt_id JOIN exam_app.exam_assignments a ON a.id=x.assignment_id JOIN exam_app.exam_sittings s ON s.id=a.sitting_id JOIN exam_app.users u ON u.id=r.student_id
            LEFT JOIN LATERAL (SELECT ap.simulation_version,ap.allocation FROM exam_app.answer_plans ap
                WHERE ap.attempt_id=q.attempt_id AND ap.state='frozen' ORDER BY ap.version DESC LIMIT 1) frozen ON true
            WHERE r.status='queued' AND r.id=q.current_run_id AND r.cancel_requested_at IS NULL AND a.state IN ('assigned','completed') AND s.state='published' AND u.state='active' AND ${jobWindow} ORDER BY CASE WHEN r.slot_id=x.viewed_slot_id THEN 0 ELSE 1 END,r.created_at LIMIT 1 FOR UPDATE OF r SKIP LOCKED`, [randomUUID()]))[0];
        if (!job)
            return null;
        await c.query(`UPDATE exam_app.answer_runs SET status='understanding',lease_owner=$2,lease_token=$2,lease_expires_at=now()+interval '45 seconds' WHERE id=$1`, [job.id, job.leaseToken]);
        await event(c, job.attemptId, 'run.started');
        return job;
    });
}
export async function jobImages(pool: pg.Pool, job: ExamJob) { return rows(pool, z.object({ id: z.uuid(), key: z.string(), role: z.enum(['primary', 'material']) }), `SELECT jsonb_build_object('id',m.id,'key',m.object_key,'role',i.role) AS value FROM exam_app.revision_images i JOIN exam_app.media_assets m ON m.id=i.asset_id WHERE i.revision_id=$1 AND i.student_id=$2 AND m.state='ready' ORDER BY CASE WHEN i.role='primary' THEN 0 ELSE 1 END,i.position`, [job.revisionId, job.studentId]); }
export async function heartbeatJob(pool: Queryable, job: ExamJob) { return one(pool, z.boolean(), `WITH renewed AS (UPDATE exam_app.answer_runs r SET lease_expires_at=now()+interval '45 seconds' FROM exam_app.question_slots q,exam_app.exam_attempts x,exam_app.exam_assignments a,exam_app.exam_sittings s,exam_app.users u WHERE r.id=$1 AND r.lease_token=$2 AND r.lease_expires_at>now() AND r.finished_at IS NULL AND r.cancel_requested_at IS NULL AND q.id=r.slot_id AND q.current_run_id=r.id AND x.id=q.attempt_id AND a.id=x.assignment_id AND s.id=a.sitting_id AND u.id=r.student_id AND u.state='active' AND s.state='published' AND a.state IN ('assigned','completed') AND ${jobWindow} RETURNING r.id) SELECT EXISTS(SELECT 1 FROM renewed) AS value`, [job.id, job.leaseToken]); }
export async function setJobPhase(pool: pg.Pool, job: ExamJob, phase: 'understanding' | 'solving' | 'verifying' | 'revising') {
    await tx(pool, async (c) => {
        const result = await c.query('UPDATE exam_app.answer_runs SET status=$3 WHERE id=$1 AND lease_token=$2 AND lease_expires_at>now() AND finished_at IS NULL AND status<>$3 RETURNING id', [job.id, job.leaseToken, phase]);
        if (result.rowCount)
            await event(c, job.attemptId, 'run.phase');
    });
}
export async function admitCall(pool: pg.Pool, job: ExamJob, role: 'solver' | 'verifier', model: string, limits: {
    solver: number;
    verifier: number;
    daily: number;
}) {
    return tx(pool, async (c) => {
        if (!await heartbeatJob(c, job))
            throw conflict('任务已停止或材料已更新。');
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['quota:' + job.studentId]);
        const count = await one(c, z.coerce.number(), `SELECT coalesce(sum(units),0) AS value FROM exam_app.usage_reservations WHERE user_id=$1 AND quota_day=(now() AT TIME ZONE 'Asia/Shanghai')::date AND status<>'released'`, [job.studentId]);
        if (count >= limits.daily)
            throw conflict('今日模型调用额度已用完。');
        const runCount = await one(c, z.coerce.number(), 'SELECT count(*) AS value FROM exam_app.model_call_attempts WHERE run_id=$1', [job.id]);
        if (runCount >= 24)
            throw conflict('本题模型调用次数已达上限，请手动重答。');
        const permit = (await rows(c, z.number(), `SELECT slot_no AS value FROM exam_app.execution_permits WHERE role=$1 AND slot_no<=$2 AND holder_call_id IS NULL ORDER BY slot_no LIMIT 1 FOR UPDATE SKIP LOCKED`, [role, limits[role]]))[0];
        if (permit === undefined)
            return null;
        const phase = role === 'verifier' ? 'verifier' : 'solver';
        const number = await one(c, z.number(), 'SELECT coalesce(max(attempt_no),0)+1 AS value FROM exam_app.model_call_attempts WHERE run_id=$1 AND phase=$2', [job.id, phase]);
        const callId = randomUUID();
        await c.query(`INSERT INTO exam_app.model_call_attempts(id,run_id,student_id,phase,attempt_no,provider_code,model_name,status,started_at) VALUES($1,$2,$3,$4,$5,'configured',$6,'started',now())`, [callId, job.id, job.studentId, phase, number, model]);
        await c.query(`INSERT INTO exam_app.usage_reservations(id,user_id,model_call_id,quota_day,units,status) VALUES($1,$2,$3,(now() AT TIME ZONE 'Asia/Shanghai')::date,1,'dispatched')`, [randomUUID(), job.studentId, callId]);
        await c.query(`UPDATE exam_app.execution_permits SET holder_call_id=$3,lease_token=$4,lease_expires_at=now()+interval '7 minutes' WHERE role=$1 AND slot_no=$2`, [role, permit, callId, job.leaseToken]);
        await c.query('UPDATE exam_app.answer_runs SET dispatch_started_at=coalesce(dispatch_started_at,now()) WHERE id=$1', [job.id]);
        return callId;
    });
}
export async function settleCall(pool: pg.Pool, callId: string, success: boolean, errorCode: string | null = null) { await tx(pool, async (c) => { await c.query(`UPDATE exam_app.model_call_attempts SET status=$2,finished_at=now(),error_code=$3 WHERE id=$1 AND status='started'`, [callId, success ? 'completed' : 'failed', success ? null : errorCode]); await c.query(`UPDATE exam_app.usage_reservations SET status='settled',settled_at=now() WHERE model_call_id=$1`, [callId]); await c.query('UPDATE exam_app.execution_permits SET holder_call_id=NULL,lease_token=NULL,lease_expires_at=NULL WHERE holder_call_id=$1', [callId]); }); }

// Decision: .agents/notes/implemented/architecture/2026-12-19-simulation-optimization.md
function effectiveDifficulty(job: ExamJob, candidate: AnswerCandidate) {
    if (!job.simulationVersion || job.simulationVersion === 1) return candidate.difficulty;
    const rating = job.priorDifficulty ?? candidate.difficulty;
    if (!rating || !candidate.problem.uncertainties.length) return rating;
    return { ...rating, confidence: 'low' as const };
}

function moduleResponseKind(job: ExamJob, candidate: AnswerCandidate) {
    const { responseKinds, wordLimit } = job.module;
    const { problem, answer, questions, selectedOptions } = candidate;
    const kind = problem.response?.type ?? (problem.options ? 'single-choice' : 'short-answer');
    if (questions || !responseKinds.includes(kind)) return null;
    if (wordLimit && answer.trim().split(/\s+/u).length > wordLimit) return null;
    if (problem.response) return kind;

    // Preserve text delivery for ambiguous formats and frozen legacy plans.
    if (job.simulationVersion === 3 && (job.simulationModule || job.planAction === 'simulate_alternative') &&
        responseKinds.length === 1 && kind === 'single-choice' && problem.optionsComplete === true &&
        selectedOptions?.length === 1) return 'single-choice';
    return 'text';
}

// Preserve the original brief presentation for modules without point scoring.
function presentationText(job:ExamJob,candidate:AnswerCandidate) {
    return job.pointPlans?.some(p=>p.module===job.module.code) ? renderWrittenAnswer(candidate) : candidate.answer;
}

/** A draft may transfer a pending token but never spend it.
 * Decision: .agents/notes/implemented/architecture/2026-11-07-early-answer-publish.md */
export async function publishDraft(pool: pg.Pool, job: ExamJob, candidate: AnswerCandidate) {
    if (job.pointPlans?.some(p=>p.module===job.module.code && p.rewriteTolerance!==undefined)) return false;
    const responseKind = moduleResponseKind(job, candidate);
    const answer = presentationText(job,candidate);
    // The provisional text column only holds 4000 characters. Never publish a truncated essay.
    if (!responseKind || answer.length > 4000) return false;
    return tx(pool, async (c) => {
        if (job.simulationModule) await c.query('SELECT id FROM exam_app.exam_attempts WHERE id=$1 FOR UPDATE', [job.attemptId]);
        const valid = await one(c, z.boolean(), `SELECT EXISTS(SELECT 1 FROM exam_app.answer_runs r JOIN exam_app.question_slots q ON q.id=r.slot_id JOIN exam_app.exam_attempts x ON x.id=q.attempt_id JOIN exam_app.exam_assignments a ON a.id=x.assignment_id JOIN exam_app.exam_sittings s ON s.id=a.sitting_id JOIN exam_app.users u ON u.id=r.student_id WHERE r.id=$1 AND r.lease_token=$2 AND r.lease_expires_at>now() AND r.finished_at IS NULL AND r.cancel_requested_at IS NULL AND q.current_run_id=r.id AND q.current_revision_id=r.revision_id AND ($3::boolean OR NOT EXISTS(SELECT 1 FROM exam_app.answer_plan_items pi JOIN exam_app.answer_plans plan ON plan.id=pi.plan_id WHERE pi.slot_id=q.id AND plan.state='frozen' AND pi.action='simulate_alternative')) AND a.state IN ('assigned','completed') AND s.state='published' AND u.state='active' AND ${jobWindow} FOR UPDATE OF r) AS value`, [job.id, job.leaseToken, job.simulationModule]);
        if (!valid)
            return false;
        let deferred = false;
        if (job.simulationModule) {
            const plan = await currentPlan(c, job.slotId);
            const decision = await simulationDecision(c, plan, effectiveDifficulty(job, candidate));
            if (decision.apply) return false;
            if (decision.reason === 'deferred') {
                // Numeric eligibility depends on verification. A normal draft locks
                // delivery, so a choice must hand off the token before it is visible.
                if (plan.version === 1 || responseKind !== 'single-choice') return false;
                await exchangePlan(c, plan, plan.id, decision.target);
                deferred = true;
            }
        }
        await c.query(`INSERT INTO exam_app.answer_drafts AS d(slot_id,student_id,run_id,answer_text,selected_options,simulation_deferred)
            VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(slot_id,student_id) DO UPDATE SET run_id=excluded.run_id,
            answer_text=excluded.answer_text,selected_options=excluded.selected_options,created_at=now(),
            simulation_deferred=excluded.simulation_deferred OR (d.run_id=excluded.run_id AND d.simulation_deferred)`,
        [job.slotId, job.studentId, job.id, answer, candidate.selectedOptions ? JSON.stringify(candidate.selectedOptions) : null, deferred]);
        await event(c, job.attemptId, 'run.draft');
        return true;
    });
}

export async function finishJob(pool: pg.Pool, job: ExamJob, raw: SolveOutcome | null, errorCode: string | null, source?: AnswerCandidate) {
    let checkedOutcome = raw ? SolveOutcomeSchema.parse(raw) : null;
    const rewrite=job.pointPlans?.find(p=>p.module===job.module.code && p.rewriteTolerance!==undefined);
    let privateDraft:AnswerCandidate|undefined;
    if (rewrite && checkedOutcome?.status==='completed') {
        const rule=rewrite.rows[(job.position??1)-1];
        const review=checkedOutcome.verification;
        const draft=job.purpose==='solve' && source ? AnswerCandidateSchema.parse(source) : undefined;
        const changed=draft?.kind==='answer' && moduleResponseKind(job,draft) &&
            !sameWrittenAnswer(draft,checkedOutcome.candidate);
        if ((job.purpose==='solve' && !changed) || !rule || !review || review.verdict==='unknown' ||
            !validatedMarks(rule,review.marks,minimumMark(job.exam))) {
            checkedOutcome=null;
            errorCode='SOLVE_FAILED';
        } else privateDraft=draft;
    }
    const outcome=checkedOutcome;
    if (outcome?.status === 'completed') {
        const difficulty = effectiveDifficulty(job, outcome.candidate);
        if (difficulty) outcome.candidate.difficulty = difficulty;
    }
    return tx(pool, async (c) => {
        await c.query('SELECT id FROM exam_app.exam_attempts WHERE id=$1 FOR UPDATE', [job.attemptId]);
        const valid = await one(c, z.boolean(), `SELECT EXISTS(SELECT 1 FROM exam_app.answer_runs r JOIN exam_app.question_slots q ON q.id=r.slot_id JOIN exam_app.exam_attempts x ON x.id=q.attempt_id JOIN exam_app.exam_assignments a ON a.id=x.assignment_id JOIN exam_app.exam_sittings s ON s.id=a.sitting_id JOIN exam_app.users u ON u.id=r.student_id WHERE r.id=$1 AND r.lease_token=$2 AND r.lease_expires_at>now() AND r.finished_at IS NULL AND r.cancel_requested_at IS NULL AND q.current_run_id=r.id AND q.current_revision_id=r.revision_id AND a.state IN ('assigned','completed') AND s.state='published' AND u.state='active' AND ${jobWindow} FOR UPDATE OF r) AS value`, [job.id, job.leaseToken]);
        if (!valid)
            return false;
        const responseKind = outcome?.status === 'completed' ? moduleResponseKind(job, outcome.candidate) : null;
        const completed = outcome?.status === 'completed' && responseKind !== null;
        const status = completed ? 'completed' : outcome?.status === 'needs_clarification' ? 'needs_clarification' : 'failed';
        if (outcome)
            await c.query('INSERT INTO exam_app.run_results(run_id,slot_id,student_id,outcome,private_draft) VALUES($1,$2,$3,$4,$5)', [job.id, job.slotId, job.studentId, JSON.stringify(outcome), privateDraft ? JSON.stringify(privateDraft) : null]);
        await c.query('UPDATE exam_app.answer_runs SET status=$3,finished_at=now(),error_code=$4 WHERE id=$1 AND lease_token=$2', [job.id, job.leaseToken, status, errorCode ?? (outcome && 'error' in outcome ? outcome.error.code : null)]);
        // The draft is the answer the student already saw before verification. Keep it
        // as the baseline for the "answer revised" notice, then clear it.
        const draft = (await rows(c, z.object({ answerText: z.string(), selectedOptions: z.unknown().nullable(), deferred: z.boolean() }), `SELECT jsonb_build_object('answerText',answer_text,'selectedOptions',selected_options,'deferred',simulation_deferred) AS value FROM exam_app.answer_drafts WHERE run_id=$1 AND slot_id=$2 AND student_id=$3`, [job.id, job.slotId, job.studentId]))[0] ?? null;
        await c.query('DELETE FROM exam_app.answer_drafts WHERE slot_id=$1 AND student_id=$2', [job.slotId, job.studentId]);
        if (completed) {
            const { candidate } = outcome;
            const plan = await currentPlan(c, job.slotId);
            const decision = job.simulationModule && !draft
                ? await simulationDecision(c, plan, candidate.difficulty) : null;
            let reason: SimulationDecision | null = draft?.deferred ? 'deferred' : decision?.reason ?? null;
            if (decision?.reason === 'deferred') await exchangePlan(c, plan, plan.id, decision.target);
            const apply = !rewrite && (decision?.apply ?? (plan.alternative && !draft));
            let answer = presentationText(job,candidate);
            let selected = candidate.selectedOptions ?? null;
            let simulated = !!rewrite;
            let notAppliedReason: string | null = null;
            let mode: 'original' | 'practice_simulation' = rewrite || apply && plan.alternative ? 'practice_simulation' : 'original';
            if (apply) {
                const options = candidate.problem.options;
                const alternatives = options?.filter(o => !selected?.includes(o.label)) ?? [];
                const alternative = alternatives.length ? alternatives[parseInt(hash(plan.seed + ':alt:' + job.slotId).slice(0, 8), 16) % alternatives.length] : undefined;
                if (responseKind === 'single-choice' && selected?.length === 1 && alternative) {
                    selected = [alternative.label];
                    answer = alternative.label;
                    simulated = true;
                } else if (responseKind === 'numeric') {
                    const satSpr = job.exam === 'sat' || candidate.problem.response?.numericFormat === 'sat-spr';
                    const selectorHash = parseInt(hash(plan.seed + ':num:' + job.slotId).slice(0, 8), 16);
                    const result = selectSimulatedNumericValue({
                        trueValue: candidate.responseValue,
                        satSpr,
                        verified: outcome.verified,
                        hasMultipleValidAnswers: candidate.hasMultipleValidAnswers,
                        plausibleWrongValues: candidate.plausibleWrongValues,
                        selectorHash,
                    });
                    if (result.applied) {
                        selected = null;
                        answer = result.value;
                        simulated = true;
                    } else if (result.deferrable && plan.alternative) {
                        // Safe same-module quota deferral when a multi-answer numeric slot has no valid out-of-range distractor.
                        const replacementCandidates = await rows(c, z.uuid(), `SELECT i.id AS value FROM exam_app.answer_plan_items i JOIN exam_app.question_slots q ON q.id=i.slot_id WHERE i.plan_id=$1 AND q.module_id=$2 AND i.action='original' AND q.current_revision_id IS NULL AND q.skipped_at IS NULL AND q.id<>$3 ORDER BY q.position`, [plan.planId, plan.moduleId, job.slotId]);
                        const target = replacementCandidates.length ? replacementCandidates[parseInt(hash(plan.seed + ':defer:' + job.slotId).slice(0, 8), 16) % replacementCandidates.length] : undefined;
                        if (target) {
                            await exchangePlan(c, plan, plan.id, target);
                            reason = 'deferred';
                            mode = 'original';
                            notAppliedReason = null;
                        } else {
                            notAppliedReason = result.reason;
                        }
                    } else {
                        notAppliedReason = result.reason;
                    }
                } else {
                    notAppliedReason = '当前作答结构不支持安全构造模拟选项。';
                }
            }
            if (notAppliedReason) reason = 'unavailable';
            if (decision?.apply && decision.donor && simulated) {
                await exchangePlan(c, plan, decision.donor, plan.id);
                mode = 'practice_simulation';
            }
            const presentationId = randomUUID();
            await c.query('INSERT INTO exam_app.answer_presentations(id,slot_id,student_id,source_run_id,plan_item_id,mode,response_kind,answer_text,selected_options,is_simulated,policy_applied,not_applied_reason,display_verified,simulation_decision,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11,$12,$13,clock_timestamp())', [presentationId, job.slotId, job.studentId, job.id, plan.id, mode, responseKind, answer, selected ? JSON.stringify(selected) : null, simulated, notAppliedReason, !simulated && outcome.verified, reason]);
            await c.query('UPDATE exam_app.question_slots SET published_presentation_id=$2,completed_once_at=coalesce(completed_once_at,now()),version=version+1 WHERE id=$1', [job.slotId, presentationId]);
            await c.query('UPDATE exam_app.question_slots SET published_review_id=NULL WHERE id=$1', [job.slotId]);
            await advanceCursor(c, job.attemptId, job.slotId);
            // Notify only when the published answer differs from the provisional one the
            // student was shown. A matching verification result stays silent.
            if (draft && (draft.answerText !== answer || JSON.stringify(draft.selectedOptions ?? null) !== JSON.stringify(selected ?? null)))
                await c.query('INSERT INTO exam_app.answer_revisions(id,slot_id,attempt_id,student_id,revision_id,run_id) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(run_id) DO NOTHING', [randomUUID(), job.slotId, job.attemptId, job.studentId, job.revisionId, job.id]);
        }
        if (completed && outcome?.verified) {
            await c.query("UPDATE exam_app.verification_incidents SET resolved_at=now(),resolution='ai_pass' WHERE slot_id=$1 AND resolved_at IS NULL", [job.slotId]);
        } else {
            const reason = outcome?.status === 'completed' ? !responseKind ? 'response_mismatch' : outcome.verification?.verdict === 'fail' ? 'verification_failed' : outcome.verification?.verdict === 'unknown' ? 'verification_unknown' : 'verification_unavailable' : outcome?.status === 'needs_clarification' ? 'image_incomplete' : 'answer_failed';
            await openIncident(c, job.slotId, job.revisionId, job.id, reason);
        }
        await event(c, job.attemptId, 'run.finished');
        return true;
    });
}
export async function cancelJob(pool: pg.Pool, actor: ExamUser, runId: string) {
    return tx(pool, async (c) => {
        const attemptId = await one(c, z.uuid(), 'SELECT q.attempt_id AS value FROM exam_app.answer_runs r JOIN exam_app.question_slots q ON q.id=r.slot_id WHERE r.id=$1', [runId]);
        await scope(c, actor, await attemptAssignment(c, attemptId), true);
        await c.query('SELECT id FROM exam_app.exam_attempts WHERE id=$1 FOR UPDATE', [attemptId]);
        await c.query('DELETE FROM exam_app.answer_drafts WHERE run_id=$1', [runId]);
        const changed = await c.query(`UPDATE exam_app.answer_runs SET status='cancelled',cancel_requested_at=now(),finished_at=now(),error_code='CANCELLED' WHERE id=$1 AND finished_at IS NULL`, [runId]);
        if (changed.rowCount) {
            await event(c, attemptId, 'run.cancelled');
            await audit(c, actor.id, 'run.cancel', runId, 'run');
        }
        return { ok: true };
    });
}
export async function recoverJobs(pool: pg.Pool) {
    return tx(pool, async (c) => {
        const lost = await rows(c, z.object({ id: z.uuid(), attemptId: z.uuid() }), `SELECT jsonb_build_object('id',r.id,'attemptId',q.attempt_id) AS value FROM exam_app.answer_runs r JOIN exam_app.question_slots q ON q.id=r.slot_id JOIN exam_app.exam_attempts x ON x.id=q.attempt_id JOIN exam_app.exam_assignments a ON a.id=x.assignment_id JOIN exam_app.exam_sittings s ON s.id=a.sitting_id JOIN exam_app.users u ON u.id=r.student_id WHERE r.finished_at IS NULL AND ((r.status<>'queued' AND r.lease_expires_at<now()) OR NOT ${jobWindow} OR u.state<>'active' OR a.state='revoked' OR s.state<>'published') ORDER BY q.attempt_id,r.id LIMIT 100`);
        let recovered = 0;
        for (const job of lost) {
            // Match submission/finish lock order; a renewed lease must be checked again.
            await c.query('SELECT id FROM exam_app.exam_attempts WHERE id=$1 FOR UPDATE', [job.attemptId]);
            const changed = await c.query(`UPDATE exam_app.answer_runs r SET status='interrupted',finished_at=now(),error_code='WORKER_LOST' FROM exam_app.question_slots q,exam_app.exam_attempts x,exam_app.exam_assignments a,exam_app.exam_sittings s,exam_app.users u WHERE r.id=$1 AND r.finished_at IS NULL AND q.id=r.slot_id AND x.id=q.attempt_id AND a.id=x.assignment_id AND s.id=a.sitting_id AND u.id=r.student_id AND ((r.status<>'queued' AND r.lease_expires_at<now()) OR NOT ${jobWindow} OR u.state<>'active' OR a.state='revoked' OR s.state<>'published')`, [job.id]);
            if (!changed.rowCount) continue;
            recovered++;
            await c.query('DELETE FROM exam_app.answer_drafts WHERE run_id=$1', [job.id]);
            const slot = (await rows(c, z.object({ slotId: z.uuid(), revisionId: z.uuid() }), `SELECT jsonb_build_object('slotId',slot_id,'revisionId',revision_id) AS value FROM exam_app.answer_runs WHERE id=$1 AND id=(SELECT current_run_id FROM exam_app.question_slots WHERE id=slot_id)`, [job.id]))[0];
            if (slot) await openIncident(c, slot.slotId, slot.revisionId, job.id, 'interrupted');
            await event(c, job.attemptId, 'run.interrupted');
        }
        await c.query(`UPDATE exam_app.model_call_attempts SET status='unknown',finished_at=now() WHERE id IN (SELECT holder_call_id FROM exam_app.execution_permits WHERE lease_expires_at<now()) AND status='started'`);
        await c.query(`UPDATE exam_app.execution_permits SET holder_call_id=NULL,lease_token=NULL,lease_expires_at=NULL WHERE lease_expires_at<now()`);
        await c.query(`DELETE FROM exam_app.login_throttle WHERE window_start<now()-interval '1 day'`);
        return recovered;
    });
}

export async function jobVerificationTarget(pool: pg.Pool, job: ExamJob) {
    if (job.purpose !== 'verify' || !job.sourceRunId) return undefined;
    return one(pool, AnswerCandidateSchema, `SELECT o.outcome->'candidate' AS value FROM exam_app.run_results o JOIN exam_app.answer_runs r ON r.id=o.run_id WHERE o.run_id=$1 AND r.revision_id=$2 AND o.slot_id=$3 AND o.student_id=$4 AND o.outcome->>'status'='completed'`, [job.sourceRunId, job.revisionId, job.slotId, job.studentId]);
}
