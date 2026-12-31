import { expect, it } from 'vitest';
import { AnswerCandidateSchema, assessVerificationCoverage, VerificationSchema, SingleWrittenReviewSchema } from './agent.js';
import { PointPlansSchema, maxLoss, rewriteGoal, renderWrittenAnswer, parseRule, validatedMarks, pointReport, writingRule } from './rubric.js';

it('publishes the answers in printed order including workings, not only the summary', () => {
  expect(renderWrittenAnswer({ answer: 'summary', problem: {response: {parts: ['a','b']}}, parts: [
    {label: 'b', answer: 'because'}, {label: 'a', answer: '2+2=4'},
  ]})).toBe('a  2+2=4\n\nb  because');
});
const mark = (label:string, max:number, earned=max, k=3) => ({label,max,earned,knowledge:k,solving:k,note:'checked'});
it('keeps point labels, dependencies and score ceilings authoritative', () => {
  expect(parseRule('A2! B3 | evidence')?.points).toHaveLength(2);
  for (const raw of ['A2 A1','B0','A1x','A2 C200','A1 |']) expect(parseRule(raw)).toBeUndefined();
  expect(validatedMarks('A2 B3', [mark('A',2),mark('A',3)])).toBeUndefined();
  expect(validatedMarks('A2 B3', [mark('A',2)])).toBeUndefined();
  expect(validatedMarks('A2', [mark('A',2,3)])).toBeUndefined();
  expect(validatedMarks('A2', [mark('A',3,2)])).toBeUndefined();
  expect(writingRule('tara')).toBeUndefined();
});
it('accounts for natural losses and chooses the hardest reachable exact combination', () => {
  const plan = {module:'frq',target:4,rows:['A2!','A3!','A2']};
  const rows = [[mark('A',2,2,5)],[mark('A',3,3,3)],[mark('A',2,1,2)]];
  const summary = pointReport(plan,rows);
  expect(summary).toMatchObject({natural:1,allocated:3,gap:0,remaining:0});
  expect(summary.items.map(x=>x.extra)).toEqual([2,0,1]);
  expect(pointReport({...plan,target:3,rows:['A2!','A3!']},rows.slice(0,2)).items.map(x=>x.extra)).toEqual([0,3]);
  expect(pointReport({...plan,target:1,rows:['A2!']},[rows[0]])).toMatchObject({allocated:0,gap:1});
  expect(pointReport(plan,[rows[0],undefined,rows[2]])).toMatchObject({remaining:1,allocated:0});
  expect(pointReport({...plan,target:0},rows)).toMatchObject({allocated:0,over:1});
});

it('keeps a score separate from PASS and requires a complete matching scale', () => {
  const candidate=AnswerCandidateSchema.parse({
    schemaVersion:1,kind:'answer',problem:{text:'Explain.',subject:'math',uncertainties:[],response:{type:'short-answer'}},
    answer:'Complete.',steps:[],knowledgePoints:[],citationIds:[],clarificationQuestions:[],
  });
  const spec={scheme:'ap-frq' as const,rule:'A2'};
  const review=VerificationSchema.parse({schemaVersion:1,verdict:'pass',checked:['transcription','logic'],issues:[],marks:[mark('A',2)]});
  expect(assessVerificationCoverage(review,candidate,'ap',spec).marks).toEqual(review.marks);
  expect(assessVerificationCoverage(review,candidate,'ap').marks).toBeUndefined();
  expect(assessVerificationCoverage(review,candidate,'ap',{...spec,rule:'B2'}).marks).toBeUndefined();
  expect(assessVerificationCoverage({...review,evidenceStatus:'uncertain'},candidate,'ap',spec).marks).toBeUndefined();
  const extra=VerificationSchema.parse({...review,coverage:[{partLabel:'A',checked:review.checked,verdict:'pass'}]});
  expect(SingleWrittenReviewSchema.safeParse(extra).success).toBe(false);
  const result=assessVerificationCoverage(extra,candidate,'ap',spec);
  expect(result.verdict).toBe('unknown');
  expect(result.marks).toBeUndefined();
  const feedback=assessVerificationCoverage({...review,feedback:'回应反方'},candidate,'tara',{scheme:'tara'});
  expect(feedback.feedback).toBe('回应反方');
  expect(feedback.marks).toBeUndefined();
});
it('respects ACT and SAT dimension floors and withholds invalid rows', () => {
  for (const [exam,minimum,cap] of [['act',2,40],['sat',1,9]] as const) {
    const line=writingRule(exam)??'';
    const marks=parseRule(line)?.points.map(p=>mark(p.label,p.max))??[];
    const plan={module:'writing',target:cap,rows:[line]};
    expect(maxLoss(exam,plan.rows)).toBe(cap);
    const summary=pointReport(plan,[marks],minimum);
    expect(summary).toMatchObject({allocated:cap,remaining:0,gap:0});
    expect(pointReport(plan,[marks.map(m=>({...m,earned:minimum-1}))],minimum)).toMatchObject({remaining:1,allocated:0});
    expect(assessVerificationCoverage(VerificationSchema.parse({schemaVersion:1,verdict:'pass',issues:[],
      checked:['transcription','logic'],marks:marks.map(m=>({...m,earned:minimum-1}))}),undefined,exam,{scheme:exam,rule:line}).marks).toBeUndefined();
  }
});
it('uses attainable points first, then difficulty, retaining deterministic low-confidence fallback', () => {
  const rows=['A3!','A2!','A2!'];
  const reviews=[[mark('A',3,3,5)],[mark('A',2,2,2)],[mark('A',2,2,2)]];
  for (const [target,best] of [0,0,2,3,4,5,5,7].entries()) {
    expect(pointReport({module:'frq',target,rows},reviews).allocated).toBe(best);
  }
  const low={...mark('A',2,2,5),confidence:'low'};
  const plan={module:'frq',target:2,rows:['A2','A2']};
  expect(pointReport(plan,[[low],[mark('A',2,2,1)]]).items.map(i=>i.extra)).toEqual([0,2]);
  expect(pointReport(plan,[[low],[low]]).items.map(i=>i.extra)).toEqual([2,0]);
});

it('limits AP synthesis evidence to distinct cited sources without altering the verdict or other rows', () => {
  const assess=(sources?:string[])=>assessVerificationCoverage(VerificationSchema.parse({
    schemaVersion:1,verdict:'pass',checked:['transcription','logic'],issues:[],marks:[
      mark('Thesis',1),{...mark('Evidence',4),sources},mark('Depth',1),
    ],
  }),undefined,'ap',{scheme:'ap-english',apTask:'synthesis',rule:'Thesis1 Evidence4 Depth1'});
  expect(assess(['A','A','F']).marks?.map(m=>m.earned)).toEqual([1,1,1]);
  expect(assess(['B']).marks?.[1]?.earned).toBe(0);
  expect(assess(['B','F','E']).marks?.[1]?.earned).toBe(4);
  expect(assess().marks).toBeUndefined();
  expect(assess().verdict).toBe('pass');
  const rhetoric=VerificationSchema.parse({schemaVersion:1,verdict:'pass',checked:['transcription','logic'],issues:[],
    marks:[mark('Thesis',1),{...mark('Evidence',4),sources:[]},mark('Depth',1)]});
  expect(assessVerificationCoverage(rhetoric,undefined,'ap',
    {scheme:'ap-english',apTask:'rhetoric',rule:'Thesis1 Evidence4 Depth1'}).marks?.[1]?.earned).toBe(4);
});

it('counts ACT score changes after rounding, with the fewest possible raw deductions', () => {
  const rows=[writingRule('act')??''];
  const reviews=[[mark('Ideas',12,11),mark('Support',12,10),mark('Organization',12,11),mark('Language',12,11)]];
  const report=(actScore:number)=>pointReport({module:'writing',rows,target:{actScore}},reviews);
  expect(report(11)).toMatchObject({max:12,target:1,natural:1,allocated:0,over:0});
  expect(report(10)).toMatchObject({max:12,target:2,natural:1,allocated:1,over:0,gap:0});
  expect(report(10).dimensions?.reduce((sum,d)=>sum+d.simulated,0)).toBe(41);
  expect(report(12)).toMatchObject({allocated:0,over:1});
  expect(pointReport({module:'writing',rows,target:6},reviews,2)).toMatchObject({max:48,target:6,natural:5,allocated:1});
  expect(PointPlansSchema.safeParse([{module:'writing',rows,target:{actScore:1}}]).success).toBe(false);
});
it('keeps SAT dimensions independent even when their sums match', () => {
  const rows=[writingRule('sat')??''];
  const plan={module:'essay',rows,target:{satScores:[4,3,3] as [number,number,number]}};
  const report=pointReport(plan,[[mark('Writing',4,3),mark('Reading',4,3),mark('Analysis',4,4)]]);
  expect(report.dimensions?.map(d=>d.simulated)).toEqual([3,3,3]);
  expect(report).toMatchObject({over:1,allocated:1,remaining:0});
  expect(pointReport(plan,[])).toMatchObject({remaining:1,allocated:0});
  expect(PointPlansSchema.safeParse([{...plan,rows:[...rows,...rows]}]).success).toBe(false);
  expect(PointPlansSchema.safeParse([{...plan,target:{satScores:[2,0,4]}}]).success).toBe(false);
});
it('uses the weakest AP boundary once, keeping thesis when other items suffice', () => {
  const rows=[writingRule('ap')??''];
  const reviews=[[mark('Thesis',1,1,5),{...mark('Evidence',4),borderline:true},mark('Depth',1,1,1)]];
  expect(pointReport({module:'writing',rows,target:1},reviews).items[0]?.deductions).toEqual([{label:'Evidence',loss:1}]);
  expect(pointReport({module:'writing',rows,target:2},reviews).items[0]?.deductions).toEqual([{label:'Evidence',loss:1},{label:'Depth',loss:1}]);
});

it('uses actual blind grades without simulated deductions and honors the requested band',()=>{
  const plan={module:'writing',target:2,rows:['Thesis1 Evidence4 Depth1'],rewriteTolerance:0};
  const review=[mark('Thesis',1),mark('Evidence',4),mark('Depth',1)];
  expect(pointReport(plan,[review])).toMatchObject({natural:0,gap:2,allocated:0,over:0,rewriteTolerance:0});
  expect(pointReport({...plan,rewriteTolerance:1},[[...review.slice(0,2),mark('Depth',1,0)]])).toMatchObject({gap:0,allocated:0,over:0});
  expect(pointReport(plan,[])).toMatchObject({remaining:1,allocated:0});
  expect(PointPlansSchema.safeParse([{...plan,rewriteTolerance:-1}]).success).toBe(false);
  expect(PointPlansSchema.safeParse([plan]).success).toBe(true);
  expect(rewriteGoal('ap',plan,1,[])).toEqual({Thesis:1,Evidence:3,Depth:0});
});

it('allocates remaining points across unanswered items, respecting complete groups and reshoots',()=>{
  const plan={module:'frq',rows:['A2','B2! C1','D1'],target:3,rewriteTolerance:0};
  expect(rewriteGoal('ap',plan,2,[[mark('A',2,0)],[mark('B',2),mark('C',1)]])).toEqual({B:2,C:0});
  expect(rewriteGoal('ap',plan,2,[[mark('A',2,1)],undefined,[mark('D',1)]])).toEqual({B:0,C:1});
  expect(rewriteGoal('ap',plan,2,[[mark('A',2,0)],undefined,[mark('D',1,0)]])).toEqual({B:2,C:1});
  expect(rewriteGoal('ap',plan,4,[])).toBeUndefined();
});

it('preserves the AP writing budget and replans from published scores when the last essay changes',()=>{
  const plan={module:'writing',target:6,rows:Array<string>(3).fill(writingRule('ap')??''),rewriteTolerance:1};
  const grade=(earned:number)=>[mark('Thesis',1),mark('Evidence',4,earned-1),mark('Depth',1,0)];
  const planned=[1,2,3].map(i=>rewriteGoal('ap',plan,i,[]));
  expect(planned).toEqual([1,4,4].map(Evidence=>({Thesis:1,Evidence,Depth:0})));
  expect(rewriteGoal('ap',plan,3,[grade(5),grade(3)])).toEqual({Thesis:1,Evidence:3,Depth:0});
  expect(rewriteGoal('ap',plan,3,[grade(5),grade(5),grade(5)])).toEqual({Thesis:1,Evidence:1,Depth:0});
  expect(rewriteGoal('ap',plan,3,[grade(2),grade(2)])).toEqual({Thesis:1,Evidence:4,Depth:1});
  expect(rewriteGoal('ap',{...plan,target:17},2,[grade(4),undefined,grade(4)])).toEqual({Thesis:0,Evidence:0,Depth:0});
  for(let loss=0;loss<=18;loss++){
    const goals=[1,2,3].map(i=>Object.values(rewriteGoal('ap',{...plan,target:loss},i,[])??{}).reduce((a,b)=>a+b,0));
    expect(goals.reduce((a,b)=>a+b,0)).toBe(18-loss);
    expect(goals.every(score=>score>=0 && score<=6)).toBe(true);
    const last=rewriteGoal('ap',{...plan,target:loss},3,[grade(5),grade(3),grade(2)]);
    expect(Object.values(last??{}).reduce((a,b)=>a+b,0)).toBe(Math.max(0,Math.min(6,10-loss)));
  }
});

it('uses a SAT practice total only when requested and still reports each observed band',()=>{
  const rows=[writingRule('sat')??''];
  const plan={module:'essay',rows,target:4,rewriteTolerance:0};
  for(let loss=0;loss<=9;loss++){
    const bands=Object.values(rewriteGoal('sat',{...plan,target:loss},1,[])??{});
    expect(bands).toHaveLength(3);
    expect(bands.reduce((a,b)=>a+b,0)).toBe(12-loss);
    expect(Math.max(...bands)-Math.min(...bands)).toBeLessThanOrEqual(1);
  }
  expect(rewriteGoal('sat',plan,1,[])).toEqual({Reading:3,Analysis:2,Writing:3});
  const scores=[[mark('Reading',4,4),mark('Analysis',4,1),mark('Writing',4,3)]];
  const total=pointReport(plan,scores,1);
  expect(total).toMatchObject({gap:0,over:0,allocated:0,items:[{earned:8}]});
  expect(total.dimensions?.map(d=>[d.goal,d.earned])).toEqual([[null,4],[null,1],[null,3]]);
  expect(pointReport({...plan,target:{satScores:[3,2,3]}},scores,1)).toMatchObject({gap:1,over:1});
  expect(pointReport({...plan,target:3,rewriteTolerance:1},scores,1)).toMatchObject({gap:0,over:0});
  expect(pointReport(plan,[scores[0]?.slice(0,2)],1).remaining).toBe(1);
  expect(rewriteGoal('sat',{...plan,rewriteTolerance:undefined},1,[])).toBeUndefined();
  expect(rewriteGoal('sat',{...plan,target:10},1,[])).toBeUndefined();
});

it('keeps ACT single-reader plans on whole bands and scores the delivered mix independently',()=>{
  const rows=[writingRule('act')??''];
  const plan=(actScore:number)=>({module:'writing',target:{actScore},rows,rewriteTolerance:0});
  for(let score=2;score<=12;score++) {
    const goal=rewriteGoal('act',plan(score),1,[]);
    const marks=Object.entries(goal??{}).map(([label,n])=>mark(label,12,n));
    expect(marks.every(m=>m.earned>=2 && m.earned<=12 && m.earned%2===0)).toBe(true);
    expect(pointReport(plan(score),[marks])).toMatchObject({remaining:0,gap:0,over:0,items:[{earned:score}]});
  }
  const marks=([ideas,support,organization,language]:readonly [number,number,number,number])=>[
    mark('Ideas',12,2*ideas),mark('Support',12,2*support),
    mark('Organization',12,2*organization),mark('Language',12,2*language),
  ];
  for(const mix of [[3,3,3,3],[3,2,3,4],[3,2,2,4],[3,3,2,3],[3,3,3,2]] as const) {
    expect(pointReport(plan(6),[marks(mix)])).toMatchObject({allocated:0,gap:0,over:0,items:[{earned:6}]});
  }
  expect(pointReport(plan(6),[marks([3,3,3,4])])).toMatchObject({allocated:0,gap:1,items:[{earned:7}]});
  expect(pointReport({...plan(6),rewriteTolerance:1},[marks([3,3,3,4])])).toMatchObject({gap:0,items:[{earned:7}]});
  expect(pointReport(plan(6),[undefined])).toMatchObject({remaining:1,items:[{earned:null}]});
  expect(rewriteGoal('act',plan(6),1,[])).toEqual({Ideas:6,Support:6,Organization:6,Language:4});
  expect(rewriteGoal('act',{...plan(6),rewriteTolerance:undefined},1,[])).toBeUndefined();
});

it('compares ACT after rounding and SAT by dimension even if opposite differences cancel',()=>{
  const act={module:'writing',target:{actScore:9},rows:[writingRule('act')??''],rewriteTolerance:1};
  const full=['Ideas','Support','Organization','Language'].map(k=>mark(k,12));
  expect(pointReport(act,[full])).toMatchObject({allocated:0,gap:2,over:0});
  const scores=Object.values(rewriteGoal('act',act,1,[])??{});
  expect(scores.reduce((s,x)=>s+x,0)).toBe(36);
  const sat=PointPlansSchema.parse([{module:'essay',target:{satScores:[4,2,3]},rows:[writingRule('sat')],rewriteTolerance:0}])[0];
  if(!sat)throw Error();
  const report=pointReport(sat,[[mark('Reading',4,3),mark('Analysis',4,3),mark('Writing',4,3)]]);
  expect(report).toMatchObject({allocated:0,gap:1,over:1});
  expect(report.dimensions?.map(d=>d.simulated)).toEqual([3,3,3]);
  expect(rewriteGoal('sat',sat,1,[])).toEqual({Reading:4,Analysis:2,Writing:3});
});

it('leaves credit on each AP subpart if a partial solution can reach the goal',()=>{
  const goal=rewriteGoal('ap',{module:'frq',rows:['A1 B2 C3 D3'],target:2,rewriteTolerance:0},1,[]);
  expect(goal?.A).toBe(1);
  expect(Object.values(goal??{}).every(n=>n>=1)).toBe(true);
  expect(Object.values(goal??{}).reduce((n,m)=>n+m,0)).toBe(7);
});
