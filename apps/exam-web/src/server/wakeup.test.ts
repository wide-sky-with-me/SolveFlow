import { describe, expect, it } from 'vitest';
import { buildExamSolverMessage, createWakeup } from './worker.js';

describe('buildExamSolverMessage', () => {
    const mathModule = { code: 'math', title: '数学一', sectionCode: 'math', subject: 'math' as const, questionCount: 22, durationSeconds: null, responseKinds: ['single-choice' as const, 'numeric' as const], calculator: 'allowed' as const, promptChoices: null, wordLimit: null };
    const rwModule = { code: 'rw', title: '阅读一', sectionCode: 'reading', subject: 'english' as const, questionCount: 27, durationSeconds: null, responseKinds: ['single-choice' as const], calculator: 'unspecified' as const, promptChoices: null, wordLimit: null };

    it('adds numeric distractor hint only for solve jobs on simulate_alternative slots in numeric-capable modules', () => {
        const simMath = buildExamSolverMessage({ purpose: 'solve', planAction: 'simulate_alternative', module: mathModule });
        expect(simMath).toContain('hasMultipleValidAnswers');
        expect(simMath).toContain('plausibleWrongValues');

        const origMath = buildExamSolverMessage({ purpose: 'solve', planAction: 'original', module: mathModule });
        expect(origMath).not.toContain('plausibleWrongValues');

        const simRw = buildExamSolverMessage({ purpose: 'solve', planAction: 'simulate_alternative', module: rwModule });
        expect(simRw).not.toContain('plausibleWrongValues');

        const verifyMath = buildExamSolverMessage({ purpose: 'verify', planAction: 'simulate_alternative', module: mathModule });
        expect(verifyMath).not.toContain('plausibleWrongValues');
    });
});

describe('createWakeup', () => {
    it('wakes waiting workers immediately and consumes pre-arrival notifications once without busy-spinning', async () => {
        const wakeup = createWakeup();
        const signal = new AbortController().signal;

        const started = performance.now();
        setTimeout(() => wakeup.notify(), 10);
        await wakeup.wait(5000, signal);
        expect(performance.now() - started).toBeLessThan(500);

        // A notification arriving while workers are between claimJob() and wait() is consumed once.
        wakeup.notify();
        const preNotified = performance.now();
        await wakeup.wait(5000, signal);
        expect(performance.now() - preNotified).toBeLessThan(100);

        // Next wait without a new notification honors the fallback timeout.
        const fallback = performance.now();
        await wakeup.wait(25, signal);
        expect(performance.now() - fallback).toBeGreaterThanOrEqual(18);
    });

    it('rejects promptly on abort without retaining listeners', async () => {
        const wakeup = createWakeup();
        const controller = new AbortController();
        const pending = wakeup.wait(5000, controller.signal);
        controller.abort(new Error('STOP'));
        await expect(pending).rejects.toThrow('STOP');
    });
});
