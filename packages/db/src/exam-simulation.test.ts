import { describe, expect, it } from 'vitest';
import type { Difficulty } from '@solveflow/contracts/agent';
import { decideSimulation } from './exam-simulation.js';

const easy: Difficulty = { knowledge: 1, solving: 1, confidence: 'high' };
const hard: Difficulty = { knowledge: 4, solving: 5, confidence: 'high' };

function play(initial: boolean[], ratings: (Difficulty | undefined)[], order: number[], version: 2 | 3 = 3, unusable: number[] = []) {
    const slots = initial.map((planned, i) => ({ id: String(i), planned, applied: false, open: true, displayed: false, difficulty: ratings[i] ?? null }));
    const budget = initial.filter(Boolean).length;
    const chosen: number[] = [];
    for (const n of order) {
        const slot = slots[n]!;
        const result = decideSimulation(slots, slot.id, ratings[n], version);
        if (result.apply && !unusable.includes(n)) {
            if (result.donor) {
                const donor = slots[Number(result.donor)]!;
                const recoverable = result.reason === 'recovery' && unusable.includes(Number(result.donor));
                if ((!donor.open && !recoverable) || !donor.planned || donor.applied || slot.planned) throw new Error('INVALID_DONOR');
                donor.planned = false;
                slot.planned = true;
            }
            slot.applied = true;
            chosen.push(n);
        } else if (result.reason === 'deferred') {
            const target = slots[Number(result.target)]!;
            if (!target.open || target.planned || !slot.planned) throw new Error('INVALID_TARGET');
            target.planned = true;
            slot.planned = false;
        }
        slot.open = false;
        slot.displayed = true;
        if (slots.filter(s => s.planned).length !== budget || chosen.length > budget) throw new Error('QUOTA_DRIFT');
    }
    return chosen;
}

describe('module simulation', () => {
    it('takes an early knowledge-intensive question but limits how many ties can run ahead of schedule', () => {
        const slots = Array.from({ length: 24 }, (_, i) => ({
            id: String(i), planned: [4, 10, 16, 22].includes(i), applied: false,
            displayed: false, open: true, difficulty: null,
        }));
        const specialist = { ...easy, knowledge: 4, solving: 2 };
        const combined = { ...easy, knowledge: 3, solving: 3 };
        expect(decideSimulation(slots, '0', specialist, 2)).toEqual({ apply: false, reason: 'regular' });
        for (const rating of [specialist, combined, { ...easy, knowledge: 2, solving: 4 }]) {
            expect(decideSimulation(slots, '0', rating, 3)).toEqual({ apply: true, reason: 'difficulty', donor: '4' });
        }
        for (const rating of [{ ...specialist, knowledge: 3 }, { ...specialist, knowledge: 5, solving: 1 }, { ...combined, confidence: 'low' as const }]) {
            expect(decideSimulation(slots, '0', rating, 3)).toEqual({ apply: false, reason: 'regular' });
        }
        const behind = slots.map((s, i) => i === 0 ? { ...s, open: false, displayed: true, difficulty: hard } : s);
        expect(decideSimulation(behind, '1', combined, 3)).toEqual({ apply: false, reason: 'regular' });
        const tied = slots.map((s, i) => i < 2 ? { ...s, open: false, displayed: true, applied: true, planned: true, difficulty: combined }
            : { ...s, planned: i === 16 || i === 22 });
        expect(decideSimulation(tied, '2', combined, 3)).toEqual({ apply: false, reason: 'regular' });
    });

    it('uses the two opportunities before a checkpoint for multi-step questions in version 3 only', () => {
        const slots = Array.from({ length: 12 }, (_, i) => ({
            id: String(i), planned: i === 4 || i === 10, applied: false,
            displayed: i < 2, open: i >= 2, difficulty: i < 2 ? easy : null,
        }));
        const multiStep = { ...easy, knowledge: 2, solving: 3 };
        expect(decideSimulation(slots, '2', multiStep, 2)).toEqual({ apply: false, reason: 'regular' });
        expect(decideSimulation(slots, '2', multiStep, 3)).toEqual({ apply: true, reason: 'difficulty', donor: '4' });
        expect(decideSimulation(slots, '2', { ...multiStep, confidence: 'low' }, 3)).toEqual({ apply: false, reason: 'regular' });
        expect(decideSimulation(slots, '2', { ...multiStep, knowledge: 1 }, 3)).toEqual({ apply: false, reason: 'regular' });
        expect(decideSimulation(slots, '2', { ...multiStep, solving: 2 }, 3)).toEqual({ apply: false, reason: 'regular' });
        const earlier = slots.map((s, i) => i === 1 ? { ...s, displayed: false, open: true } : s);
        expect(decideSimulation(earlier, '1', multiStep, 3)).toEqual({ apply: false, reason: 'regular' });
    });

    it('protects the last place from relative ranking in the first half without blocking absolute difficulty', () => {
        const slots = Array.from({ length: 12 }, (_, i) => ({
            id: String(i), planned: i === 0 || i === 10, applied: i === 0,
            displayed: i < 5, open: i >= 5, difficulty: i < 5 ? easy : null,
        }));
        const routine = { ...easy, knowledge: 2, solving: 2 };
        expect(decideSimulation(slots, '5', routine, 2)).toMatchObject({ apply: true, reason: 'difficulty' });
        expect(decideSimulation(slots, '5', routine, 3)).toEqual({ apply: false, reason: 'regular' });
        expect(decideSimulation(slots, '5', hard, 3)).toMatchObject({ apply: true, reason: 'difficulty' });
        const later = slots.map((s, i) => i === 5 ? { ...s, displayed: true, open: false, difficulty: easy } : s);
        expect(decideSimulation(later, '6', routine, 3)).toMatchObject({ apply: true, reason: 'difficulty' });
    });

    it('distinguishes a single target from the last of several when a strong candidate beats the reference', () => {
        const candidate = { ...easy, knowledge: 3, solving: 3 };
        const slots = Array.from({ length: 24 }, (_, i) => ({
            id: String(i), planned: i === 18, applied: false,
            displayed: i < 4, open: i >= 4, difficulty: i < 4 ? easy : null,
        }));
        expect(decideSimulation(slots, '4', candidate, 2)).toEqual({ apply: false, reason: 'regular' });
        expect(decideSimulation(slots, '4', candidate, 3)).toEqual({ apply: true, reason: 'difficulty', donor: '18' });
        const partlySpent = slots.map((s, i) => i === 0 ? { ...s, planned: true, applied: true } : s);
        expect(decideSimulation(partlySpent, '4', candidate, 3)).toEqual({ apply: false, reason: 'regular' });
        for (const rating of [null, candidate, { ...candidate, confidence: 'low' as const }, { ...candidate, knowledge: 4, solving: 2 }]) {
            const prior = slots.map(s => ({ ...s, difficulty: s.displayed ? rating : null }));
            expect(decideSimulation(prior, '4', candidate, 3)).toEqual({ apply: false, reason: 'regular' });
        }
    });

    it('ignores a small rating advantage only for early priority, preserving the frozen version and the deadline', () => {
        const routine = { ...easy, knowledge: 3, solving: 2 };
        const next = { ...easy, knowledge: 2, solving: 3 };
        const slots = Array.from({ length: 12 }, (_, i) => ({
            id: String(i), planned: i === 0 || i === 10, applied: i === 0,
            displayed: i < 5, open: i >= 5, difficulty: i < 5 ? routine : null,
        }));
        expect(decideSimulation(slots, '5', next, 1)).toMatchObject({ apply: true, reason: 'difficulty' });
        expect(decideSimulation(slots, '5', next, 2)).toEqual({ apply: false, reason: 'regular' });
        for (const version of [2, 3] as const) {
            const pastHalf = slots.map((s, i) => i === 5 ? { ...s, displayed: true, open: false, difficulty: routine } : s);
            expect(decideSimulation(pastHalf, '6', next, version)).toEqual({ apply: false, reason: 'regular' });
            expect(decideSimulation(pastHalf, '6', { ...routine, knowledge: 4 }, version)).toMatchObject({ apply: true, reason: 'difficulty' });
            expect(decideSimulation(pastHalf, '6', { ...routine, solving: 3 }, version)).toMatchObject({ apply: true, reason: 'difficulty' });
        }
        const atDeadline = slots.map((s, i) => i < 10 ? { ...s, displayed: true, open: false, difficulty: routine } : s);
        expect(decideSimulation(atDeadline, '10', next)).toMatchObject({ apply: true, reason: 'deadline' });
    });

    it('uses an eligible planned slot when another token has already been lost', () => {
        const slots = [true, true, false, false, false, false, false, false].map((planned, i) => ({
            id: String(i), planned, applied: false, open: i !== 0, displayed: false, difficulty: null,
        }));
        expect(decideSimulation(slots, '1', easy)).toMatchObject({ apply: true, reason: 'deadline' });
    });

    it('protects the last spare opportunity when assessment stops and the last planned answer may be unusable', () => {
        const slots = Array.from({ length: 6 }, (_, i) => ({
            id: String(i), planned: i === 0 || i === 5, applied: i === 0,
            displayed: i < 4, open: i >= 4, difficulty: i < 4 ? hard : null,
        }));
        expect(decideSimulation(slots, '4', undefined, 2)).toEqual({ apply: false, reason: 'regular' });
        for (const rating of [undefined, { ...hard, confidence: 'low' as const }]) {
            expect(decideSimulation(slots, '4', rating, 3)).toEqual({ apply: true, reason: 'deadline', donor: '5' });
            expect(decideSimulation(slots, '5', rating, 3)).toEqual({ apply: true, reason: 'fallback' });
        }
    });

    it('leaves room for two unusable final answers in a long ranked module', () => {
        const slots = Array.from({ length: 24 }, (_, i) => ({
            id: String(i), planned: [1, 7, 13, 21].includes(i), applied: [1, 7, 13].includes(i),
            displayed: i < 21, open: i >= 21, difficulty: i < 21 ? hard : null,
        }));
        expect(decideSimulation(slots, '21', easy, 2)).toMatchObject({ apply: false, reason: 'deferred' });
        expect(decideSimulation(slots, '21', easy, 3)).toEqual({ apply: true, reason: 'deadline' });
        const unplanned = slots.map((s, i) => i >= 21 ? { ...s, planned: i === 23 } : s);
        expect(decideSimulation(unplanned, '21', undefined, 3)).toEqual({ apply: true, reason: 'deadline', donor: '23' });
        const ungraded = unplanned.map(s => ({ ...s, difficulty: null }));
        expect(decideSimulation(ungraded, '21', undefined, 3)).toEqual({ apply: false, reason: 'regular' });
    });

    it('uses the last eligible opportunity before three incomplete answers end a 24-item module', () => {
        const slots = Array.from({ length: 24 }, (_, i) => ({
            id: String(i), planned: [1, 7, 13, 22].includes(i), applied: [1, 7, 13].includes(i),
            displayed: i < 20, open: i >= 20, difficulty: i < 20 ? hard : null,
        }));
        expect(decideSimulation(slots, '20', easy, 2)).toEqual({ apply: false, reason: 'regular' });
        expect(decideSimulation(slots, '20', easy, 3)).toEqual({ apply: true, reason: 'deadline', donor: '22' });
        const earlier = slots.map((s, i) => i === 19 ? { ...s, displayed: false, open: true } : s);
        expect(decideSimulation(earlier, '19', easy, 3)).toEqual({ apply: false, reason: 'regular' });
    });

    it.each([
        { missing: 2, expected: 6072 },
        { missing: 3, expected: 42504 },
    ])('fills every feasible budget with $missing unavailable positions in a ranked 24-item module', ({ missing, expected }) => {
        const order = Array.from({ length: 24 }, (_, i) => i);
        const ratings = missing === 2
            ? order.map(i => i < 12 ? hard : i % 2 ? easy : undefined)
            : order.map(i => i < 2 ? hard : i % 3 === 0 ? undefined : easy);
        let cases = 0;
        for (let budget = 1; budget <= order.length - missing; budget++) {
            const planned = order.map(i => Math.floor((i + 1) * budget / 24) !== Math.floor(i * budget / 24));
            const check = (unavailable: number[]) => {
                const chosen = play(planned, ratings, order, 3, unavailable);
                if (chosen.length !== budget || chosen.some(n => unavailable.includes(n))) {
                    throw new Error(`BUDGET_${budget}_UNAVAILABLE_${unavailable.join('_')}`);
                }
                cases++;
            };
            for (let i = 0; i < 23; i++) for (let j = i + 1; j < 24; j++) {
                if (missing === 2) check([i, j]);
                else for (let k = j + 1; k < 24; k++) check([i, j, k]);
            }
        }
        expect(cases).toBe(expected);
    });

    it('spends under high pressure without waiting until the last spare opportunity', () => {
        const slots = [true, true, false, true, false].map((planned, i) => ({
            id: String(i), planned, applied: false, open: true, displayed: false, difficulty: null,
        }));
        // A harder displayed question would otherwise block this one at the checkpoint.
        slots.push({ id: '5', planned: false, applied: false, open: false, displayed: true, difficulty: null });
        const state = slots.map(slot => slot.displayed ? { ...slot, difficulty: hard } : slot);
        expect(decideSimulation(state, '2', easy)).toMatchObject({ apply: true, reason: 'deadline' });
        expect(decideSimulation(state, '2')).toEqual({ apply: false, reason: 'regular' });
    });

    it('preserves every small budget in both orders, including missing and low-confidence ratings', () => {
        const order = [0, 1, 2, 3, 4, 5];
        for (let mask = 0; mask < 64; mask++) {
            const initial = order.map(i => Boolean(mask & 1 << i));
            const expected = order.filter(i => initial[i]);
            expect(play(initial, [], order)).toEqual(expected);
            expect(play(initial, order.map(() => ({ ...hard, confidence: 'low' })), order)).toEqual(expected);
            for (let ratings = 0; ratings < 64; ratings++) {
                const values = order.map(i => ratings & 1 << i ? hard : easy);
                for (const sequence of [order, [...order].reverse()]) {
                    const chosen = play(initial, values, sequence);
                    if (chosen.length !== expected.length) throw new Error('INCOMPLETE_QUOTA');
                }
            }
        }
    });

    it('prefers early hard questions and reserves one or two final opportunities according to the frozen version', () => {
        const order = Array.from({ length: 22 }, (_, i) => i);
        const planned = order.map(i => [2, 8, 13, 19].includes(i));
        expect(play(planned, order.map(i => [1, 9, 12, 18].includes(i) ? hard : easy), order)).toEqual([1, 9, 12, 18]);
        expect(play(planned, order.map(() => easy), order, 2)).toEqual([3, 9, 14, 20]);
        expect(play(planned, order.map(() => easy), order, 3)).toEqual([3, 9, 14, 19]);
    });

    it('does not force an unusually easy question at a segment boundary while there is room', () => {
        const order = Array.from({ length: 22 }, (_, i) => i);
        const planned = order.map(i => i === 4 || i === 21);
        const routine = { ...easy, knowledge: 2, solving: 2 };
        const ratings = order.map(i => i < 2 || i === 9 ? easy : routine);
        ratings[10] = { ...easy, knowledge: 3, solving: 3 };
        ratings[16] = hard;
        expect(play(planned, ratings, order)).toEqual([10, 16]);
    });

    it('recognizes a relatively hard question even when the entire module scores below three', () => {
        const order = Array.from({ length: 22 }, (_, i) => i);
        const planned = order.map(i => i === 4 || i === 19);
        const routine = { ...easy, knowledge: 2, solving: 2 };
        const ratings = order.map(i => i < 2 || i === 9 ? easy : routine);
        ratings[14] = { ...routine, solving: 3 };
        expect(play(planned, ratings, order)).toEqual([10, 14]);
    });

    it('keeps previously selected ratings in the reference so ties cannot drain the budget early', () => {
        const order = Array.from({ length: 22 }, (_, i) => i);
        const ratings = order.map(i => {
            if (i < 2) return easy;
            if ([2, 5, 7].includes(i)) return { ...easy, solving: 2 };
            if (i === 14 || i === 19) return hard;
            return { ...easy, knowledge: 2, solving: 2 };
        });
        expect(play(order.map(i => [2, 7, 13, 18].includes(i)), ratings, order)).toEqual([3, 9, 14, 19]);
    });

    it('improves hard-question coverage across every placement of four hard questions among 22', () => {
        const order = Array.from({ length: 22 }, (_, i) => i);
        const plans = [[0, 5, 11, 16], [2, 8, 13, 19], [4, 10, 15, 21]].map(set => order.map(i => set.includes(i)));
        let cases = 0, baseline = 0, selected = 0;
        for (let a = 0; a < 19; a++) for (let b = a + 1; b < 20; b++) {
            for (let c = b + 1; c < 21; c++) for (let d = c + 1; d < 22; d++) {
                const positions = [a, b, c, d];
                const ratings = order.map(i => positions.includes(i) ? hard : easy);
                for (const plan of plans) {
                    const result = play(plan, ratings, order);
                    if (result.length !== 4) throw new Error('INCOMPLETE_QUOTA');
                    cases++;
                    baseline += positions.filter(i => plan[i]).length;
                    selected += result.filter(i => ratings[i] === hard).length;
                }
            }
        }
        expect(cases).toBe(21945);
        expect(selected).toBeGreaterThan(baseline);
        expect(selected / cases).toBeGreaterThan(3);
    });
});
