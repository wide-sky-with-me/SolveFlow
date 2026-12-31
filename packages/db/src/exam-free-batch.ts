// Decision: .agents/notes/implemented/architecture/2026-12-24-free-batch.md
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { batchImportLayout, FREE_BATCH_TEMPLATE_ID, FreeBatchEditSchema, FreeBatchImportSchema, FreeBatchResultSchema, type ExamUser } from '@solveflow/contracts/managed-exam';
import { audit, conflict, event, forbidden, hash, lockActor, one, rows, scope, tx, type Queryable } from './exam-store.js';
import { refreshExamProgress } from './exam-review-state.js';
import { attemptAssignment, queueRevision } from './exam-attempts.js';

export async function requireOpenBatch(c:Queryable,actor:ExamUser,attemptId:string) {
    await scope(c,actor,await attemptAssignment(c,attemptId),true);
    return one(c,z.object({moduleId:z.uuid(),planId:z.uuid()}),
        `SELECT jsonb_build_object('moduleId',m.id,'planId',p.id) AS value
         FROM exam_app.exam_attempts x JOIN exam_app.exam_assignments a ON a.id=x.assignment_id
         JOIN exam_app.exam_sittings s ON s.id=a.sitting_id
         JOIN exam_app.attempt_modules m ON m.attempt_id=x.id AND m.position=1
         JOIN exam_app.answer_plans p ON p.attempt_id=x.id AND p.state='frozen'
         WHERE x.id=$1 AND x.template_id=$2 AND x.student_id=$3 AND x.ended_at IS NULL
           AND x.state IN ('in_progress','completed') AND a.state IN ('assigned','completed')
           AND s.state='published' AND a.opens_at<=now() AND a.closes_at IS NULL`,
        [attemptId,FREE_BATCH_TEMPLATE_ID,actor.id]);
}

export async function importFreeBatch(pool:Pool,actor:ExamUser,attemptId:string,raw:unknown) {
    const input=FreeBatchImportSchema.parse(raw);
    const digest=hash(JSON.stringify({attemptId,...input}));
    return tx(pool,async c=>{
        await lockActor(c,actor);
        await scope(c,actor,await attemptAssignment(c,attemptId),true);
        await c.query('SELECT id FROM exam_app.exam_attempts WHERE id=$1 FOR UPDATE',[attemptId]);
        const [prior]=await rows(c,z.object({hash:z.string(),result:FreeBatchResultSchema}),
            `SELECT jsonb_build_object('hash',input_sha256,'result',response) AS value
             FROM exam_app.idempotency_requests WHERE actor_id=$1 AND operation='batch.import' AND request_id=$2`,
            [actor.id,input.requestId]);
        if(prior) {
            if(prior.hash!==digest) throw conflict('本次导入内容已变化，请重新选择。');
            return prior.result;
        }
        const {moduleId,planId}=await requireOpenBatch(c,actor,attemptId);
        const slots=await rows(c,z.object({id:z.uuid(),position:z.number()}),
            `SELECT jsonb_build_object('id',id,'position',position) AS value
             FROM exam_app.question_slots WHERE attempt_id=$1 ORDER BY ordinal FOR UPDATE`,[attemptId]);
        if(slots.length!==input.expectedCount) throw conflict('题目数量已变化，请同步并重新确认插入位置。');
        const placements=new Map(input.items.map(({beforeId},i)=>[i,beforeId]));
        if(input.items.some(item=>item.beforeId && !slots.some(slot=>slot.id===item.beforeId)))
            throw conflict('插入位置已失效，请重新选择。');
        const layout=batchImportLayout(slots,input.items.map((_,id)=>({id})),placements);
        // Only images uploaded by this student into this attempt can start new slots.
        const accepted=await c.query(`UPDATE exam_app.upload_intents i SET state='consumed'
            FROM exam_app.media_assets m WHERE i.asset_id=m.id AND i.batch_attempt_id=$1
            AND i.student_id=$2 AND i.asset_id=ANY($3::uuid[]) AND i.state='validated'
            AND i.expires_at>now() AND m.variant='model' AND m.state='ready'`,
            [attemptId,actor.id,input.items.map(item=>item.assetId)]);
        if(accepted.rowCount!==input.items.length) throw forbidden();

        // Insertions only move old positions to the right. Move the tail first to keep
        // both immediate unique constraints valid, without changing any existing ID.
        const oldPosition=new Map(slots.map(slot=>[slot.id,slot.position]));
        for(let i=layout.length-1;i>=0;i--){
            const entry=layout[i];
            if(entry?.kind==='existing' && oldPosition.get(entry.id)!==i+1)
                await c.query('UPDATE exam_app.question_slots SET position=$2,ordinal=$2 WHERE id=$1',[entry.id,i+1]);
        }
        const slotIds:string[]=[];
        for(const [i,entry] of layout.entries()){
            if(entry.kind!=='new') continue;
            const item=input.items[entry.photoId];
            if(!item) throw conflict('请检查导入顺序。');
            const slotId=randomUUID();
            await c.query(`INSERT INTO exam_app.question_slots(id,module_id,attempt_id,student_id,position,ordinal)
                VALUES($1,$2,$3,$4,$5,$5)`,[slotId,moduleId,attemptId,actor.id,i+1]);
            await c.query(`INSERT INTO exam_app.answer_plan_items(id,plan_id,attempt_id,student_id,slot_id,action,initial_action)
                VALUES($1,$2,$3,$4,$5,'original','original')`,[randomUUID(),planId,attemptId,actor.id,slotId]);
            await queueRevision(c,actor,slotId,1,'initial',randomUUID(),[{id:item.assetId,role:'primary'}]);
            slotIds.push(slotId);
        }
        await c.query(`UPDATE exam_app.attempt_modules SET question_count=$2,
            rules_snapshot=jsonb_set(rules_snapshot,'{questionCount}',to_jsonb($2::int)),
            state='in_progress',completed_at=NULL WHERE id=$1`,[moduleId,layout.length]);
        await c.query(`UPDATE exam_app.exam_attempts SET next_slot_id=coalesce(next_slot_id,$2),
            viewed_slot_id=coalesce(viewed_slot_id,$2),state='in_progress',finished_at=NULL,version=version+1 WHERE id=$1`,[attemptId,slotIds[0]]);
        await c.query(`UPDATE exam_app.exam_assignments SET state='assigned'
            WHERE id=(SELECT assignment_id FROM exam_app.exam_attempts WHERE id=$1) AND state='completed'`,[attemptId]);
        const result=FreeBatchResultSchema.parse({slotIds});
        await c.query(`INSERT INTO exam_app.idempotency_requests(actor_id,operation,request_id,input_sha256,status,response_status,response,expires_at)
            VALUES($1,'batch.import',$2,$3,'completed',202,$4,now()+interval '180 days')`,
            [actor.id,input.requestId,digest,JSON.stringify(result)]);
        await audit(c,actor.id,'attempt.batch-import',attemptId,'attempt');
        await event(c,attemptId,'slot.submitted');
        return result;
    });
}

// Decision: .agents/notes/implemented/architecture/2026-12-27-batch-actions.md
export async function editFreeBatch(pool:Pool,actor:ExamUser,attemptId:string,raw:unknown) {
    const input=FreeBatchEditSchema.parse(raw);
    const digest=hash(JSON.stringify({attemptId,...input}));
    return tx(pool,async c=>{
        await lockActor(c,actor);
        await scope(c,actor,await attemptAssignment(c,attemptId),true);
        await c.query('SELECT id FROM exam_app.exam_attempts WHERE id=$1 FOR UPDATE',[attemptId]);
        const [prior]=await rows(c,z.string(),`SELECT input_sha256 AS value FROM exam_app.idempotency_requests
            WHERE actor_id=$1 AND operation='batch.edit' AND request_id=$2`,[actor.id,input.requestId]);
        if(prior) {
            if(prior!==digest) throw conflict('本次调整内容已变化，请重新确认。');
            return {id:attemptId};
        }
        const {moduleId}=await requireOpenBatch(c,actor,attemptId);
        const ids=await rows(c,z.uuid(),`SELECT id AS value FROM exam_app.question_slots
            WHERE attempt_id=$1 ORDER BY ordinal FOR UPDATE`,[attemptId]);
        if(ids.length!==input.expectedIds.length || ids.some((id,i)=>id!==input.expectedIds[i]))
            throw conflict('批次题目或顺序已变化，请同步后重新调整。');
        const order=input.orderedIds;
        const removed=ids.filter(id=>!order.includes(id));
        if(removed.length) {
            await c.query(`UPDATE exam_app.answer_runs SET status='cancelled',cancel_requested_at=now(),
                finished_at=now(),error_code='CANCELLED' WHERE slot_id=ANY($1::uuid[]) AND finished_at IS NULL`,[removed]);
        }
        // Vacate the two unique position keys inside this transaction, then restore survivors by ID.
        // No reader can observe the intermediate layout. Removed questions retain their original links.
        await c.query(`UPDATE exam_app.question_slot_records SET position=NULL,ordinal=NULL,removed_at=now()
            WHERE attempt_id=$1 AND removed_at IS NULL`,[attemptId]);
        await c.query(`UPDATE exam_app.question_slot_records q SET position=s.n,ordinal=s.n,removed_at=NULL
            FROM unnest($2::uuid[]) WITH ORDINALITY s(id,n) WHERE q.id=s.id AND q.attempt_id=$1`,[attemptId,order]);
        // Empty batches have one hidden template module with a minimum size of one.
        await c.query(`UPDATE exam_app.attempt_modules SET question_count=$2,
            rules_snapshot=jsonb_set(rules_snapshot,'{questionCount}',to_jsonb($2::int)),
            state=CASE WHEN $3 THEN 'in_progress' ELSE state END,
            completed_at=CASE WHEN $3 THEN NULL ELSE completed_at END WHERE id=$1`,
            [moduleId,Math.max(order.length,1),!order.length]);
        await c.query(`UPDATE exam_app.exam_attempts SET
            next_slot_id=CASE WHEN next_slot_id=ANY($2::uuid[]) THEN $3 ELSE next_slot_id END,
            viewed_slot_id=CASE WHEN viewed_slot_id=ANY($2::uuid[]) THEN $3 ELSE viewed_slot_id END,
            version=version+1,navigation_version=navigation_version+1,
            state=CASE WHEN $4 THEN 'in_progress' ELSE state END,finished_at=CASE WHEN $4 THEN NULL ELSE finished_at END
            WHERE id=$1`,[attemptId,removed,order[0]??null,!order.length]);
        if(order.length) await refreshExamProgress(c,attemptId);
        else await c.query(`UPDATE exam_app.exam_assignments SET state='assigned'
            WHERE id=(SELECT assignment_id FROM exam_app.exam_attempts WHERE id=$1) AND state='completed'`,[attemptId]);
        const result={id:attemptId};
        await c.query(`INSERT INTO exam_app.idempotency_requests(actor_id,operation,request_id,input_sha256,status,response_status,response,expires_at)
            VALUES($1,'batch.edit',$2,$3,'completed',200,$4,now()+interval '180 days')`,
            [actor.id,input.requestId,digest,JSON.stringify(result)]);
        await audit(c,actor.id,'attempt.batch-edit',attemptId,'attempt');
        await event(c,attemptId,'batch.edited');
        return result;
    });
}
