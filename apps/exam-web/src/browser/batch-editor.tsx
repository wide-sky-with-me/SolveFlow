import { useEffect, useRef, useState } from 'react';
import { movePhoto, type ExamSlot } from '@solveflow/contracts/managed-exam';
import { Icon } from '@solveflow/web-ui/icons';
import { api, idResponse, post } from './api.js';
import { Dialog, ErrorText } from './components.js';
import { mediaPath } from './image-cache.js';
import { ImageViewer } from './image-viewer.js';
import { newRequestId } from './request-id.js';

type Picture = {id:string;file:File} | Pick<ExamSlot,'id'|'images'>;
type Target = {attemptId:string; apply?:never} | {apply:(ids:string[])=>void;attemptId?:never};

function Thumbnail({row,position,onOpen}:{row:Picture;position:number;onOpen:(src:string)=>void}) {
    const [url,setUrl] = useState('');
    useEffect(()=>{
        if (!('file' in row)) return;
        const local=URL.createObjectURL(row.file);
        setUrl(local);
        return ()=>URL.revokeObjectURL(local);
    },[row]);
    const primary='images' in row ? row.images.find(image=>image.role==='primary') : null;
    const src=primary ? mediaPath(primary.id,'thumbnail') : url;
    return <button className="batch-edit-image" disabled={!src} aria-label={'查看第'+position+'题原图'}
        onClick={()=>onOpen(primary ? mediaPath(primary.id,'source') : url)}>
        {src && <img src={src} alt="" loading="lazy" decoding="async"/>}
    </button>;
}

export function BatchEditor({items,target,onClose}:{items:Picture[];target:Target;onClose:(saved:boolean)=>void}) {
    const [initial]=useState(()=>items.map(item=>item.id));
    const [rows,setRows]=useState(()=>items.map((picture,i)=>({picture,original:i+1})));
    const [preview,setPreview]=useState('');
    const [confirm,setConfirm]=useState(false);
    const [busy,setBusy]=useState(false);
    const [error,setError]=useState('');
    const [requestId,setRequestId]=useState(newRequestId);
    const pending=useRef<AbortController | null>(null);
    const removed=initial.length-rows.length;
    const changed=!!removed || rows.some((row,i)=>row.original!==i+1);
    useEffect(()=>()=>pending.current?.abort(),[]);

    async function save() {
        if (!changed || pending.current) return;
        const controller=new AbortController();
        pending.current=controller;
        setBusy(true);setError('');
        try {
            const orderedIds=rows.map(r=>r.picture.id);
            if (target.apply) target.apply(orderedIds);
            else await api('/attempts/'+target.attemptId+'/batch/edit',idResponse,{
                ...post({requestId,expectedIds:initial,orderedIds}),signal:controller.signal});
            if (!controller.signal.aborted) onClose(true);
        } catch (cause) {
            if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '调整未确认，请重试。');
        } finally {
            pending.current=null;
            if (!controller.signal.aborted) setBusy(false);
        }
    }
    function back() {
        if (confirm) {setConfirm(false); setError(''); setRequestId(newRequestId());}
        else onClose(false);
    }
    return <><Dialog title="调整批次图片" className="batch-editor" onClose={back} closeDisabled={busy}
        footer={<>
            <ErrorText error={error}/>
            {confirm && <p>保留 {rows.length} 题，删除 {removed} 题。{removed>0 && '删除后无法恢复，已上传的答题记录保留。'}保留的题目不会重新答题。</p>}
            <div className="dialog-footer">
                <button disabled={busy} onClick={back}>{confirm?'返回调整':'取消调整'}</button>
                {confirm ? <button className="primary" disabled={busy} onClick={()=>void save()}>{busy?'正在保存…':'确认批次调整'}</button>
                    : <button className="primary" disabled={!changed} onClick={()=>setConfirm(true)}>保存批次调整</button>}
            </div>
        </>}>
        {rows.length===0 && <p>将清空批次。取消调整可恢复原有题目。</p>}
        <ol className="batch-edit-grid">
            {rows.map(({picture,original},index)=>{
                const n=index+1;
                return <li key={picture.id}>
                    <div className="batch-edit-head">
                        <strong key={n}>第 {n} 题</strong>
                        {original!==n && <span>原 {original}</span>}
                        <button className="quiet" aria-label={'删除第'+n+'题'} disabled={confirm}
                            onClick={()=>setRows(rows.filter(row=>row.picture.id!==picture.id))}><Icon name="trash"/></button>
                    </div>
                    <Thumbnail row={picture} position={n} onOpen={setPreview}/>
                    <div className="batch-edit-move">
                        <button disabled={confirm || !index} aria-label={'上移第'+n+'题'} onClick={()=>setRows(movePhoto(rows,index,-1))}>上移</button>
                        <button disabled={confirm || n===rows.length} aria-label={'下移第'+n+'题'} onClick={()=>setRows(movePhoto(rows,index,1))}>下移</button>
                    </div>
                </li>;
            })}
        </ol>
    </Dialog>
    {preview && <ImageViewer src={preview} local={!!target.apply} onClose={()=>setPreview('')}/>}</>;
}
