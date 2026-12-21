import { describe, expect, it } from 'vitest';
import { buildExamSolverMessage, createWakeup } from './worker.js';

describe('buildExamSolverMessage', () => {
    const mathModule = { code: 'math', title: '数学一', sectionCode: 'math', subject: 'math' as const, questionCount: 22, durationSeconds: null, responseKinds: ['single-choice' as const, 'numeric' as const], calculator: 'allowed' as const, promptChoices: null, wordLimit: null };
    const rwModule = { code: 'rw', title: '阅读一', sectionCode: 'reading', subject: 'english' as const, questionCount: 27, durationSeconds: null, responseKinds: ['single-choice' as const], calculator: 'unspecified' as const, promptChoices: null, wordLimit: null };

    it('anchors minimum knowledge separately from solving steps without changing frozen prompts', () => {
        const task = { purpose: 'solve' as const, planAction: 'original' as const, module: mathModule, simulationModule: true, exam: 'tmua' as const };
        const previous = buildExamSolverMessage({ ...task, simulationVersion: 2 });
        expect(previous).toContain('knowledge知识门槛、solving最短解法');
        const next = buildExamSolverMessage({ ...task, simulationVersion: 3 });
        expect(next).toMatch(/knowledge.*最低.*定理.*solving.*证明/);
        expect(next).toContain('plausibleWrongValues');
        const sat = { ...task, exam: 'sat' as const, module: rwModule };
        const reading = buildExamSolverMessage({ ...sat, simulationVersion: 3 });
        expect(reading).toMatch(/knowledge.*词义.*solving.*干扰/);
        expect(reading).not.toMatch(/定理|plausibleWrongValues/);
        expect(reading).toMatch(/决定答案的词义或语法.*排除最强干扰/);
        expect(reading).not.toContain('临界就低');
        expect(reading.length).toBeLessThanOrEqual(buildExamSolverMessage({ ...sat, simulationVersion: 2 }).length);
        expect(buildExamSolverMessage({ ...task, simulationVersion: 3, noRankingChoice: true })).not.toContain('difficulty');
    });

    it('keeps SAT math and ACT reading grading instructions within the previous prompt length', () => {
        for (const [exam, module] of [['sat', mathModule], ['act', rwModule]] as const) {
            const task = { purpose: 'solve' as const, planAction: 'original' as const, simulationModule: true, exam, module };
            const previous = buildExamSolverMessage({ ...task, simulationVersion: 2 });
            const next = buildExamSolverMessage({ ...task, simulationVersion: 3 });
            expect(next).toMatch(/knowledge最低.*solving.*图糊或存疑.*confidence=low/);
            expect(next.length).toBeLessThanOrEqual(previous.length);
            if (exam === 'sat') expect(next).toMatch(/基础代数.*多步变形.*plausibleWrongValues/);
            else expect(next).toMatch(/学术词义.*跨句证据/);
        }
    });

    it('distinguishes supplied information from required science knowledge in ESAT only', () => {
        for (const subject of ['physics', 'chemistry', 'biology'] as const) {
            const task = {
                purpose: 'solve' as const, planAction: 'original' as const, simulationModule: true, exam: 'esat' as const,
                module: { ...mathModule, subject, responseKinds: ['single-choice' as const] },
            };
            expect(buildExamSolverMessage({ ...task, simulationVersion: 3 })).toMatch(/题内给全.*课内概念.*solving.*组合运算/);
            expect(buildExamSolverMessage({ ...task, simulationVersion: 2 })).not.toContain('题内给全');
            expect(buildExamSolverMessage({ ...task, simulationVersion: 3, module: mathModule })).toContain('基础代数');
        }
    });

    it('uses one subject rubric and skips unnecessary assessments without losing numeric alternatives', () => {
        const task = { purpose: 'solve' as const, planAction: 'original' as const, module: mathModule, simulationModule: true };
        const baseline = buildExamSolverMessage({ ...task, simulationVersion: 1 });
        expect(baseline).toContain('知识深度和迁移');
        const tmua = buildExamSolverMessage({ ...task, exam: 'tmua' });
        expect(tmua).toMatch(/difficulty.*证明/);
        expect(tmua).not.toContain('证据定位');
        expect(buildExamSolverMessage({ ...task, exam: 'act', module: rwModule })).toContain('证据定位');
        const sat = buildExamSolverMessage({ ...task, exam: 'sat', module: rwModule });
        expect(sat).toMatch(/knowledge.*词义.*solving.*干扰/);
        expect(sat).not.toMatch(/plausibleWrongValues|运算|证明/);
        expect(buildExamSolverMessage({ ...task, exam: 'tara', module: { ...rwModule, responseKinds: ['essay'] } })).not.toContain('difficulty');
        for (const skip of [{ noRankingChoice: true }, { priorDifficulty: { knowledge: 3, solving: 2, confidence: 'high' as const } }]) {
            const message = buildExamSolverMessage({ ...task, ...skip });
            expect(message).not.toContain('difficulty');
            expect(message).toContain('plausibleWrongValues');
        }
    });

    it('requests difficulty and numeric hints for unplanned candidates only during a simulation solve', () => {
        const task = { planAction: 'original' as const, module: mathModule, simulationModule: true };
        const prompt = buildExamSolverMessage({ ...task, purpose: 'solve' });
        expect(prompt).toContain('difficulty');
        expect(prompt).toContain('plausibleWrongValues');
        expect(buildExamSolverMessage({ ...task, purpose: 'verify' })).not.toMatch(/difficulty|plausibleWrongValues/);
        expect(buildExamSolverMessage({ ...task, purpose: 'solve', simulationModule: false })).not.toMatch(/difficulty|plausibleWrongValues/);
    });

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
