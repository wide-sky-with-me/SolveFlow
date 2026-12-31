import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { SolveOutcomeSchema, type SolveOutcome } from '@solveflow/contracts/agent';
import { PracticeJobs } from './practice.js';
import { practiceSolver } from './practice-solver.js';
import { WebStoredModelsSchema } from '@solveflow/contracts/local';
import { PracticeReviewSchema } from '@solveflow/contracts/exam-practice';
import { PracticeTrace } from './practice-trace.js';
const outcome = () => SolveOutcomeSchema.parse({ schemaVersion: 1, status: 'completed', verificationStatus: 'not_requested', verified: false, verification: null, warning: null, candidate: { schemaVersion: 1, kind: 'answer', problem: { text: 'What is 2 + 2?', subject: 'math', uncertainties: [], options: [{ label: 'A', text: '3' }, { label: 'B', text: '4' }] }, selectedOptions: ['B'], answer: 'B. 4', steps: [], knowledgePoints: [], citationIds: [], clarificationQuestions: [] } });
const image = () => sharp({ create: { width: 300, height: 200, channels: 3, background: '#fff' } }).jpeg().toBuffer();
const request = () => ({ requestId: randomUUID(), exam: 'general' as const });
afterEach(() => vi.useRealTimers());
it('observes split Responses usage without changing the stream or inventing missing fees',async()=>{
  const trace=new PracticeTrace({code:'primary',version:3},new AbortController().signal);
  const encoder=new TextEncoder();
  for (const [i,cost] of ['¥0.005600',undefined,'$0.01'].entries()) {
    trace.diagnostic({schemaVersion:1,runId:'synthetic',role:'verifier',attempt:i+1,event:'request',elapsedMs:1,model:'verifier'});
    const text='data: '+JSON.stringify({type:'response.completed',response:{model:'checker-v2',usage:{input_tokens:11,output_tokens:12,cost}}})+'\r\n\r\n';
    const response=await trace.dispatch(async()=>new Response(new ReadableStream<Uint8Array>({
      start(controller){for(const x of encoder.encode(text)) controller.enqueue(Uint8Array.of(x));controller.close();}
    }),{headers:{'content-type':'text/event-stream'}}));
    expect(await response.text()).toBe(text);
    trace.diagnostic({schemaVersion:1,runId:'synthetic',role:'verifier',attempt:i+1,event:'finish',elapsedMs:8,stopReason:'stop'});
  }
  const review=PracticeReviewSchema.parse(trace.finish(null));
  expect(review.calls.map(call=>call.costCny)).toEqual([0.0056,undefined,undefined]);
  expect(review.calls[0]).toMatchObject({inputTokens:11,outputTokens:12,returnedModel:'checker-v2'});
  expect(review.reason).toBe('cancelled');
});
it.each([0,2])('keeps the original answer, independent findings, correction and billed calls exclusively in the review with %i materials',async extra=>{
  const profile={provider:'fixture',baseURL:'https://fixture.invalid/v1',model:'first',api:'openai-completions',streaming:false,contextWindow:32768,maxTokens:8192,maxTokensField:'max_tokens'};
  const models=WebStoredModelsSchema.parse({schemaVersion:1,models:{solver:profile,verifier:{...profile,model:'check'},backup:null},
    keys:{solver:'synthetic-key',verifier:'synthetic-check',backup:null}});
  const result=outcome();
  if(result.status!=='completed')throw Error('BAD_FIXTURE');
  const issue={code:'ARITHMETIC',message:'Correct the sum',basis:'Two pairs are shown.'};
  const independentChoices=[{selectedOptions:['B'],decisiveEvidence:'Two plus two equals four.'}];
  const replies=[{...result.candidate,answer:'A. 3',selectedOptions:['A']},
    {schemaVersion:1,verdict:'fail',checked:['transcription','arithmetic'],issues:[issue],independentChoices},result.candidate,
    {schemaVersion:1,verdict:'pass',checked:['transcription','arithmetic'],issues:[],independentChoices}];
  const network=vi.fn(async(_url:Parameters<typeof fetch>[0],_init?:RequestInit)=>Response.json({id:'example',model:'returned-v1',usage:{prompt_tokens:42,completion_tokens:7,cost:'¥0.000620'},
    choices:[{index:0,message:{role:'assistant',content:JSON.stringify(replies.shift()),reasoning_content:'private-thought'},finish_reason:'stop'}]}));
  const jobs=new PracticeJobs(practiceSolver(models,async()=>{},network)),input=request();
  let saved:unknown;
  try {
    const read=extra?async()=>Promise.all(Array.from({length:extra+1},image)):image;
    await jobs.start('student',input,read,async()=>{},async()=>async(_res,_count,review)=>{saved=review;});
    await vi.waitFor(()=>expect(jobs.status('student',input.requestId).status).toBe('finished'),{timeout:5000});
    expect(jobs.status('student',input.requestId).outcome).toMatchObject({status:'completed',verified:true});
    expect(network).toHaveBeenCalledTimes(4);
    for (const [,init] of network.mock.calls) {
      expect(String(init?.body).match(/"type"\s*:\s*"image_url"/g)?.length).toBe(1+extra);
    }
    const review=PracticeReviewSchema.parse(saved);
    expect(review.rounds).toMatchObject([{candidate:{answer:'A. 3'},verification:{issues:[issue]}},
      {candidate:{answer:'B. 4'},verification:{verdict:'pass'}}]);
    expect(review.calls.map(c=>c.role)).toEqual(['solver','verifier','backup','verifier']);
    for(const entry of review.calls) expect(entry).toMatchObject({inputTokens:42,outputTokens:7,costCny:0.00062,
      durationMs:expect.any(Number),returnedModel:'returned-v1',httpStatus:200});
    expect(JSON.stringify(saved)).not.toMatch(/private-thought|synthetic-key|fixture.invalid|authorization|base64/);
    expect(JSON.stringify(jobs.status('student',input.requestId))).not.toMatch(/returned-v1|Correct the sum|A\. 3/);
  }finally{await jobs.close();}
});
it('holds a result in memory, isolates owners and reuses a request without dispatching again', async () => {
  const solve = vi.fn(async () => outcome()), jobs = new PracticeJobs(solve), input = request(), bytes = await image();
  await jobs.start('student', input, async () => bytes, async () => {});
  await vi.waitFor(() => expect(jobs.status('student', input.requestId).status).toBe('finished'));
  expect(jobs.status('student', input.requestId).outcome).toEqual(outcome());
  expect(() => jobs.status('other', input.requestId)).toThrow('已过期');
  await jobs.start('student', input, async () => bytes, async () => {});
  expect(solve).toHaveBeenCalledTimes(1);
  await expect(jobs.start('student', { ...input, exam: 'sat' }, async () => bytes, async () => {})).rejects.toThrow('其他题图');
  jobs.close();
});
it('cancels a request before upload admission and while image bytes are still arriving', async () => {
  const solve = vi.fn(async () => outcome()), jobs = new PracticeJobs(solve), input = request(), read = vi.fn(image);
  jobs.cancel('student', input.requestId);
  expect((await jobs.start('student', input, read, async () => {})).status).toBe('cancelled');
  expect(read).not.toHaveBeenCalled();
  const next = request(); let release: (bytes: Uint8Array) => void = () => {}, reading: () => void = () => {};
  const entered = new Promise<void>(resolve => { reading = resolve; });
  const pending = jobs.start('student', next, () => new Promise(resolve => { release = resolve; reading(); }), async () => {});
  await entered;
  jobs.cancel('student', next.requestId); release(await image());
  expect((await pending).status).toBe('cancelled'); expect(solve).not.toHaveBeenCalled(); jobs.close();
});
it('does not begin reading a photo after cancellation while the service plan is loading', async () => {
  let release: (value: null) => void = () => {};
  const capture = () => new Promise<null>(resolve => { release = resolve; }), solve = vi.fn(async () => outcome()), read = vi.fn(image);
  const jobs = new PracticeJobs(solve, Date.now, 4, capture), input = request();
  try {
    const pending = jobs.start('student', input, read, async () => {});
    jobs.cancel('student', input.requestId); release(null);
    expect((await pending).status).toBe('cancelled');
    expect((await jobs.start('student', input, read, async () => {})).status).toBe('cancelled');
    expect(read).not.toHaveBeenCalled();expect(solve).not.toHaveBeenCalled();
  } finally { jobs.close(); }
});
it('closing during service selection returns cancellation without recreating retained jobs', async () => {
  let release: (value: null) => void = () => {};
  const read = vi.fn(image), solve = vi.fn(async () => outcome()), jobs = new PracticeJobs(solve, Date.now, 4, () => new Promise<null>(resolve => { release = resolve; })), input = request();
  const pending = jobs.start('student', input, read, async () => {});
  jobs.close();release(null);
  expect((await pending).status).toBe('cancelled');expect(read).not.toHaveBeenCalled();expect(solve).not.toHaveBeenCalled();
  expect(() => jobs.status('student', input.requestId)).toThrow('已过期');
});
it('does not let a late solver result overwrite cancellation', async () => {
  let finish: (value: SolveOutcome) => void = () => {};
  const solve = vi.fn(() => new Promise<SolveOutcome>(resolve => { finish = resolve; })), jobs = new PracticeJobs(solve), input = request();
  await jobs.start('student', input, image, async () => {});
  jobs.cancel('student', input.requestId); finish(outcome());
  await Promise.resolve(); await Promise.resolve();
  expect(jobs.status('student', input.requestId)).toMatchObject({ status: 'cancelled', outcome: null }); jobs.close();
});
it('bounds global and per-student work, then releases capacity after completion', async () => {
  let finish: (value: SolveOutcome) => void = () => {};
  const jobs = new PracticeJobs(() => new Promise(resolve => { finish = resolve; }), Date.now, 1), input = request();
  await jobs.start('student', input, image, async () => {});
  await expect(jobs.start('other', request(), image, async () => {})).rejects.toThrow('较多');
  finish(outcome()); await vi.waitFor(() => expect(jobs.status('student', input.requestId).status).toBe('finished'));
  await jobs.start('other', request(), image, async () => {}); jobs.close();
});
it('retains earlier results while six students submit a short question every 20 seconds for ten minutes', async () => {
  let now = 0, saved = 0;
  const bytes = await image(), solve = vi.fn(async () => outcome());
  const jobs = new PracticeJobs(solve, () => now);
  const students = Array.from({ length: 6 }, (_, i) => 'student-' + i);
  const first = request();
  try {
    for (let round = 0; round < 30; round++) {
      now = round * 20_000;
      const batch = students.map(owner => ({ owner, input: round === 0 ? first : request() }));
      await Promise.all(batch.map(({ owner, input }) =>
        jobs.start(owner, input, async () => bytes, async () => {}, async () => async () => { saved++; })));
      await vi.waitFor(() => {
        for (const { owner, input } of batch) expect(jobs.status(owner, input.requestId).status).toBe('finished');
      }, { interval: 1 });
    }
    now = 599_999;
    expect(jobs.status('student-0', first.requestId).outcome).toEqual(outcome());
    await jobs.start('student-0', first, async () => bytes, async () => {});
    expect(solve).toHaveBeenCalledTimes(180);
    expect(saved).toBe(180);
    now = 600_000;
    expect(() => jobs.status('student-0', first.requestId)).toThrow('已过期');
  } finally { await jobs.close(); }
});
it('never dispatches bad images or revoked identities and releases rejected reservations', async () => {
  const solve = vi.fn(async () => outcome()), jobs = new PracticeJobs(solve);
  await expect(jobs.start('student', request(), async () => new Uint8Array([1, 2]), async () => {})).rejects.toThrow('无法读取');
  await expect(jobs.start('student', request(), image, async () => { throw new Error('REVOKED'); })).rejects.toThrow();
  expect(solve).not.toHaveBeenCalled();
  await jobs.start('student', request(), image, async () => {}); expect(solve).toHaveBeenCalledOnce(); jobs.close();
});
it('bounds execution time, expires results and never replays a job on a read', async () => {
  vi.useFakeTimers();
  const solve = vi.fn(() => new Promise<SolveOutcome>(() => {})), jobs = new PracticeJobs(solve), input = request();
  await jobs.start('student', input, image, async () => {});
  await vi.advanceTimersByTimeAsync(6 * 60_000);
  expect(jobs.status('student', input.requestId).outcome).toMatchObject({ status: 'failed', error: { code: 'RUN_TIMEOUT' } });
  await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
  expect(() => jobs.status('student', input.requestId)).toThrow('已过期'); expect(solve).toHaveBeenCalledOnce(); jobs.close();
});
it('closing discards all retained content and refuses new admissions', async () => {
  const jobs = new PracticeJobs(async () => outcome()), input = request();
  await jobs.start('student', input, image, async () => {}); jobs.close();
  expect(() => jobs.status('student', input.requestId)).toThrow('已过期');
  await expect(jobs.start('student', request(), image, async () => {})).rejects.toThrow('较多');
});
it('does not dispatch before storage succeeds or publish a result that could not be saved', async () => {
  const solve=vi.fn(async()=>outcome()), jobs=new PracticeJobs(solve);
  const fail=async()=>{ throw new Error('SYNTHETIC_STORAGE_ERROR'); };
  try {
    for (const [dispatches,record] of [fail,async()=>fail].entries()) {
      const input=request();
      await jobs.start('student',input,image,async()=>{},record);
      await vi.waitFor(()=>expect(jobs.status('student',input.requestId).outcome).toMatchObject({status:'failed'}));
      expect(solve).toHaveBeenCalledTimes(dispatches);
    }
  } finally {await jobs.close();}
});
