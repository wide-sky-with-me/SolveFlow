import { AnswerStatus } from './answer-status.js';
// Decision: .agents/notes/implemented/architecture/2026-11-07-early-answer-publish.md
// Decision: .agents/notes/implemented/architecture/2026-11-05-exam-client-recovery.md
// Decision: .agents/notes/implemented/architecture/2026-11-05-student-manual-navigation.md
// Decision: .agents/notes/implemented/architecture/2026-11-06-student-rerun.md
import { newRequestId } from './request-id.js';
import { ExamEndNotice } from './exam-clock.js';
import { FreeBatchTools } from './free-batch.js';
import { StudentExamStatus } from './student-header.js';
import { StudentAnswer } from './student-answer.js';
import { slotClass, slotState } from './slot-state.js';
import { SectionAnswers } from './section-answers.js';
import './student-flow.css';
import { mediaPath } from './image-cache.js';
import { EnsureImageSession, useImageCache } from './image-session.js';
import { ImageViewer } from './image-viewer.js';
import { QuestionContent, QuestionImages } from './question-content.js';
// Decision: .agents/notes/implemented/architecture/2026-11-03-browser-intent-lifecycle.md
import { MAX_SOURCE_IMAGE_BYTES } from '@solveflow/image-input/formats';
import { IMAGE_INPUT_ACCEPT } from '@solveflow/image-input';
// Decision: .agents/notes/implemented/architecture/2026-11-03-exam-resolution-notifications.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-exam-answer-presentation.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-exam-review-hardening.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-exam-navigation-and-tracking.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-durable-exam-reviews.md
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { EXAM_MATERIAL_COUNT, ExamDetailSchema, ExamSubmissionReceiptSchema, ExamNavigationResultSchema, type ExamAnswerRevision, type ExamNavigationAction, type ExamResolution, type ExamSlot } from '@solveflow/contracts/managed-exam';
import { Icon } from '@solveflow/web-ui/icons';
import { RichText } from './rich-text.js';
import { api, idResponse, post, RequestError } from './api.js';
import { activeStatuses, AnswerRevisions, Dialog, ErrorText, Feedback, ResolvedAnswers, statusLabels, VerificationAlerts } from './components.js';
import { prepareExamDraftImages, type PreparedDraftImage } from './image-draft.js';
import { useAttempt } from './use-attempt.js';
import { ResolutionReminder } from './resolution-reminder.js';
import { SharedMaterialsDialog } from './shared-materials-dialog.js';
type Draft = {
    slot: ExamSlot;
    kind: 'initial' | 'retake' | 'supplement';
    requestId: string;
    submitted: boolean;
    files: PreparedDraftImage[];
};
function detailVersion(slot: ExamSlot | undefined) {
    return slot ? JSON.stringify([slot.id, slot.revision, slot.runId, slot.reviewId, slot.status, slot.draft?.createdAt, slot.presentation?.verified, slot.presentation?.simulated]) : null;
}

function PhotoActions({ compact, disabled, children, retry }: {
    compact: boolean; disabled: boolean; children: ReactNode; retry: ReactNode;
}) {
    const [expanded, setExpanded] = useState(false);
    return <>
        {compact && <div className="photo-toolbar">
            <button type="button" className="secondary" aria-expanded={expanded} disabled={disabled}
                onClick={() => setExpanded(value => !value)}>
                <Icon name="camera"/>修改题图<Icon name="chevron-down"/>
            </button>
            {retry}
        </div>}
        {(!compact || expanded) && <div className="photo-actions">{children}</div>}
    </>;
}

export function StudentAttempt(props: {
    id: string;
    onExit: () => void;
    focus?: {slotId:string;version:number};
}) {
    return <EnsureImageSession><StudentAttemptBody {...props}/></EnsureImageSession>;
}

function StudentAttemptBody({ id, onExit, focus }: {
    id: string;
    onExit: () => void;
    focus?: {slotId:string;version:number};
}) {
    const imageCache = useImageCache();
    const { attempt, error: syncError, online, refresh } = useAttempt(id);
    const focusedMessage = useRef(0);
    const [messageRetry,setMessageRetry]=useState<{slotId:string;version:number}|null>(null);
    const [selected, setSelected] = useState<string | null>(null), [viewModule, setViewModule] = useState<string | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [draft, setDraft] = useState<Draft | null>(null), [detail, setDetail] = useState<z.infer<typeof ExamDetailSchema> | null>(null), [preview, setPreview] = useState<string | null>(null), [navOpen, setNavOpen] = useState(false), [navModule, setNavModule] = useState<string | null>(null), [navBusy, setNavBusy] = useState(false);
    const [draftError, setDraftError] = useState('');
    const [uploadProgress, setUploadProgress] = useState<{ current: number; total: number } | null>(null);
    const [batchDraft, setBatchDraft] = useState(false);
    const [sharedOpen, setSharedOpen] = useState(false), [sharedNotice, setSharedNotice] = useState('');
    const appendMode = useRef(false);
    const savingRequest = useRef<AbortController | null>(null);
    const savedRevisions = useRef(new Map<string, number>());
    const rerunRequest = useRef<AbortController | null>(null), rerunKey = useRef<{key:string;id:string}|null>(null);
    const navigationVersion = useRef(-1), navigationRetry = useRef<{ key: string; id: string } | null>(null);
    const openingResolution = useRef(false);
    const imageImport = useRef<AbortController | null>(null);
    const detailRequest = useRef<AbortController | null>(null);
    const detailLoadedAtSeq = useRef(-1), lastDetailRetry = useRef(0), attemptSeqRef = useRef(0);
    attemptSeqRef.current = attempt?.lastSeq ?? 0;
    const [detailSyncError, setDetailSyncError] = useState(''), [detailRetry, setDetailRetry] = useState(0);
    const [importing, setImporting] = useState(false), [pickingImage, setPickingImage] = useState(false);
    const taskError = useRef<{ slotId: string; runId: string; message: string } | null>(null);
    const input = useRef<HTMLInputElement>(null), target = useRef<{
        slot: ExamSlot;
        kind: Draft['kind'];
    } | null>(null), draftRef = useRef<Draft | null>(null), pending = useRef<{
        runId: string;
        slotId: string;
        revision: number;
    } | null>(null);
    draftRef.current = draft;
    useEffect(() => () => {
        imageImport.current?.abort();
        savingRequest.current?.abort();
        rerunRequest.current?.abort();
        detailRequest.current?.abort();
        for (const file of draftRef.current?.files ?? [])
            URL.revokeObjectURL(file.url);
    }, []);
    useEffect(() => {
        const field = input.current;
        const cancelled = () => setPickingImage(false);
        field?.addEventListener('cancel', cancelled);
        return () => field?.removeEventListener('cancel', cancelled);
    }, [attempt?.id]);
    useEffect(() => {
        if (!attempt)
            return;
        for (const [slotId, revision] of savedRevisions.current) {
            if (attempt.slots.some(s => s.id === slotId && s.revision >= revision)) savedRevisions.current.delete(slotId);
        }
        const reported = taskError.current;
        if (reported) {
            const current = attempt.slots.find(s => s.id === reported.slotId);
            if (selected !== reported.slotId || current?.runId !== reported.runId || current.status === 'completed' && current.presentation) {
                setError(value => value === reported.message ? '' : value);
                taskError.current = null;
            }
        }
        if (attempt.freeBatch && !attempt.slots.length) {
            setSelected(null);
            pending.current=null;
            return;
        }
        if (!selected || (attempt.freeBatch && !attempt.slots.some(s=>s.id===selected))) {
            const current = attempt.slots.find(s => s.id === attempt.viewedSlotId) ?? attempt.slots.find(s => s.id === attempt.nextSlotId) ?? attempt.slots.find(s => s.moduleId === (attempt.modules.find(m => m.state === 'available')?.id)) ?? attempt.slots.at(-1);
            if (current) {
                setSelected(current.id);
                setViewModule(current.moduleId);
            }
        }
        if (attempt.navigationVersion > navigationVersion.current) {
            const changed = navigationVersion.current >= 0;
            navigationVersion.current = attempt.navigationVersion;
            if (changed && attempt.viewedSlotId) { const next = attempt.slots.find(s => s.id === attempt.viewedSlotId); if (next) { setSelected(next.id); setViewModule(next.moduleId); } }
        }
        // Recover the waiter from the authoritative run after a refresh/reconnect.
        // Completion updates the answer in place; only explicit navigation changes the viewed question.
        if (!pending.current && selected) {
            const running = attempt.slots.find(s => s.id === selected);
            if (running?.runId && activeStatuses.has(running.status))
                pending.current = { runId: running.runId, slotId: running.id, revision: running.revision };
        }
        const wait = pending.current;
        if (wait) {
            const slot = attempt.slots.find(s => s.id === wait.slotId);
            if (!slot && attempt.freeBatch) pending.current = null;
            if (slot && slot.revision >= wait.revision && slot.runId !== wait.runId) pending.current = null;
            if (slot && slot.runId === wait.runId && !activeStatuses.has(slot.status)) {
                if (busy || navBusy) return;
                pending.current = null;
                // Clarification already has an actionable persistent incident.
                if (slot.status !== 'completed' && selected === slot.id && slot.status !== 'needs_clarification') {
                    const message = statusLabels[slot.status] ?? '答题未完成，请重拍或补图。';
                    taskError.current = { slotId: slot.id, runId: wait.runId, message };
                    setError(message);
                }
            }
        }
    }, [attempt, selected, busy, navBusy, navOpen, draft, preview, detail]);
    useEffect(() => {
        if (!attempt || !selected || attempt.navigationVersion < navigationVersion.current || attempt.viewedSlotId === selected || busy || navBusy || navOpen || draft || preview || detail || attempt.timing.endedAt || attempt.timing.remainingSeconds === 0 || ['closed', 'cancelled'].includes(attempt.state)) return;
        const timer = setTimeout(() => { void navigate({ action: 'select_slot', slotId: selected }); }, 200);
        return () => clearTimeout(timer);
    }, [selected, attempt?.viewedSlotId, attempt?.navigationVersion, attempt?.timing.endedAt, attempt?.timing.remainingSeconds, attempt?.state, busy, navBusy, navOpen, draft, preview, detail]);
    useEffect(()=>{
        if(!focus||focusedMessage.current===focus.version||!attempt||busy||navBusy||navOpen||draft||preview||detail)return;
        if(!attempt.slots.some(slot=>slot.id===focus.slotId))return;
        focusedMessage.current=focus.version;
        setMessageRetry(null);
        void locateMessage(focus);
    },[focus?.version,attempt?.id,busy,navBusy,navOpen,draft,preview,detail]);
    const openDetailId = detail?.slot.id;
    const observed = openDetailId ? attempt?.slots.find(s => s.id === openDetailId) : undefined;
    const observedVersion = detailVersion(observed), loadedVersion = detailVersion(detail?.slot);
    const olderSnapshot = !!observed && !!detail && observed.revision < detail.slot.revision;
    useEffect(() => {
        const retried = detailRetry !== lastDetailRetry.current;
        lastDetailRetry.current = detailRetry;
        setDetailSyncError('');
        if (!openDetailId || !observedVersion || observedVersion === loadedVersion || olderSnapshot) return;
        if (!retried && detailLoadedAtSeq.current >= 0 && (attempt?.lastSeq ?? 0) <= detailLoadedAtSeq.current) return;
        const controller = new AbortController();
        void api('/slots/' + openDetailId, ExamDetailSchema, { signal: controller.signal }).then(value => {
            if (controller.signal.aborted) return;
            detailLoadedAtSeq.current = attemptSeqRef.current;
            setDetail(current => current?.slot.id === openDetailId && value.slot.revision >= current.slot.revision ? value : current);
        }).catch(e => { if (!controller.signal.aborted) setDetailSyncError(e instanceof Error ? e.message : '请重新读取本题详情。'); });
        return () => controller.abort();
    }, [openDetailId, observedVersion, loadedVersion, olderSnapshot, detailRetry, attempt?.lastSeq]);
    const currentModuleObj = attempt?.modules.find(m => m.id === viewModule);
    const currentSectionSlots = attempt ? attempt.slots.filter(item => item.moduleId === currentModuleObj?.id).sort((a, b) => a.position - b.position) : [];
    const currentSectionIndex = currentSectionSlots.findIndex(item => item.id === selected);
    const neighborNextId = currentSectionIndex >= 0 ? currentSectionSlots[currentSectionIndex + 1]?.id : undefined;
    const neighborPrevId = currentSectionIndex > 0 ? currentSectionSlots[currentSectionIndex - 1]?.id : undefined;
    useEffect(() => {
        if (!attempt || busy || navBusy || importing || draft) return;
        const neighbors = [neighborNextId, neighborPrevId].map(slotId => slotId ? attempt.slots.find(item => item.id === slotId) : undefined).filter((item): item is ExamSlot => !!item && item.images.length > 0);
        if (!neighbors.length) return;
        const timer = setTimeout(() => {
            for (const neighbor of neighbors) {
                const primary = neighbor.images.find(img => img.role === 'primary') ?? neighbor.images[0];
                if (!primary) continue;
                imageCache.prefetch(mediaPath(primary.id, 'thumbnail'));
                imageCache.prefetch(mediaPath(primary.id, 'model'));
            }
        }, 120);
        return () => clearTimeout(timer);
    }, [attempt?.id, selected, neighborNextId, neighborPrevId, busy, navBusy, importing, draft, imageCache]);
    if (!attempt)
        return <section className="card"><ErrorText error={syncError}/><p>正在同步考试…</p><button onClick={onExit}>返回</button></section>;
    const slot = attempt.slots.find(s => s.id === selected), module = attempt.modules.find(m => m.id === viewModule);
    const closed = !!attempt.timing.endedAt || attempt.timing.remainingSeconds === 0 || ['closed', 'cancelled'].includes(attempt.state);
    const active = slot && activeStatuses.has(slot.status);
    const awaitingSaved = !!slot && (savedRevisions.current.get(slot.id) ?? 0) > slot.revision;
    const skipped = attempt.slots.filter(s => slotState(s).tone === 'skipped');
    const sectionSlots = attempt.slots.filter(item => item.moduleId === module?.id).sort((a, b) => a.position - b.position);
    const sectionIndex = sectionSlots.findIndex(item => item.id === slot?.id);
    const previousSlot = sectionIndex > 0 ? sectionSlots[sectionIndex - 1] : undefined;
    const nextSlot = sectionIndex >= 0 ? sectionSlots[sectionIndex + 1] : undefined;
    const nextModule = attempt.modules.filter(item => item.position > (module?.position ?? Infinity)).sort((a, b) => a.position - b.position)[0];
    const atSectionEnd = sectionIndex >= 0 && sectionIndex === sectionSlots.length - 1;

    async function navigate(action: ExamNavigationAction) {
        if (!attempt || busy || navBusy) return false;
        if (closed) { const target = 'slotId' in action ? attempt.slots.find(s => s.id === action.slotId) : attempt.slots.find(s => s.moduleId === action.moduleId); if (target) { setSelected(target.id); setViewModule(target.moduleId); setNavOpen(false); } return !!target; }
        const expectedVersion = Math.max(attempt.navigationVersion, navigationVersion.current);
        const key = JSON.stringify({ ...action, expectedVersion });
        if (navigationRetry.current?.key !== key) navigationRetry.current = { key, id: newRequestId() };
        setNavBusy(true); setError('');
        try {
            const result = await api('/attempts/' + attempt.id + '/navigation', ExamNavigationResultSchema, post({ ...action, expectedVersion, requestId: navigationRetry.current.id }));
            if (result.navigationVersion < navigationVersion.current) return false;
            navigationVersion.current = result.navigationVersion;
            const target = attempt.slots.find(s => s.id === result.slotId);
            if (target) { setSelected(target.id); setViewModule(target.moduleId); }
            setNavOpen(false); void refresh();
            return true;
        } catch (e) { setError(e instanceof Error ? e.message : '跳转失败。'); await refresh(); return false; }
        finally { setNavBusy(false); }
    }
    async function locateMessage(target:{slotId:string;version:number}) {
        const ok=await navigate({action:'select_slot',slotId:target.slotId});
        if(focusedMessage.current===target.version)setMessageRetry(ok?null:target);
    }
    async function viewAnswerRevision(notice: ExamAnswerRevision) {
        if (busy || navBusy) return;
        setBusy(true);
        try {
            if (!await navigate({ action: 'select_slot', slotId: notice.slotId })) return;
            const latest = await loadDetail(notice.slotId);
            // Only reading the published answer clears the revision notice; the
            // provisional draft is never treated as the final answer here.
            if (latest && latest.slot.revision === notice.revision && latest.slot.presentation)
                await api('/answer-revisions/' + notice.id + '/read', z.strictObject({ ok: z.boolean() }), { method: 'POST' });
            await refresh();
        } catch (e) { setError(e instanceof Error ? e.message : '读取答案失败，请重试。'); }
        finally { setBusy(false); }
    }
    async function viewResolution(notice: ExamResolution) {
        if (busy || navBusy || openingResolution.current) return;
        openingResolution.current = true;
        try {
            if (!await navigate({ action: 'select_slot', slotId: notice.slotId })) return;
            setBusy(true);
            const latest = await loadDetail(notice.slotId);
            if (!latest) return;
            // Read only after successfully opening the current answer, never on mere notification delivery.
            if (latest.slot.revision === notice.revision && latest.slot.presentation)
                await api('/resolutions/' + notice.id + '/read', z.strictObject({ ok: z.boolean() }), { method: 'POST' });
            await refresh();
        } catch (e) { setError(e instanceof Error ? e.message : '读取答案失败，请重试。'); }
        finally { setBusy(false); openingResolution.current = false; }
    }
    function choose(kind: Draft['kind'], camera = false, append = false) {
        const targetSlot = append ? draftRef.current?.slot : slot;
        if (!targetSlot || busy || navBusy || (!append && awaitingSaved))
            return;
        appendMode.current = append;
        target.current = { slot: targetSlot, kind };
        if (input.current) {
            input.current.value = '';
            input.current.multiple = !camera;
            if (camera)
                input.current.setAttribute('capture', 'environment');
            else
                input.current.removeAttribute('capture');
            setPickingImage(true);
            input.current.click();
        }
    }
    function clearDraft() {
        if (busy)
            return;
        for (const item of draft?.files ?? [])
            URL.revokeObjectURL(item.url);
        if (draft?.submitted) void refresh();
        setDraft(null); setDraftError('');
    }
    async function prepareDraft(chosen: { slot: ExamSlot; kind: Draft['kind'] }, files: File[], append = false) {
        if (imageImport.current) return;
        const maxCount = chosen.kind === 'supplement' ? EXAM_MATERIAL_COUNT : EXAM_MATERIAL_COUNT + 1;
        const existingCount = append ? (draftRef.current?.files.length ?? 0) : 0;
        if (existingCount + files.length > maxCount) {
            const msg = chosen.kind === 'supplement' ? `每次最多 ${EXAM_MATERIAL_COUNT} 张补图。` : `单题最多 ${EXAM_MATERIAL_COUNT + 1} 张题图。`;
            if (append) setDraftError(msg); else setError(msg);
            return;
        }
        const controller = new AbortController(); imageImport.current = controller;
        setBusy(true); setImporting(true); setError('');
        try {
            const prepared = await prepareExamDraftImages(files, { signal: controller.signal });
            if (controller.signal.aborted) {
                for (const item of prepared) URL.revokeObjectURL(item.url);
                return;
            }
            setDraftError('');
            if (append && draftRef.current && !draftRef.current.submitted) {
                setDraft({ ...draftRef.current, requestId: newRequestId(), files: [...draftRef.current.files, ...prepared] });
            } else {
                for (const item of draftRef.current?.files ?? []) URL.revokeObjectURL(item.url);
                setDraft({ slot: chosen.slot, kind: chosen.kind, requestId: newRequestId(), submitted: false, files: prepared });
            }
        } catch (error) {
            if (!controller.signal.aborted) {
                const msg = error instanceof Error ? error.message : '图片处理失败。';
                if (append) setDraftError(msg); else setError(msg);
            }
        } finally {
            if (imageImport.current === controller) {
                imageImport.current = null;
                if (!controller.signal.aborted) { setBusy(false); setImporting(false); }
            }
        }
    }
    async function removePending(slotId: string, assetId: string) {
        if (busy || closed) return;
        setBusy(true); setError('');
        try {
            await api('/slots/' + slotId + '/pending-materials/' + assetId + '/remove', z.strictObject({ ok: z.literal(true) }), { method: 'POST' });
            await refresh();
        } catch (e) {
            setError(e instanceof Error ? e.message : '移除预挂材料失败。');
        } finally {
            setBusy(false);
        }
    }
    function cancelImport() {
        const controller = imageImport.current; imageImport.current = null;
        controller?.abort(); setBusy(false); setImporting(false);
    }
    function acceptSaved(value: Draft, runId: string) {
        savedRevisions.current.set(value.slot.id, value.slot.revision + 1);
        pending.current = { runId, slotId: value.slot.id, revision: value.slot.revision + 1 };
        for (const item of value.files) URL.revokeObjectURL(item.url);
        setDraft(null); setDraftError(''); void refresh();
    }
    async function saveDraft() {
        if (!draft || busy || closed || savingRequest.current) return;
        const value = draft, controller = new AbortController(); savingRequest.current = controller;
        let submitted = value.submitted, submitting = false;
        setBusy(true); setDraftError('');
        const receipt = () => api('/slots/' + value.slot.id + '/submissions/' + value.requestId, ExamSubmissionReceiptSchema, { signal: controller.signal }, 8000);
        try {
            if (submitted) {
                const saved = await receipt();
                if (saved.runId) { acceptSaved(value, saved.runId); return; }
            }
            const pendingUploads = value.files.filter(f => !f.assetId).length;
            let uploadedCount = 0;
            const assets: string[] = [];
            for (const item of value.files) {
                let assetId = item.assetId;
                if (!assetId) {
                    uploadedCount++;
                    if (pendingUploads > 1) setUploadProgress({ current: uploadedCount, total: pendingUploads });
                    try {
                        const result = await api('/slots/' + value.slot.id + '/images', idResponse, { method: 'POST', headers: { 'content-type': item.file.type || 'image/jpeg', 'x-request-id': item.uploadRequestId }, body: item.file, signal: controller.signal });
                        assetId = result.id;
                        setDraft(current => current?.requestId === value.requestId ? { ...current, files: current.files.map(f => f.id === item.id ? { ...f, assetId } : f) } : current);
                    } catch (error) {
                        if (!controller.signal.aborted && error instanceof RequestError) {
                            const nextUploadId = newRequestId();
                            setDraft(current => current?.requestId === value.requestId ? { ...current, files: current.files.map(f => f.id === item.id ? { ...f, uploadRequestId: nextUploadId } : f) } : current);
                        }
                        throw error;
                    }
                }
                assets.push(assetId);
            }
            setUploadProgress(null);
            // Once sent, keep exactly these files and this key until the receipt is known.
            submitted = true; submitting = true; setDraft(current => current?.requestId === value.requestId ? { ...current, submitted: true } : current);
            const result = await api('/slots/' + value.slot.id + '/submissions', z.strictObject({ runId: z.uuid() }), { ...post({ requestId: value.requestId, expectedRevision: value.slot.revision, kind: value.kind, assetIds: assets }), signal: controller.signal });
            acceptSaved(value, result.runId);
        } catch (error) {
            if (controller.signal.aborted) return;
            // Only a rejected submission can unlock its draft; a failed receipt read says nothing about acceptance.
            const rejected = submitting && error instanceof RequestError && error.status >= 400 && error.status < 500 && error.status !== 408;
            if (submitted && !rejected) {
                if (submitting) {
                    try {
                        const saved = await receipt();
                        if (saved.runId) { acceptSaved(value, saved.runId); return; }
                    } catch { if (controller.signal.aborted) return; }
                }
                setDraftError('保存结果暂未确认，图片已保留。请同步并重试。');
            } else {
                setDraft(current => current?.requestId === value.requestId ? { ...current, submitted: false } : current);
                setDraftError(error instanceof Error ? error.message : '保存失败，图片已保留，请重试。');
            }
        } finally {
            if (savingRequest.current === controller) savingRequest.current = null;
            if (!controller.signal.aborted) { setBusy(false); setUploadProgress(null); }
        }
    }
    async function loadDetail(slotId: string) {
        detailRequest.current?.abort();
        const controller = new AbortController();
        detailRequest.current = controller;
        try {
            const latest = await api('/slots/' + slotId, ExamDetailSchema, { signal: controller.signal });
            if (controller.signal.aborted || detailRequest.current !== controller) return null;
            detailLoadedAtSeq.current = attemptSeqRef.current;
            setDetail(latest);
            return latest;
        }
        catch (error) {
            if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '读取失败。');
            return null;
        }
        finally {
            if (detailRequest.current === controller) detailRequest.current = null;
        }
    }
    async function reanswer() {
        if (!slot || closed || active || busy || navBusy || rerunRequest.current) return;
        const key = JSON.stringify([slot.id, slot.revision, slot.runId, slot.reviewId]);
        if (rerunKey.current?.key !== key) rerunKey.current = {key,id:newRequestId()};
        const controller = new AbortController(); rerunRequest.current = controller;
        setBusy(true); setError(''); taskError.current = null;
        try {
            const result = await api('/slots/' + slot.id + '/run', idResponse, { ...post({requestId:rerunKey.current.id,expectedRevision:slot.revision,expectedRunId:slot.runId,expectedReviewId:slot.reviewId}), signal:controller.signal });
            if (controller.signal.aborted) return;
            pending.current = {runId:result.id,slotId:slot.id,revision:slot.revision};
            await refresh();
        } catch (e) {
            if (!controller.signal.aborted) { setError(e instanceof Error ? e.message : '重新解答失败，请同步后重试。'); void refresh(); }
        } finally {
            if (rerunRequest.current === controller) rerunRequest.current = null;
            if (!controller.signal.aborted) setBusy(false);
        }
    }
    function closeDetail() {
        detailRequest.current?.abort();
        detailRequest.current = null;
        detailLoadedAtSeq.current = -1;
        setDetail(null);
    }
    const hasResult = !!(slot?.presentation || slot?.draft);
    const answerPanel = slot && <StudentAnswer key={[slot.id, slot.revision, slot.runId].join(':')} slot={slot} openedDetail={detail} onSync={refresh}
        onSupplement={() => choose('supplement')} supplementDisabled={closed || awaitingSaved || busy || navBusy}/>;
    const syncNotice = syncError ? <Feedback tone="warning"><strong>考试状态暂未同步</strong><p>{syncError}</p><button type="button" className="quiet" onClick={() => void refresh()}>重试同步</button></Feedback> : null;
    return <>
    <StudentExamStatus freeBatch={attempt.freeBatch} id={id} title={attempt.title} timing={attempt.timing} onDeadline={refresh}/>
    {!online && <div className="student-connection"><span className="badge amber" role="status">正在重连</span></div>}
    <ExamEndNotice id={id} studentId={attempt.studentId} timing={attempt.timing}/>
    {!closed && <VerificationAlerts attempt={attempt} emphasis disabled={busy || navBusy} onSelect={s => { void navigate({ action: 'select_slot', slotId: s.id }); }}/>}
    <ResolvedAnswers resolutions={attempt.resolutions} disabled={busy || navBusy} onSelect={notice => void viewResolution(notice)}/>
    <AnswerRevisions notices={attempt.answerRevisions} disabled={busy || navBusy} onSelect={notice => void viewAnswerRevision(notice)}/>
    <ResolutionReminder resolutions={attempt.resolutions} ready={!busy && !navBusy && !pickingImage && !importing && !draft && !preview && !detail && !navOpen && !sharedOpen && !batchDraft} onSelect={notice => void viewResolution(notice)}/>
    {!draft && !navOpen && !detail && !preview && !sharedOpen && <>{syncNotice}<ErrorText error={error}/>{sharedNotice && <Feedback tone="success"><span>{sharedNotice}</span><button type="button" className="quiet" onClick={() => setSharedNotice('')}>知道了</button></Feedback>}</>}{messageRetry&&!draft&&!navOpen&&!detail&&!preview&&<button className="secondary" disabled={busy||navBusy} onClick={()=>void locateMessage(messageRetry)}>重新定位消息题目</button>}{closed && !attempt.freeBatch && <Feedback>考试已结束</Feedback>}
    {attempt.freeBatch ? <FreeBatchTools attempt={attempt} disabled={busy || navBusy || importing}
        closed={closed} selected={selected} refresh={refresh} onDraft={setBatchDraft}
        onSelect={slotId => void navigate({ action: 'select_slot', slotId })}
        onShare={() => { setSharedNotice(''); setSharedOpen(true); }}/>
    : <nav className="module-steps" aria-label="考试模块">{attempt.modules.map(m => <button key={m.id} title={m.title} className={m.id === viewModule ? 'selected' : ''} aria-pressed={m.id === viewModule} disabled={busy || navBusy} onClick={() => void navigate({ action: 'select_module', moduleId: m.id })}><span className="module-title">{m.title}</span></button>)}</nav>}
    {module && <section className="card student-question"><div className="section-head"><h2>{module.title}</h2><div className="toolbar">{!closed && !attempt.freeBatch && <button className="quiet question-jump" onClick={() => { setSharedNotice(''); setSharedOpen(true); }} disabled={busy || navBusy}>共享材料</button>}<button className="quiet question-jump" aria-label="总览" onClick={() => { setNavModule(module.id); setNavOpen(true); }} disabled={busy || navBusy}><Icon name="grid"/>总览</button></div></div>
      {hasResult && answerPanel}
      {slot && <div className={"capture-box" + (hasResult ? " with-answer" : "")}><div className="section-head"><h2>第{slot.position}题</h2>{!active && !slot.presentation && slotState(slot).tone !== 'empty' && <span className={'badge ' + slotClass(slot)}>{slotState(slot).label}</span>}</div>
        <QuestionImages images={slot.images} onOpen={setPreview}/>
        {slot.revision === 0 && slot.pendingMaterials.length > 0 && <div className="pending-materials-bar"><div className="section-head"><span className="badge">已预挂 {slot.pendingMaterials.length} 张共享材料（首拍将自动合并）</span></div><div className="pending-thumb-list">{slot.pendingMaterials.map((pm, idx) => <div className="pending-thumb" key={pm.id}><img src={mediaPath(pm.id, 'thumbnail')} alt={'预挂材料' + (idx + 1)} onClick={() => setPreview(mediaPath(pm.id, 'model'))}/>{!closed && <button type="button" className="corner-delete" disabled={busy} aria-label={'移除第' + (idx + 1) + '张预挂材料'} onClick={() => void removePending(slot.id, pm.id)}>×</button>}</div>)}</div></div>}
        {!closed && <PhotoActions key={slot.id + ':' + slot.revision} compact={hasResult}
            disabled={awaitingSaved || busy || navBusy}
            retry={<button className="quiet" disabled={awaitingSaved || busy || navBusy || active} onClick={() => void reanswer()}><Icon name="reset"/>重新解答</button>}>
          <button className={hasResult ? 'secondary camera-entry' : 'primary camera-entry'}
            disabled={awaitingSaved || busy || navBusy} onClick={() => choose(slot.revision ? 'retake' : 'initial', true)}>
            <Icon name="camera"/>{slot.revision ? '重拍本题' : '拍摄第' + slot.position + '题'}
          </button>
          <div className="inline-actions">
            <button className="quiet" disabled={awaitingSaved || busy || navBusy} onClick={() => choose(slot.revision ? 'retake' : 'initial')}>从相册选择</button>
            {slot.revision > 0 && <>
              <button className="quiet" disabled={awaitingSaved || busy || navBusy} onClick={() => choose('supplement', true)}>拍照补图</button>
              <button className="quiet" disabled={awaitingSaved || busy || navBusy} onClick={() => choose('supplement')}>补图</button>
              {!hasResult && <button className="quiet" disabled={awaitingSaved || busy || navBusy || active} onClick={() => void reanswer()}><Icon name="reset"/>重新解答</button>}
            </>}
          </div>
        </PhotoActions>}
        {awaitingSaved && <span role="status">题图已保存，正在同步题目。</span>}
        {slot.status === 'failed' && slot.errorCode === 'CAPABILITY_DENIED' && <ErrorText error="模型服务拒绝了本次调用。请联系管理员检查模型访问权限。"/>}
        {slot.errorCode === 'QUOTA_EXCEEDED' && <ErrorText error="今日调用额度已用完。"/>}
      {slot && <nav className="question-paging" aria-label="逐题导航"><button className="secondary" disabled={busy || navBusy || !previousSlot} onClick={() => { if (previousSlot) void navigate({ action: 'select_slot', slotId: previousSlot.id }); }}><Icon name="chevron-right" className="previous-chevron"/>上一题</button>{active && slot.runId && !closed && <button className="quiet stop-answer" disabled={busy || navBusy} onClick={() => { void api('/runs/' + slot.runId + '/cancel', z.object({ ok: z.boolean() }), { method: 'POST' }).then(() => refresh()).catch(e => setError(e instanceof Error ? e.message : '停止失败。')); }}>停止作答</button>}{atSectionEnd && nextModule && !closed ? <button className="primary" disabled={busy || navBusy} onClick={() => void navigate({ action: 'select_module', moduleId: nextModule.id })}><span className="next-module-label" title={nextModule.title}>进入{nextModule.title}</span><Icon name="chevron-right"/></button> : <button className="primary" disabled={busy || navBusy || !nextSlot} onClick={() => { if (nextSlot) void navigate({ action: 'select_slot', slotId: nextSlot.id }); }}>下一题<Icon name="chevron-right"/></button>}</nav>}
      </div>}
      {!hasResult && answerPanel}

      {skipped.length > 0 && <button className="quiet skipped-link" onClick={() => { setNavModule(skipped[0]?.moduleId ?? module.id); setNavOpen(true); }}>已跳过 {skipped.length} 题</button>}
    </section>}
    {navOpen && <Dialog title="题目总览" className="student-overview" closeDisabled={navBusy} onClose={() => setNavOpen(false)}><nav className="module-steps" aria-label="导航模块">{attempt.modules.map(m => <button key={m.id} title={m.title} className={m.id === navModule ? 'selected' : ''} onClick={() => setNavModule(m.id)} disabled={navBusy}><span className="module-title">{m.title}</span></button>)}</nav><SectionAnswers slots={attempt.slots.filter(s => s.moduleId === navModule).sort((a,b)=>a.position-b.position)} selectedId={selected} alerts={new Map(attempt.alerts.map(a=>[a.slotId,a.reason]))} disabled={navBusy} onSelect={s=>void navigate({action:'select_slot',slotId:s.id})}/>{syncNotice}<ErrorText error={error}/></Dialog>}
    <input ref={input} type="file" accept={IMAGE_INPUT_ACCEPT} hidden onChange={e => {
            setPickingImage(false);
            if (closed) { e.target.value = ''; return; }
            const chosen = target.current, files = Array.from(e.target.files ?? []), append = appendMode.current;
            appendMode.current = false;
            if (!chosen || !files.length)
                return;
            const limit = chosen.kind === 'supplement' ? EXAM_MATERIAL_COUNT : EXAM_MATERIAL_COUNT + 1;
            if (files.length > limit || files.some(file => file.size > MAX_SOURCE_IMAGE_BYTES)) {
                const msg = `每次最多${limit}张图片，原图单张不超过32MiB。`;
                if (append) setDraftError(msg); else setError(msg);
                return;
            }
            void prepareDraft(chosen, files, append);
        }}/>
    {importing && <Dialog title="正在处理图片…" onClose={cancelImport}><div className="dialog-footer"><button onClick={cancelImport}>取消</button></div></Dialog>}
    {draft && <Dialog title={'第' + draft.slot.position + '题 · ' + (draft.kind === 'supplement' ? '补图' : '题图')} className="draft-dialog" closeDisabled={busy} onClose={clearDraft} footer={<div className="dialog-footer"><button onClick={clearDraft} disabled={busy}>{draft.submitted ? '返回题目' : '取消'}</button><button className="primary" disabled={busy || closed || !draft.files.length} onClick={() => void saveDraft()}>{busy ? (uploadProgress ? `上传第 ${uploadProgress.current}/${uploadProgress.total} 张…` : '正在保存…') : draft.submitted ? '同步并重试' : '保存并解答'}</button></div>}><div className="draft-images">{draft.files.map((item, i) => <div className="draft-image" key={item.id}><img src={item.url} alt={'待保存题图' + (i + 1)} onClick={() => setPreview(item.url)} style={{ cursor: 'pointer' }}/><button className="corner-delete" disabled={busy || draft.submitted} aria-label={'移除第' + (i + 1) + '张'} onClick={() => { URL.revokeObjectURL(item.url); setDraft({ ...draft, files: draft.files.filter(v => v.id !== item.id) }); }}>×</button></div>)}</div>{!draft.submitted && draft.files.length < (draft.kind === 'supplement' ? EXAM_MATERIAL_COUNT : EXAM_MATERIAL_COUNT + 1) && <div className="inline-actions"><button type="button" className="secondary" disabled={busy} onClick={() => choose(draft.kind, true, true)}><Icon name="camera"/>继续拍照</button><button type="button" className="quiet" disabled={busy} onClick={() => choose(draft.kind, false, true)}>追加图片</button></div>}{syncNotice}<ErrorText error={draftError}/>{closed&&<Feedback>考试已结束，无法提交题图。</Feedback>}</Dialog>}
    {sharedOpen && <SharedMaterialsDialog attempt={attempt} initialModuleId={module?.id} initialSlotId={slot?.id} onClose={() => setSharedOpen(false)} onApplied={message => { setSharedOpen(false); setSharedNotice(message); void refresh(); }}/>}
    {preview && <ImageViewer key={preview} src={preview} local={preview.startsWith('blob:')} onClose={() => setPreview(null)}/>}
    {detail && <Dialog title={'第' + detail.slot.position + '题'} className="student-question-detail" onClose={closeDetail}>{syncNotice}{detailSyncError && <Feedback tone="warning"><strong>本题详情暂未同步</strong><p>{detailSyncError}</p><button className="quiet" onClick={() => setDetailRetry(n => n + 1)}>重试同步</button></Feedback>}<ErrorText error={error}/>{detail.slot.presentation && !detail.slot.presentation.simulated && <AnswerStatus answer={detail.slot.presentation} level={detail.questionLevel}/>}<QuestionImages images={detail.slot.images} onOpen={setPreview}/>{detail.problem && <QuestionContent problem={detail.problem} selectedOptions={detail.slot.presentation?.selectedOptions??[]}/>}<h3>答案</h3><RichText text={detail.slot.presentation?.answer ?? '暂未出答案。'}/><details><summary>题图版本</summary>{detail.revisions.map(v => <p key={v.revision}>第{v.revision}版 · {v.reason === 'initial' ? '首次拍摄' : v.reason === 'retake' ? '重拍' : '补图'}</p>)}</details></Dialog>}
  </>;
}
