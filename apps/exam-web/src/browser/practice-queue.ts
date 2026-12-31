// Decision: .agents/notes/implemented/architecture/2026-12-27-practice-batch.md
import { useEffect, useRef, useState } from 'react';
import type { ExamType } from '@solveflow/contracts/exam';
import { ExamPracticeSnapshotSchema, PRACTICE_IMAGE_FIELD, type ExamPracticeSnapshot } from '@solveflow/contracts/exam-practice';
import { EXAM_MATERIAL_COUNT, EXAM_SOURCE_IMAGE_BYTES, FREE_BATCH_CAPACITY } from '@solveflow/contracts/managed-exam';
import { api, RequestError } from './api.js';
import { newRequestId } from './request-id.js';
import type { PracticeImport } from './free-batch.js';

type Progress = { status: 'queued' | 'uploading' | 'reconnecting' | 'stopped' } | { status: 'error'; message: string } | ExamPracticeSnapshot;
export type PracticeItem = {
    id: string; requestId: string; file: File; exam: ExamType; materials: File[]; progress: Progress;
};
export const pending = (item: PracticeItem) => ['queued', 'uploading', 'reconnecting', 'running'].includes(item.progress.status);
export function failedPractice(item:PracticeItem) {
    const state=item.progress;
    return state.status==='error' || (state.status==='finished' && state.outcome?.status==='failed');
}
function queued(item: Pick<PracticeItem, 'id' | 'exam' | 'file' | 'materials'>): PracticeItem {
    return { ...item, requestId: newRequestId(), progress: {status:'queued'} };
}

function waitForPoll(ms: number, signal: AbortSignal) {
    return new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, ms);
        signal.addEventListener('abort', done, { once: true });
        if (signal.aborted) done();
    });
}

async function solve(item: PracticeItem, signal: AbortSignal, report: (progress: Progress) => void) {
    const headers = new Headers({'x-request-id':item.requestId, 'x-exam-type':item.exam});
    let body: BodyInit = item.file;
    if (item.materials.length) {
        const form = new FormData();
        for (const file of [item.file,...item.materials]) {
            const image = file.type ? file : file.slice(0,file.size,'image/jpeg');
            form.append(PRACTICE_IMAGE_FIELD, image, 'image');
        }
        body = form;
    } else headers.set('content-type',item.file.type || 'image/jpeg');
    try {
        const first = await api('/practice', ExamPracticeSnapshotSchema, {method:'POST',headers,body,signal});
        if (first.status !== 'running') return first;
        report(first);
    } catch (error) {
        // The server may have accepted the image. Only poll the original request ID.
        if (signal.aborted || error instanceof RequestError) throw error;
        report({status:'reconnecting'});
    }
    const end = Date.now() + 7 * 60_000;
    let delay = 1000;
    while (!signal.aborted && Date.now() <= end) {
        try {
            const next = await api('/practice/' + item.requestId, ExamPracticeSnapshotSchema, {signal});
            if (next.status !== 'running') return next;
            report(next);
            delay = 1000;
        } catch (error) {
            if (signal.aborted || (error instanceof RequestError && error.status < 500)) throw error;
            report({status:'reconnecting'});
            delay = Math.min(delay * 2, 5000);
        }
        await waitForPoll(delay, signal);
    }
    throw new Error('等待答题超时，请检查连接后重试。');
}

type Active = {requestId:string; controller:AbortController};
function cancel(job:Active) {
    job.controller.abort();
    return api('/practice/'+job.requestId+'/cancel',ExamPracticeSnapshotSchema,{method:'POST',keepalive:true});
}

export function usePracticeQueue() {
    const [items, setItems] = useState<PracticeItem[]>([]);
    const [selected, select] = useState('');
    const [paused, setPaused] = useState('');
    const [submitted, setSubmitted] = useState(false);
    const active = useRef<Active | null>(null);
    const working = items.some(pending);

    useEffect(() => () => {
        const job = active.current;
        active.current = null;
        if (job && !job.controller.signal.aborted) void cancel(job).catch(() => {
            // Unmounted pages can no longer display a receipt. The server deadline still applies.
        });
    }, []);
    useEffect(() => {
        if (!working) return;
        const warn = (event:BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [working]);

    // A student's API lease permits one job. New or reordered items never restart the active request.
    useEffect(() => {
        if (active.current || paused) return;
        const item = items.find(row => row.progress.status === 'queued');
        if (!item) return;
        const job = {requestId:item.requestId, controller:new AbortController()};
        active.current = job;
        function report(progress:Progress, finished=false) {
            if (active.current !== job || job.controller.signal.aborted) return;
            if (finished) active.current = null;
            setItems(prev => prev.map(row => row.requestId === job.requestId ? {...row,progress} : row));
        }
        report({status:'uploading'});
        void solve(item,job.controller.signal,report).then(result=>report(result,true)).catch(error => {
            if (active.current !== job || job.controller.signal.aborted) return;
            const message = error instanceof Error ? error.message : '答题失败，请重试。';
            if (error instanceof RequestError && [401,403,409,429,503].includes(error.status)) setPaused('队列已暂停。'+message);
            report({status:'error',message},true);
        });
    }, [items,paused]);

    function stopActive(job:Active) {
        if (job.controller.signal.aborted) return;
        void cancel(job).catch(() => {
            if (active.current === job) setPaused('停止请求未确认，请稍后再继续。');
        }).finally(() => {
            if (active.current !== job) return;
            active.current = null;
            // Wake the next queued item only after the cancellation receipt.
            setItems(prev => [...prev]);
        });
    }
    function revise(replacements:Map<string,PracticeItem>, stop=false) {
        const job = active.current;
        if (job && items.some(row => replacements.has(row.id) && row.requestId===job.requestId)) stopActive(job);
        setItems(prev => prev.map(row => replacements.get(row.id) ?? row));
        if (!stop) setPaused('');
    }
    function add(photos:PracticeImport,exam:ExamType) {
        if (submitted || !photos.length || items.length+photos.length > FREE_BATCH_CAPACITY) return;
        const incoming = photos.map(p => ({...p,item:queued({id:newRequestId(),exam,file:p.file,materials:[]})}))
            .sort((a,b)=>a.position-b.position);
        setItems(prev => {
            const next = [...prev];
            for (const p of incoming) next.splice(p.position-1,0,p.item);
            return next;
        });
        select(incoming[0]!.item.id);
    }
    function supplement(targets:Map<string,File[]>) {
        if (submitted) return;
        const updates = new Map<string,PracticeItem>();
        for (const [id,extra] of targets) {
            const slot = items.find(row=>row.id===id);
            if (!slot) throw new Error('目标题目已变化，请重新选题。');
            const materials = [...slot.materials,...extra];
            if (materials.length > EXAM_MATERIAL_COUNT) throw new Error('第'+(items.indexOf(slot)+1)+'题补图超过 '+EXAM_MATERIAL_COUNT+' 张，请减少补图。');
            if (materials.reduce((n,f)=>n+f.size,slot.file.size)>EXAM_SOURCE_IMAGE_BYTES)
                throw new Error('第'+(items.indexOf(slot)+1)+'题主图与补图合计超过 10 MiB，请缩小后重试。');
            updates.set(id,queued({...slot,materials}));
        }
        revise(updates);
    }
    function retry(row:PracticeItem,file?:File) {
        if (submitted) return;
        revise(new Map([[row.id,queued(file ? {...row,file,materials:[]} : row)]]));
    }
    function retryFailed(ids:string[]) {
        if (submitted) return;
        const failed=items.filter(row=>ids.includes(row.id) && failedPractice(row));
        if (failed.length) revise(new Map(failed.map(row=>[row.id,queued(row)])));
    }
    function stop(row:PracticeItem) {
        if (submitted || !pending(row)) return;
        revise(new Map([[row.id,{...row,progress:{status:'stopped'}}]]),true);
    }
    function edit(order:string[]) {
        if (submitted) return;
        const positions=new Map(order.map((id,index)=>[id,index]));
        const job=active.current;
        if (job && items.some(row=>row.requestId===job.requestId && !positions.has(row.id))) stopActive(job);
        // Results arriving during editing belong to the current rows, never the dialog snapshot.
        setItems(prev=>prev.filter(row=>positions.has(row.id)).sort((a,b)=>positions.get(a.id)!-positions.get(b.id)!));
        if (!positions.has(selected)) select(order[0] ?? '');
        if (!order.length) setPaused('');
    }
    function reset() {
        if (working || !submitted) return;
        setItems([]); select(''); setPaused(''); setSubmitted(false);
    }
    return {items,selected,select,add,supplement,stop,retry,retryFailed,edit,submitted,submit:()=>setSubmitted(true),reset,
        paused,resume:()=>setPaused(''),working};
}
