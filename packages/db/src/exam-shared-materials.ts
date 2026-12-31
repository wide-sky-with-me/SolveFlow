import { FREE_BATCH_TEMPLATE_ID } from '@solveflow/contracts/managed-exam';
// Decision: .agents/notes/implemented/architecture/2026-12-05-shared-supplement-and-materials.md
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { EXAM_MATERIAL_COUNT, EXAM_QUESTION_IMAGE_BYTES, ExamSharedMaterialsResultSchema, ExamSharedMaterialsSchema, type ExamUser } from '@solveflow/contracts/managed-exam';
import { audit, conflict, event, forbidden, hash, lockActor, one, rows, scope, tx } from './exam-store.js';
import { attemptAssignment } from './exam-attempts.js';
import { pinRunModelService } from './exam-model-services.js';

export async function attachSharedMaterials(pool: pg.Pool, actor: ExamUser, attemptId: string, raw: unknown) {
    const input = ExamSharedMaterialsSchema.parse(raw);
    return tx(pool, async (c) => {
        const assignmentId = await attemptAssignment(c, attemptId);
        await scope(c, actor, assignmentId);
        await c.query('SELECT id FROM exam_app.exam_attempts WHERE id=$1 FOR UPDATE', [attemptId]);
        const digest = hash(JSON.stringify({ attemptId, ...input }));
        const previous = (await rows(c, z.object({ hash: z.string(), response: ExamSharedMaterialsResultSchema }), `SELECT jsonb_build_object('hash',input_sha256,'response',response) AS value FROM exam_app.idempotency_requests WHERE actor_id=$1 AND operation='shared-materials' AND request_id=$2`, [actor.id, input.requestId]))[0];
        if (previous) {
            if (previous.hash !== digest)
                throw conflict('同一请求标识不能用于不同共享材料内容。');
            return previous.response;
        }
        const meta = await one(c, z.object({ studentId: z.uuid(), studentAllowed: z.boolean(), staffAllowed: z.boolean() }), `SELECT jsonb_build_object('studentId',x.student_id,'studentAllowed',x.ended_at IS NULL AND x.state IN ('in_progress','completed') AND a.state IN ('assigned','completed') AND s.state='published' AND now()>=a.opens_at AND (a.closes_at IS NULL OR now()<a.closes_at),'staffAllowed',(x.template_id<>'${FREE_BATCH_TEMPLATE_ID}' OR x.ended_at IS NULL) AND u.state='active' AND a.state IN ('assigned','completed') AND s.state='published' AND ((x.ended_at IS NULL AND x.state IN ('in_progress','completed')) OR (x.ended_at IS NOT NULL OR x.state='closed' AND now()>=a.closes_at))) AS value FROM exam_app.exam_attempts x JOIN exam_app.exam_assignments a ON a.id=x.assignment_id JOIN exam_app.exam_sittings s ON s.id=a.sitting_id JOIN exam_app.users u ON u.id=x.student_id WHERE x.id=$1`, [attemptId]);
        const isStudent = actor.id === meta.studentId;
        if (isStudent) {
            if (!meta.studentAllowed)
                throw conflict('当前不在可提交的考试时间内。');
        } else {
            await lockActor(c, actor);
            if (!actor.roles.some(role => role === 'admin' || role === 'manager' || role === 'support'))
                throw forbidden();
            const isStaff = await one(c, z.boolean(), `SELECT $2::boolean OR ($3::boolean AND s.manager_id=$4) OR ($5::boolean AND EXISTS(SELECT 1 FROM exam_app.staff_assignments f WHERE f.assignment_id=a.id AND f.staff_id=$4 AND f.revoked_at IS NULL)) AS value FROM exam_app.exam_attempts x JOIN exam_app.exam_assignments a ON a.id=x.assignment_id JOIN exam_app.exam_sittings s ON s.id=a.sitting_id WHERE x.id=$1`, [attemptId, actor.roles.includes('admin'), actor.roles.includes('manager'), actor.id, actor.roles.includes('support')]);
            if (!isStaff)
                throw forbidden();
            if (!meta.staffAllowed)
                throw conflict('本场考试当前不可补图。');
        }

        const additionsBySlot = new Map<string, string[]>();
        const allAssetIds = new Set<string>();
        for (const item of input.items) {
            for (const assetId of item.assetIds) allAssetIds.add(assetId);
            for (const slotId of item.slotIds) {
                const list = additionsBySlot.get(slotId) ?? [];
                for (const assetId of item.assetIds) {
                    if (!list.includes(assetId)) list.push(assetId);
                }
                additionsBySlot.set(slotId, list);
            }
        }
        const targetSlotIds = [...additionsBySlot.keys()];
        const assetList = [...allAssetIds];
        const assets = await rows(c, z.object({ id: z.uuid(), size: z.coerce.number() }), `SELECT jsonb_build_object('id',id,'size',byte_size) AS value FROM exam_app.media_assets WHERE id=ANY($1::uuid[]) AND owner_user_id=$2 AND variant='model' AND state='ready' FOR SHARE`, [assetList, meta.studentId]);
        if (assets.length !== assetList.length)
            throw forbidden();
        const sizeByAsset = new Map(assets.map(a => [a.id, a.size]));

        const slots = await rows(c, z.object({ id: z.uuid(), position: z.number().int(), ordinal: z.number().int(), revision: z.number().int(), revisionId: z.uuid().nullable(), runId: z.uuid().nullable() }), `SELECT jsonb_build_object('id',q.id,'position',q.position,'ordinal',q.ordinal,'revision',coalesce(v.revision,0),'revisionId',v.id,'runId',q.current_run_id) AS value FROM exam_app.question_slots q LEFT JOIN exam_app.question_revisions v ON v.id=q.current_revision_id WHERE q.attempt_id=$1 AND q.id=ANY($2::uuid[]) ORDER BY q.ordinal FOR UPDATE OF q`, [attemptId, targetSlotIds]);
        if (slots.length !== targetSlotIds.length)
            throw forbidden();

        const queuedSlotIds: string[] = [];
        const preattachedSlotIds: string[] = [];
        const runIds: string[] = [];

        for (const slot of slots) {
            const incoming = additionsBySlot.get(slot.id) ?? [];
            if (!incoming.length) continue;

            if (slot.revisionId) {
                const old = await rows(c, z.object({ id: z.uuid(), role: z.enum(['primary', 'material']), size: z.coerce.number() }), `SELECT jsonb_build_object('id',m.id,'role',i.role,'size',m.byte_size) AS value FROM exam_app.revision_images i JOIN exam_app.media_assets m ON m.id=i.asset_id WHERE i.revision_id=$1 AND m.state='ready' ORDER BY i.role DESC,i.position`, [slot.revisionId]);
                const existingIds = new Set(old.map(v => v.id));
                const added = incoming.filter(id => !existingIds.has(id));
                if (!added.length) continue;
                const images = [
                    ...old.map(v => ({ id: v.id, role: v.role, size: v.size })),
                    ...added.map(id => ({ id, role: 'material' as const, size: sizeByAsset.get(id) ?? 0 })),
                ];
                if (images.length > EXAM_MATERIAL_COUNT + 1 || images.filter(v => v.role === 'primary').length !== 1 || images.reduce((sum, v) => sum + v.size, 0) > EXAM_QUESTION_IMAGE_BYTES)
                    throw conflict(`第${slot.position}题的主图和补图合计超过8张或8MiB，请减少图片后重试。`);
                if (slot.runId)
                    await c.query(`UPDATE exam_app.answer_runs SET status='cancelled',cancel_requested_at=now(),finished_at=now(),error_code='SUPERSEDED' WHERE id=$1 AND finished_at IS NULL`, [slot.runId]);
                const revisionId = randomUUID(), runId = randomUUID();
                await c.query('INSERT INTO exam_app.question_revisions(id,slot_id,student_id,revision,reason,input_sha256,created_by,sealed_at) VALUES($1,$2,$3,$4,$5,$6,$7,now())', [revisionId, slot.id, meta.studentId, slot.revision + 1, 'supplement', hash(images.map(v => v.id).join(':')), actor.id]);
                let material = 0;
                for (const image of images)
                    await c.query('INSERT INTO exam_app.revision_images(revision_id,student_id,asset_id,role,position) VALUES($1,$2,$3,$4,$5)', [revisionId, meta.studentId, image.id, image.role, image.role === 'primary' ? 0 : ++material]);
                if (isStudent) {
                    await c.query(`INSERT INTO exam_app.answer_runs(id,slot_id,revision_id,student_id,client_request_id,purpose,status,input_manifest,model_policy_version) VALUES($1,$2,$3,$4,$5,'solve','queued',$6,'managed-v1')`, [runId, slot.id, revisionId, meta.studentId, randomUUID(), JSON.stringify({ assetIds: images.map(v => v.id) })]);
                } else {
                    await c.query(`INSERT INTO exam_app.answer_runs(id,slot_id,revision_id,student_id,client_request_id,purpose,status,input_manifest,model_policy_version,initiated_by,review_deadline) VALUES($1,$2,$3,$4,$5,'solve','queued',$6,'managed-v1',$7,now()+interval '15 minutes')`, [runId, slot.id, revisionId, meta.studentId, randomUUID(), JSON.stringify({ assetIds: images.map(v => v.id) }), actor.id]);
                }
                await pinRunModelService(c, runId, meta.studentId);
                await c.query('UPDATE exam_app.question_slots SET current_revision_id=$2,current_run_id=$3,skipped_at=NULL,deferred_at=NULL,version=version+1 WHERE id=$1', [slot.id, revisionId, runId]);
                await c.query('UPDATE exam_app.verification_incidents SET revision_id=$2,source_run_id=$3,updated_at=now() WHERE slot_id=$1 AND resolved_at IS NULL', [slot.id, revisionId, runId]);
                queuedSlotIds.push(slot.id);
                runIds.push(runId);
            } else {
                const existing = await rows(c, z.object({ id: z.uuid(), position: z.number().int(), size: z.coerce.number() }), `SELECT jsonb_build_object('id',pm.asset_id,'position',pm.position,'size',m.byte_size) AS value FROM exam_app.slot_pending_materials pm JOIN exam_app.media_assets m ON m.id=pm.asset_id WHERE pm.slot_id=$1 AND m.state='ready' ORDER BY pm.position,pm.created_at`, [slot.id]);
                const existingIds = new Set(existing.map(v => v.id));
                const added = incoming.filter(id => !existingIds.has(id));
                if (!added.length) continue;
                const totalCount = existing.length + added.length;
                const totalBytes = existing.reduce((sum, v) => sum + v.size, 0) + added.reduce((sum, id) => sum + (sizeByAsset.get(id) ?? 0), 0);
                if (totalCount > EXAM_MATERIAL_COUNT || totalBytes >= EXAM_QUESTION_IMAGE_BYTES)
                    throw conflict(`第${slot.position}题预挂的共享材料过多（最多7张且须为主图预留空间），请减少图片后重试。`);
                let pos = existing.reduce((max, v) => Math.max(max, v.position), 0);
                for (const assetId of added) {
                    pos++;
                    await c.query(`INSERT INTO exam_app.slot_pending_materials(slot_id,attempt_id,student_id,asset_id,position,attached_by) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(slot_id,asset_id) DO NOTHING`, [slot.id, attemptId, meta.studentId, assetId, pos, actor.id]);
                }
                preattachedSlotIds.push(slot.id);
            }
        }

        const result = { queuedSlotIds, preattachedSlotIds, runIds };
        await c.query(`INSERT INTO exam_app.idempotency_requests(actor_id,operation,request_id,input_sha256,status,response_status,response,expires_at) VALUES($1,'shared-materials',$2,$3,'completed',202,$4,now()+interval '180 days')`, [actor.id, input.requestId, digest, JSON.stringify(result)]);
        await audit(c, actor.id, 'attempt.shared-materials', attemptId, 'attempt');
        await event(c, attemptId, queuedSlotIds.length ? 'slot.submitted' : 'attempt.materials-attached');
        return result;
    });
}

export async function removePendingMaterial(pool: pg.Pool, actor: ExamUser, slotId: string, assetId: string) {
    return tx(pool, async (c) => {
        const meta = await one(c, z.object({ attemptId: z.uuid(), studentId: z.uuid(), revisionId: z.uuid().nullable() }), `SELECT jsonb_build_object('attemptId',attempt_id,'studentId',student_id,'revisionId',current_revision_id) AS value FROM exam_app.question_slots WHERE id=$1`, [slotId]);
        await scope(c, actor, await attemptAssignment(c, meta.attemptId));
        if (actor.id !== meta.studentId) {
            await lockActor(c, actor);
            if (!actor.roles.some(role => role === 'admin' || role === 'manager' || role === 'support'))
                throw forbidden();
        }
        await c.query('SELECT id FROM exam_app.exam_attempts WHERE id=$1 FOR UPDATE', [meta.attemptId]);
        const current = await one(c, z.object({ revisionId: z.uuid().nullable() }), `SELECT jsonb_build_object('revisionId',current_revision_id) AS value FROM exam_app.question_slots WHERE id=$1 FOR UPDATE`, [slotId]);
        if (current.revisionId)
            throw conflict('本题已拍摄提交，不能再移除预挂材料。');
        const deleted = await c.query('DELETE FROM exam_app.slot_pending_materials WHERE slot_id=$1 AND asset_id=$2', [slotId, assetId]);
        if (deleted.rowCount) {
            await audit(c, actor.id, 'slot.pending-material.remove', slotId, 'slot');
            await event(c, meta.attemptId, 'attempt.materials-attached');
        }
        return { ok: true as const };
    });
}
