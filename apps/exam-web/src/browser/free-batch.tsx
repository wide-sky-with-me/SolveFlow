import './free-batch.css';
import { useEffect, useRef, useState } from 'react';
import {
    batchImportLayout, numberBatchImportLayout, orderPhotos, movePhoto, FREE_BATCH_CAPACITY,
    FREE_BATCH_IMPORT_LIMIT, FreeBatchResultSchema, type ExamAttempt,
} from '@solveflow/contracts/managed-exam';
import { IMAGE_INPUT_ACCEPT } from '@solveflow/image-input';
import { Icon } from '@solveflow/web-ui/icons';
import { api, idResponse, post, RequestError } from './api.js';
import { activeStatuses, Dialog, ErrorText } from './components.js';
import { EndExamButton } from './exam-clock.js';
import { prepareExamDraftImages, type PreparedDraftImage } from './image-draft.js';
import { ImageViewer } from './image-viewer.js';
import { newRequestId } from './request-id.js';
import { BatchCamera } from './batch-camera.js';
import { BatchEditor } from './batch-editor.js';
import { BatchRetry } from './batch-retry.js';
import { overviewClass, overviewState } from './slot-state.js';

export type BatchDraft = {
    existing: { id: string; position: number }[];
    beforeId: string | null;
    files: File[];
};
type Row = {
    id: number;
    fileName: string;
    timestamp: number;
    image: PreparedDraftImage;
    before: string;
};

export function FreeBatchTools({ attempt, disabled, closed, selected, onSelect, onShare, refresh, onDraft }: {
    attempt: ExamAttempt;
    disabled: boolean;
    closed: boolean;
    selected: string | null;
    onSelect: (id: string) => void;
    onShare: () => void;
    refresh: () => Promise<unknown>;
    onDraft: (open: boolean) => void;
}) {
    const [draft, setDraft] = useState<BatchDraft | null>(null);
    const [capturing,setCapturing] = useState(false);
    const [editing,setEditing] = useState(false);
    const files = useRef<HTMLInputElement>(null), camera = useRef<HTMLInputElement>(null);
    const anchor = useRef<string | null>(null);
    const slots = attempt.slots, current = slots.find(s => s.id === selected);
    const pending = slots.filter(s => activeStatuses.has(s.status)).length;
    const alerts = new Map(attempt.alerts.map(item => [item.slotId, item.reason]));
    const full = slots.length >= FREE_BATCH_CAPACITY;
    function choose(list: FileList | null) {
        if (!list?.length || closed) return;
        setDraft({ existing: slots.map(({ id, position }) => ({ id, position })), beforeId: anchor.current, files: Array.from(list) });
        onDraft(true);
    }
    function dismiss() { setDraft(null); onDraft(false); }
    useEffect(() => { if (closed) { setDraft(null); setCapturing(false); setEditing(false); onDraft(false); } }, [closed, onDraft]);
    return <section className="card free-batch" aria-label="自由批次">
        <div className="section-head">
            <h2>自由批次 · {slots.length} 题</h2>
            {!closed && <EndExamButton id={attempt.id} timing={attempt.timing} title={attempt.title} freeBatch onEnded={refresh}/>}
        </div>
        {closed ? <p role="status">{pending ? '已提交，仍有 ' + pending + ' 题继续处理' : '批次已提交'}</p> : <>
            {!slots.length && <p className="muted">每张图新建一题，确认后自动答题和核验。同一道题的其他图片可稍后补充。</p>}
            <div className="free-actions">
                <button className="primary" disabled={disabled || full} onClick={() => { anchor.current = null; files.current?.click(); }}>
                    <Icon name="plus"/>{slots.length ? '追加题目' : '批量上传'}
                </button>
                <button className="secondary" disabled={disabled || full} onClick={() => { anchor.current = null; camera.current?.click(); }}>
                    <Icon name="camera"/>拍照加题
                </button>
                <button className="batch-continuous" disabled={disabled || full} onClick={()=>{setCapturing(true);onDraft(true);}}>连续拍摄</button>
                {!!slots.length && <>
                    <button disabled={disabled} onClick={()=>{setEditing(true);onDraft(true);}}>调整题目</button>
                    <button disabled={disabled || full || !current} onClick={() => { anchor.current = selected; files.current?.click(); }}>插入题目</button>
                    <button disabled={disabled} onClick={onShare}>批量补图</button>
                    <BatchRetry disabled={disabled} source={{slots,refresh,onDraft}}/>
                </>}
            </div>
            <input type="file" hidden multiple accept={IMAGE_INPUT_ACCEPT} aria-label="选择批量题图" ref={files}
                onChange={e => { choose(e.target.files); e.target.value = ''; }}/>
            <input type="file" hidden accept={IMAGE_INPUT_ACCEPT} capture="environment" aria-label="拍摄新题" ref={camera}
                onChange={e => { choose(e.target.files); e.target.value = ''; }}/>
            {full && <p className="muted">已达单批 {FREE_BATCH_CAPACITY} 题上限，还可以补图。</p>}
        </>}
        {!!slots.length && <nav className="slot-grid" aria-label="批次题目">{slots.map(slot => {
            const state = overviewState(slot, alerts.get(slot.id));
            return <button key={slot.id} disabled={disabled} aria-pressed={slot.id === selected}
                className={overviewClass(state)} title={state.detail} aria-label={'第' + slot.position + '题 · ' + state.detail}
                onClick={() => onSelect(slot.id)}>{slot.position}</button>;
        })}</nav>}
        {editing && !closed && <BatchEditor items={slots} target={{attemptId:attempt.id}}
            onClose={()=>{setEditing(false);onDraft(false);void refresh();}}/>}
        {capturing && !closed && <BatchCamera count={slots.length} target={{attemptId:attempt.id}}
            onClose={()=>{setCapturing(false);onDraft(false);void refresh();}}/>}
        {draft && !closed && <BatchImportDialog draft={draft} attemptId={attempt.id} onClose={dismiss}
            onSaved={() => { dismiss(); void refresh(); }}/>}
    </section>;
}

export type PracticeImport = { file: File; position: number }[];
type ImportTarget =
    | { attemptId: string; onSaved: () => void; onPracticeImport?: never }
    | { onPracticeImport: (items: PracticeImport) => void; attemptId?: never; onSaved?: never };

export function BatchImportDialog({ draft, attemptId, onClose, onSaved, onPracticeImport }: {
    draft: BatchDraft; onClose: () => void;
} & ImportTarget) {
    const { existing, files, beforeId } = draft;
    const [rows, setRows] = useState<Row[]>([]), [error, setError] = useState('');
    const [order, setOrder] = useState<'filename' | 'time' | 'manual'>('filename');
    const [progress, setProgress] = useState('正在读取图片…'), [preview, setPreview] = useState('');
    const [sent, setSent] = useState(false);
    const [requestId] = useState(newRequestId);
    const controller = useRef<AbortController | null>(null);
    const busy = !!progress, locked = busy || sent;
    useEffect(() => {
        const cancel = new AbortController();
        controller.current = cancel;
        const max = Math.min(FREE_BATCH_IMPORT_LIMIT, FREE_BATCH_CAPACITY - existing.length);
        let images: PreparedDraftImage[] = [];
        if (files.length > max) {
            setError('本次最多可添加 ' + max + ' 张题图，请分批选择。');
            setProgress('');
        } else {
            void prepareExamDraftImages(files, {
                signal: cancel.signal,
                onProgress: (i, n) => setProgress('正在读取 ' + i + '/' + n),
            }).then(result => {
                if (cancel.signal.aborted) { result.forEach(p => URL.revokeObjectURL(p.url)); return; }
                images = result;
                const before = String(existing.find(slot => slot.id === beforeId)?.position ?? '');
                setOrder('filename');
                setRows(orderPhotos(result.map((image, id) => ({
                    id, image, before, fileName: image.file.name, timestamp: image.file.lastModified,
                })), 'filename'));
                setProgress('');
            }).catch(e => {
                if (cancel.signal.aborted) return;
                setError(e instanceof Error ? e.message : '题图读取失败，请重新选择。');
                setProgress('');
            });
        }
        return () => { cancel.abort(); images.forEach(p => URL.revokeObjectURL(p.url)); };
    }, [existing, files, beforeId]);

    // Resolve against the opening snapshot. A later import cannot move the anchor silently.
    const invalid = rows.some(row => row.before && (!/^[1-9][0-9]*$/.test(row.before) || Number(row.before) > existing.length));
    const placements = new Map(rows.map(row => [row.id, existing[Number(row.before) - 1]?.id ?? null]));
    const layout = numberBatchImportLayout(existing, batchImportLayout(existing, rows, placements));
    const numbers = new Map(layout.flatMap(item => item.kind === 'new' ? [[item.photoId, item.position] as const] : []));
    function updateImage(row: Row, patch: Partial<PreparedDraftImage>) {
        setRows(prev => prev.map(item => item.id === row.id ? { ...item, image: { ...item.image, ...patch } } : item));
    }
    async function confirm() {
        const signal = controller.current?.signal;
        if (busy || invalid || !rows.length || !signal || signal.aborted) return;
        setError('');
        if (onPracticeImport) {
            onPracticeImport(rows.map(row => ({file:row.image.file, position:numbers.get(row.id)!})));
            return;
        }
        const path = '/attempts/' + attemptId + '/batch';
        const items = [];
        let submitting = false;
        try {
            for (const [index, row] of rows.entries()) {
                const image = row.image;
                let assetId = image.assetId;
                if (!assetId) {
                    setProgress('正在上传 ' + (index + 1) + '/' + rows.length);
                    try {
                        const uploaded = await api(path + '/images', idResponse, {
                            method: 'POST', signal, body: image.file,
                            headers: { 'content-type': image.file.type || 'image/jpeg', 'x-request-id': image.uploadRequestId },
                        });
                        if (signal.aborted) return;
                        assetId = uploaded.id;
                        updateImage(row, { assetId });
                    } catch (e) {
                        if (!signal.aborted && e instanceof RequestError && e.status < 500) updateImage(row, { uploadRequestId: newRequestId() });
                        throw e;
                    }
                }
                items.push({ assetId, beforeId: placements.get(row.id) });
            }
            setProgress('正在建题…');
            submitting = true;
            setSent(true);
            await api(path, FreeBatchResultSchema, { ...post({ requestId, expectedCount: existing.length, items }), signal });
            if (!signal.aborted) onSaved();
        } catch (e) {
            if (signal.aborted) return;
            if (submitting && !(e instanceof RequestError && e.status < 500)) {
                setError('暂未收到回执。可用原请求重试确认，请勿重复选图。');
            } else {
                setSent(false);
                setError(e instanceof Error ? e.message : '导入失败，请重试。');
            }
        } finally {
            if (!signal.aborted) setProgress('');
        }
    }
    return <><Dialog title={beforeId ? '插入题目' : existing.length ? '追加题目' : '批量上传'}
        size="wide" className="free-import" onClose={onClose} closeDisabled={busy && sent}
        notice={invalid ? <ErrorText error={'原题号应为 1 至 ' + existing.length + '，追加请留空。'}/> : error ? <ErrorText error={error}/> : null}
        footer={<>
        {progress && <p role="status">{progress}</p>}
        <div className="dialog-footer">
            <button disabled={busy && sent} onClick={onClose}>取消</button>
            <button className="primary" disabled={busy || invalid || !rows.length} onClick={() => void confirm()}>
                {busy ? '处理中…' : sent ? '重试确认' : '确认并答题（' + rows.length + '）'}
            </button>
        </div>
        </>}>
        {!!rows.length && <>
            <div className="free-actions">
                <button disabled={locked} aria-pressed={order === 'filename'} onClick={() => { setOrder('filename'); setRows(orderPhotos(rows, 'filename')); }}>按文件名</button>
                <button disabled={locked} aria-pressed={order === 'time'} onClick={() => { setOrder('time'); setRows(orderPhotos(rows, 'time')); }}>按修改时间</button>
                {!!existing.length && <label>整组位置
                    <select disabled={locked} value={rows.every(row => row.before === rows[0]?.before) ? rows[0]?.before ?? '' : 'mixed'}
                        onChange={e => setRows(rows.map(row => ({ ...row, before: e.target.value })))}>
                        <option value="mixed" disabled>逐张设置</option>
                        <option value="">追加到末尾</option>
                        {existing.map(slot => <option key={slot.id} value={slot.position}>原第{slot.position}题前</option>)}
                    </select>
                </label>}
            </div>
            <p className="muted">{existing.length ? '插入位置按原题号填写，留空表示追加到末尾。' : '每张图新建一题，可调整顺序后再答题。'}</p>
            <ol className="free-import-list">{rows.map((row, i) => <li key={row.id}>
                <button className="free-thumbnail" aria-label={'查看 ' + row.fileName} onClick={() => setPreview(row.image.url)}>
                    <img src={row.image.url} loading="lazy" alt=""/>
                </button>
                <div><strong key={numbers.get(row.id)}>{invalid ? '待确认' : '第' + numbers.get(row.id) + '题'}</strong><span className="muted" title={row.fileName}>{row.fileName}</span></div>
                {!!existing.length && <label>原题前<input inputMode="numeric" placeholder="末尾"
                    aria-label={row.fileName + ' 插入原题前'} disabled={locked} value={row.before}
                    onChange={e => setRows(rows.map(item => item.id === row.id ? { ...item, before: e.target.value } : item))}/></label>}
                <div className="free-row-tools">
                    <button disabled={locked || !i} aria-label={'上移 ' + row.fileName} onClick={() => { setOrder('manual'); setRows(movePhoto(rows, i, -1)); }}><Icon name="chevron-down"/></button>
                    <button disabled={locked || i === rows.length - 1} aria-label={'下移 ' + row.fileName} onClick={() => { setOrder('manual'); setRows(movePhoto(rows, i, 1)); }}><Icon name="chevron-down"/></button>
                    <button className="quiet" disabled={locked} aria-label={'移除 ' + row.fileName} onClick={() => setRows(rows.filter(item => item.id !== row.id))}>移除</button>
                </div>
            </li>)}</ol>
        </>}
    </Dialog>{preview && <ImageViewer src={preview} local onClose={() => setPreview('')}/>}</>;
}
