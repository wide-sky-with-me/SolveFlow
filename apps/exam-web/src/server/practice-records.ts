// Decision: .agents/notes/implemented/architecture/2026-12-24-practice-records.md
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { audit, conflict, forbidden, isAdmin, one, rows } from '@solveflow/db';
import type { AnswerCandidate, ProblemStatement, SolveOutcome } from '@solveflow/contracts/agent';
import { PracticeDetailSchema, PracticeReviewDetailSchema, PracticeReviewSchema, type ExamPracticeRequest, type PracticeReview } from '@solveflow/contracts/exam-practice';
import { renderWrittenAnswer, type ExamUser } from '@solveflow/contracts/managed-exam';
import type { ExamStorage } from './storage.js';
import type { PracticeSolve } from './practice.js';

function questionText(problem:ProblemStatement) {
    return [problem.text,...(problem.options??[]).map(o=>o.label+'  '+o.text)].join('\n');
}

function answerText(text:string, selected?:string[],value?:string) {
    const labels=selected?.join('、');
    if (!labels && value && !text.includes(value)) return value+'\n'+text;
    if (!labels || text===labels || (text.startsWith(labels) && /^[\s.、:：)）]/.test(text.slice(labels.length)))) return text;
    return '选项 '+labels+'\n'+text;
}

function fullQuestion(candidate:AnswerCandidate) {
    const lines=[questionText(candidate.problem)];
    for (const q of candidate.questions??[]) if (q.problem) lines.push(q.number+'. '+questionText(q.problem));
    return lines.join('\n');
}

// Keep the existing text projection for exports and clients predating detailed reviews.
function content(outcome:SolveOutcome|null) {
    if (outcome?.status==='needs_clarification') return {question:questionText(outcome.candidate.problem)};
    if (outcome?.status!=='completed') return {};
    const {candidate,verification}=outcome;
    const answer=[answerText(candidate.answer,candidate.selectedOptions,candidate.responseValue)];
    if (candidate.parts) answer.push(renderWrittenAnswer(candidate));
    for (const q of candidate.questions??[]) {
        const text=renderWrittenAnswer({...q,problem:q.problem??{}});
        answer.push(q.number+'. '+answerText(text,q.selectedOptions,q.responseValue));
    }
    return {question:fullQuestion(candidate),answer:answer.join('\n'),verdict:verification?.verdict};
}

export async function recordPractice(pool:Pool,storage:ExamStorage,owner:string,request:ExamPracticeRequest,bytes:Uint8Array,
    materials:Parameters<PracticeSolve>[0]['materials']=[]) {
    const [id]=await rows(pool,z.uuid(),`INSERT INTO exam_app.practice_records(student_id,request_id,exam)
        VALUES($1,$2,$3) ON CONFLICT(student_id,request_id) DO NOTHING RETURNING id AS value`,
        [owner,request.requestId,request.exam]);
    if (!id) throw conflict('本次临时答题已经受理。');
    // Keep the private manifest through the initial write, draft checkpoints and final answer.
    const manifest: { id:string; byteSize:number; sha256:string }[] = [];
    const archived = (review:PracticeReview) => manifest.length ? {...review, materials:manifest} : review;
    const initial:PracticeReview = {schemaVersion:1,service:null,calls:[],rounds:[],outcome:null};
    let primaryHash:string|null = null;
    try {
        await storage.put(owner+'/'+id+'.jpg',bytes);
        primaryHash=createHash('sha256').update(bytes).digest('hex');
        for (const material of materials) {
            const data=material.image.bytes;
            await storage.put(owner+'/'+material.id+'.jpg',data);
            manifest.push({id:material.id,byteSize:data.byteLength,sha256:createHash('sha256').update(data).digest('hex')});
        }
        await pool.query('UPDATE exam_app.practice_records SET image_bytes=$2,image_sha256=$3,review=$4 WHERE id=$1',
            [id,bytes.byteLength,primaryHash,manifest.length ? archived(initial) : null]);
    } catch (error) {
        await pool.query("UPDATE exam_app.practice_records SET status='failed',finished_at=now(),review=$2,image_bytes=$3,image_sha256=$4 WHERE id=$1",
            [id,archived({...initial,reason:'image_storage'}),primaryHash ? bytes.byteLength : null,primaryHash]);
        throw error;
    }
    const finish=async (outcome:SolveOutcome|null,calls:number,review?:PracticeReview) => {
        const {question,answer,verdict}=content(outcome);
        const snapshot=PracticeReviewSchema.parse(review??{schemaVersion:1,service:null,calls:[],rounds:[],outcome});
        const draft=snapshot.rounds.at(-1)?.candidate;
        const saved=await pool.query(`UPDATE exam_app.practice_records SET status=$2,finished_at=now(),calls=$3,
          question_text=$4,answer_text=$5,verdict=$6,review=$7 WHERE id=$1 AND status='running'`,
          [id,outcome?.status??'cancelled',calls,question??(draft&&fullQuestion(draft)),answer,verdict,archived(snapshot)]);
        if (saved.rowCount!==1) throw new Error('PRACTICE_RECORD_NOT_SAVED');
    };
    // A restart during independent verification should not lose an already validated draft.
    // Only the final UPDATE can publish an answer. Older checkpoints cannot replace newer ones.
    finish.checkpoint=async (review:PracticeReview) => {
        const snapshot=PracticeReviewSchema.parse(review);
        const draft=snapshot.rounds.at(-1)?.candidate;
        if (!draft) return;
        await pool.query(`UPDATE exam_app.practice_records SET review=$2,calls=$3,question_text=$5
            WHERE id=$1 AND status='running' AND coalesce(jsonb_array_length(review->'rounds'),0)<$4`,
            [id,archived(snapshot),snapshot.calls.length,snapshot.rounds.length,fullQuestion(draft)]);
    };
    return finish;
}

export async function practiceDetail(pool:Pool,actor:ExamUser,id:string,includeReview=false,includeMaterials=false) {
    if (!isAdmin(actor)) throw forbidden();
    const data=await one(pool,includeReview?PracticeReviewDetailSchema:PracticeDetailSchema,`SELECT jsonb_build_object('question',question_text,
        'answer',answer_text,'hasImage',image_bytes IS NOT NULL
        ${includeReview?",'createdAt',created_at,'finishedAt',finished_at,'review',review-'materials'":''}
        ${includeReview&&includeMaterials?",'materialCount',coalesce(jsonb_array_length(review->'materials'),0)":''})
        AS value FROM exam_app.practice_records WHERE id=$1`,[id]);
    await audit(pool,actor.id,'practice.read',id,'practice');
    return data;
}

export async function practiceImage(pool:Pool,actor:ExamUser,id:string,material?:number) {
    if (!isAdmin(actor)) throw forbidden();
    const row=await one(pool,z.object({owner:z.uuid(),id:z.uuid(),byteSize:z.number().int().positive()}),
        `SELECT CASE WHEN $2::integer IS NULL THEN jsonb_build_object('owner',student_id,'id',id,'byteSize',image_bytes)
            ELSE jsonb_build_object('owner',student_id,'id',item->'id','byteSize',item->'byteSize') END AS value
         FROM (SELECT *, review->'materials'->($2::integer-1) AS item FROM exam_app.practice_records
               WHERE id=$1 AND image_bytes IS NOT NULL) record
         WHERE $2::integer IS NULL OR item IS NOT NULL`,[id,material??null]);
    await audit(pool,actor.id,'practice.image',id,'practice');
    return {key:row.owner+'/'+row.id+'.jpg',byteSize:row.byteSize};
}
