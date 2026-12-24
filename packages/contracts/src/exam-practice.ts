import { z } from 'zod';
import { ExamTypeSchema } from './exam.js';
import { SolveOutcomeSchema } from './agent.js';
import { examPageSchema } from './managed-exam.js';

/** Students poll the active request. Records have a separate, admin-only projection. */
export const ExamPracticeRequestSchema = z.strictObject({ requestId: z.uuid(), exam: ExamTypeSchema });
export type ExamPracticeRequest = z.infer<typeof ExamPracticeRequestSchema>;
export const ExamPracticeSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(1), requestId: z.uuid(),
  status: z.enum(['running', 'finished', 'cancelled']),
  phase: z.enum(['preparing', 'understanding', 'solving', 'verifying', 'revising']),
  outcome: SolveOutcomeSchema.nullable(),
}).refine(value => (value.status === 'finished') === (value.outcome !== null), 'Finished practice requires an outcome.');
export type ExamPracticeSnapshot = z.infer<typeof ExamPracticeSnapshotSchema>;

const practiceRow = z.strictObject({
  id:z.uuid(), username:z.string().max(64), displayName:z.string().max(80), exam:ExamTypeSchema,
  createdAt:z.iso.datetime({offset:true}),
  status:z.enum(['running','completed','needs_clarification','cancelled','failed','interrupted']),
  verdict:z.enum(['pass','fail','unknown']).nullable(), calls:z.number().int().nonnegative().max(24),
});
export const PracticePageSchema = examPageSchema(practiceRow);
export const PracticeDetailSchema = z.strictObject({
  hasImage:z.boolean(), question:z.string().max(524288).nullable(), answer:z.string().max(524288).nullable(),
});
