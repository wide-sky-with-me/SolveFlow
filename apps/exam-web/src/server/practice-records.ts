// Decision: .agents/notes/implemented/architecture/2026-12-24-practice-records.md
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { audit, conflict, forbidden, isAdmin, one, rows } from '@solveflow/db';
import type { ProblemStatement, SolveOutcome } from '@solveflow/contracts/agent';
import { PracticeDetailSchema, type ExamPracticeRequest } from '@solveflow/contracts/exam-practice';
import { renderWrittenAnswer, type ExamUser } from '@solveflow/contracts/managed-exam';
import type { ExamStorage } from './storage.js';

function questionText(problem:ProblemStatement) {
    return [problem.text,...(problem.options??[]).map(o=>o.label+'  '+o.text)].join('\n');
}

function answerText(text:string, selected?:string[]) {
    const labels=selected?.join('、');
    if (!labels || text===labels || (text.startsWith(labels) && /^[\s.、:：)）]/.test(text.slice(labels.length)))) return text;
    return '选项 '+labels+'\n'+text;
}

// Keep the content that was answered, without prompts, reasoning or provider responses.
function content(outcome:SolveOutcome|null) {
    if (outcome?.status==='needs_clarification') return {question:questionText(outcome.candidate.problem)};
    if (outcome?.status!=='completed') return {};
    const {candidate,verification}=outcome;
    const question=[questionText(candidate.problem)];
    const answer=[answerText(candidate.answer,candidate.selectedOptions)];
    if (candidate.parts) answer.push(renderWrittenAnswer(candidate));
    for (const q of candidate.questions??[]) {
        if (q.problem) question.push(q.number+'. '+questionText(q.problem));
        const text=renderWrittenAnswer({...q,problem:q.problem??{}});
        answer.push(q.number+'. '+answerText(text,q.selectedOptions));
    }
    return {question:question.join('\n'),answer:answer.join('\n'),verdict:verification?.verdict};
}

export async function recordPractice(pool:Pool,storage:ExamStorage,owner:string,request:ExamPracticeRequest,bytes:Uint8Array) {
    const [id]=await rows(pool,z.uuid(),`INSERT INTO exam_app.practice_records(student_id,request_id,exam)
        VALUES($1,$2,$3) ON CONFLICT(student_id,request_id) DO NOTHING RETURNING id AS value`,
        [owner,request.requestId,request.exam]);
    if (!id) throw conflict('本次临时答题已经受理。');
    try {
        await storage.put(owner+'/'+id+'.jpg',bytes);
        await pool.query('UPDATE exam_app.practice_records SET image_bytes=$2,image_sha256=$3 WHERE id=$1',
            [id,bytes.byteLength,createHash('sha256').update(bytes).digest('hex')]);
    } catch (error) {
        await pool.query("UPDATE exam_app.practice_records SET status='failed',finished_at=now() WHERE id=$1",[id]);
        throw error;
    }
    return async (outcome:SolveOutcome|null,calls:number) => {
        const {question,answer,verdict}=content(outcome);
        const saved=await pool.query(`UPDATE exam_app.practice_records SET status=$2,finished_at=now(),calls=$3,
          question_text=$4,answer_text=$5,verdict=$6 WHERE id=$1 AND status='running'`,
          [id,outcome?.status??'cancelled',calls,question,answer,verdict]);
        if (saved.rowCount!==1) throw new Error('PRACTICE_RECORD_NOT_SAVED');
    };
}

export async function practiceDetail(pool:Pool,actor:ExamUser,id:string) {
    if (!isAdmin(actor)) throw forbidden();
    const data=await one(pool,PracticeDetailSchema,`SELECT jsonb_build_object('question',question_text,
        'answer',answer_text,'hasImage',image_bytes IS NOT NULL) AS value FROM exam_app.practice_records WHERE id=$1`,[id]);
    await audit(pool,actor.id,'practice.read',id,'practice');
    return data;
}

export async function practiceImage(pool:Pool,actor:ExamUser,id:string) {
    if (!isAdmin(actor)) throw forbidden();
    const row=await one(pool,z.object({owner:z.uuid(),id:z.uuid(),byteSize:z.number().int().positive()}),
        `SELECT jsonb_build_object('owner',student_id,'id',id,'byteSize',image_bytes) AS value
         FROM exam_app.practice_records WHERE id=$1 AND image_bytes IS NOT NULL`,[id]);
    await audit(pool,actor.id,'practice.image',id,'practice');
    return {key:row.owner+'/'+row.id+'.jpg',byteSize:row.byteSize};
}
