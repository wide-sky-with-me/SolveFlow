import { DifficultySchema } from '@solveflow/contracts/agent';
import { questionLevel, FREE_BATCH_TEMPLATE_ID } from '@solveflow/contracts/managed-exam';
// Decision: .agents/notes/implemented/architecture/2026-12-05-simulation-staff-visibility.md
// Decision: .agents/notes/implemented/architecture/2026-11-09-managed-backend-performance.md
import { pinRunModelService } from './exam-model-services.js';
// Decision: .agents/notes/implemented/architecture/2026-11-05-exam-client-recovery.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-teacher-question-actions.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-exam-answer-presentation.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-exam-review-hardening.md
// Decision: .agents/notes/implemented/architecture/2026-11-02-managed-exam-foundation.md
import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { minimumMark, pointReport, PointPlansSchema, EXAM_MATERIAL_COUNT, EXAM_QUESTION_IMAGE_BYTES, ExamAttemptSchema, ExamDetailSchema, ExamEventsSchema, ExamSubmissionSchema, ExamTemplateSchema, ExamSlotSchema, type ExamUser } from '@solveflow/contracts/managed-exam';
import { assignmentAccessSql, audit, conflict, event, forbidden, hash, isAdmin, one, rows, scope, tx, type Queryable } from './exam-store.js';
import { incidentFrom, incidentJson } from './exam-review-state.js';
import { unreadAnswerRevisions, unreadResolutions } from './exam-attention.js';
import { activityFrom, activityJson, navigateAttempt } from './exam-navigation.js';
import { expireExamAttempt, attemptTimingJson } from './exam-timing.js';
import { templateJson } from './exam-catalog.js';
import { currentSimulationVersion } from './exam-simulation.js';
const settingsSchema = z.object({ pointPlans:PointPlansSchema.optional(), mode: z.enum(['original', 'practice_simulation']), wrongCounts: z.array(z.number().int().nonnegative()) });
const slotJson = `jsonb_build_object('id',q.id,'moduleId',q.module_id,'position',q.position,'ordinal',q.ordinal,'revision',coalesce(v.revision,0),'status',CASE WHEN h.id IS NOT NULL AND h.revision_id=q.current_revision_id AND h.source_run_id IS NOT DISTINCT FROM q.current_run_id THEN 'completed' ELSE coalesce(r.status,'empty') END,'completedOnce',q.completed_once_at IS NOT NULL,'deferred',q.deferred_at IS NOT NULL,'skipped',q.skipped_at IS NOT NULL,'runId',r.id,'reviewId',CASE WHEN h.revision_id=q.current_revision_id THEN h.id ELSE NULL END,'errorCode',r.error_code,'draft',CASE WHEN d.run_id IS NULL OR d.run_id IS DISTINCT FROM q.current_run_id OR r.finished_at IS NOT NULL THEN NULL ELSE jsonb_build_object('answer',d.answer_text,'selectedOptions',d.selected_options,'createdAt',d.created_at) END,'presentation',CASE WHEN h.id IS NOT NULL AND h.revision_id=q.current_revision_id THEN jsonb_build_object('answer',h.answer_text,'selectedOptions',h.selected_options,'simulated',false,'verified',false,'humanConfirmed',true,'notAppliedReason',NULL) WHEN p.id IS NULL THEN NULL ELSE jsonb_build_object('answer',p.answer_text,'selectedOptions',p.selected_options,'simulated',p.is_simulated,'verified',p.display_verified,'notAppliedReason',CASE WHEN q.student_id<>$2 THEN p.not_applied_reason END) END,'images',coalesce((SELECT jsonb_agg(jsonb_build_object('id',i.asset_id,'role',i.role) ORDER BY i.role DESC,i.position) FROM exam_app.revision_images i JOIN exam_app.media_assets a ON a.id=i.asset_id AND a.state='ready' WHERE i.revision_id=q.current_revision_id),'[]'::jsonb),'pendingMaterials',coalesce((SELECT jsonb_agg(jsonb_build_object('id',pm.asset_id) ORDER BY pm.position,pm.created_at) FROM exam_app.slot_pending_materials pm JOIN exam_app.media_assets ma ON ma.id=pm.asset_id AND ma.state='ready' WHERE pm.slot_id=q.id),'[]'::jsonb))`;
export const slotFrom = `exam_app.question_slots q LEFT JOIN exam_app.question_revisions v ON v.id=q.current_revision_id LEFT JOIN exam_app.answer_runs r ON r.id=q.current_run_id LEFT JOIN exam_app.answer_presentations p ON p.id=q.published_presentation_id AND EXISTS(SELECT 1 FROM exam_app.answer_runs pr WHERE pr.id=p.source_run_id AND pr.revision_id=q.current_revision_id) LEFT JOIN exam_app.teacher_reviews h ON h.id=q.published_review_id LEFT JOIN exam_app.answer_drafts d ON d.slot_id=q.id AND d.student_id=q.student_id`;
// Writers hold the attempt lock and timestamp the actual publication, not transaction start.
const latestAnswerSlot = `(SELECT q.id FROM ${slotFrom} WHERE q.attempt_id=x.id AND ((h.id IS NOT NULL AND h.revision_id=q.current_revision_id) OR p.id IS NOT NULL) ORDER BY CASE WHEN h.id IS NOT NULL AND h.revision_id=q.current_revision_id THEN h.created_at ELSE p.created_at END DESC,q.ordinal DESC LIMIT 1)`;
export async function startAttempt(pool: pg.Pool, actor: ExamUser, assignmentId: string) {
    return tx(pool, async (c) => {
        await scope(c, actor, assignmentId, true);
        await c.query('SELECT id FROM exam_app.users WHERE id=$1 FOR UPDATE', [actor.id]);
        // Release the single-active-attempt constraint without discarding old jobs or reviews.
        const expired = await rows(c, z.uuid(), `SELECT x.id AS value FROM exam_app.exam_attempts x JOIN exam_app.exam_assignments a ON a.id=x.assignment_id JOIN exam_app.exam_sittings s ON s.id=a.sitting_id WHERE x.student_id=$1 AND x.state IN ('in_progress','completed') AND x.ended_at IS NULL AND (a.closes_at<=now() OR a.state='revoked' OR s.state IN ('closed','cancelled')) ORDER BY x.id FOR UPDATE OF x`, [actor.id]);
        for (const expiredId of expired) {
            await c.query(`UPDATE exam_app.exam_attempts x SET state='closed',finished_at=coalesce(x.finished_at,now()),ended_at=greatest(x.started_at,least(now(),a.closes_at)),end_reason=CASE WHEN a.closes_at<=now() THEN 'deadline' ELSE 'system' END,version=x.version+1 FROM exam_app.exam_assignments a WHERE x.id=$1 AND a.id=x.assignment_id`, [expiredId]);
            await event(c, expiredId, 'attempt.closed');
        }
        // Wait in a separate statement: a join evaluated before a row-lock wait can
        // otherwise retain the old sitting template after a structural edit commits.
        // Decision: .agents/notes/implemented/architecture/2026-11-07-exam-event-hierarchy.md
        await c.query('SELECT id FROM exam_app.exam_assignments WHERE id=$1 FOR UPDATE', [assignmentId]);
        const assignment = await one(c, z.object({ studentId: z.uuid(), templateId: z.uuid(), settings: settingsSchema, policyId: z.uuid(), approvedBy: z.uuid().nullable(), allowed: z.boolean() }), `SELECT jsonb_build_object('studentId',a.student_id,'templateId',s.template_id,'settings',a.settings_snapshot,'policyId',p.id,'approvedBy',p.approved_by,'allowed',a.state='assigned' AND s.state='published' AND now()>=a.opens_at AND (a.closes_at IS NULL OR now()<a.closes_at)) AS value FROM exam_app.exam_assignments a JOIN exam_app.exam_sittings s ON s.id=a.sitting_id JOIN exam_app.delivery_policies p ON p.assignment_id=a.id WHERE a.id=$1 AND p.state IN ('approved','frozen') ORDER BY p.version DESC LIMIT 1 FOR UPDATE OF a`, [assignmentId]);
        const existing = await rows(c, z.uuid(), 'SELECT id AS value FROM exam_app.exam_attempts WHERE assignment_id=$1 ORDER BY attempt_no DESC LIMIT 1', [assignmentId]);
        if (existing[0])
            return { id: existing[0] };
        if (!assignment.allowed)
            throw conflict('当前不在可进入的考试时间内。');
        const active = await one(c, z.boolean(), `SELECT EXISTS(SELECT 1 FROM exam_app.exam_attempts WHERE student_id=$1 AND state IN ('in_progress','completed') AND ended_at IS NULL) AS value`, [actor.id]);
        if (active)
            throw conflict('请先结束当前进行中的考试。');
        const template = await one(c, ExamTemplateSchema, `SELECT ${templateJson} AS value FROM exam_app.exam_templates t WHERE id=$1`, [assignment.templateId]);
        const id = randomUUID(), seed = randomBytes(32), planId = randomUUID();
        await c.query(`INSERT INTO exam_app.exam_attempts(id,assignment_id,student_id,attempt_no,template_id,delivery_policy_id,template_snapshot,state,started_at) VALUES($1,$2,$3,1,$4,$5,$6,'in_progress',now())`, [id, assignmentId, actor.id, template.id, assignment.policyId, JSON.stringify(template)]);
        await c.query(`INSERT INTO exam_app.answer_plans(id,attempt_id,student_id,policy_id,version,seed,allocation,confidence,proposed_by,state,approved_by,frozen_at,simulation_version) VALUES($1,$2,$3,$4,1,$5,$6,'estimate','deterministic','frozen',$7,now(),$8)`, [planId, id, actor.id, assignment.policyId, seed, JSON.stringify(assignment.settings), assignment.approvedBy, currentSimulationVersion]);
        const templateModules = await rows(c, z.object({id:z.uuid(),position:z.number().int()}), "SELECT jsonb_build_object('id',id,'position',position) AS value FROM exam_app.template_modules WHERE template_id=$1 ORDER BY position", [template.id]);
        const moduleIds = new Map(templateModules.map(module => [module.position,module.id]));
        const modules: {id:string;template_module_id:string;position:number;section_code:string;title:string;question_count:number;rules_snapshot:unknown;state:string}[] = [];
        const slots: {id:string;module_id:string;position:number;ordinal:number;plan_item_id:string;action:string}[] = [];
        let ordinal = 0;
        for (const [i, module] of template.modules.entries()) {
            const moduleId = randomUUID(), templateModule = moduleIds.get(i + 1);
            if (!templateModule) throw new Error('TEMPLATE_MODULE_MISSING');
            modules.push({id:moduleId,template_module_id:templateModule,position:i+1,section_code:module.sectionCode,title:module.title,question_count:module.questionCount,rules_snapshot:module,state:i===0?'in_progress':'available'});
            if (template.id===FREE_BATCH_TEMPLATE_ID) continue;
            const wrong = assignment.settings.mode === 'practice_simulation' ? (assignment.settings.wrongCounts[i] ?? 0) : 0;
            const selected = new Set<number>();
            for (let j = 0; j < wrong; j++) {
                const start = Math.floor(j * module.questionCount / wrong), end = Math.floor((j + 1) * module.questionCount / wrong);
                selected.add(start + 1 + parseInt(hash(seed.toString('hex') + ':' + i + ':' + j).slice(0, 8), 16) % (end - start));
            }
            for (let n = 1; n <= module.questionCount; n++) slots.push({id:randomUUID(),module_id:moduleId,position:n,ordinal:++ordinal,plan_item_id:randomUUID(),action:selected.has(n)?'simulate_alternative':'original'});
        }
        // The validated template bounds these records to 16 modules and 4,800 slots.
        await c.query(`INSERT INTO exam_app.attempt_modules(id,attempt_id,student_id,template_module_id,position,section_code,title,question_count,rules_snapshot,state,opened_at)
          SELECT m.id,$1,$2,m.template_module_id,m.position,m.section_code,m.title,m.question_count,m.rules_snapshot,m.state,CASE WHEN m.position=1 THEN now() ELSE NULL END
          FROM jsonb_to_recordset($3::jsonb) AS m(id uuid,template_module_id uuid,position integer,section_code text,title text,question_count integer,rules_snapshot jsonb,state text)`, [id,actor.id,JSON.stringify(modules)]);
        const slotRecords = JSON.stringify(slots);
        await c.query(`INSERT INTO exam_app.question_slots(id,module_id,attempt_id,student_id,position,ordinal)
          SELECT q.id,q.module_id,$1,$2,q.position,q.ordinal FROM jsonb_to_recordset($3::jsonb) AS q(id uuid,module_id uuid,position integer,ordinal integer)`, [id,actor.id,slotRecords]);
        await c.query(`INSERT INTO exam_app.answer_plan_items(id,plan_id,attempt_id,student_id,slot_id,action,initial_action)
          SELECT q.plan_item_id,$1,$2,$3,q.id,q.action,q.action FROM jsonb_to_recordset($4::jsonb) AS q(id uuid,plan_item_id uuid,action text)`, [planId,id,actor.id,slotRecords]);
        const firstSlot = slots[0]?.id ?? null;
        await c.query('UPDATE exam_app.exam_attempts SET next_slot_id=$2 WHERE id=$1', [id, firstSlot]);
        await c.query(`UPDATE exam_app.delivery_policies SET state='frozen' WHERE id=$1`, [assignment.policyId]);
        await event(c, id, 'attempt.started');
        await audit(c, actor.id, 'attempt.start', id, 'attempt');
        return { id };
    });
}
export async function attemptAssignment(db: Queryable, attemptId: string) { return one(db, z.uuid(), 'SELECT assignment_id AS value FROM exam_app.exam_attempts WHERE id=$1', [attemptId]); }
/** One indexed read still checks the current assignment before exposing a stream sequence. */
export async function attemptSequence(db: Queryable, actor: ExamUser, attemptId: string) {
    return one(db, z.coerce.number(), `SELECT stream.last_seq AS value FROM exam_app.attempt_streams stream JOIN exam_app.exam_attempts x ON x.id=stream.attempt_id JOIN exam_app.exam_assignments a ON a.id=x.assignment_id JOIN exam_app.exam_sittings s ON s.id=a.sitting_id WHERE x.id=$1 AND ${assignmentAccessSql}`, [attemptId,isAdmin(actor),actor.id,actor.roles.includes('manager'),actor.roles.includes('support')]);
}
const staffPlanSchema = ExamSlotSchema.pick({
    id: true, planAction: true, initialPlanAction: true, simulationDecision: true, difficulty: true,
    originalSelectedOptions: true, originalResponseValue: true,
});
async function staffPlans(c: pg.PoolClient, attemptId: string, slotId?: string) {
    const result = await rows(c, staffPlanSchema, `SELECT jsonb_strip_nulls(jsonb_build_object(
        'id',i.slot_id,'planAction',i.action,'initialPlanAction',i.initial_action,
        'simulationDecision',CASE WHEN rr.id IS NOT NULL THEN pr.simulation_decision END,
        'difficulty',o.outcome#>'{candidate,difficulty}',
        'originalSelectedOptions',CASE WHEN i.action='simulate_alternative' THEN o.outcome#>'{candidate,selectedOptions}' END,
        'originalResponseValue',CASE WHEN i.action='simulate_alternative' AND
            length(trim(o.outcome#>>'{candidate,responseValue}')) BETWEEN 1 AND 80
            THEN trim(o.outcome#>>'{candidate,responseValue}') END)) AS value
        FROM exam_app.answer_plan_items i JOIN exam_app.question_slots q ON q.id=i.slot_id
        LEFT JOIN exam_app.answer_presentations pr ON pr.id=q.published_presentation_id
        LEFT JOIN exam_app.answer_runs rr ON rr.id=pr.source_run_id AND rr.revision_id=q.current_revision_id
        LEFT JOIN exam_app.run_results o ON o.run_id=rr.id
        WHERE i.attempt_id=$1 AND ($2::uuid IS NULL OR i.slot_id=$2) AND i.plan_id=(
            SELECT id FROM exam_app.answer_plans WHERE attempt_id=$1 AND state='frozen' ORDER BY version DESC LIMIT 1)`,
    [attemptId, slotId ?? null]);
    return new Map(result.map(({ id, ...plan }) => [id, plan]));
}

// Decision: .agents/notes/implemented/rendering/2026-11-07-non-choice-answer-values.md
export async function snapshot(pool: pg.Pool, actor: ExamUser, attemptId: string, options: {answerValues?: boolean} = {}) {
    await tx(pool, async c => {
        await scope(c, actor, await attemptAssignment(c, attemptId));
        await expireExamAttempt(c, attemptId);
    });
    return tx(pool, async (c) => {
        await scope(c, actor, await attemptAssignment(c, attemptId));
        let value = await one(c, ExamAttemptSchema, `SELECT jsonb_build_object('id',x.id,'assignmentId',a.id,'studentId',x.student_id,'studentName',u.display_name,'title',s.title,'exam',x.template_snapshot->>'exam','state',x.state,'timing',${attemptTimingJson},'opensAt',a.opens_at,'closesAt',a.closes_at,'nextSlotId',x.next_slot_id,'latestAnswerSlotId',${latestAnswerSlot},'viewedSlotId',x.viewed_slot_id,'navigationVersion',x.navigation_version,'activity',coalesce((SELECT jsonb_agg(h.value ORDER BY h.navigation_version DESC) FROM (SELECT ${activityJson} AS value,n.navigation_version FROM ${activityFrom} WHERE n.attempt_id=x.id ORDER BY n.navigation_version DESC LIMIT 30) h),'[]'::jsonb),'lastSeq',coalesce((SELECT last_seq FROM exam_app.attempt_streams WHERE attempt_id=x.id),0),'simulation',p.mode='practice_simulation','resolutions',${unreadResolutions},'answerRevisions',${unreadAnswerRevisions},'alerts',coalesce((SELECT jsonb_agg(${incidentJson} ORDER BY i.opened_at,q.ordinal) FROM ${incidentFrom} WHERE i.attempt_id=x.id AND i.resolved_at IS NULL),'[]'::jsonb),'modules',(SELECT jsonb_agg((m.rules_snapshot || jsonb_build_object('id',m.id,'position',m.position,'state',m.state)) ORDER BY m.position) FROM exam_app.attempt_modules m WHERE m.attempt_id=x.id),'slots',coalesce((SELECT jsonb_agg(${slotJson} ORDER BY q.ordinal) FROM ${slotFrom} WHERE q.attempt_id=x.id),'[]'::jsonb)) || CASE WHEN x.template_id='${FREE_BATCH_TEMPLATE_ID}' THEN '{"freeBatch":true}'::jsonb ELSE '{}'::jsonb END AS value FROM exam_app.exam_attempts x JOIN exam_app.exam_assignments a ON a.id=x.assignment_id JOIN exam_app.exam_sittings s ON s.id=a.sitting_id JOIN exam_app.users u ON u.id=x.student_id JOIN exam_app.delivery_policies p ON p.id=x.delivery_policy_id WHERE x.id=$1`, [attemptId, actor.id]);
        // The internal template requires a positive module size. An empty batch has no visible module yet.
        if (value.freeBatch && !value.slots.length) value.modules = [];
        const isStaffViewer = actor.id !== value.studentId && actor.roles.some(r => r === 'admin' || r === 'manager' || r === 'support');
        if (isStaffViewer && value.simulation) {
            // Staff-only simulation projection: physically omitted from student responses.
            const plans = await staffPlans(c, attemptId);
            value = { ...value, slots: value.slots.map(slot => ({ ...slot, ...plans.get(slot.id) })) };
            if (value.modules.some(m=>m.responseKinds.some(k=>['essay','multipart','short-answer'].includes(k)))) {
                const config=await one(c, PointPlansSchema, `SELECT coalesce(allocation->'pointPlans','[]'::jsonb) AS value
                  FROM exam_app.answer_plans WHERE attempt_id=$1 AND state='frozen' ORDER BY version DESC LIMIT 1`,[attemptId]);
                if (config.length) {
                    const marks=await publishedPointMarks(c,attemptId);
                    const byId=new Map(marks.map(row=>[row.id,row.marks]));
                    const {slots,modules,exam}=value;
                    value.pointReports=config.map(plan=>{
                        const mod=modules.find(m=>m.code===plan.module);
                        const scores=Array.from({length:plan.rows.length},(_,i)=>{
                            const slot=slots.find(s=>s.moduleId===mod?.id && s.position===i+1);
                            return slot && byId.get(slot.id);
                        });
                        return pointReport(plan,scores,minimumMark(exam));
                    });
                }
            }
        }
        if (!options.answerValues) return value;
        const ids = value.slots.filter(slot => slot.presentation && !slot.presentation.humanConfirmed && !slot.presentation.simulated && !slot.presentation.selectedOptions?.length).map(slot => slot.id);
        if (!ids.length) return value;
        // Read from the exact published run in this consistent snapshot. Manual
        // answers and replaced materials must never inherit an older AI value.
        const values = await rows(c, z.object({slotId:z.uuid(),responseValue:z.string().trim().min(1).max(80)}), `SELECT jsonb_build_object('slotId',q.id,'responseValue',o.outcome#>>'{candidate,responseValue}') AS value FROM exam_app.question_slots q JOIN exam_app.answer_presentations p ON p.id=q.published_presentation_id JOIN exam_app.answer_runs r ON r.id=p.source_run_id AND r.revision_id=q.current_revision_id JOIN exam_app.run_results o ON o.run_id=r.id WHERE q.id=ANY($1::uuid[]) AND q.student_id=$2 AND o.outcome#>>'{candidate,kind}'='answer' AND coalesce(o.outcome#>>'{candidate,problem,response,type}','') IN ('','numeric','short-answer') AND jsonb_typeof(o.outcome#>'{candidate,responseValue}')='string' AND length(trim(o.outcome#>>'{candidate,responseValue}')) BETWEEN 1 AND 80`, [ids,value.studentId]);
        const bySlot = new Map(values.map(item => [item.slotId,item.responseValue]));
        return {...value, slots:value.slots.map(slot => {
            const responseValue = bySlot.get(slot.id);
            return responseValue && slot.presentation ? {...slot,presentation:{...slot.presentation,responseValue}} : slot;
        })};
    }, true);
}
// The next question and the staff report must agree on which reviews still count.
// A rewritten presentation is graded on its own text. Never count simulated choices.
export async function publishedPointMarks(c:Queryable,attemptId:string,slotId?:string) {
    return rows(c,z.object({id:z.uuid(),position:z.number().int().positive(),marks:z.unknown()}),
        `SELECT jsonb_build_object('id',q.id,'position',q.position,'marks',o.outcome#>'{verification,marks}') AS value
         FROM exam_app.question_slots q JOIN exam_app.answer_presentations p ON p.id=q.published_presentation_id
         JOIN exam_app.answer_runs r ON r.id=p.source_run_id AND r.revision_id=q.current_revision_id AND r.id=q.current_run_id
         JOIN exam_app.run_results o ON o.run_id=r.id
         WHERE q.attempt_id=$1 AND q.published_review_id IS NULL
         AND ($2::uuid IS NULL OR q.module_id=(SELECT module_id FROM exam_app.question_slots WHERE id=$2 AND attempt_id=$1))
         AND (NOT p.is_simulated OR EXISTS (
             SELECT 1 FROM exam_app.answer_plan_items pi
             JOIN exam_app.answer_plans ap ON ap.id=pi.plan_id AND ap.state='frozen'
             JOIN exam_app.attempt_modules m ON m.id=q.module_id
             CROSS JOIN LATERAL jsonb_array_elements(ap.allocation->'pointPlans') AS plan(config)
             WHERE pi.id=p.plan_item_id AND plan.config->>'module'=m.rules_snapshot->>'code'
               AND plan.config ? 'rewriteTolerance'
         ))
         AND o.outcome#>>'{verification,verdict}' IN ('pass','fail') AND o.outcome#>'{verification,marks}' IS NOT NULL`,
         [attemptId,slotId??null]);
}

const ratedDetail = ExamDetailSchema.extend({ rating: DifficultySchema.nullable() });
export async function slotDetail(pool: pg.Pool, actor: ExamUser, slotId: string, includeLevel = false) {
    return tx(pool, async (c) => {
        const meta = await one(c, z.object({ attemptId: z.uuid(), studentId: z.uuid() }), `SELECT jsonb_build_object('attemptId',attempt_id,'studentId',student_id) AS value FROM exam_app.question_slots WHERE id=$1`, [slotId]);
        await scope(c, actor, await attemptAssignment(c, meta.attemptId));
        const {rating, ...value} = await one(c, ratedDetail, `SELECT jsonb_build_object('slot',${slotJson},
            'rating',CASE WHEN $3 AND p.display_verified AND NOT p.is_simulated THEN
                (SELECT res.outcome#>'{candidate,difficulty}' FROM exam_app.run_results res WHERE res.run_id=p.source_run_id) END,
            'problem',o.outcome#>'{candidate,problem}','outcome',CASE WHEN p.is_simulated AND q.student_id=$2 THEN NULL
            WHEN q.student_id=$2 THEN o.outcome #- '{candidate,difficulty}' #- '{candidate,plausibleWrongValues}' #- '{candidate,hasMultipleValidAnswers}' #- '{verification,marks}' #- '{verification,feedback}'
            ELSE o.outcome END,'humanReviews',(SELECT coalesce(jsonb_agg(value ORDER BY created_at DESC),'[]'::jsonb) FROM (SELECT t.created_at,jsonb_build_object('id',t.id,'revision',rv.revision,'teacherName',tu.display_name,'answer',t.answer_text,'selectedOptions',t.selected_options,'note',t.note,'createdAt',t.created_at) AS value FROM exam_app.teacher_reviews t JOIN exam_app.users tu ON tu.id=t.actor_id JOIN exam_app.question_revisions rv ON rv.id=t.revision_id WHERE t.slot_id=q.id ORDER BY t.created_at DESC LIMIT 100) reviews),'revisions',(SELECT coalesce(jsonb_agg(value ORDER BY revision DESC),'[]'::jsonb) FROM (SELECT revision,jsonb_build_object('revision',revision,'reason',reason,'createdAt',created_at) AS value FROM exam_app.question_revisions WHERE slot_id=q.id ORDER BY revision DESC LIMIT 100) h)) AS value FROM ${slotFrom} LEFT JOIN LATERAL(SELECT res.outcome FROM exam_app.run_results res JOIN exam_app.answer_runs rr ON rr.id=res.run_id WHERE res.slot_id=q.id AND rr.revision_id=q.current_revision_id ORDER BY res.created_at DESC LIMIT 1) o ON true WHERE q.id=$1`, [slotId, actor.id, includeLevel]);
        const level = questionLevel(rating);
        if (value.slot.status === 'completed' && value.slot.presentation?.verified && level) value.questionLevel = level;
        const isStaffViewer = actor.id !== meta.studentId && actor.roles.some(r => r === 'admin' || r === 'manager' || r === 'support');
        if (!isStaffViewer) return value;
        const plans = await staffPlans(c, meta.attemptId, slotId);
        return { ...value, slot: { ...value.slot, ...plans.get(slotId) } };
    }, true);
}
export async function enterModule(pool: pg.Pool, actor: ExamUser, moduleId: string) {
    const target = await one(pool, z.object({ attemptId: z.uuid(), version: z.coerce.number() }), `SELECT jsonb_build_object('attemptId',m.attempt_id,'version',x.navigation_version) AS value FROM exam_app.attempt_modules m JOIN exam_app.exam_attempts x ON x.id=m.attempt_id WHERE m.id=$1`, [moduleId]);
    await scope(pool, actor, await attemptAssignment(pool, target.attemptId), true);
    const alreadyHere = await one(pool, z.boolean(), 'SELECT EXISTS(SELECT 1 FROM exam_app.exam_attempts x JOIN exam_app.question_slots q ON q.id=x.next_slot_id WHERE x.id=$1 AND q.module_id=$2) AS value', [target.attemptId, moduleId]);
    if (alreadyHere) return { id: target.attemptId };
    const result = await navigateAttempt(pool, actor, target.attemptId, { requestId: randomUUID(), expectedVersion: target.version, action: 'select_module', moduleId });
    return { id: result.id };
}
/** Read only: resolve an uncertain response without dispatching another paid job. */
export async function submissionReceipt(pool: pg.Pool, actor: ExamUser, slotId: string, requestId: string) {
    return tx(pool, async c => {
        const attemptId = await one(c, z.uuid(), 'SELECT attempt_id AS value FROM exam_app.question_slots WHERE id=$1', [slotId]);
        await scope(c, actor, await attemptAssignment(c, attemptId), true);
        // Wait for a submission already writing this attempt; never interpret an uncommitted row as a receipt.
        await c.query('SELECT id FROM exam_app.exam_attempts WHERE id=$1 FOR SHARE', [attemptId]);
        await scope(c, actor, await attemptAssignment(c, attemptId), true);
        const found = await rows(c, z.uuid(), 'SELECT id AS value FROM exam_app.answer_runs WHERE slot_id=$1 AND student_id=$2 AND client_request_id=$3', [slotId, actor.id, requestId]);
        return { runId: found[0] ?? null };
    });
}
export async function submit(pool: pg.Pool, actor: ExamUser, slotId: string, raw: unknown) {
    const input = ExamSubmissionSchema.parse(raw);
    return tx(pool, async (c) => {
        const attemptId = await one(c, z.uuid(), 'SELECT attempt_id AS value FROM exam_app.question_slots WHERE id=$1', [slotId]);
        await scope(c, actor, await attemptAssignment(c, attemptId), true);
        await c.query('SELECT id FROM exam_app.exam_attempts WHERE id=$1 FOR UPDATE', [attemptId]);
        const digest = hash(JSON.stringify({ slotId, ...input }));
        const previous = await rows(c, z.object({ hash: z.string(), response: z.object({ runId: z.uuid() }) }), `SELECT jsonb_build_object('hash',input_sha256,'response',response) AS value FROM exam_app.idempotency_requests WHERE actor_id=$1 AND operation='submission' AND request_id=$2`, [actor.id, input.requestId]);
        if (previous[0]) {
            if (previous[0].hash !== digest)
                throw conflict('同一请求标识不能用于不同内容。');
            return previous[0].response;
        }
        const current = await one(c, z.object({ revision: z.number(), revisionId: z.uuid().nullable(), runId: z.uuid().nullable(), nextSlotId: z.uuid().nullable(), allowed: z.boolean() }), `SELECT jsonb_build_object('revision',coalesce(v.revision,0),'revisionId',v.id,'runId',q.current_run_id,'nextSlotId',x.next_slot_id,'allowed',x.ended_at IS NULL AND x.state IN ('in_progress','completed') AND a.state IN ('assigned','completed') AND s.state='published' AND now()>=a.opens_at AND (a.closes_at IS NULL OR now()<a.closes_at)) AS value FROM exam_app.question_slots q JOIN exam_app.exam_attempts x ON x.id=q.attempt_id JOIN exam_app.exam_assignments a ON a.id=x.assignment_id JOIN exam_app.exam_sittings s ON s.id=a.sitting_id LEFT JOIN exam_app.question_revisions v ON v.id=q.current_revision_id WHERE q.id=$1 FOR UPDATE OF q`, [slotId]);
        if (!current.allowed)
            throw conflict('当前不在可提交的考试时间内。');
        if (current.revision !== input.expectedRevision)
            throw conflict('题图已更新，请同步后重试。');
        if (input.kind === 'initial' && current.revision !== 0)
            throw conflict('本题已拍摄，请选择重拍。');
        if (input.kind !== 'initial' && current.revision === 0)
            throw conflict('请先拍摄当前题。');
        const added = await rows(c, z.object({ id: z.uuid(), size: z.coerce.number() }), `SELECT jsonb_build_object('id',id,'size',byte_size) AS value FROM exam_app.media_assets WHERE id=ANY($1::uuid[]) AND owner_user_id=$2 AND variant='model' AND state='ready' FOR SHARE`, [input.assetIds, actor.id]);
        if (added.length !== input.assetIds.length)
            throw forbidden();
        const old = input.kind === 'supplement' ? await rows(c, z.object({ id: z.uuid(), role: z.enum(['primary', 'material']), size: z.coerce.number() }), `SELECT jsonb_build_object('id',m.id,'role',i.role,'size',m.byte_size) AS value FROM exam_app.revision_images i JOIN exam_app.media_assets m ON m.id=i.asset_id WHERE i.revision_id=$1 AND m.state='ready' ORDER BY i.role DESC,i.position`, [current.revisionId]) : [];
        const preattached = input.kind === 'initial' ? await rows(c, z.object({ id: z.uuid(), size: z.coerce.number() }), `SELECT jsonb_build_object('id',m.id,'size',m.byte_size) AS value FROM exam_app.slot_pending_materials pm JOIN exam_app.media_assets m ON m.id=pm.asset_id WHERE pm.slot_id=$1 AND m.state='ready' ORDER BY pm.position,pm.created_at FOR SHARE OF m`, [slotId]) : [];
        const directIds = new Set(input.assetIds);
        const images = [
            ...old.map(v => ({ id: v.id, role: v.role, size: v.size })),
            ...input.assetIds.map((id, i) => ({ id, role: input.kind === 'supplement' || i > 0 ? 'material' as const : 'primary' as const, size: added.find(v => v.id === id)?.size ?? 0 })),
            ...preattached.filter(v => !directIds.has(v.id)).map(v => ({ id: v.id, role: 'material' as const, size: v.size })),
        ];
        if (new Set(images.map(v => v.id)).size !== images.length || images.length > EXAM_MATERIAL_COUNT + 1 || images.filter(v => v.role === 'primary').length !== 1 || images.reduce((sum, v) => sum + v.size, 0) > EXAM_QUESTION_IMAGE_BYTES)
            throw conflict('主图和补图合计最多8张、8MiB，请减少图片或重拍。');
        if (current.runId)
            await c.query(`UPDATE exam_app.answer_runs SET status='cancelled',cancel_requested_at=now(),finished_at=now(),error_code='SUPERSEDED' WHERE id=$1 AND finished_at IS NULL`, [current.runId]);
        const runId = await queueRevision(c,actor,slotId,current.revision+1,input.kind,input.requestId,images);
        if (input.kind === 'initial' && preattached.length)
            await c.query('DELETE FROM exam_app.slot_pending_materials WHERE slot_id=$1', [slotId]);
        await c.query(`INSERT INTO exam_app.idempotency_requests(actor_id,operation,request_id,input_sha256,status,response_status,response,expires_at) VALUES($1,'submission',$2,$3,'completed',202,$4,now()+interval '180 days')`, [actor.id, input.requestId, digest, JSON.stringify({ runId })]);
        await c.query('UPDATE exam_app.exam_attempts SET viewed_slot_id=coalesce(viewed_slot_id,$2) WHERE id=$1', [attemptId, slotId]);
        await event(c, attemptId, 'slot.submitted');
        return { runId };
    });
}
export async function events(pool: pg.Pool, actor: ExamUser, attemptId: string, after: number) {
    return tx(pool, async (c) => {
        await scope(c, actor, await attemptAssignment(c, attemptId));
        const stream = await one(c, z.object({ last: z.coerce.number(), min: z.coerce.number() }), `SELECT jsonb_build_object('last',last_seq,'min',min_retained_seq) AS value FROM exam_app.attempt_streams WHERE attempt_id=$1`, [attemptId]);
        const values = await rows(c, z.object({ schemaVersion: z.literal(1), attemptId: z.uuid(), seq: z.coerce.number(), type: z.string() }), `SELECT jsonb_build_object('schemaVersion',schema_version,'attemptId',attempt_id,'seq',seq,'type',event_type) AS value FROM exam_app.attempt_events WHERE attempt_id=$1 AND seq>$2 ORDER BY seq LIMIT 100`, [attemptId, after]);
        return ExamEventsSchema.parse({ events: values, lastSeq: stream.last, reset: after < stream.min || after > stream.last });
    }, true);
}

/** Shared by normal photo submissions and newly inserted batch questions. */
export async function queueRevision(c:pg.PoolClient,actor:ExamUser,slotId:string,revision:number,
    kind:'initial'|'retake'|'supplement',requestId:string,images:readonly {id:string;role:'primary'|'material'}[]) {
    const revisionId = randomUUID(), runId = randomUUID();
    await c.query('INSERT INTO exam_app.question_revisions(id,slot_id,student_id,revision,reason,input_sha256,created_by,sealed_at) VALUES($1,$2,$3,$4,$5,$6,$3,now())', [revisionId, slotId, actor.id, revision, kind, hash(images.map(v => v.id).join(':'))]);
    let material = 0;
    for (const image of images)
        await c.query('INSERT INTO exam_app.revision_images(revision_id,student_id,asset_id,role,position) VALUES($1,$2,$3,$4,$5)', [revisionId, actor.id, image.id, image.role, image.role === 'primary' ? 0 : ++material]);
    await c.query(`INSERT INTO exam_app.answer_runs(id,slot_id,revision_id,student_id,client_request_id,purpose,status,input_manifest,model_policy_version) VALUES($1,$2,$3,$4,$5,'solve','queued',$6,'managed-v1')`, [runId, slotId, revisionId, actor.id, requestId, JSON.stringify({ assetIds: images.map(v => v.id) })]);
    await pinRunModelService(c, runId, actor.id);
    await c.query('UPDATE exam_app.question_slots SET current_revision_id=$2,current_run_id=$3,skipped_at=NULL,deferred_at=NULL,version=version+1 WHERE id=$1', [slotId, revisionId, runId]);
    await c.query('UPDATE exam_app.verification_incidents SET revision_id=$2,source_run_id=$3,updated_at=now() WHERE slot_id=$1 AND resolved_at IS NULL', [slotId, revisionId, runId]);
    return runId;
}
