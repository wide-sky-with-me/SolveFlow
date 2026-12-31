// Decision: .agents/notes/implemented/architecture/2026-11-04-temporary-photo-practice.md
import { createHash, randomUUID } from 'node:crypto';
import { ExamError } from '@solveflow/db';
import { makeSafeAgentError, SolveOutcomeSchema, type NormalizedImage, type PublicAgentEvent, type SolveOutcome } from '@solveflow/contracts/agent';
import { ExamPracticeSnapshotSchema, type ExamPracticeRequest, type ExamPracticeSnapshot } from '@solveflow/contracts/exam-practice';
import { normalizeQuestionImage } from './images.js';
import type { ExamModelServiceRef } from '@solveflow/contracts/exam-model-services';
import type { PracticeReview } from '@solveflow/contracts/exam-practice';
import { PracticeTrace } from './practice-trace.js';
import { EXAM_MATERIAL_COUNT, EXAM_QUESTION_IMAGE_BYTES } from '@solveflow/contracts/managed-exam';

type PracticeMaterial = { id: string; image: NormalizedImage };
type ReadImages = () => Promise<Uint8Array | Uint8Array[]>;

// Multipart boundaries are regenerated for every send. Hash the ordered contents, not the envelope.
async function readImages(read: ReadImages, exam: string) {
  const raw = await read();
  const images = Array.isArray(raw) ? raw : [raw];
  if (!images.length || images.length > EXAM_MATERIAL_COUNT + 1) {
    throw new ExamError(400, 'PRACTICE_IMAGES', '请上传一张主图和至多 ' + EXAM_MATERIAL_COUNT + ' 张补图。');
  }
  const hash = createHash('sha256').update(exam);
  for (const bytes of images) hash.update(':' + bytes.byteLength + ':').update(bytes);
  return { images, hash: hash.digest('hex') };
}

type FinishPractice = ((result:SolveOutcome|null,calls:number,review:PracticeReview)=>Promise<void>) & {
  checkpoint?:(review:PracticeReview)=>Promise<void>;
};
type RecordPractice = (bytes:Uint8Array, materials: PracticeMaterial[]) => Promise<FinishPractice>;
export type PracticeSolve = (input: ExamPracticeRequest & { ownerId: string; image: NormalizedImage; materials: PracticeMaterial[]; modelService?: ExamModelServiceRef | null }, signal: AbortSignal, report: (event: PublicAgentEvent) => void, authorize: () => Promise<void>, onDispatch:()=>void, trace:PracticeTrace) => Promise<SolveOutcome>;
type Job = { owner: string; hash: string | null; controller: AbortController; expiresAt: number; snapshot: ExamPracticeSnapshot; done: Promise<void>; resultBytes: number };
const retention = 10 * 60_000, deadline = 6 * 60_000;
const maxResultBytes = 512 * 1024, maxCachedBytes = 64 * 1024 * 1024, maxJobs = 600;

/** The student's polling window is separate from administrator records. */
export class PracticeJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly cancelled = new Map<string, number>();
  private preparing=0;
  private readonly waitingForImage:Array<()=>void>=[];
  private closing = false;
  private readonly sweeper: ReturnType<typeof setInterval>;
  constructor(private readonly solve: PracticeSolve, private readonly now = Date.now, private readonly limit = 6, private readonly capture?: (owner: string) => Promise<ExamModelServiceRef | null>) {
    this.sweeper = setInterval(() => this.sweep(), 30_000); this.sweeper.unref();
  }
  private key(owner: string, id: string) { return owner + ':' + id; }
  // The API shares a small container with uploads. Bound full-size decoding independently of network concurrency.
  private async prepare(raw:Uint8Array,signal:AbortSignal) {
    if (this.preparing>=2) await new Promise<void>(resolve=>this.waitingForImage.push(resolve));
    else this.preparing++;
    try {
      signal.throwIfAborted();
      return (await normalizeQuestionImage(raw)).model.data;
    } finally {
      const next=this.waitingForImage.shift();
      if (next) next();
      else this.preparing--;
    }
  }
  private sweep() {
    for (const [key, job] of this.jobs) if (job.snapshot.status !== 'running' && job.expiresAt <= this.now()) this.jobs.delete(key);
    for (const [key, expires] of this.cancelled) if (expires <= this.now()) this.cancelled.delete(key);
  }
  async start(owner: string, request: ExamPracticeRequest, read: ReadImages, authorize: () => Promise<void>, record?:RecordPractice) {
    this.sweep();
    const key = this.key(owner, request.requestId), previous = this.jobs.get(key);
    if (previous) {
      if (previous.snapshot.status === 'cancelled') return this.status(owner, request.requestId);
      if (previous.hash === null) throw new ExamError(409, 'PRACTICE_PREPARING', '题图正在处理，请稍后查看结果。');
      const { hash } = await readImages(read,request.exam);
      if (hash !== previous.hash) throw new ExamError(409, 'PRACTICE_CONFLICT', '本次标识已用于其他题图，请重新拍摄。');
      return this.status(owner, request.requestId);
    }
    const snapshot: ExamPracticeSnapshot = { schemaVersion: 1, requestId: request.requestId, status: this.cancelled.has(key) ? 'cancelled' : 'running', phase: 'preparing', outcome: null };
    if (snapshot.status === 'cancelled') return snapshot;
    // Reserve a full result for each active request. Small finished answers only use their actual size.
    const retained = [...this.jobs.values()];
    const active = retained.filter(job => job.snapshot.status === 'running');
    const used = retained.reduce((sum, job) => sum + (job.snapshot.status === 'running' ? maxResultBytes : job.resultBytes), 0);
    if (this.closing || retained.length >= maxJobs || used + maxResultBytes > maxCachedBytes ||
        active.length >= this.limit || active.some(job => job.owner === owner)) {
      throw new ExamError(429, 'PRACTICE_BUSY', '当前答题较多，请稍后重试。');
    }
    const job: Job = { owner, hash: null, controller: new AbortController(), expiresAt: this.now() + retention, snapshot, done: Promise.resolve(), resultBytes: 0 };
    this.jobs.set(key, job);
    // Closing clears the map; a late admission must return cancellation from its
    // own job rather than querying or recreating a discarded entry.
    const cancelledResult = (): ExamPracticeSnapshot => ({ ...job.snapshot, status: 'cancelled', outcome: null });
    try {
      const modelService = await this.capture?.(owner);
      // Service selection yields before upload admission. Cancellation wins here,
      // including a stop received before a delayed body reader has been attached.
      if (job.controller.signal.aborted || this.closing) return cancelledResult();
      const { images, hash } = await readImages(read,request.exam);
      job.hash = hash;
      if (job.controller.signal.aborted || this.closing) return cancelledResult();
      const normalized: NormalizedImage[] = [];
      let size = 0;
      for (const raw of images) {
        const bytes = await this.prepare(raw,job.controller.signal);
        job.controller.signal.throwIfAborted();
        size += bytes.byteLength;
        if (size > EXAM_QUESTION_IMAGE_BYTES) throw new ExamError(413, 'PRACTICE_IMAGES', '主图和补图处理后合计超过 8 MiB，请缩小后重试。');
        normalized.push({ bytes: Uint8Array.from(bytes), mimeType: 'image/jpeg' });
      }
      const [primary, ...extra] = normalized;
      if (!primary) throw new ExamError(400,'PRACTICE_IMAGE','缺少题图。');
      const materials = extra.map(image => ({ id: randomUUID(), image }));
      if (job.controller.signal.aborted || this.closing) return cancelledResult();
      await authorize();
      if (job.controller.signal.aborted || this.closing) return cancelledResult();
      job.done = this.run(job, request, primary, materials, authorize, modelService, record);
      return this.status(owner, request.requestId);
    } catch (error) {
      if (job.controller.signal.aborted || this.closing) return cancelledResult();
      this.jobs.delete(key);
      if (error instanceof ExamError) throw error;
      throw new ExamError(400, 'PRACTICE_IMAGE', '图片无法读取，请重新拍摄或选择图片。');
    }
  }
  private async run(job: Job, request: ExamPracticeRequest, image: NormalizedImage, materials: PracticeMaterial[], authorize: () => Promise<void>,
    modelService?: ExamModelServiceRef | null, record?: RecordPractice) {
    let finish:Awaited<ReturnType<RecordPractice>>|undefined;
    let calls=0;
    const failure=(code:'RUN_TIMEOUT'|'MODEL_UNAVAILABLE'):SolveOutcome=>({
      schemaVersion:1,status:'failed',verified:false,error:makeSafeAgentError(code,request.requestId),
    });
    if (record) {
      try { finish=await record(image.bytes, materials); }
      catch {
        console.error(JSON.stringify({event:'practice.record.failed',phase:'start'}));
        if (!job.controller.signal.aborted) job.snapshot={...job.snapshot,status:'finished',outcome:failure('MODEL_UNAVAILABLE')};
        return;
      }
    }
    let result:SolveOutcome|null=null;
    const trace=new PracticeTrace(modelService??null,job.controller.signal,finish?.checkpoint);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; job.controller.abort(); }, deadline);
    let removeAbort = () => {};
    const aborted = new Promise<never>((_, reject) => {
      const abort = () => reject(new Error('ABORTED'));
      job.controller.signal.addEventListener('abort', abort, { once: true });
      removeAbort = () => job.controller.signal.removeEventListener('abort', abort);
    });
    try {
      job.controller.signal.throwIfAborted();
      const outcome = await Promise.race([this.solve({ ...request, ownerId: job.owner, image, materials, ...(modelService === undefined ? {} : {modelService}) }, job.controller.signal, event => {
        if (!job.controller.signal.aborted && event.type === 'run.status' && ['understanding', 'solving', 'verifying', 'revising'].includes(event.status))
          job.snapshot.phase = ExamPracticeSnapshotSchema.shape.phase.parse(event.status);
      }, authorize, () => { calls++; },trace), aborted]);
      if (job.controller.signal.aborted) return;
      const parsed = SolveOutcomeSchema.parse(outcome);
      const size = Buffer.byteLength(JSON.stringify(parsed));
      if (size > maxResultBytes) throw new Error('RESULT_TOO_LARGE');
      job.resultBytes = size;
      result=parsed;
    } catch {
      if (!job.controller.signal.aborted || timedOut) result=failure(timedOut?'RUN_TIMEOUT':'MODEL_UNAVAILABLE');
    } finally {
      clearTimeout(timer); removeAbort();
      if (finish) {
        try { await finish(result,calls,trace.finish(result)); }
        catch {
          console.error(JSON.stringify({event:'practice.record.failed',phase:'finish'}));
          result=failure('MODEL_UNAVAILABLE');
        }
      }
      if (job.snapshot.status==='running') job.snapshot={...job.snapshot,status:result?'finished':'cancelled',outcome:result};
      job.expiresAt = this.now() + retention;
    }
  }
  status(owner: string, id: string) {
    this.sweep();
    const job = this.jobs.get(this.key(owner, id));
    if (!job) throw new ExamError(404, 'PRACTICE_EXPIRED', '临时答题已过期或服务已重启，请重新拍摄。');
    return ExamPracticeSnapshotSchema.parse(job.snapshot);
  }
  cancel(owner: string, id: string): ExamPracticeSnapshot {
    this.sweep();
    const key = this.key(owner, id), job = this.jobs.get(key);
    if (job && job.snapshot.status !== 'running') return this.status(owner, id);
    if (!this.cancelled.has(key) && this.cancelled.size >= 256) throw new ExamError(429, 'PRACTICE_BUSY', '停止请求较多，请稍后重试。');
    this.cancelled.set(key, this.now() + retention);
    job?.controller.abort();
    if (job) job.snapshot = { ...job.snapshot, status: 'cancelled', outcome: null };
    return { schemaVersion: 1, requestId: id, status: 'cancelled', phase: job?.snapshot.phase ?? 'preparing', outcome: null };
  }
  cancelOwner(owner: string) { for (const job of this.jobs.values()) if (job.owner === owner && job.snapshot.status === 'running') this.cancel(owner, job.snapshot.requestId); }
  async close() {
    this.closing=true;
    clearInterval(this.sweeper);
    const jobs=[...this.jobs.values()];
    for (const job of jobs) job.controller.abort();
    this.jobs.clear();
    this.cancelled.clear();
    await Promise.all(jobs.map(job=>job.done));
  }
}
