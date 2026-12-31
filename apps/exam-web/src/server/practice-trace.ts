// Decision: .agents/notes/implemented/architecture/2026-12-26-practice-review.md
import { z } from 'zod';
import { MAX_MODEL_JSON_BYTES, type AnswerCandidate, type PublicAgentEvent, type SolveOutcome, type Verification } from '@solveflow/contracts/agent';
import type { PracticeCall, PracticeReview } from '@solveflow/contracts/exam-practice';
import type { LocalDiagnostic } from '@solveflow/contracts/local';

const number = z.number().int().nonnegative().optional();
const usage = z.object({
  prompt_tokens:number, completion_tokens:number, input_tokens:number, output_tokens:number,
  cost:z.string().max(32).regex(/^[¥￥]\s?\d{1,8}(?:\.\d{1,12})?$/).optional().catch(undefined),
});
const metadata = z.object({
  model:z.string().max(256).regex(/^[A-Za-z0-9_.:+/-]+$/).optional().catch(undefined),
  usage:usage.nullish().catch(undefined),
});
const envelope = metadata.extend({response:metadata.optional().catch(undefined)});

// Inspect only the provider's usage envelope, including Responses' final SSE frame.
// The original bytes flow to Pi immediately. No clone, stream replay or raw output in storage.
function collect(line:string, call:PracticeCall) {
  if (!line.includes('"usage"') && (call.returnedModel || !line.includes('"model"'))) return;
  let value:unknown;
  try {value=JSON.parse(line);} catch {return;} // Pi validates the response independently.
  const parsed=envelope.safeParse(value);
  if (!parsed.success) return;
  const {model,usage}=parsed.data.response??parsed.data;
  if (model) call.returnedModel=model;
  if (!usage) return;
  const input=usage.prompt_tokens??usage.input_tokens, output=usage.completion_tokens??usage.output_tokens;
  if (input!==undefined) call.inputTokens=input;
  if (output!==undefined) call.outputTokens=output;
  if (usage.cost) call.costCny=Number(usage.cost.slice(1).trim());
}

function observeUsage(response:Response,call:PracticeCall) {
  call.httpStatus=response.status;
  if (!response.ok || !response.body) return response;
  const sse=response.headers.get('content-type')?.includes('text/event-stream');
  const decoder=new TextDecoder();
  let pending='', oversized=false;
  function read(chunk:string) {
    if (sse) {
      const lines=chunk.split('\n');
      chunk=lines.pop()??'';
      for (const part of lines) {
        const line=pending+part;
        if (!oversized && line.length<=MAX_MODEL_JSON_BYTES && line.startsWith('data:')) collect(line.slice(5),call);
        pending=''; oversized=false;
      }
    }
    if (pending.length+chunk.length>MAX_MODEL_JSON_BYTES) {oversized=true;pending='';}
    if (!oversized) pending+=chunk;
  }
  const stream=response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
    transform(bytes,controller){controller.enqueue(bytes);read(decoder.decode(bytes,{stream:true}));},
    flush(){read(decoder.decode()+(sse?'\n':''));if (!sse && !oversized) collect(pending,call);},
  }));
  return new Response(stream,{status:response.status,headers:response.headers});
}

/** One instance per admitted job. Store business outputs separately from transport counters. */
export class PracticeTrace {
  private readonly review:PracticeReview;
  private phase:PracticeCall['phase']='solving';
  private pending?:PracticeCall;
  private active:PracticeCall|undefined;
  private began=0;
  constructor(service:PracticeReview['service'],private readonly signal:AbortSignal,
    private readonly checkpoint?: (snapshot:PracticeReview)=>Promise<void>) {
    this.review={schemaVersion:1,service,rounds:[],calls:[],outcome:null};
  }
  progress(event:PublicAgentEvent) {
    if (event.type==='run.status' && (event.status==='solving'||event.status==='revising'||event.status==='verifying')) this.phase=event.status;
  }
  blocked(reason:'daily_limit'|'service_unavailable') { this.review.reason=reason; }
  readonly diagnostic=(entry:LocalDiagnostic)=>{
    if (this.signal.aborted) return;
    if (entry.event==='request' && entry.role!=='runtime' && entry.model) {
      this.active=undefined;
      this.pending={role:entry.role,phase:this.phase,attempt:entry.attempt,model:entry.model,startedAt:new Date().toISOString()};
      return;
    }
    const call=this.active;
    if (!call) return;
    if (entry.firstTokenMs!==undefined) call.firstTokenMs=entry.firstTokenMs;
    if (entry.stopReason) call.stopReason=entry.stopReason;
    if (entry.reason && ['failure','validation','retry'].includes(entry.event)) call.reason=entry.reason;
    if (entry.event==='finish'||entry.event==='failure') {
      call.durationMs=Math.round(performance.now()-this.began);
      // Pi defaults missing usage to zero. Preserve absence unless the provider supplied counts.
      if (entry.inputTokens) call.inputTokens??=entry.inputTokens;
      if (entry.outputTokens) call.outputTokens??=entry.outputTokens;
    }
  };
  async dispatch(send:()=>Promise<Response>) {
    const call=this.pending;
    if (!call) return send();
    this.began=performance.now();
    call.startedAt=new Date().toISOString();
    this.active=call;
    delete this.pending;
    this.review.calls.push(call);
    return observeUsage(await send(),call);
  }
  readonly lifecycle={
    candidate:async(candidate:AnswerCandidate)=>{
      if (this.signal.aborted) return;
      this.review.rounds.push({candidate,verification:null});
      void this.checkpoint?.(this.review).catch(()=>{
        console.error(JSON.stringify({event:'practice.record.failed',phase:'checkpoint'}));
      });
    },
    verification:async()=>async()=>{},
    reviewed:(verification:Verification)=>{
      const round=this.review.rounds.at(-1);
      if (round&&!this.signal.aborted) round.verification=verification;
    },
  };
  finish(outcome:SolveOutcome|null) {
    const call=this.active;
    if (call && call.durationMs===undefined) {
      call.durationMs=Math.round(performance.now()-this.began);
      call.stopReason=this.signal.aborted?'aborted':'error';
    }
    if (!outcome || outcome.status==='cancelled') this.review.reason='cancelled';
    if (outcome?.status==='needs_clarification' && outcome.candidate.refusalReason) this.review.rounds=[];
    this.review.outcome=outcome;
    return this.review;
  }
}
