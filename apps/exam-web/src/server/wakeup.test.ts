import { describe, expect, it } from 'vitest';
import { questionLevelHint } from './question-level.js';
import { rewriteInstructions, assessmentFor, buildExamSolverMessage, createWakeup } from './worker.js';

describe('buildExamSolverMessage', () => {
    const mathModule = { code: 'math', title: '数学一', sectionCode: 'math', subject: 'math' as const, questionCount: 22, durationSeconds: null, responseKinds: ['single-choice' as const, 'numeric' as const], calculator: 'allowed' as const, promptChoices: null, wordLimit: null };
    const rwModule = { code: 'rw', title: '阅读一', sectionCode: 'reading', subject: 'english' as const, questionCount: 27, durationSeconds: null, responseKinds: ['single-choice' as const], calculator: 'unspecified' as const, promptChoices: null, wordLimit: null };

    it('passes only the current rubric to independent review and separates writing families', () => {
        const task = {purpose:'solve' as const,planAction:'original' as const,exam:'ap' as const,module:{
            ...mathModule,responseKinds:['short-answer' as const,'multipart' as const],
        },position:2,pointPlans:[{module:'math',target:1,rows:['A3','A2 | private guidance']}]};
        expect(assessmentFor(task)).toEqual({assessment:{scheme:'ap-frq',rule:'A2 | private guidance'}});
        expect(buildExamSolverMessage(task)).not.toContain('private guidance');
        expect(assessmentFor({...task,module:mathModule})).toEqual({});
        const module={...rwModule,responseKinds:['essay' as const]};
        for (const [exam,rule] of [['ap','Thesis1 Evidence4 Depth1'],['act','Ideas12 Support12 Organization12 Language12'],
            ['sat','Reading4 Analysis4 Writing4'],['tara',undefined]] as const) {
            expect(assessmentFor({...task,exam,module})).toEqual({assessment:{scheme:exam==='ap'?'ap-english':exam,rule}});
        }
    });

    it('keeps target bands out of the independent review, including a later recheck',()=>{
        const module={...rwModule,code:'writing',questionCount:1,responseKinds:['essay' as const]};
        const pointPlans=[{module:'writing',rewriteTolerance:0,target:{actScore:9},rows:['Ideas12 Support12 Organization12 Language12']}];
        const task={module,pointPlans,position:1,exam:'act' as const,purpose:'solve' as const,planAction:'original' as const};
        expect(rewriteInstructions(task,[])).toContain('Ideas 5/6');
        expect(rewriteInstructions(task,[])).toContain('Support 4/6');
        expect(rewriteInstructions({...task,purpose:'verify'},[])).toBeUndefined();
        expect(buildExamSolverMessage(task)).toBe(buildExamSolverMessage({...task,pointPlans:[]}));
        expect(assessmentFor(task)).toEqual(assessmentFor({...task,pointPlans:[]}));
        const ap={...task,exam:'ap' as const,pointPlans:[{module:'writing',target:2,rows:['Thesis1 Evidence4 Depth1'],rewriteTolerance:0}]};
        expect(rewriteInstructions(ap,[])).toContain('Evidence 3/4');
        expect(rewriteInstructions({...ap,pointPlans:[]},[])).toBeUndefined();
        const frq={...ap,module:{...mathModule,responseKinds:['short-answer' as const],questionCount:2},position:2,
            pointPlans:[{module:'math',target:2,rows:['A2','B3 | 定义、计算与单位'],rewriteTolerance:0}]};
        expect(rewriteInstructions(frq,[[{label:'A',earned:1,max:2,note:'有结论'}]])).toContain('B 2/3');
        expect(rewriteInstructions(frq,[])).toContain('定义、计算与单位');
    });

    it('limits elaboration by ACT and SAT dimension only in the rewrite request',()=>{
        const module={...rwModule,code:'writing',questionCount:1,responseKinds:['essay' as const]};
        const task={module,position:1,purpose:'solve' as const,planAction:'original' as const};
        const act=(actScore:number)=>({...task,exam:'act' as const,pointPlans:[{
            module:'writing',target:{actScore},rows:['Ideas12 Support12 Organization12 Language12'],rewriteTolerance:1,
        }]});
        const six=rewriteInstructions(act(6),[]);
        expect(six).toContain('只给一个笼统理由');
        expect(six).toContain('Ideas 3/6，Support 3/6，Organization 3/6，Language 2/6');
        expect(six).toContain('若题面明确要求评价多个观点');
        expect(six).toContain('重复用相同的词');
        expect(six).toContain('120 个英文单词');
        expect(buildExamSolverMessage(act(6))).toEqual(buildExamSolverMessage(act(7)));
        expect(assessmentFor(act(6))).toEqual(assessmentFor(act(7)));
        expect(rewriteInstructions(act(4),[])).not.toContain('重复用相同的词');
        const mixed=rewriteInstructions(act(7),[]);
        expect(mixed).not.toContain('重复用相同的词');
        expect(mixed).toContain('Ideas 4/6');
        expect(mixed).toContain('只给一个笼统理由');
        expect(mixed).toContain('清楚分段');
        expect(rewriteInstructions(act(10),[])).not.toContain('只给一个笼统理由');
        const sat=(satScores:[number,number,number])=>({...task,exam:'sat' as const,pointPlans:[{
            module:'writing',target:{satScores},rows:['Reading4 Analysis4 Writing4'],rewriteTolerance:0,
        }]});
        const low=sat([2,2,2]),mid=sat([3,2,3]),high=sat([4,3,4]);
        expect(rewriteInstructions(low,[])).toContain('只点出话题');
        expect(rewriteInstructions(mid,[])).toContain('只转述一个细节');
        expect(rewriteInstructions(high,[])).toContain('只解释一种手法');
        expect(rewriteInstructions(high,[])).toContain('转述不用引号');
        const total={...mid,pointPlans:[{module:'writing',target:4,rows:['Reading4 Analysis4 Writing4'],rewriteTolerance:1}]};
        expect(rewriteInstructions(total,[])).toEqual(rewriteInstructions(mid,[]));
        expect(assessmentFor(total)).toEqual(assessmentFor(mid));
        expect(buildExamSolverMessage(total)).toEqual(buildExamSolverMessage(mid));
        expect(buildExamSolverMessage(low)).toEqual(buildExamSolverMessage(high));
        expect(assessmentFor(mid)).toEqual(assessmentFor(low));
    });

    it('selects the matching AP essay task only for ordered AP English templates', () => {
        const module={...rwModule,code:'writing',questionCount:3,title:'Synthesis / Rhetorical Analysis / Argument',responseKinds:['essay' as const]};
        const task={purpose:'solve' as const,planAction:'original' as const,exam:'ap' as const,module};
        expect([1,2,3].map(position=>assessmentFor({...task,position}).assessment?.apTask)).toEqual(['synthesis','rhetoric','argument']);
        expect(assessmentFor({...task,module:{...module,title:'Custom'},position:1}).assessment?.apTask).toBeUndefined();
        const plan={module:'writing',target:6,rows:Array<string>(3).fill('Thesis1 Evidence4 Depth1'),rewriteTolerance:1};
        const prior=(points:number)=>['Thesis','Evidence','Depth'].map((label,i)=>({
            label,max:[1,4,1][i],earned:[1,points-1,0][i],note:'review',
        }));
        const draft=(loss:number)=>rewriteInstructions({...task,position:3,pointPlans:[{...plan,target:loss}]},[prior(5),prior(3)]);
        expect(draft(6)).toContain('Evidence 3/4');
        expect(draft(6)).toContain('第二个只用一句话');
        expect(draft(6)).toContain('200 个英文单词');
        expect(draft(9)).not.toContain('不表态');
        expect(draft(10)).toContain('Thesis 0/1');
        expect(draft(10)).toContain('120 个英文单词');
        expect(draft(4)).toContain('深入讨论限制');
        expect(rewriteInstructions({...task,position:2,pointPlans:[plan]},[])).not.toContain('论证题');
        expect(buildExamSolverMessage(task)).not.toContain('borderline');
    });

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
        const noRanking = buildExamSolverMessage({ ...task, simulationVersion: 3, noRankingChoice: true });
        expect(noRanking).toContain(questionLevelHint);
        expect(noRanking).not.toContain('定理');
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

    it('uses one subject rubric and reuses existing ratings without losing numeric alternatives', () => {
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
        expect(buildExamSolverMessage({ ...task, exam: 'tara', module: { ...rwModule, responseKinds: ['essay'] } })).toContain(questionLevelHint);
        const display = buildExamSolverMessage({ ...task, noRankingChoice: true });
        expect(display).toContain(questionLevelHint);
        expect(display).toContain('plausibleWrongValues');
        const reuse = buildExamSolverMessage({ ...task, priorDifficulty: { knowledge: 3, solving: 2, confidence: 'high' } });
        expect(reuse).not.toContain('difficulty');
        expect(reuse).toContain('plausibleWrongValues');
    });

    it('requests a level on ordinary solves, numeric distractors only during simulation and neither on verification', () => {
        const task = { planAction: 'original' as const, module: mathModule, simulationModule: true };
        const prompt = buildExamSolverMessage({ ...task, purpose: 'solve' });
        expect(prompt).toContain('difficulty');
        expect(prompt).toContain('plausibleWrongValues');
        expect(buildExamSolverMessage({ ...task, purpose: 'verify' })).not.toMatch(/difficulty|plausibleWrongValues/);
        const ordinary = buildExamSolverMessage({ ...task, purpose: 'solve', simulationModule: false });
        expect(ordinary).toContain(questionLevelHint);
        expect(ordinary).not.toContain('plausibleWrongValues');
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
