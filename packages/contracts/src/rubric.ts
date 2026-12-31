// Decision: .agents/notes/implemented/architecture/2026-12-22-written-assessment.md
import { z } from 'zod';
import { MAX_ANSWER_CHARACTERS } from './response-format.js';

// A response with twelve 40-character labels may exceed the unlabelled answer limit.
export const MAX_RENDERED_ANSWER = MAX_ANSWER_CHARACTERS + 12 * 44;
export function renderWrittenAnswer(value: {
  answer: string; problem: { response?: {parts?: string[] | undefined} | undefined };
  parts?: {label:string;answer:string}[] | undefined;
}) {
  const parts = value.parts;
  if (!parts?.length) return value.answer;
  const order = value.problem.response?.parts ?? parts.map(part => part.label);
  return order.map(label => label + '  ' + parts.find(part => part.label === label)?.answer).join('\n\n');
}

export function sameWrittenAnswer(left:Parameters<typeof renderWrittenAnswer>[0],right:Parameters<typeof renderWrittenAnswer>[0]) {
  return renderWrittenAnswer(left).replace(/\s/g,'')===renderWrittenAnswer(right).replace(/\s/g,'');
}

const grade = z.number().int().min(0).max(30);
const label = z.string().trim().min(1).max(40);
export const EssayMarkSchema = z.strictObject({
  label, max: grade.min(1), earned: grade, note: z.string().trim().min(1).max(220),
  borderline: z.boolean().optional(),
  sources: z.array(z.string().regex(/^[A-F]$/)).max(6).optional(),
});
export const MarkSchema = EssayMarkSchema.extend({
  knowledge: grade.min(1).max(5).optional(), solving: grade.min(1).max(5).optional(),
  confidence: z.enum(['high','medium','low']).optional(),
}).refine(m => m.earned <= m.max, '得分超出评分点上限');
export const MarksSchema = z.array(MarkSchema).min(1).max(12)
  .refine(marks => new Set(marks.map(m => m.label)).size === marks.length, '评分标签重复');
export type Mark = z.infer<typeof MarkSchema>;

// An exclamation point binds the remaining credit into one indivisible group.
export function parseRule(line: string) {
  const [head, notes, ...rest] = line.trim().split('|');
  if (!head || rest.length || (notes !== undefined && !notes.trim()) || line.length > 640) return;
  const points: {label:string;max:number;whole:boolean}[] = [];
  for (const token of head.trim().split(/\s+/)) {
    const match = /^([a-zA-Z][a-zA-Z_.-]{0,17})([1-9]\d?)(!?)$/.exec(token);
    if (!match?.[1] || Number(match[2]) > 30 || points.some(p => p.label === match[1]) || points.length >= 12) return;
    points.push({label:match[1],max:Number(match[2]),whole:match[3]==='!'});
  }
  return {points, notes:notes?.trim()};
}
const rule = z.string().trim().min(1).max(640).refine(line => !!parseRule(line), '评分格式如 A2 B3 C1，独立成组的分值后加 !');
export const AssessmentSchema = z.strictObject({
  scheme:z.enum(['ap-frq','ap-english','act','sat','tara']), rule:rule.optional(),
  apTask:z.enum(['synthesis','rhetoric','argument']).optional(),
});
export type Assessment = z.infer<typeof AssessmentSchema>;
export function writingRule(exam:string) {
  if (exam==='ap') return 'Thesis1 Evidence4 Depth1';
  if (exam==='act') return 'Ideas12 Support12 Organization12 Language12';
  if (exam==='sat') return 'Reading4 Analysis4 Writing4';
  return undefined;
}
export function minimumMark(exam:string) {
  return exam==='act' ? 2 : exam==='sat' ? 1 : 0;
}
export function validatedMarks(line:string, raw:unknown, minimum=0) {
  const parsed = MarksSchema.safeParse(raw);
  const guide = parseRule(line);
  if (!parsed.success || !guide || parsed.data.length !== guide.points.length) return;
  const ordered: Mark[] = [];
  for (const p of guide.points) {
    const item = parsed.data.find(m => m.label === p.label && m.max === p.max);
    if (!item || item.earned < minimum) return;
    ordered.push(item);
  }
  return ordered;
}

export function maxLoss(exam:string, rows:string[]) {
  const dimensions = parseRule(writingRule(exam) ?? '')?.points.length ?? 0;
  return maxPoints(rows) - minimumMark(exam) * dimensions * rows.length;
}

// Only AP synthesis has a source-count ceiling. A count never establishes a score by itself.
export function synthesisMarks(marks:Mark[], required:boolean) {
  const evidence = marks.find(m=>m.label==='Evidence');
  if (!evidence?.sources) return required ? undefined : marks;
  const count=new Set(evidence.sources).size;
  const cap=count<2 ? 0 : count===2 ? 1 : 4;
  if (evidence.earned<=cap) return marks;
  return marks.map(m=>m!==evidence ? m : {
    ...m,earned:cap,note:'识别到 '+count+' 份不同材料，证据与评论最高 '+cap+' 分。',
  });
}

export function pointKind(exam:string, module:{subject:string;responseKinds:readonly string[]}) {
  const kinds = module.responseKinds;
  if (kinds.length === 1 && kinds[0] === 'essay') {
    if (exam === 'ap' && module.subject === 'english') return 'ap-english';
    if (exam === 'act' || exam === 'sat' || exam === 'tara') return exam;
  }
  if (exam==='ap' && !kinds.some(k=>['single-choice','multiple-choice','essay'].includes(k)) &&
      kinds.some(k=>k==='multipart'||k==='short-answer')) return 'ap-frq';
  return undefined;
}

const points = z.number().int().min(0).max(300);
// Decision: .agents/notes/implemented/architecture/2026-12-22-essay-scoring.md
// Numeric targets keep their original meaning for existing assignments.
const satScore = z.number().int().min(1).max(4);
const writingTarget = z.union([
  z.strictObject({actScore:z.number().int().min(2).max(12)}),
  z.strictObject({satScores:z.tuple([satScore,satScore,satScore])}),
]);
// Decision: .agents/notes/implemented/architecture/2026-12-22-rewrite.md
// Omitted on legacy plans. Zero means the reviewed answer has to hit the exact target.
const rewriteTolerance = points.optional();
const PlanSchema = z.strictObject({
  rewriteTolerance,
  module:z.string().min(1).max(40),target:z.union([points,writingTarget]),rows:z.array(rule).min(1).max(24),
}).refine(p=>typeof p.target==='number' ||
  p.rows.length===1 && p.rows[0]===writingRule('actScore' in p.target?'act':'sat'), '写作目标须匹配单篇作文及对应考试');
export const PointPlansSchema = z.array(PlanSchema).max(16)
  .refine(plans=>new Set(plans.map(p=>p.module)).size===plans.length && plans.reduce((n,p)=>n+p.rows.length,0)<=48, '同一模块不可重复，最多 48 道评分题');
export type PointPlan = z.infer<typeof PlanSchema>;

export const PointReportSchema = z.strictObject({
  rewriteTolerance,
  module:z.string(), target:points, natural:points, allocated:points, gap:points, over:points, remaining:points, max:points,
  dimensions:z.array(z.strictObject({label,earned:grade,simulated:grade,goal:grade.nullable()})).max(4).optional(),
  items:z.array(z.strictObject({
    position:points, max:points, earned:points.nullable(), extra:points,
    deductions:z.array(z.strictObject({label,loss:points})).max(12),
  })).max(24),
});
export type PointReport = z.infer<typeof PointReportSchema>;
export function maxPoints(rows:string[]) {
  return rows.reduce((n,r)=>n+(parseRule(r)?.points.reduce((a,p)=>a+p.max,0)??0),0);
}

function writingReport(module:string, goal:z.infer<typeof writingTarget>|number, review:unknown, tolerance?:number):PointReport {
  const act=typeof goal!=='number' && 'actScore' in goal;
  const bands=typeof goal!=='number' && 'satScores' in goal ? goal.satScores : undefined;
  const exam=act?'act':'sat';
  const marks=validatedMarks(writingRule(exam)??'',review,minimumMark(exam));
  let target:number;
  if (typeof goal==='number') target=goal;
  else target=12-('actScore' in goal?goal.actScore:goal.satScores.reduce((sum,n)=>sum+n,0));
  if (!marks) return {module,rewriteTolerance:tolerance,max:12,target,remaining:1,natural:0,allocated:0,over:0,gap:target,
    items:[{position:1,max:12,earned:null,extra:0,deductions:[]}]};

  const dimensions=marks.map((m,i)=>({
    label:m.label,earned:m.earned,simulated:m.earned,goal:bands?.[i]??null,
  }));
  const raw=dimensions.reduce((sum,d)=>sum+d.earned,0);
  if (tolerance!==undefined) {
    const earned=act?Math.round(raw/4):raw;
    const differences=bands?dimensions.map(d=>d.earned-(d.goal??d.earned)):[earned-(12-target)];
    return {module,max:12,target,natural:12-earned,allocated:0,remaining:0,dimensions,rewriteTolerance:tolerance,
      gap:differences.reduce((n,d)=>n+Math.max(0,d-tolerance),0),
      over:differences.reduce((n,d)=>n+Math.max(0,-d-tolerance),0),
      items:[{position:1,max:12,earned,extra:0,deductions:[]}]};
  }
  let over=0;
  if (act) {
    // The largest raw total rounding to g is 4g+1. Spread ties across dimensions.
    let needed=raw-(4*goal.actScore+1);
    while (needed>0) {
      let priority=-Infinity;
      let choice:typeof dimensions[number]|undefined;
      for (const [i,d] of dimensions.entries()) {
        if (d.simulated<=2) continue;
        const weight=(d.earned===d.simulated && marks[i]?.borderline?20:0)+d.simulated-12*(d.earned-d.simulated);
        if (weight>priority) {choice=d;priority=weight;}
      }
      if (!choice) break;
      choice.simulated--;
      needed--;
    }
    over=Math.max(0,goal.actScore-Math.round(raw/4));
  } else {
    for (const d of dimensions) {
      if (d.goal===null) continue;
      over+=Math.max(0,d.goal-d.earned);
      d.simulated=Math.min(d.goal,d.earned);
    }
  }
  const finalRaw=dimensions.reduce((sum,d)=>sum+d.simulated,0);
  const earned=act?Math.round(raw/4):raw;
  const allocated=earned-(act?Math.round(finalRaw/4):finalRaw);
  const deductions=dimensions.filter(d=>d.earned>d.simulated).map(d=>({label:d.label,loss:d.earned-d.simulated}));
  return {module,max:12,target,natural:12-earned,allocated,remaining:0,dimensions,over,
    gap:Math.max(0,target+over-(12-earned)-allocated),
    items:[{position:1,max:12,earned,extra:allocated,deductions}]};
}

// Derive a teacher-only projection from current, published reviews. No writes on replay.
export function pointReport(plan:PointPlan, reviews: readonly unknown[], minimum=0): PointReport {
  return scorePlan(plan,reviews,minimum,false);
}

function scorePlan(plan:PointPlan, reviews: readonly unknown[], minimum:number, planning:boolean): PointReport {
  const {module,target,rows} = plan;
  const satTotal=plan.rewriteTolerance!==undefined && minimum===minimumMark('sat') &&
    rows.length===1 && rows[0]===writingRule('sat');
  if (typeof target!=='number' || satTotal) return writingReport(module,target,reviews[0],plan.rewriteTolerance);
  const groups:{index:number; label:string; cap:number; step:number; weight:number; bonus:number}[] = [];
  const items: PointReport['items'] = rows.map((line,index)=>{
    const marks = validatedMarks(line,reviews[index],minimum);
    const guide = plan.rewriteTolerance===undefined ? parseRule(line) : undefined;
    guide?.points.forEach((p,j)=>{
      const mark = marks?.[j];
      if (!mark || mark.earned<=minimum) return;
      const english=line===writingRule('ap');
      const difficulty=mark.confidence!=='low' && mark.knowledge && mark.solving ? 2*mark.knowledge+3*mark.solving : 0;
      const weight=english ? (p.label==='Depth'?2:p.label==='Evidence'?1:0) : difficulty;
      // A borderline flag concerns the next lower band only.
      const bonus=english && mark.borderline ? 3 : 0;
      groups.push({index,label:p.label,cap:mark.earned-minimum,step:p.whole?mark.earned-minimum:1,weight,bonus});
    });
    return {position:index+1,max:maxPoints([line]),earned:marks?.reduce((n,m)=>n+m.earned,0)??null,extra:0,deductions:[]};
  });
  const remaining = items.filter(i=>i.earned===null).length;
  const natural = items.reduce((n,i)=>n+(i.earned===null?0:i.max-i.earned),0);
  if (plan.rewriteTolerance!==undefined) {
    const margin=plan.rewriteTolerance;
    return {module,target,max:maxPoints(rows),natural,allocated:0,remaining,items,rewriteTolerance:margin,
      gap:remaining?0:Math.max(0,target-natural-margin),over:Math.max(0,natural-target-margin)};
  }
  const limit = remaining ? 0 : Math.max(0,target-natural);
  // One row per group prevents double spending. On a tie retain the earlier printed item.
  const best = new Int32Array(limit+1).fill(-1);
  best[0]=0;
  const choices = groups.map(g=>{
    const take = new Uint8Array(limit+1);
    for (let n=limit;n>0;n--) for (let k=g.step;k<=Math.min(n,g.cap);k+=g.step) {
      const prev = best[n-k] ?? -1;
      // Before an FRQ is graded, prefer partial credit to emptying a whole subpart.
      const partial=planning && rows[g.index]!==writingRule('ap');
      const score = prev+(partial ? k-Number(k===g.cap) : k*g.weight+g.bonus);
      if (prev>=0 && score>(best[n]??-1)) {best[n]=score;take[n]=k;}
    }
    return take;
  });
  const allocated = best.findLastIndex(s=>s>=0);
  let left=allocated;
  for (let i=groups.length-1;i>=0;i--) {
    const g=groups[i], loss=choices[i]?.[left];
    const item=g && items[g.index];
    if (item && g && loss) {
      item.extra+=loss;
      item.deductions.unshift({label:g.label,loss});
      left-=loss;
    }
  }
  return {module,target,max:maxPoints(rows),natural,remaining,allocated,items,
    gap:Math.max(0,target-natural-allocated),over:Math.max(0,natural-target)};
}


// Allocate from the maximum for unsolved questions only. A reshoot releases its old marks.
export function rewriteGoal(exam:string, plan:PointPlan, position:number, reviews:readonly unknown[]):Record<string,number>|undefined {
  const current=position-1, line=plan.rows[current];
  if (plan.rewriteTolerance===undefined || !line) return;
  const guide=parseRule(line);
  if (!guide) return;
  const {target}=plan;
  if (typeof target!=='number') {
    if ('satScores' in target) {
      const [Reading,Analysis,Writing]=target.satScores;
      return {Reading,Analysis,Writing};
    }
    // A 3/3/3/2 reader plan estimates 5.5 before rounding. One band can rise and still yield 6.
    if (target.actScore===6) return {Ideas:6,Support:6,Organization:6,Language:4};
    // A single ACT reader awards whole bands. Split odd targets across adjacent bands.
    const low=target.actScore-target.actScore%2,high=2*target.actScore-low;
    return {Ideas:high,Support:low,Organization:high,Language:low};
  }
  if (exam==='sat') {
    if (line!==writingRule('sat') || plan.rows.length!==1 || target>maxLoss(exam,plan.rows)) return;
    const average=(12-target)/3;
    return {Reading:Math.ceil(average),Analysis:Math.floor(average),Writing:Math.round(average)};
  }
  const minimum=minimumMark(exam);
  let remaining=target;
  const rows:string[]=[];
  let index=0;
  for (const [i,rule] of plan.rows.entries()) {
    const known=i!==current && validatedMarks(rule,reviews[i],minimum);
    if (known) {
      remaining-=known.reduce((s,m)=>s+m.max-m.earned,0);
    } else {
      if (i===current) index=rows.length;
      rows.push(rule);
    }
  }
  const full=rows.map(row=>parseRule(row)?.points.map(({label,max})=>({label,max,earned:max,note:'maximum'})));
  const projected=scorePlan({module:plan.module,rows,target:Math.max(0,remaining)},full,minimum,true);
  const losses=projected.items[index]?.deductions;
  if (!losses) return;
  return Object.fromEntries(guide.points.map(p=>[p.label,p.max-(losses.find(d=>d.label===p.label)?.loss??0)]));
}
