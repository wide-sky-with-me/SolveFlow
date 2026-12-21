import { z } from 'zod';

const level = z.number().int().min(1).max(5);
export const DifficultySchema = z.strictObject({
  knowledge: level,
  solving: level,
  confidence: z.enum(['low', 'medium', 'high']),
  factors: z.array(z.enum(['knowledge_transfer', 'multi_step_reasoning', 'implicit_conditions',
    'calculation_complexity', 'distractors', 'evidence_synthesis'])).max(3).optional(),
});
export type Difficulty = z.infer<typeof DifficultySchema>;

/** Only generated model output uses this compatibility step; stored contracts stay strict.
 * Decision: .agents/notes/implemented/agent/2026-10-06-skill-paths-and-source-number.md */
function normalizeProblem(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('sourceNumber' in value)) return value;
  const { sourceNumber, ...fields } = value;
  if (sourceNumber === null || typeof sourceNumber === 'string' && !sourceNumber.trim()) return fields;
  if (typeof sourceNumber === 'number' && Number.isSafeInteger(sourceNumber) && sourceNumber >= 0) {
    return { ...fields, sourceNumber: String(sourceNumber) };
  }
  return value;
}

function normalizeSimulationHints(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  let result: Record<string, unknown> = record;
  if ('difficulty' in result && !DifficultySchema.safeParse(result.difficulty).success) {
    const { difficulty: _omit, ...rest } = result;
    result = rest;
  }
  if ('hasMultipleValidAnswers' in result && result.hasMultipleValidAnswers === null) {
    const { hasMultipleValidAnswers: _omit, ...rest } = result;
    result = rest;
  }
  if ('plausibleWrongValues' in result) {
    const raw = result.plausibleWrongValues;
    if (raw === null) {
      const { plausibleWrongValues: _omit, ...rest } = result;
      result = rest;
    } else if (Array.isArray(raw) && raw.every(item => item === null || typeof item === 'string' || (typeof item === 'number' && Number.isFinite(item)))) {
      const cleaned: string[] = [];
      for (const item of raw) {
        if (item === null) continue;
        const text = (typeof item === 'number' ? String(item) : item).trim();
        if (text && text.length <= 80 && !cleaned.includes(text)) cleaned.push(text);
      }
      if (!cleaned.length) {
        const { plausibleWrongValues: _omit, ...rest } = result;
        result = rest;
      } else {
        result = { ...result, plausibleWrongValues: cleaned.slice(0, 3) };
      }
    }
  }
  return result;
}

/** Do not coerce answer values, options, question identities, evidence or verification. */
export function normalizeGeneratedCandidate(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('kind' in value) || value.kind !== 'answer' && value.kind !== 'clarification') return value;
  const normalized = normalizeSimulationHints({ ...value, ...('problem' in value ? { problem: normalizeProblem(value.problem) } : {}) });
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) return normalized;
  if (!('questions' in normalized) || !Array.isArray(normalized.questions) || normalized.questions.length > 4) return normalized;
  return { ...normalized, questions: normalized.questions.map((question: unknown) => {
    if (!question || typeof question !== 'object' || Array.isArray(question)) return question;
    const withProblem = 'problem' in question ? { ...question, problem: normalizeProblem(question.problem) } : question;
    return normalizeSimulationHints(withProblem);
  }) };
}
