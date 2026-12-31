import { questionLevel } from '@solveflow/contracts/managed-exam';
import type { ExamPracticeSnapshot } from '@solveflow/contracts/exam-practice';

export const questionLevelHint = ' 顶层 difficulty 按普通考生评估，knowledge 看必需知识，solving 看必要步骤与干扰，各取整数 1（直接）至 5（复杂综合）。图糊或存疑填 confidence=low。无需解释。';

export function practiceReply(snapshot: ExamPracticeSnapshot, includeLevel: boolean): ExamPracticeSnapshot {
    const {outcome} = snapshot;
    if (outcome?.status !== 'completed' || !outcome.candidate.difficulty) return snapshot;
    const {difficulty, ...candidate} = outcome.candidate;
    const level = includeLevel && outcome.verified && questionLevel(difficulty);
    return { ...snapshot, outcome: { ...outcome, candidate }, ...(level ? { questionLevel: level } : {}) };
}
