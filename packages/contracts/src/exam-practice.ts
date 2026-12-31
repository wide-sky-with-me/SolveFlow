import { z } from 'zod';
import { ExamTypeSchema } from './exam.js';
import { AnswerCandidateSchema, SolveOutcomeSchema, VerificationSchema } from './agent.js';
import { LocalDiagnosticSchema } from './local.js';
import { ModelReferenceSchema } from './model.js';
import { ExamModelServiceRefSchema } from './exam-model-services.js';
import { examPageSchema, EXAM_MATERIAL_COUNT, QuestionLevelSchema } from './managed-exam.js';

/** Ordered multipart field. The first image is always the question. */
export const PRACTICE_IMAGE_FIELD = 'image';
export const PracticeMaterialIndexSchema = z.coerce.number().int().min(1).max(EXAM_MATERIAL_COUNT);

/** Students poll the active request. Records have a separate, admin-only projection. */
export const ExamPracticeRequestSchema = z.strictObject({ requestId: z.uuid(), exam: ExamTypeSchema });
export type ExamPracticeRequest = z.infer<typeof ExamPracticeRequestSchema>;
export const ExamPracticeSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(1), requestId: z.uuid(),
  status: z.enum(['running', 'finished', 'cancelled']),
  phase: z.enum(['preparing', 'understanding', 'solving', 'verifying', 'revising']),
  outcome: SolveOutcomeSchema.nullable(),
  questionLevel: QuestionLevelSchema.optional(),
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

const timestamp = z.iso.datetime({offset:true});
const count = z.number().int().nonnegative();
const diagnostic = LocalDiagnosticSchema.shape;
const practiceCall = z.strictObject({
  role:z.enum(['solver','verifier','backup']), phase:z.enum(['solving','revising','verifying']),
  model:ModelReferenceSchema, returnedModel:ModelReferenceSchema.optional(),
  startedAt:timestamp, attempt:count, durationMs:count.optional(), firstTokenMs:count.optional(),
  httpStatus:diagnostic.httpStatus, stopReason:diagnostic.stopReason, reason:diagnostic.reason,
  inputTokens:count.optional(), outputTokens:count.optional(), costCny:z.number().nonnegative().optional(),
});
export type PracticeCall = z.infer<typeof practiceCall>;
/** Admin-only. Never put a provider envelope, diagnostic log or model configuration here. */
export const PracticeReviewSchema = z.strictObject({
  schemaVersion:z.literal(1), service:ExamModelServiceRefSchema.nullable(),
  calls:z.array(practiceCall).max(24),
  rounds:z.array(z.strictObject({candidate:AnswerCandidateSchema,verification:VerificationSchema.nullable()})).max(2),
  outcome:SolveOutcomeSchema.nullable(),
  reason:z.enum(['image_storage','cancelled','daily_limit','service_unavailable']).optional(),
});
export type PracticeReview = z.infer<typeof PracticeReviewSchema>;
export const PracticeReviewDetailSchema = PracticeDetailSchema.extend({
  createdAt:timestamp, finishedAt:timestamp.nullable(), review:PracticeReviewSchema.nullable(),
  materialCount:count.max(EXAM_MATERIAL_COUNT).optional(),
});
export type PracticeReviewDetail = z.infer<typeof PracticeReviewDetailSchema>;
