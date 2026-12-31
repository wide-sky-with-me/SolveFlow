import { useEffect, useRef, useState } from 'react';
import { FreeBatchResultSchema, FREE_BATCH_CAPACITY } from '@solveflow/contracts/managed-exam';
import { cameraFrame, encodeFrame, openCamera } from '@solveflow/image-input';
import { BatchCaptureBuffer } from '@solveflow/image-input/capture-buffer';
import { Icon } from '@solveflow/web-ui/icons';
import { api, idResponse, post, RequestError } from './api.js';
import { Dialog, ErrorText } from './components.js';
import { prepareExamImageFile } from './image-draft.js';
import { newRequestId } from './request-id.js';

type Destination = { attemptId: string; add?: never } | { add: (file:File, position:number)=>void; attemptId?: never };
type Shot = { canvas: HTMLCanvasElement; file?: File; requestId: string; uploadId: string; assetId?: string };

async function appendShot(target: Destination, shot: Shot, count: number, signal: AbortSignal) {
    if (!shot.file) throw new Error('请重新拍摄。');
    if (target.add) {
        target.add(shot.file, count + 1);
        return;
    }
    const path = '/attempts/' + target.attemptId + '/batch';
    // Reuse both receipts on network loss. A confirmed upload is never repeated.
    if (!shot.assetId) {
        try {
            const upload = await api(path+'/images', idResponse, {method:'POST',signal,body:shot.file,
                headers:{'content-type':shot.file.type,'x-request-id':shot.uploadId}});
            shot.assetId = upload.id;
        } catch (error) {
            if (error instanceof RequestError && error.status < 500) shot.uploadId = newRequestId();
            throw error;
        }
    }
    signal.throwIfAborted();
    await api(path,FreeBatchResultSchema,{...post({requestId:shot.requestId,expectedCount:count,
        items:[{assetId:shot.assetId,beforeId:null}]}),signal});
}

export function BatchCamera({count, target, onClose}: {
    count: number; target: Destination; onClose: () => void;
}) {
    const video = useRef<HTMLVideoElement>(null);
    const [ready,setReady] = useState(false);
    const [cameraError,setCameraError] = useState('');
    const [saveError,setSaveError] = useState('');
    const [finishing,setFinishing] = useState(false);
    const [discard,setDiscard] = useState(false);
    const [saved,setSaved] = useState(0);
    const [pending,setPending] = useState(0);
    const buffer = useRef<BatchCaptureBuffer<Shot> | null>(null);
    // Opening a session pins the starting position, subject and destination across live updates.
    const [session] = useState(()=>({count,target}));

    useEffect(()=>{
        const controller = new AbortController();
        const {signal} = controller;
        let accepted = 0;
        const queue: BatchCaptureBuffer<Shot> = new BatchCaptureBuffer<Shot>({
            async prepare(shot) {
                const blob = await encodeFrame(shot.canvas);
                signal.throwIfAborted();
                shot.file = await prepareExamImageFile(new File([blob],'photo.jpg',{type:blob.type}),signal);
                return shot;
            },
            async persist(shot) {
                await appendShot(session.target,shot,session.count + accepted,signal);
                return shot.requestId;
            },
            // Importing the photo already schedules solving in both modes.
            async enqueue() {},
            saved() { accepted++; if (!signal.aborted) setSaved(accepted); },
            release(shot) { shot.canvas.width = shot.canvas.height = 0; },
            failed(cause) {
                if (!signal.aborted) {
                    setFinishing(false);
                    setSaveError(cause instanceof Error ? cause.message : '拍摄保存失败。');
                }
            },
            changed() { if (!signal.aborted) setPending(queue.pending); },
        });
        buffer.current = queue;
        return ()=>{
            controller.abort();
            buffer.current = null;
            void queue.dispose().catch(()=>console.error('Batch camera cleanup failed'));
        };
    },[session]);

    useEffect(()=>{
        if (!pending) return;
        const warn = (e:BeforeUnloadEvent) => {e.preventDefault();e.returnValue='';};
        window.addEventListener('beforeunload',warn);
        return ()=>window.removeEventListener('beforeunload',warn);
    },[pending]);

    useEffect(()=>{
        const element = video.current;
        if (!element || finishing) return;
        let disposed = false, stream: MediaStream | undefined;
        const deadline = window.setTimeout(interrupted,15000);
        function playable() {
            if (disposed || !element?.videoWidth || element.readyState<2) return;
            clearTimeout(deadline);
            setReady(true);
        }
        function stop() {
            disposed = true;
            clearTimeout(deadline);
            element?.removeEventListener('loadeddata',playable);
            element?.removeEventListener('canplay',playable);
            element?.removeEventListener('error',interrupted);
            stream?.getTracks().forEach(track=>track.stop());
            if (element && element.srcObject===stream) {
                element.pause();
                element.srcObject = null;
                element.load();
            }
        }
        function interrupted() {
            if (disposed) return;
            stop();
            setReady(false);
            setCameraError('相机已关闭。请退出后重新打开，或使用单张拍照和相册。');
        }
        function hide() { if (document.hidden) interrupted(); }
        async function start(player:HTMLVideoElement) {
            try {
                stream = await openCamera(true);
                if (disposed) { stream.getTracks().forEach(t=>t.stop()); return; }
                stream.getVideoTracks().forEach(track=>track.addEventListener('ended',interrupted,{once:true}));
                player.addEventListener('loadeddata',playable);
                player.addEventListener('canplay',playable);
                player.addEventListener('error',interrupted);
                player.srcObject = stream;
                await player.play();
                playable();
            } catch {
                if (!disposed) {
                    stop();
                    setCameraError('无法打开相机，请允许相机权限，或返回使用单张拍照和相册。');
                }
            }
        }
        document.addEventListener('visibilitychange',hide);
        void start(element);
        return ()=>{document.removeEventListener('visibilitychange',hide);stop();};
    },[finishing]);

    const total = session.count + saved + pending;
    function shoot() {
        const queue = buffer.current;
        if (!queue || queue.blocked || finishing || total >= FREE_BATCH_CAPACITY) return;
        try {
            queue.add({canvas:cameraFrame(video.current),requestId:newRequestId(),uploadId:newRequestId()});
        } catch { setCameraError('未拍到画面，请检查相机后重试。'); }
    }
    async function finish() {
        const queue = buffer.current;
        if (!queue || finishing || queue.failed) return;
        setFinishing(true);
        if (await queue.flush() && buffer.current === queue) onClose();
    }
    async function dropPending() {
        const queue = buffer.current;
        if (!queue) return;
        await queue.discard();
        if (queue === buffer.current) onClose();
    }
    return <Dialog title="连续拍摄" className="batch-camera" onClose={()=>void finish()}
        closeDisabled={finishing || !!saveError}
        footer={saveError ? <div className="dialog-footer">
            {discard ? <>
                <button onClick={()=>setDiscard(false)}>返回</button>
                <button className="danger" onClick={()=>void dropPending()}>确认放弃 {pending} 张</button>
            </> : <>
                <button onClick={()=>setDiscard(true)}>放弃待存照片</button>
                <button className="primary" onClick={()=>{setSaveError('');void buffer.current?.retry();}}>重试保存</button>
            </>}
        </div> : <div className="dialog-footer">
            <button disabled={finishing} onClick={()=>void finish()}>{finishing?'正在保存…':'完成拍摄'}</button>
            <button className="primary" disabled={!ready || finishing || total>=FREE_BATCH_CAPACITY || buffer.current?.blocked}
                onClick={shoot}><Icon name="camera"/>拍一张</button>
        </div>}>
        <video ref={video} aria-label="相机预览" muted playsInline/>
        <div className="camera-count" role="status">
            <strong>{total>=FREE_BATCH_CAPACITY?'批次已满':'下一张 · 第 '+(total+1)+' 题'}</strong>
            <span>{target.add?'已加入':'已保存'} {saved} 张 · 待存 {pending} 张</span>
        </div>
        {!ready && !cameraError && !finishing && <p role="status">正在打开相机…</p>}
        <ErrorText error={cameraError}/><ErrorText error={saveError}/>
        {discard && <p>放弃后将退出拍摄，已加入的题目保留。若上传回执丢失，请先核对批次。</p>}
    </Dialog>;
}
