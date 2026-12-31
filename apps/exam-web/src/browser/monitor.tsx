import { AnswerStatus } from './answer-status.js';
import { verificationIssueText } from '@solveflow/contracts/agent';
import { newRequestId } from './request-id.js';
import { GradeDetails, WrittenResults } from './written-results.js';
import { ExamClock, EndExamButton } from './exam-clock.js';
// Decision: .agents/notes/implemented/architecture/2026-11-03-teacher-question-actions.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-exam-answer-presentation.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-exam-navigation-and-tracking.md
// Decision: .agents/notes/implemented/architecture/2026-11-03-durable-exam-reviews.md
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { z } from 'zod';
import { MAX_ANSWER_CHARACTERS } from '@solveflow/contracts/agent';
import { renderWrittenAnswer, difficultyScore, type SimulationDecision, ExamDetailSchema, ExamForceLogoutResultSchema, formatExamChoiceAnswer, type ExamAttempt, type ExamSlot } from '@solveflow/contracts/managed-exam';
import { overviewClass, overviewState, slotState } from './slot-state.js';
import { SlotAnswerValue, SlotStateLegend } from './section-answers.js';
import { RichText } from './rich-text.js';
import { AnswerSummary } from './answer-summary.js';
import { api, idResponse, post } from './api.js';
import { activeStatuses, Dialog, ErrorText, statusLabels, VerificationAlerts } from './components.js';
import { useAttempt } from './use-attempt.js';
import { Icon } from '@solveflow/web-ui/icons';
import { mediaPath } from './image-cache.js';
import { EnsureImageSession, useImageCache } from './image-session.js';
import { ImageViewer } from './image-viewer.js';
import { QuestionContent, QuestionImages } from './question-content.js';
import { QuestionEvidence } from './question-evidence.js';
import { ReviewModeTabs, type ReviewMode } from './review-mode-tabs.js';
import { SharedMaterialsDialog } from './shared-materials-dialog.js';

const decisionLabels: Record<SimulationDecision, string> = {
    difficulty: '难题优先', fallback: '随机兜底', deadline: '进度保底', recovery: '补足名额',
    deferred: '顺延', unavailable: '无法替换', regular: '正常展示', retained: '沿用题位',
};
function simulationReason(slot: ExamSlot) {
    if (slot.presentation?.humanConfirmed) return '人工覆盖';
    if (slot.simulationDecision) return decisionLabels[slot.simulationDecision];
    if (slot.initialPlanAction === 'simulate_alternative' && slot.planAction === 'original') return '名额已转移';
    if (slot.planAction === 'simulate_alternative' && slot.initialPlanAction === 'original') return '接收名额';
    return null;
}
function SimulationBasis({ slot }: { slot: ExamSlot }) {
    const d = slot.difficulty, reason = simulationReason(slot);
    if (!d && !reason) return null;
    const parts: string[] = [];
    if (d) {
        parts.push('知识 ' + d.knowledge, '做题 ' + d.solving, '综合 ' + difficultyScore(d).toFixed(1));
        if (d.confidence === 'low') parts.push('评估把握低');
    }
    if (slot.initialPlanAction) parts.push(slot.initialPlanAction === 'simulate_alternative' ? '初始预埋' : '初始正常');
    if (reason) parts.push(reason);
    return <p className="muted simulation-basis" aria-label="难度与控分依据">{parts.join(' · ')}</p>;
}
function simulationRelated(slot: ExamSlot) {
    return slot.planAction === 'simulate_alternative' || slot.initialPlanAction === 'simulate_alternative' ||
        slot.simulationDecision === 'deferred' || slot.simulationDecision === 'unavailable';
}

type SimState = 'planned' | 'applied' | 'unapplied' | 'manual' | null;
function simulationSlotState(slot: ExamSlot): SimState {
    if (slot.planAction !== 'simulate_alternative') return null;
    if (slot.presentation?.humanConfirmed) return 'manual';
    if (slot.presentation?.simulated) return 'applied';
    if (slot.presentation || ['failed','needs_clarification','cancelled','interrupted'].includes(slot.status)) return 'unapplied';
    return 'planned';
}
function originalSimulationDisplay(slot: ExamSlot) {
    if (slot.originalSelectedOptions?.length) return slot.originalSelectedOptions.join('/');
    if (slot.originalResponseValue) return slot.originalResponseValue;
    return null;
}
function shownSimulationDisplay(slot: ExamSlot) {
    if (!slot.presentation) return null;
    if (slot.presentation.selectedOptions?.length) return slot.presentation.selectedOptions.join('/');
    return slot.presentation.answer.slice(0, 24);
}
const activityLabels: Record<ExamAttempt['activity'][number]['action'], string> = { select_slot: '切换到', select_module: '进入', skip_slot: '跳过', skip_module: '跳过模块' };
type Detail = z.infer<typeof ExamDetailSchema>;
type ReviewDraft = { slotId: string; revision: number; runId: string | null; reviewId: string | null; requestId: string; answer: string; originalAnswer: string; note: string; options: string[]; choices: {options: {label:string; text:string}[]; multiple:boolean} | null };
function TeacherChoices({ choices, selected, disabled, onSelect }: { choices: NonNullable<ReviewDraft['choices']>; selected: string[]; disabled: boolean; onSelect: (label: string, checked: boolean) => void }) {
    return <fieldset className="review-choices"><legend>{choices.multiple ? '选择答案（可多选）' : '选择答案'}</legend>{choices.options.map(option => <label key={option.label} className={'review-choice' + (selected.includes(option.label) ? ' selected' : '')}><input type={choices.multiple ? 'checkbox' : 'radio'} name="teacher-option" aria-label={option.label} disabled={disabled} checked={selected.includes(option.label)} onChange={event => onSelect(option.label, event.target.checked)}/><b aria-hidden="true">{option.label}</b></label>)}</fieldset>;
}
export function Monitor(props: { id: string; initialSlotId?: string; onClose: () => void }) {
    return <EnsureImageSession><MonitorBody {...props}/></EnsureImageSession>;
}

function MonitorBody({ id, initialSlotId, onClose }: { id: string; initialSlotId?: string; onClose: () => void }) {
    const imageCache = useImageCache();
    const { attempt, error, refresh } = useAttempt(id);
    const [slotId, setSlotId] = useState<string | null>(initialSlotId ?? null), [detail, setDetail] = useState<Detail | null>(null), [failure, setFailure] = useState(''), [busy, setBusy] = useState(false), [draft, setDraft] = useState<ReviewDraft | null>(null);
    const [navigationOpen, setNavigationOpen] = useState(() => !initialSlotId || !window.matchMedia('(max-width: 640px)').matches), [activityOpen, setActivityOpen] = useState(false), [preview, setPreview] = useState<string | null>(null);
    const [messageDraft,setMessageDraft]=useState<{slotId:string;revision:number;requestId:string;message:string}|null>(null);
    const [mode, setMode] = useState<ReviewMode>('ai'), [messageSent, setMessageSent] = useState(false);
    const [onlySim, setOnlySim] = useState(false), [sharedOpen, setSharedOpen] = useState(false), [resetConfirm, setResetConfirm] = useState(false), [actionNotice, setActionNotice] = useState('');
    const navigationId = useId();
    const modeId = useId();
    const retryKey = useRef<{ key: string; id: string } | null>(null);
    // Other questions and student navigation must not reload the teacher's open question.
    const detailVersion = JSON.stringify(attempt?.slots.find(slot => slot.id === slotId) ?? null);
    useEffect(()=>{
        if (attempt?.freeBatch && slotId && detailVersion==='null') {
            setSlotId(null);
            setNavigationOpen(true);
            setActionNotice('学生已删除此题。');
        }
    },[attempt?.freeBatch,slotId,detailVersion]);
    useEffect(() => { setDetail(null); setDraft(null); setMessageDraft(null); setMessageSent(false); setMode('ai'); setFailure(''); }, [slotId]);
    useEffect(() => {
        if (!slotId || detailVersion === 'null') return;
        const controller = new AbortController();
        void api('/slots/' + slotId, ExamDetailSchema, { signal: controller.signal }).then(value => {
            if (!controller.signal.aborted) { setDetail(value); setFailure(''); }
        }).catch(e => { if (!controller.signal.aborted) setFailure(e instanceof Error ? e.message : '读取失败。'); });
        return () => controller.abort();
    }, [slotId, detailVersion]);
    const candidate = detail?.outcome && 'candidate' in detail.outcome ? detail.outcome.candidate : null;
    const problem = detail?.problem ?? candidate?.problem;
    const issue = attempt?.alerts.find(a => a.slotId === slotId);
    const currentSlot = attempt?.slots.find(s => s.id === (attempt.viewedSlotId ?? attempt.nextSlotId));
    const currentModule = attempt?.modules.find(m => m.id === currentSlot?.moduleId);
    const snapshotSlot = detail && attempt?.slots.find(slot => slot.id === detail.slot.id && slot.revision === detail.slot.revision && slot.runId === detail.slot.runId && slot.reviewId === detail.slot.reviewId);
    const shownAnswer = snapshotSlot?.presentation ?? detail?.slot.presentation;
    // 明细保留同版最近的候选答案供重试，评分和核验意见只对应当前已完成的任务。
    const currentOutcome = snapshotSlot?.status === 'completed' && detail?.slot.status === 'completed' && !shownAnswer?.humanConfirmed
        ? detail.outcome : null;
    const verification = currentOutcome?.status === 'completed' ? currentOutcome.verification : null;
    const active = !!detail && activeStatuses.has(detail.slot.status);
    const reviewDirty = !!draft && (draft.answer !== draft.originalAnswer || !!draft.note);
    const messageDirty = !!messageDraft?.message;
    const editing = reviewDirty || messageDirty;
    useEffect(() => {
        if (!attempt || busy || editing) return;
        const alertIds = attempt.alerts.slice(0, 3).map(item => item.slotId);
        const index = slotId ? attempt.slots.findIndex(item => item.id === slotId) : -1;
        const neighborIds = index >= 0 ? [attempt.slots[index + 1]?.id, attempt.slots[index - 1]?.id] : [];
        const candidates = [...neighborIds, ...alertIds].filter((candidateId): candidateId is string => !!candidateId && candidateId !== slotId);
        if (!candidates.length) return;
        const timer = setTimeout(() => {
            for (const candidateId of new Set(candidates)) {
                const targetSlot = attempt.slots.find(item => item.id === candidateId);
                const primary = targetSlot?.images.find(img => img.role === 'primary') ?? targetSlot?.images[0];
                if (!primary) continue;
                imageCache.prefetch(mediaPath(primary.id, 'thumbnail'));
                imageCache.prefetch(mediaPath(primary.id, 'model'));
            }
        }, 120);
        return () => clearTimeout(timer);
    }, [attempt?.id, slotId, busy, editing, imageCache]);
    const navigationButton = useRef<HTMLButtonElement>(null);
    function locateQuestion(next: string) {
        if (window.matchMedia('(max-width: 640px)').matches) {
            setNavigationOpen(false);
            navigationButton.current?.focus({ preventScroll: true });
        }
        setSlotId(next);
    }
    function beginMessage() {
        if (!detail) return;
        setMessageDraft({slotId:detail.slot.id,revision:detail.slot.revision,requestId:newRequestId(),message:''});
        setMessageSent(false);
    }
    function selectMode(next: ReviewMode) {
        if (busy) return;
        if (next === 'manual' && !reviewDirty) beginReview();
        if (next === 'message' && !messageDirty) beginMessage();
        setMode(next); setFailure('');
    }
    async function sendMessage(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();if(!messageDraft||busy)return;
        setBusy(true);setFailure('');
        try{await api('/admin/slots/'+messageDraft.slotId+'/messages',idResponse,post({requestId:messageDraft.requestId,expectedRevision:messageDraft.revision,message:messageDraft.message}));setMessageDraft({...messageDraft,message:'',requestId:newRequestId()});setMessageSent(true);await refresh();}
        catch(error){setFailure(error instanceof Error?error.message:'发送消息失败，请重试。');}
        finally{setBusy(false);}
    }
    async function retry(action: 'solve' | 'verify') {
        if (!detail || busy) return;
        const key = [detail.slot.id, detail.slot.revision, detail.slot.runId, detail.slot.reviewId, action].join(':');
        if (retryKey.current?.key !== key) retryKey.current = { key, id: newRequestId() };
        setBusy(true); setFailure('');
        try { await api('/admin/slots/' + detail.slot.id + '/run', idResponse, post({ requestId: retryKey.current.id, expectedRevision: detail.slot.revision, expectedRunId: detail.slot.runId, expectedReviewId: detail.slot.reviewId, action })); await refresh(); }
        catch (e) { setFailure(e instanceof Error ? e.message : '处理失败。'); }
        finally { setBusy(false); }
    }
    function beginReview() {
        if (!detail || busy) return;
        const problem = detail.problem;
        const choices = problem?.optionsComplete !== false && problem?.options?.length && ['single-choice', 'multiple-choice'].includes(problem.response?.type ?? 'single-choice')
            ? {options: problem.options.map(option => ({label:option.label,text:option.text})), multiple:problem.response?.type === 'multiple-choice'} : null;
        const options = choices ? (detail.slot.presentation?.selectedOptions ?? (candidate?.kind === 'answer' ? candidate.selectedOptions ?? [] : [])).filter(label => choices.options.some(option => option.label === label)) : [];
        const answer = choices ? formatExamChoiceAnswer(choices.options, options) ?? '' : detail.slot.presentation?.answer ?? (candidate?.kind === 'answer' ? renderWrittenAnswer(candidate) : '');
        setDraft({slotId:detail.slot.id,revision:detail.slot.revision,runId:detail.slot.runId,reviewId:detail.slot.reviewId,requestId:newRequestId(),answer,originalAnswer:answer,note:'',options,choices});
    }
    function chooseOption(label: string, checked: boolean) {
        if (!draft?.choices) return;
        const options = draft.choices.multiple ? checked ? [...draft.options.filter(value => value !== label), label] : draft.options.filter(value => value !== label) : [label];
        edit({options,answer:formatExamChoiceAnswer(draft.choices.options, options) ?? ''});
    }
    function edit(patch: Partial<ReviewDraft>) { if (draft) setDraft({ ...draft, ...patch, requestId: newRequestId() }); }
    async function confirm(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!draft || busy) return;
        setBusy(true); setFailure('');
        try {
            await api('/admin/slots/' + draft.slotId + '/confirm', idResponse, post({ requestId: draft.requestId, expectedRevision: draft.revision, expectedRunId: draft.runId, expectedReviewId: draft.reviewId, answer: draft.answer, selectedOptions: draft.options.length ? draft.options : null, note: draft.note }));
            setDraft(null); setMode('ai'); await refresh();
        } catch (e) { setFailure(e instanceof Error ? e.message : '确认失败。'); }
        finally { setBusy(false); }
    }
    async function resetStudentLogin() {
        if (!attempt || busy) return;
        setBusy(true); setFailure(''); setActionNotice('');
        try {
            const result = await api('/admin/users/' + attempt.studentId + '/logout', ExamForceLogoutResultSchema, { method: 'POST' });
            setResetConfirm(false);
            setActionNotice(result.revokedCount > 0 ? `已强制下线（清除 ${result.revokedCount} 个会话），学生现在可重新登录。` : '当前无活跃登录会话，学生可直接登录。');
        } catch (e) {
            setFailure(e instanceof Error ? e.message : '重置登录失败。');
        } finally {
            setBusy(false);
        }
    }
    const plannedSimSlots = attempt?.slots.filter(s => s.planAction === 'simulate_alternative') ?? [];
    const relatedSlots = attempt?.slots.filter(simulationRelated) ?? [];
    const simCounts = plannedSimSlots.reduce((acc, s) => {
        const st = simulationSlotState(s);
        if (st) acc[st]++;
        if (st === 'applied' && s.simulationDecision === 'difficulty') acc.smart++;
        if (st === 'applied' && s.simulationDecision === 'fallback') acc.fallback++;
        return acc;
    }, { applied: 0, unapplied: 0, manual: 0, planned: 0, smart: 0, fallback: 0 });
    const moduleTitleById = new Map((attempt?.modules ?? []).map(m => [m.id, m.title]));
    return <Dialog className="monitor-dialog" closeDisabled={busy} actions={attempt && <div className="monitor-header-clock"><ExamClock timing={attempt.timing}/></div>} title={attempt?.studentName ?? '学生进度'} size="wide" notice={attempt && attempt.alerts.length > 0 && <VerificationAlerts attempt={attempt} disabled={busy||editing} onSelect={s => { if (!busy && !editing) locateQuestion(s.id); }}/>} onClose={onClose}>
      <ErrorText error={error}/>
      {!attempt && !error && <p className="empty" role="status">正在同步学生进度…</p>}
      {attempt && <>
        <div className="exam-session-tools monitor-session"><button type="button" className="quiet" disabled={busy} onClick={() => { setActionNotice(''); setResetConfirm(true); }}>重置登录</button><EndExamButton freeBatch={attempt.freeBatch} id={id} timing={attempt.timing} title={attempt.title} studentName={attempt.studentName} onEnded={refresh}/></div>
        {actionNotice && <p className="review-sent feedback-tone-success" role="status">{actionNotice}</p>}
        <div className="monitor-overview">
          <div className="section-head"><span>{currentSlot ? "学生位置：" + currentModule?.title + " · 第" + currentSlot.position + "题" : attempt.title}</span>{currentSlot && <button className="quiet" disabled={busy||editing} onClick={() => locateQuestion(currentSlot.id)}>定位当前题</button>}</div>
          <div className="monitor-counts">{[["已答", attempt.slots.filter(s => s.presentation).length], ["未拍", attempt.slots.filter(s => !s.revision).length], ["跳过", attempt.slots.filter(s => slotState(s).tone === 'skipped').length]].map(([label, count]) => <span key={label}>{label}<strong>{count}</strong></span>)}</div>
        </div>
        {attempt.simulation && <WrittenResults attempt={attempt}/>}
        {attempt.simulation && plannedSimSlots.length > 0 && <section className="simulation-summary" aria-label="控分落实情况">
          <div className="simulation-summary-head">
            <div className="simulation-summary-counts">
              <span className="badge">错题模拟</span>
              <span>计划错<strong>{plannedSimSlots.length}</strong></span>
              <span>已生效<strong>{simCounts.applied}</strong></span>
              <span>未生效<strong>{simCounts.unapplied}</strong></span>
              <span>人工覆盖<strong>{simCounts.manual}</strong></span>
              <span>待触发<strong>{simCounts.planned}</strong></span>
              <span>剩余<strong>{plannedSimSlots.length - simCounts.applied}</strong></span>
              <span>难题优先<strong>{simCounts.smart}</strong></span>
              <span>随机兜底<strong>{simCounts.fallback}</strong></span>
            </div>
            <button type="button" className={onlySim ? 'secondary' : 'quiet'} aria-pressed={onlySim} disabled={busy} onClick={() => setOnlySim(v => !v)}>{onlySim ? '显示全部题目' : '仅看控分题'}</button>
          </div>
          <details>
            <summary>查看控分题目明细（{relatedSlots.length} 题）</summary>
            <div className="simulation-summary-counts">
              {attempt.modules.map(module => {
                  const planned = plannedSimSlots.filter(s => s.moduleId === module.id);
                  if (!planned.length) return null;
                  const applied = planned.filter(s => s.presentation?.simulated).length;
                  const deferred = relatedSlots.filter(s => s.moduleId === module.id && s.simulationDecision === 'deferred').length;
                  return <span key={module.id}>{module.title} · 生效 {applied}/{planned.length} · 剩余 {planned.length-applied} · 顺延 {deferred}</span>;
              })}
            </div>
            <div className="simulation-ledger-scroll">
            <table className="simulation-ledger-table">
              <thead><tr><th>题目</th><th>AI 原答案</th><th>学生展示</th><th>难度与依据</th><th>状态</th></tr></thead>
              <tbody>
                {relatedSlots.map(s => {
                    const st = simulationSlotState(s);
                    const label = st === 'applied' ? '已生效模拟' : st === 'unapplied' ? '未生效回退' : st === 'manual' ? '人工覆盖' : st === 'planned' ? '预埋待答' : '已转移';
                    return <tr key={s.id}>
                        <td><button type="button" className="quiet" disabled={busy || editing} onClick={() => locateQuestion(s.id)}>{moduleTitleById.get(s.moduleId) ?? ''} · 第{s.position}题</button></td>
                        <td>{originalSimulationDisplay(s) ?? '—'}</td>
                        <td>{shownSimulationDisplay(s) ?? '—'}</td>
                        <td>{s.difficulty && difficultyScore(s.difficulty).toFixed(1) + ' · '}{simulationReason(s) ?? '—'}</td>
                        <td>{label}{s.presentation?.notAppliedReason ? `（${s.presentation.notAppliedReason}）` : ''}</td>
                    </tr>;
                })}
              </tbody>
            </table>
            </div>
          </details>
        </section>}
        <div className="monitor-tools">
          <button className="secondary" disabled={busy} ref={navigationButton} aria-expanded={navigationOpen} aria-controls={navigationId} onClick={()=>setNavigationOpen(open=>!open)}><Icon name="grid"/>题目导航</button>
          {(!attempt.freeBatch || (!!attempt.slots.length && !attempt.timing.endedAt)) &&
            <button className="quiet" disabled={busy} onClick={()=>{setActionNotice('');setSharedOpen(true);}}>{attempt.freeBatch ? '批量补图' : '共享材料'}</button>}
          <button className="quiet" onClick={()=>setActivityOpen(true)}><Icon name="history"/>操作记录</button>
        </div>
        {attempt.freeBatch && !attempt.slots.length && <p className="muted">{attempt.timing.endedAt ? '本批次没有题目' : '等待学生上传题目'}</p>}
        {navigationOpen && <><SlotStateLegend/><section id={navigationId} className="question-nav monitor-navigation" aria-label="题目导航">{attempt.modules.map(m => {
            const moduleSlots = attempt.slots.filter(s => s.moduleId === m.id && (!onlySim || simulationRelated(s)));
            if (onlySim && !moduleSlots.length) return null;
            return <section key={m.id}><h3>{m.title}</h3><div className="slot-grid">{moduleSlots.map(s => {
                const reason = attempt.alerts.find(a=>a.slotId===s.id)?.reason, state = overviewState(s, reason), sim = simulationSlotState(s);
                const simClass = sim === 'applied' ? ' slot-sim-applied' : sim === 'unapplied' ? ' slot-sim-unapplied' : sim === 'planned' ? ' slot-sim-planned' : '';
                const orig = originalSimulationDisplay(s), shown = shownSimulationDisplay(s);
                const simTag = sim === 'applied' ? `模拟错${orig && shown ? ` ${orig}→${shown}` : ''}` : sim === 'unapplied' ? '未生效' : sim === 'planned' ? '预埋' : sim === 'manual' ? '人工覆盖' : null;
                return <button key={s.id} aria-label={m.title+' · 第'+s.position+'题'+(simTag?' · '+simTag:'')} aria-current={s.id===slotId?'step':undefined} className={overviewClass(state)+simClass+(s.id===slotId?' current':'')} title={editing ? '有未提交内容，请先保存或取消' : (simTag ? `${state.detail} · ${simTag}` : state.detail)} disabled={busy||editing} onClick={()=>locateQuestion(s.id)}>{s.position}<SlotAnswerValue slot={s}/>{simTag ? <span className="slot-sim-tag">{simTag}</span> : <span className="navigation-phase overview-phase"><span className="slot-state-dot" aria-hidden="true"/>{state.label}</span>}{reason && <span className="section-answer-alert" aria-label="待处理">!</span>}</button>;
            })}</div></section>;
        })}</section></>}
        {activityOpen && <Dialog title="操作记录" onClose={()=>setActivityOpen(false)}><div className="activity-history monitor-activity">{attempt.activity.length ? <ol>{attempt.activity.map(a=><li key={a.id}><span>{activityLabels[a.action]} {a.moduleTitle}{a.position?' · 第'+a.position+'题':''}{a.affectedCount>1?'（'+a.affectedCount+'题）':''}</span><time dateTime={a.createdAt}>{new Date(a.createdAt).toLocaleTimeString()}</time></li>)}</ol> : <p className="empty">暂无操作记录</p>}</div></Dialog>}
        {sharedOpen && (() => { const initialSlot = (slotId ? attempt.slots.find(s => s.id === slotId) : undefined) ?? currentSlot; return <SharedMaterialsDialog attempt={attempt} initialModuleId={initialSlot?.moduleId ?? attempt.modules[0]?.id} initialSlotId={initialSlot?.id} onClose={()=>setSharedOpen(false)} onApplied={msg=>{setSharedOpen(false);setActionNotice(msg);void refresh();}}/>; })()}
        {resetConfirm && <Dialog title="重置学生登录状态？" closeDisabled={busy} onClose={()=>setResetConfirm(false)}><p>将强制下线 {attempt.studentName} 当前所有已登录设备，使其可以重新登录。</p><ErrorText error={failure}/><div className="dialog-footer"><button type="button" disabled={busy} onClick={()=>setResetConfirm(false)}>取消</button><button type="button" className="primary" disabled={busy} onClick={()=>void resetStudentLogin()}>{busy?'处理中…':'确认强制下线'}</button></div></Dialog>}
      </>}
      {detail && detail.slot.id === slotId && <section className="review-detail">
        <div className="review-heading">
          <div className="section-head"><h3>第{detail.slot.position}题</h3><span className={active ? 'badge blue' : 'badge'}>{statusLabels[detail.slot.status]}</span>{detail.slot.planAction === 'simulate_alternative' && <span className="badge">控分题位</span>}</div>
          {detail.slot.revision > 0 && <ReviewModeTabs id={modeId} value={mode} disabled={busy} onChange={selectMode}/>}
        </div>
        <div className="review-layout" data-mode={mode}>
          <section className="review-question" aria-label="题目与原图">
            <QuestionImages images={detail.slot.images} onOpen={setPreview}/>
            {detail.slot.revision === 0 && detail.slot.pendingMaterials.length > 0 && <div className="pending-materials-bar"><div className="section-head"><span className="badge">已预挂 {detail.slot.pendingMaterials.length} 张共享材料</span></div><div className="pending-thumb-list">{detail.slot.pendingMaterials.map((pm, idx) => <div className="pending-thumb" key={pm.id}><img src={mediaPath(pm.id, 'thumbnail')} alt={'预挂材料' + (idx + 1)} onClick={() => setPreview(mediaPath(pm.id, 'model'))}/></div>)}</div></div>}
            {snapshotSlot && !active && !shownAnswer?.humanConfirmed && <QuestionEvidence problem={problem ?? null} outcome={detail.slot.status === 'needs_clarification' ? detail.outcome : currentOutcome}/>}
            {problem && <QuestionContent problem={problem} selectedOptions={mode === 'manual' && draft?.choices ? draft.options : shownAnswer?.selectedOptions ?? []}/>}
          </section>
          <section className="review-response" aria-label="答案与处理">
            {attempt && verification && <GradeDetails exam={attempt.exam} review={verification}/>}
            {attempt?.simulation && <SimulationBasis slot={detail.slot}/>}
            {detail.slot.presentation && <div className="review-current-answer"><div className="section-head"><h3>学生当前答案</h3><AnswerStatus answer={detail.slot.presentation} level={detail.questionLevel}/></div><AnswerSummary answer={shownAnswer ?? detail.slot.presentation} options={problem?.options}/>{detail.slot.presentation.simulated && detail.slot.originalSelectedOptions?.length && <p className="simulation-diff-line">AI 原选 {detail.slot.originalSelectedOptions.join('/')} → 学生展示 {detail.slot.presentation.selectedOptions?.join('/') ?? detail.slot.presentation.answer}</p>}{detail.slot.presentation.simulated && !detail.slot.originalSelectedOptions?.length && detail.slot.originalResponseValue && <p className="simulation-diff-line">AI 原值 {detail.slot.originalResponseValue} → 学生展示 {detail.slot.presentation.answer}</p>}{detail.slot.presentation.notAppliedReason && <p className="simulation-not-applied" role="status">控分未生效：{detail.slot.presentation.notAppliedReason}</p>}</div>}
            {editing && <p className="muted review-draft-note">有未提交内容，保存或取消后可切换题目。</p>}
            <div className="review-panel" role="tabpanel" id={modeId+'-manual-panel'} aria-labelledby={modeId+'-manual'} hidden={mode !== 'manual'}>
            <ErrorText error={mode === 'manual' ? failure : ''}/>
            {draft && <form className="human-review" onSubmit={e => void confirm(e)}>
              <h3>人工确认 · 第{detail.slot.position}题 · 第{draft.revision}版</h3>
              {draft.choices && <TeacherChoices choices={draft.choices} selected={draft.options} disabled={busy} onSelect={chooseOption}/>}
              {!draft.choices && <label>确认答案<textarea aria-label="确认答案" required maxLength={MAX_ANSWER_CHARACTERS} rows={5} disabled={busy} value={draft.answer} onChange={e => edit({ answer: e.target.value })}/></label>}
              <label>处理意见<textarea aria-label="处理意见" required maxLength={2000} rows={3} disabled={busy} value={draft.note} onChange={e => edit({ note: e.target.value })}/></label>
              <div className="dialog-footer"><button type="button" disabled={busy} onClick={() => {setDraft(null);setMode('ai');setFailure('');}}>取消</button><button className="primary" type="submit" disabled={busy || !draft.answer.trim() || !draft.note.trim()}>{busy ? '提交中…' : '保存并通知学生'}</button></div>
            </form>}
            </div>
            <div className="review-panel" role="tabpanel" id={modeId+'-message-panel'} aria-labelledby={modeId+'-message'} hidden={mode !== 'message'}>
              <ErrorText error={mode === 'message' ? failure : ''}/>
              {messageSent && <p className="review-sent feedback-tone-success" role="status">消息已发送</p>}
              {messageDraft && <form className="human-review teacher-message" onSubmit={event=>void sendMessage(event)}>
                <label>消息内容<textarea aria-label="消息内容" required maxLength={2000} rows={5} disabled={busy} value={messageDraft.message} onChange={event=>{setMessageSent(false);setMessageDraft(current=>current?{...current,message:event.target.value,requestId:current.message.trim()===event.target.value.trim()?current.requestId:newRequestId()}:null);}}/></label>
                <div className="dialog-footer"><button type="button" disabled={busy} onClick={()=>{setMessageDraft(null);setMessageSent(false);setMode('ai');setFailure('');}}>取消</button><button className="primary" type="submit" disabled={busy||!messageDraft.message.trim()}>{busy?'发送中…':'发送消息'}</button></div>
              </form>}
            </div>
            <div className="review-panel" role="tabpanel" id={modeId+'-ai-panel'} aria-labelledby={detail.slot.revision > 0 ? modeId+'-ai' : undefined} aria-label={detail.slot.revision > 0 ? undefined : '答案与处理'} hidden={mode !== 'ai'}>
            <ErrorText error={mode === 'ai' ? failure : ''}/>
            {detail.slot.revision > 0 && <div className="toolbar review-ai-actions">
              <button className="primary" disabled={busy || active || reviewDirty} onClick={() => void retry('solve')}>开始 AI 答题</button>
              <button className="quiet" disabled={busy || active || reviewDirty || candidate?.kind !== 'answer' || !!detail.slot.reviewId} onClick={() => void retry('verify')}>重新核验</button>
            </div>}
            {active && <p className="muted" role="status">{statusLabels[detail.slot.status]}…</p>}
            {reviewDirty && <button className="quiet" disabled={busy} onClick={()=>setDraft(null)}>放弃手动草稿</button>}
            {messageDirty && <button className="quiet" disabled={busy} onClick={()=>setMessageDraft(null)}>放弃消息草稿</button>}
            {verification && <details open={!!issue}><summary>AI 核验意见</summary>{verification.issues.map((i, n) => <p key={n}>{verificationIssueText(i)}</p>)}<span className="badge">{verification.verdict === 'pass' ? '通过' : verification.verdict === 'fail' ? '未通过' : '无法确认'}</span></details>}
            {candidate?.kind === 'answer' && <details><summary>AI 原始答案</summary><RichText text={renderWrittenAnswer(candidate)}/></details>}
            <details><summary>版本与人工处理记录</summary>{detail.humanReviews.map(r => <article className="record-row" key={r.id}><strong>{r.teacherName} · 人工确认 · 第{r.revision}版</strong><RichText text={r.answer}/><p>{r.note}</p><time>{new Date(r.createdAt).toLocaleString()}</time></article>)}{detail.revisions.map(v => <p key={v.revision}>第{v.revision}版 · {new Date(v.createdAt).toLocaleString()}</p>)}</details>
            </div>
          </section>
        </div>
      </section>}
      {!detail && <ErrorText error={failure}/>}
      {preview && <ImageViewer key={preview} src={preview} onClose={()=>setPreview(null)}/>}
    </Dialog>;
}
