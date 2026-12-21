// Decision: .agents/notes/implemented/architecture/2026-12-18-difficulty-simulation.md
// Decision: .agents/notes/implemented/architecture/2026-12-19-simulation-optimization.md
// Decision: .agents/notes/implemented/architecture/2026-12-19-simulation-v3.md
import { DifficultySchema, type Difficulty } from '@solveflow/contracts/agent';
import { difficultyScore, type SimulationDecision } from '@solveflow/contracts/managed-exam';
import type pg from 'pg';
import { z } from 'zod';
import { one, rows } from './exam-store.js';

export const simulationVersionSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export const currentSimulationVersion = 3;
const planSchema = z.object({
    version: simulationVersionSchema,
    id: z.uuid(), planId: z.uuid(), moduleId: z.uuid(), seed: z.string(), alternative: z.boolean(),
});
export async function currentPlan(c: pg.PoolClient, slotId: string) {
    return one(c, planSchema, `SELECT jsonb_build_object(
        'id',i.id,'planId',i.plan_id,'moduleId',q.module_id,'version',p.simulation_version,
        'alternative',i.action='simulate_alternative','seed',encode(p.seed,'hex')) AS value
        FROM exam_app.answer_plan_items i JOIN exam_app.answer_plans p ON p.id=i.plan_id
        JOIN exam_app.question_slots q ON q.id=i.slot_id
        WHERE i.slot_id=$1 AND p.state='frozen' ORDER BY p.version DESC LIMIT 1`, [slotId]);
}
type Plan = z.infer<typeof planSchema>;

const slotSchema = z.object({
    id: z.uuid(), planned: z.boolean(), applied: z.boolean(), open: z.boolean(), displayed: z.boolean(),
    difficulty: DifficultySchema.nullable(),
});
type Slot = z.infer<typeof slotSchema>;
type Decision =
    | { apply: true; reason: Extract<SimulationDecision, 'difficulty' | 'fallback' | 'deadline' | 'recovery' | 'retained'>; donor?: string }
    | { apply: false; reason: 'regular' }
    | { apply: false; reason: 'deferred'; target: string };

export function decideSimulation(slots: readonly Slot[], id: string, difficulty?: Difficulty, version: Plan['version'] = currentSimulationVersion): Decision {
    const current = slots.find(s => s.id === id);
    if (!current) throw new Error('EXAM_SIMULATION_SLOT_MISSING');
    // A rerun of a published answer cannot compete again with other questions.
    if (current.displayed) return current.planned
        ? { apply: true, reason: 'retained' }
        : { apply: false, reason: 'regular' };
    const planned = slots.filter(s => s.planned);
    const pending = planned.filter(s => !s.applied);
    const missed = pending.find(s => s.id !== id && !s.open);
    const donor = missed ?? pending.find(s => s.id !== id);
    if (!current.planned && !donor) return { apply: false, reason: 'regular' };
    if (!current.planned && missed) return { apply: true, reason: 'recovery', donor: missed.id };
    // Order by actual publication opportunity, not by the student's cursor.
    // A published draft is already committed to normal delivery.
    const available = slots.filter(s => s.id === id || s.open);
    // Three out of 24 real answers lacked usable alternatives. Keep one
    // spare per eight items, bounded to avoid crowding out later hard items.
    const spareCount = version === 3 ? Math.min(3, Math.max(1, Math.floor(slots.length / 8))) : 1;
    const lastSpare = available.length <= pending.length + spareCount;
    if (!difficulty || difficulty.confidence === 'low') {
        if (current.planned) return { apply: true, reason: 'fallback' };
        // Preserve a wholly ungraded random plan. Once ranking has begun,
        // missing one rating must not leave the last token on an unusable item.
        if (version === 3 && lastSpare && donor &&
            slots.some(s => s.displayed && s.difficulty && s.difficulty.confidence !== 'low')) {
            return { apply: true, reason: 'deadline', donor: donor.id };
        }
        return { apply: false, reason: 'regular' };
    }
    const progressed = slots.length - available.length + 1;
    const applied = planned.length - pending.length;
    const checkpoint = (place: number) => Math.floor(place * slots.length / planned.length) - 1;
    const deadline = checkpoint(applied + 1);
    const pressure = Math.min(1, pending.length / available.length);
    const score = difficultyScore(difficulty);
    // Keep selected questions in the sample. Removing high observations
    // would lower the reference after each selection and promote ties.
    const seen = slots.flatMap(s => s.displayed && s.difficulty && s.difficulty.confidence !== 'low'
        ? [difficultyScore(s.difficulty)] : []).sort((a, b) => b - a);
    const reference = seen[Math.ceil(pressure * seen.length) - 1];
    const due = progressed >= deadline;
    // Ignore only the smallest step (0.2) for early ranking. A full grade
    // on either axis (0.4 or 0.6) must still be able to move a token.
    const advantage = reference === undefined ? 0 : Math.round((score - reference) * 5);
    // Keep the last of several places available through the first half.
    // With just one target, a strong question must also beat a real reference.
    const protectLast = version === 3 && pending.length === 1 && progressed * 2 <= slots.length;
    const aboveReference = !protectLast && progressed >= checkpoint(1) && advantage > (version === 1 ? 0 : 1);
    const untilCheckpoint = deadline - progressed;
    const multiStep = version === 3 && untilCheckpoint > 0 && untilCheckpoint <= 2 &&
        difficulty.knowledge >= 2 && difficulty.solving >= 3;
    // A short solution can still require specialist knowledge. Let this
    // signal run at most two places ahead of the completed checkpoints.
    const atReference = reference === undefined || score >= reference;
    const singleTargetLead = planned.length === 1 && advantage > 1;
    const combined = version === 3 && (!protectLast || singleTargetLead) && atReference &&
        (applied < 2 || progressed >= checkpoint(applied - 1)) &&
        Math.min(difficulty.knowledge, difficulty.solving) >= 2 &&
        difficulty.knowledge + difficulty.solving >= 6;
    const hard = score >= 4 - pressure || aboveReference || multiStep || combined;
    // A missed token must not push a second planned slot into the future.
    const reserve = lastSpare ||
        (version !== 1 && (missed !== undefined || pressure >= 0.6));
    if (hard || reserve || (due && atReference)) {
        return { apply: true, reason: hard ? 'difficulty' : 'deadline',
            ...(!current.planned && donor ? { donor: donor.id } : {}) };
    }
    if (!current.planned) return { apply: false, reason: 'regular' };
    const candidates = available.filter(s => !s.planned);
    const offset = Math.max(0, Math.min(candidates.length, deadline - progressed) - 1);
    const target = candidates[offset];
    return target ? { apply: false, reason: 'deferred', target: target.id } : { apply: true, reason: 'deadline' };
}

// Only the current revision and a visible simulated presentation spend budget.
// A failed, cancelled or manually superseded item may donate its place.
export async function simulationDecision(c: pg.PoolClient, plan: Plan, difficulty?: Difficulty) {
    const slots = await rows(c, slotSchema, `SELECT jsonb_build_object(
        'id',i.id, 'planned',i.action='simulate_alternative',
        'difficulty',CASE WHEN h.id IS NULL THEN o.outcome#>'{candidate,difficulty}' END,
        'applied',pr.id IS NOT NULL AND p.is_simulated AND h.id IS NULL,
        'displayed',pr.id IS NOT NULL OR h.id IS NOT NULL,
        'open',pr.id IS NULL AND h.id IS NULL AND d.run_id IS NULL AND q.skipped_at IS NULL
            AND (q.current_revision_id IS NULL OR (r.id IS NOT NULL AND r.finished_at IS NULL))
        ) AS value FROM exam_app.answer_plan_items i
        JOIN exam_app.question_slots q ON q.id=i.slot_id
        LEFT JOIN exam_app.answer_runs r ON r.id=q.current_run_id
        LEFT JOIN exam_app.answer_presentations p ON p.id=q.published_presentation_id
        LEFT JOIN exam_app.answer_runs pr ON pr.id=p.source_run_id AND pr.revision_id=q.current_revision_id
        LEFT JOIN exam_app.run_results o ON o.run_id=pr.id
        LEFT JOIN exam_app.teacher_reviews h ON h.id=q.published_review_id AND h.revision_id=q.current_revision_id
        LEFT JOIN exam_app.answer_drafts d ON d.run_id=r.id
        WHERE i.plan_id=$1 AND q.module_id=$2 ORDER BY q.position`, [plan.planId, plan.moduleId]);
    return decideSimulation(slots, plan.id, difficulty, plan.version);
}

// All exchanges hold the attempt lock. Preserve exactly one token even if two
// workers finish at once, or a retry observes an already committed exchange.
export async function exchangePlan(c: pg.PoolClient, plan: Plan, from: string, to: string) {
    const result = await c.query(`UPDATE exam_app.answer_plan_items
        SET action=CASE WHEN id=$2 THEN 'original' ELSE 'simulate_alternative' END
        WHERE plan_id=$1 AND ((id=$2 AND action='simulate_alternative') OR (id=$3 AND action='original'))`,
    [plan.planId, from, to]);
    if (result.rowCount !== 2) throw new Error('EXAM_SIMULATION_PLAN_CONFLICT');
}
