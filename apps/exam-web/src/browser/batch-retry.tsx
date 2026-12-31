import { useEffect, useRef, useState } from 'react';
import type { ExamSlot } from '@solveflow/contracts/managed-exam';
import { Icon } from '@solveflow/web-ui/icons';
import { api, idResponse, post } from './api.js';
import { Dialog, ErrorText } from './components.js';
import { newRequestId } from './request-id.js';
import { failedPractice, type PracticeItem } from './practice-queue.js';

type Source = {practice:PracticeItem[];retry:(ids:string[])=>void} |
    {slots:ExamSlot[];refresh:()=>Promise<unknown>;onDraft:(open:boolean)=>void};
type Target = {position:number;requestId:string;slot:ExamSlot} | {position:number;practiceId:string};

export function BatchRetry({source,disabled}:{source:Source;disabled:boolean}) {
    const [targets,setTargets]=useState<Target[]>([]);
    const [progress,setProgress]=useState('');
    const [error,setError]=useState('');
    const pending=useRef<AbortController | null>(null);
    useEffect(()=>()=>pending.current?.abort(),[]);
    const candidates:Target[]='practice' in source
        ? source.practice.flatMap((item,i)=>failedPractice(item)?[{position:i+1,practiceId:item.id}]:[])
        : source.slots.filter(slot=>['failed','interrupted'].includes(slot.status) && !slot.presentation && !slot.reviewId && !!slot.runId)
            .map(slot=>({position:slot.position,slot,requestId:''}));
    function open() {
        setTargets(candidates.map(row=>'slot' in row ? {...row,requestId:newRequestId()} : row));
        if ('slots' in source) source.onDraft(true);
    }
    function close() {
        if ('slots' in source) {
            source.onDraft(false);
            void source.refresh();
        }
        setTargets([]);setError('');setProgress('');
    }
    async function confirm() {
        if (pending.current) return;
        if ('practice' in source) {
            source.retry(targets.flatMap(row=>'practiceId' in row?[row.practiceId]:[]));
            close();
            return;
        }
        // Reuse the single-question revision guard and receipt. Stop on the first ambiguous reply.
        const controller=new AbortController();
        pending.current=controller;
        let accepted=0;
        try {
            for (const row of targets) {
                if (!('slot' in row)) continue;
                const {slot,requestId}=row;
                setProgress('正在提交 '+(accepted+1)+' / '+targets.length);
                await api('/slots/'+slot.id+'/run',idResponse,{...post({requestId,expectedRevision:slot.revision,
                    expectedRunId:slot.runId,expectedReviewId:slot.reviewId}),signal:controller.signal});
                if (controller.signal.aborted) return;
                accepted++;
            }
            close();
        } catch (cause) {
            if (controller.signal.aborted) return;
            setProgress('');
            setError('已确认 '+accepted+' 题。'+(cause instanceof Error?cause.message:'未收到回执。')+' 请返回批次同步后核对。');
        } finally {pending.current=null;}
    }
    return <>
        {!!candidates.length && <button className="secondary batch-retry" disabled={disabled} onClick={open}>
            <Icon name="reset"/>重试失败题（{candidates.length}）
        </button>}
        {!!targets.length && <Dialog title="重试失败题" onClose={close} closeDisabled={!!progress}
            footer={<div className="dialog-footer">
                {progress ? <button onClick={()=>{pending.current?.abort();close();}}>停止提交后续题目</button>
                    : <button onClick={close}>{error?'返回批次':'取消'}</button>}
                {!error && <button className="primary" disabled={!!progress} onClick={()=>void confirm()}>{progress || '确认重试'}</button>}
            </div>}>
            <p>第 {targets.map(t=>t.position).join('、')} 题</p>
            <p className="muted">将用原题图和补图重新答题并核验，计入模型用量。其余题目保持不变。</p>
            <ErrorText error={error}/>
        </Dialog>}
    </>;
}
