import { useState } from 'react';
import type { PracticeCall, PracticeReview, PracticeReviewDetail } from '@solveflow/contracts/exam-practice';
import type { Verification } from '@solveflow/contracts/agent';
import { questionLevel, renderWrittenAnswer } from '@solveflow/contracts/managed-exam';
import { RichText } from './rich-text.js';
import './practice-review.css';

const formatTime=(time:string)=>new Date(time).toLocaleString('zh-CN',{hour12:false});
const seconds=(ms:number)=>(ms/1000).toFixed(2)+' 秒';
const tokens=(n:number|undefined)=>n===undefined?'未返回':n.toLocaleString('zh-CN');
const price=(cost:number|undefined)=>cost===undefined?'费用未返回':'¥'+cost.toFixed(6);
const phases={solving:'解答',verifying:'核验',revising:'修正或接手'};
const reasons={daily_limit:'已达临时答题当日调用上限',image_storage:'题图保存失败，未派发模型请求',cancelled:'已取消',service_unavailable:'调用额度服务不可用'};
const checks={transcription:'原图与题干',logic:'逻辑',arithmetic:'计算',units:'单位',domain:'取值范围',citations:'引用',diagram:'图表'};
const verdicts={pass:'通过',fail:'未通过',unknown:'无法确认'};
const levels={easy:'简单',medium:'中等',hard:'困难'};

export function ReviewTime({detail}:{detail:PracticeReviewDetail}) {
  const {createdAt,finishedAt}=detail;
  return <div className="practice-time">
    <span>提交 {formatTime(createdAt)}</span>
    {finishedAt&&<><span>结束 {formatTime(finishedAt)}</span>
      <strong>处理耗时 {seconds(Date.parse(finishedAt)-Date.parse(createdAt))}</strong></>}
  </div>;
}

function Findings({verification}:{verification:Verification}) {
  return <>
    <p>核验{verdicts[verification.verdict]} · {verification.checked.map(k=>checks[k]).join('、')||'未返回检查项'}</p>
    {verification.issues.map((issue,i)=><div key={i}><RichText text={issue.message}/>{issue.basis&&<RichText text={issue.basis}/>}</div>)}
    {verification.independentChoices?.map((item,i)=><div key={i}><strong>独立判断 {item.selectedOptions.join('、')}</strong><RichText text={item.decisiveEvidence}/></div>)}
    {verification.feedback&&<RichText text={verification.feedback}/>}
  </>;
}

function CallHistory({calls}:{calls:PracticeCall[]}) {
  if (!calls.length) return null;
  const billed=calls.filter(c=>c.costCny!==undefined);
  const total=billed.reduce((sum,c)=>sum+(c.costCny??0),0);
  const amount=billed.length===calls.length?price(total):'费用已返回 '+billed.length+'/'+calls.length+' 次';
  return <details><summary>模型调用 · {calls.length} 次 · {amount}</summary>
    {calls.map((call,i)=><div className="practice-call" key={i}>
      <strong>{i+1}. {phases[call.phase]}{call.role==='backup'?'（备用）':''} · {call.model}</strong>
      {call.returnedModel&&call.returnedModel!==call.model&&<div>返回版本 {call.returnedModel}</div>}
      <div>{formatTime(call.startedAt)} · 第 {call.attempt} 次请求
        {call.durationMs!==undefined&&' · 耗时 '+seconds(call.durationMs)}
        {call.firstTokenMs!==undefined&&' · 首次输出 '+seconds(call.firstTokenMs)}</div>
      <div>Token 输入 {tokens(call.inputTokens)} / 输出 {tokens(call.outputTokens)} · {price(call.costCny)}</div>
      <div>{[call.httpStatus&&'HTTP '+call.httpStatus,call.stopReason,call.reason].filter(Boolean).join(' · ')}</div>
    </div>)}
  </details>;
}

export function ReviewHistory({review}:{review:PracticeReview|null}) {
  const [expanded,setExpanded]=useState(false);
  if (!review) return <p className="muted">本条记录暂无详细复盘，已保存的内容见上方。</p>;
  const {outcome,rounds,calls,service}=review;
  const completed=outcome?.status==='completed'?outcome:null;
  const difficulty=completed?.candidate.difficulty;
  const level=questionLevel(difficulty);
  const drafts=completed&&rounds.at(-1)?.candidate.answer===completed.candidate.answer?rounds.slice(0,-1):rounds;
  return <section aria-label="答题复盘" className="practice-review">
    {difficulty&&<p>{level?levels[level]:'难度待确认'} · 知识难度 {difficulty.knowledge}/5 · 解题难度 {difficulty.solving}/5</p>}
    {review.reason&&<p>{reasons[review.reason]}</p>}
    {outcome?.status==='failed'&&<p>{outcome.error.message}（{outcome.error.code}）</p>}
    {outcome?.status==='needs_clarification'&&outcome.candidate.clarificationQuestions.map((q,i)=><RichText key={i} text={q}/>)}
    {completed?.warning&&<p>核验提示 {completed.warning}</p>}
    {!!completed?.candidate.steps.length&&<details><summary>解析步骤</summary>
      {completed.candidate.steps.map(step=><div key={step.id}><strong>{step.title}</strong><RichText text={step.explanation}/></div>)}
    </details>}
    {drafts.map(({candidate,verification},i)=><details key={i}>
      <summary>{i===0?'首次解答':'修正稿'} · {verification?verdicts[verification.verdict]:'未完成核验'}</summary>
      <RichText text={renderWrittenAnswer(candidate)}/>
      {verification&&<Findings verification={verification}/>}
    </details>)}
    {completed?.verification&&<details><summary>核验详情</summary><Findings verification={completed.verification}/></details>}
    {service&&<p className="muted">{service.code==='primary'?'主服务':'备用服务'} · 配置版本 {service.version}</p>}
    <CallHistory calls={calls}/>
    <details onToggle={event=>setExpanded(event.currentTarget.open)}><summary>完整结构化记录</summary>
      {expanded&&<pre>{JSON.stringify(review,null,2)}</pre>}
    </details>
  </section>;
}
