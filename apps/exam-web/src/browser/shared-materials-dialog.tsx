// Decision: .agents/notes/implemented/architecture/2026-12-08-dialog-and-image-upload-consistency.md
import './shared-materials.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { EXAM_MATERIAL_COUNT, EXAM_SHARED_MATERIAL_MAX_SLOTS, ExamSharedMaterialsResultSchema, type ExamAttempt } from '@solveflow/contracts/managed-exam';
import { MAX_SOURCE_IMAGE_BYTES } from '@solveflow/image-input/formats';
import { IMAGE_INPUT_ACCEPT } from '@solveflow/image-input';
import { Icon } from '@solveflow/web-ui/icons';
import { api, idResponse, post, RequestError } from './api.js';
import { Dialog, ErrorText } from './components.js';
import { prepareExamDraftImages, type PreparedDraftImage } from './image-draft.js';
import { ImageViewer } from './image-viewer.js';
import { newRequestId } from './request-id.js';

type MaterialTarget =
    | { attempt: ExamAttempt; onApplied: (message: string) => void; practice?: never }
    | { practice: { slots: {id:string; position:number}[]; apply: (targets: Map<string, File[]>) => void }; attempt?: never; onApplied?: never };

function slotLabel(slot: {photographed:boolean; pending:number}) {
    if (slot.photographed) return '已拍';
    return slot.pending ? '预挂'+slot.pending : '未拍';
}

export function SharedMaterialsDialog({ attempt, practice, initialModuleId, initialSlotId, onClose, onApplied }: {
    initialModuleId?: string | undefined;
    initialSlotId?: string | undefined;
    onClose: () => void;
} & MaterialTarget) {
    const freeBatch = !attempt || attempt.freeBatch === true;
    const slots = useMemo(() => {
        if (attempt) return attempt.slots.map(s => ({
            id:s.id, position:s.position, moduleId:s.moduleId, photographed:s.revision>0, pending:s.pendingMaterials.length,
        }));
        return practice.slots.map(s => ({...s,moduleId:'',photographed:true,pending:0}));
    }, [attempt,practice]);
    useEffect(() => {
        if (freeBatch && attempt?.timing.endedAt) onClose();
    }, [freeBatch, attempt?.timing.endedAt, onClose]);
    const [photos, setPhotos] = useState<PreparedDraftImage[]>([]);
    const [groupMode, setGroupMode] = useState(true);
    const [activePhotoId, setActivePhotoId] = useState<string | null>(null);
    const [groupSlotIds, setGroupSlotIds] = useState<string[]>(() => initialSlotId ? [initialSlotId] : []);
    const [slotIdsByPhoto, setSlotIdsByPhoto] = useState<Record<string, string[]>>({});
    const [moduleId, setModuleId] = useState<string>(() => initialModuleId ?? attempt?.modules[0]?.id ?? '');
    const [rangeFrom, setRangeFrom] = useState<number>(1);
    const [rangeTo, setRangeTo] = useState<number>(1);
    const [phase, setPhase] = useState<'idle' | 'importing' | 'saving'>('idle');
    const [progress, setProgress] = useState<{ current: number; total: number } | null>(null);
    const [previewUrl, setPreviewUrl] = useState<string | null>(null);
    const [submitted, setSubmitted] = useState(false);
    const busy = phase !== 'idle';
    const locked = busy || submitted;
    const [error, setError] = useState('');
    const fileInput = useRef<HTMLInputElement>(null);
    const submitRequestId = useRef<string>(newRequestId());
    const abortRef = useRef<AbortController | null>(null);
    const photosRef = useRef<PreparedDraftImage[]>([]);
    photosRef.current = photos;
    useEffect(() => {
        const controller = new AbortController();
        abortRef.current = controller;
        return () => {
            controller.abort();
            abortRef.current = null;
            for (const p of photosRef.current) URL.revokeObjectURL(p.url);
        };
    }, []);

    const moduleSlots = useMemo(
        () => slots.filter(s => s.moduleId === moduleId).sort((a, b) => a.position - b.position),
        [slots, moduleId],
    );
    useEffect(() => {
        if (!moduleSlots.length) return;
        const first = moduleSlots[0]!.position;
        const last = moduleSlots[moduleSlots.length - 1]!.position;
        setRangeFrom(first);
        setRangeTo(Math.min(last, first + 4));
    }, [moduleId, moduleSlots.length]);

    const currentPhoto = photos.find(p => p.id === activePhotoId) ?? photos[0] ?? null;
    const currentSelected = useMemo(() => {
        if (groupMode) return new Set(groupSlotIds);
        return new Set(currentPhoto ? (slotIdsByPhoto[currentPhoto.id] ?? []) : []);
    }, [groupMode, groupSlotIds, currentPhoto, slotIdsByPhoto]);

    function updateSelected(nextIds: string[]) {
        submitRequestId.current = newRequestId();
        if (groupMode) {
            setGroupSlotIds(nextIds);
        } else if (currentPhoto) {
            setSlotIdsByPhoto(prev => ({ ...prev, [currentPhoto.id]: nextIds }));
        }
    }

    function toggleSlot(slotId: string) {
        if (locked) return;
        const next = new Set(currentSelected);
        if (next.has(slotId)) next.delete(slotId); else next.add(slotId);
        updateSelected(slots.filter(s => next.has(s.id)).map(s => s.id));
    }

    function applyRange(select: boolean) {
        if (locked || !moduleSlots.length) return;
        const lo = Math.min(rangeFrom, rangeTo);
        const hi = Math.max(rangeFrom, rangeTo);
        const next = new Set(currentSelected);
        for (const s of moduleSlots) {
            if (s.position >= lo && s.position <= hi) {
                if (select) next.add(s.id); else next.delete(s.id);
            }
        }
        updateSelected(slots.filter(s => next.has(s.id)).map(s => s.id));
    }

    function clearModule() {
        if (locked) return;
        const inModule = new Set(moduleSlots.map(s => s.id));
        updateSelected([...currentSelected].filter(id => !inModule.has(id)));
    }

    function copyPreviousPhoto() {
        if (locked || groupMode || !currentPhoto) return;
        const idx = photos.findIndex(p => p.id === currentPhoto.id);
        const prev = idx > 0 ? photos[idx - 1] : null;
        if (!prev) return;
        const prevIds = slotIdsByPhoto[prev.id] ?? [];
        updateSelected([...prevIds]);
    }

    function switchMode(nextGroup: boolean) {
        if (locked || nextGroup === groupMode) return;
        submitRequestId.current = newRequestId();
        if (nextGroup) {
            if (photos.length > 0) {
                const union = new Set<string>();
                for (const p of photos) for (const id of slotIdsByPhoto[p.id] ?? []) union.add(id);
                setGroupSlotIds(slots.filter(s => union.has(s.id)).map(s => s.id));
            }
        } else {
            const nextMap: Record<string, string[]> = {};
            for (const p of photos) nextMap[p.id] = [...(slotIdsByPhoto[p.id]?.length ? slotIdsByPhoto[p.id]! : groupSlotIds)];
            setSlotIdsByPhoto(nextMap);
        }
        setGroupMode(nextGroup);
    }

    function openPicker(camera: boolean) {
        if (locked || !fileInput.current) return;
        fileInput.current.value = '';
        fileInput.current.multiple = !camera;
        if (camera) fileInput.current.setAttribute('capture', 'environment');
        else fileInput.current.removeAttribute('capture');
        fileInput.current.click();
    }

    async function handleFiles(files: File[]) {
        if (!files.length || locked) return;
        if (photos.length + files.length > EXAM_MATERIAL_COUNT) {
            setError(`单次最多添加 ${EXAM_MATERIAL_COUNT} 张共享材料。`);
            return;
        }
        if (files.some(f => f.size > MAX_SOURCE_IMAGE_BYTES)) {
            setError('单张原图不能超过 32MiB。');
            return;
        }
        setPhase('importing'); setProgress({ current: 1, total: files.length }); setError('');
        const signal = abortRef.current?.signal;
        try {
            const prepared = await prepareExamDraftImages(files, {
                ...(signal ? { signal } : {}),
                onProgress: (current, total) => setProgress({ current, total }),
            });
            if (signal?.aborted) {
                for (const p of prepared) URL.revokeObjectURL(p.url);
                return;
            }
            submitRequestId.current = newRequestId();
            setPhotos(prev => [...prev, ...prepared]);
            if (!activePhotoId && prepared[0]) setActivePhotoId(prepared[0].id);
            if (!groupMode) {
                setSlotIdsByPhoto(prev => {
                    const next = { ...prev };
                    for (const p of prepared) next[p.id] = [];
                    return next;
                });
            }
        } catch (e) {
            if (!signal?.aborted) setError(e instanceof Error ? e.message : '图片处理失败。');
        } finally {
            if (!signal?.aborted) { setPhase('idle'); setProgress(null); }
        }
    }

    function removePhoto(photo: PreparedDraftImage) {
        if (locked) return;
        if (previewUrl === photo.url) setPreviewUrl(null);
        URL.revokeObjectURL(photo.url);
        submitRequestId.current = newRequestId();
        setPhotos(prev => prev.filter(p => p.id !== photo.id));
        setSlotIdsByPhoto(prev => { const next = { ...prev }; delete next[photo.id]; return next; });
        if (activePhotoId === photo.id) setActivePhotoId(null);
    }

    const stats = useMemo(() => {
        const allTargetIds = new Set<string>();
        if (groupMode) {
            for (const id of groupSlotIds) allTargetIds.add(id);
        } else {
            for (const p of photos) for (const id of slotIdsByPhoto[p.id] ?? []) allTargetIds.add(id);
        }
        let photographed = 0, unphotographed = 0;
        for (const s of slots) {
            if (!allTargetIds.has(s.id)) continue;
            if (s.photographed) photographed++; else unphotographed++;
        }
        const unboundPhotos = groupMode ? (groupSlotIds.length ? 0 : photos.length) : photos.filter(p => !(slotIdsByPhoto[p.id]?.length)).length;
        const overLimit = groupMode ? groupSlotIds.length > EXAM_SHARED_MATERIAL_MAX_SLOTS : photos.some(p => (slotIdsByPhoto[p.id]?.length ?? 0) > EXAM_SHARED_MATERIAL_MAX_SLOTS);
        return { totalTargets: allTargetIds.size, photographed, unphotographed, unboundPhotos, overLimit };
    }, [slots, groupMode, groupSlotIds, photos, slotIdsByPhoto]);

    const canSubmit = !busy && photos.length > 0 && stats.totalTargets > 0 && stats.unboundPhotos === 0 && !stats.overLimit;

    async function submit() {
        if (!canSubmit) return;
        const groups = groupMode
            ? [{photos, slotIds:groupSlotIds}]
            : photos.map(photo=>({photos:[photo],slotIds:slotIdsByPhoto[photo.id] ?? []}));
        if (practice) {
            const targets = new Map<string, File[]>();
            for (const group of groups) for (const id of group.slotIds) {
                targets.set(id, [...targets.get(id) ?? [], ...group.photos.map(photo => photo.file)]);
            }
            try { practice.apply(targets); }
            catch (error) { setError(error instanceof Error ? error.message : '请检查补图后重试。'); }
            return;
        }
        const pendingUploads = photos.filter(p => !p.assetId).length;
        setPhase('saving'); setProgress(pendingUploads > 0 ? { current: 1, total: pendingUploads } : null); setError('');
        const signal = abortRef.current?.signal;
        let submitting = false;
        try {
            const uploadedIds = new Map<string, string>();
            let uploadedCount = 0;
            for (const photo of photos) {
                if (signal?.aborted) return;
                let assetId = photo.assetId;
                if (!assetId) {
                    uploadedCount++;
                    setProgress({ current: uploadedCount, total: pendingUploads });
                    try {
                        const result = await api('/attempts/' + attempt.id + '/materials/images', idResponse, {
                            method: 'POST',
                            headers: { 'content-type': photo.file.type || 'image/jpeg', 'x-request-id': photo.uploadRequestId },
                            body: photo.file,
                            ...(signal ? { signal } : {}),
                        });
                        if (signal?.aborted) return;
                        assetId = result.id;
                        setPhotos(prev => prev.map(p => p.id === photo.id ? { ...p, assetId } : p));
                    } catch (e) {
                        if (!signal?.aborted && e instanceof RequestError) {
                            const nextUploadId = newRequestId();
                            setPhotos(prev => prev.map(p => p.id === photo.id ? { ...p, uploadRequestId: nextUploadId } : p));
                        }
                        throw e;
                    }
                }
                uploadedIds.set(photo.id, assetId);
            }
            if (signal?.aborted) return;
            setProgress(null);
            // Freeze draft bindings once the shared-materials write is dispatched so uncertain retries replay the same requestId.
            submitting = true;
            setSubmitted(true);
            const items = groups.map(group => ({
                assetIds: group.photos.map(p => uploadedIds.get(p.id)!), slotIds: group.slotIds,
            }));
            const result = await api('/attempts/' + attempt.id + '/shared-materials', ExamSharedMaterialsResultSchema, {
                ...post({
                    requestId: submitRequestId.current,
                    items,
                }),
                ...(signal ? { signal } : {}),
            });
            if (signal?.aborted) return;
            const parts: string[] = [];
            if (result.queuedSlotIds.length) parts.push(`${result.queuedSlotIds.length} 题已补图重答`);
            if (result.preattachedSlotIds.length) parts.push(`${result.preattachedSlotIds.length} 题已预挂待首拍合并`);
            onApplied(parts.length ? `共享材料已保存：${parts.join('，')}。` : '共享材料已保存。');
        } catch (e) {
            if (!signal?.aborted) {
                const rejected = submitting && e instanceof RequestError && e.status >= 400 && e.status < 500 && e.status !== 408;
                if (submitting && !rejected) {
                    setError('保存结果暂未确认，已保留本次勾选。请点击“同步并重试”。');
                } else {
                    if (rejected) setSubmitted(false);
                    setError(e instanceof Error ? e.message : '保存共享材料失败，请重试。');
                }
            }
        } finally {
            if (!signal?.aborted) { setPhase('idle'); setProgress(null); }
        }
    }

    const activeIndex = currentPhoto ? photos.findIndex(p => p.id === currentPhoto.id) : -1;
    const progressLabel = phase === 'importing'
        ? (progress && progress.total > 1 ? `处理第 ${progress.current}/${progress.total} 张…` : '处理图片中…')
        : phase === 'saving'
            ? (progress ? `上传第 ${progress.current}/${progress.total} 张…` : '正在保存…')
            : null;
    const footerContent = <>
        <p className="shared-summary" role="status">
            {progressLabel ?? (photos.length === 0 ? '请先添加 1–7 张共享材料图，再勾选对应题号。' : stats.overLimit ? `单组最多绑定 ${EXAM_SHARED_MATERIAL_MAX_SLOTS} 题，请减少勾选后再保存。` : stats.unboundPhotos > 0 ? `还有 ${stats.unboundPhotos} 张共享材料未绑定题号。` : `已选 ${photos.length} 张图 · 绑定 ${stats.totalTargets} 题（${stats.photographed} 题已拍将重答，${stats.unphotographed} 题未拍将预挂待首拍合并）`)}
        </p>
        <div className="dialog-footer">
            <button type="button" disabled={busy} onClick={onClose}>{submitted ? '返回题目' : '取消'}</button>
            <button type="button" className="primary" disabled={!canSubmit} onClick={() => void submit()}>{progressLabel ?? (submitted ? '同步并重试' : freeBatch ? '补图并重答' : '保存共享材料')}</button>
        </div>
    </>;

    return <><Dialog title={freeBatch ? '批量补图' : '共享材料（一图/多图补多题）'} className="shared-materials-dialog" size="wide" closeDisabled={busy} notice={error ? <ErrorText error={error}/> : null} footer={footerContent} onClose={onClose}>
        <input ref={fileInput} type="file" accept={IMAGE_INPUT_ACCEPT} hidden onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ''; void handleFiles(files); }}/>
        <div className="shared-mode-bar">
            <div className="shared-upload-actions">
                <button type="button" className="primary" disabled={locked || photos.length >= EXAM_MATERIAL_COUNT} onClick={() => openPicker(true)}><Icon name="camera"/>拍照添加</button>
                <button type="button" className="secondary" disabled={locked || photos.length >= EXAM_MATERIAL_COUNT} onClick={() => openPicker(false)}>相册选择（可多选）</button>
            </div>
            {photos.length > 1 && <div className="shared-upload-actions" role="group" aria-label="绑定方式">
                <button type="button" className={groupMode ? 'secondary' : 'quiet'} aria-pressed={groupMode} disabled={locked} onClick={() => switchMode(true)}>整组同绑（{photos.length}张）</button>
                <button type="button" className={!groupMode ? 'secondary' : 'quiet'} aria-pressed={!groupMode} disabled={locked} onClick={() => switchMode(false)}>逐图独立绑定</button>
            </div>}
        </div>
        {photos.length > 0 && <div className="shared-thumbs">
            {photos.map((photo, index) => {
                const count = groupMode ? groupSlotIds.length : (slotIdsByPhoto[photo.id]?.length ?? 0);
                const selected = !groupMode && currentPhoto?.id === photo.id;
                return <div key={photo.id} className={'shared-thumb' + (selected ? ' active' : '') + (!count ? ' unbound' : '')}>
                    <button
                        type="button"
                        className="shared-thumb-select"
                        disabled={busy}
                        aria-label={groupMode ? `预览第${index + 1}张共享材料` : undefined}
                        aria-pressed={!groupMode ? selected : undefined}
                        onClick={() => { if (groupMode) setPreviewUrl(photo.url); else setActivePhotoId(photo.id); }}
                    >
                        <img src={photo.url} alt={'共享材料' + (index + 1)}/>
                        <span className="shared-thumb-meta">{groupMode ? `图 ${index + 1} · 预览` : count ? `图 ${index + 1} · ${count}题` : `图 ${index + 1} · 待选题`}</span>
                    </button>
                    <button type="button" className="corner-delete" disabled={locked} aria-label={`移除第${index + 1}张共享材料`} onClick={() => removePhoto(photo)}>×</button>
                </div>;
            })}
        </div>}
        {!groupMode && currentPhoto && <div className="shared-mode-bar shared-active-bar">
            <span className="muted">当前正在为第 {activeIndex + 1} 张材料选题</span>
            <div className="shared-upload-actions">
                <button type="button" className="quiet" disabled={busy} onClick={() => setPreviewUrl(currentPhoto.url)}>预览大图</button>
                {activeIndex > 0 && <button type="button" className="quiet" disabled={locked} onClick={copyPreviousPhoto}>沿用上一张题号</button>}
            </div>
        </div>}
        {attempt && !freeBatch && <nav className="module-steps" aria-label="选择模块">{attempt.modules.map(m => <button key={m.id} type="button" className={m.id === moduleId ? 'selected' : ''} aria-pressed={m.id === moduleId} disabled={busy} onClick={() => setModuleId(m.id)}><span className="module-title">{m.title}</span></button>)}</nav>}
        {moduleSlots.length > 0 && <>
            <div className="shared-range-bar">
                <div className="shared-range-inputs">
                    <span>区间快选：第</span>
                    <select aria-label="起始题号" value={rangeFrom} disabled={locked} onChange={e => setRangeFrom(Number(e.target.value))}>{moduleSlots.map(s => <option key={s.id} value={s.position}>{s.position}</option>)}</select>
                    <span>至第</span>
                    <select aria-label="结束题号" value={rangeTo} disabled={locked} onChange={e => setRangeTo(Number(e.target.value))}>{moduleSlots.map(s => <option key={s.id} value={s.position}>{s.position}</option>)}</select>
                    <span>题</span>
                </div>
                <div className="shared-range-actions">
                    <button type="button" className="secondary" disabled={locked} onClick={() => applyRange(true)}>选中区间</button>
                    <button type="button" className="quiet" disabled={locked} onClick={() => applyRange(false)}>取消区间</button>
                    <button type="button" className="quiet" disabled={locked} onClick={clearModule}>{freeBatch ? '清空选择' : '清空本模块'}</button>
                </div>
            </div>
            <div className="shared-slot-grid" role="group" aria-label="目标题号">
                {moduleSlots.map(s => {
                    const checked = currentSelected.has(s.id);
                    const sub = slotLabel(s);
                    return <button key={s.id} type="button" aria-pressed={checked} className={'shared-slot-btn' + (checked ? ' selected' : '')} disabled={locked} onClick={() => toggleSlot(s.id)}>
                        <span>{s.position}</span>
                        <small>{sub}</small>
                    </button>;
                })}
            </div>
        </>}
    </Dialog>{previewUrl && <ImageViewer key={previewUrl} src={previewUrl} local onClose={() => setPreviewUrl(null)}/>}</>;
}
