import { AnswerSummary, QuestionSummary } from './answer-summary.js';
import { answerExplanation } from './answer-value.js';
import { AnswerStatus } from './answer-status.js';
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { IMAGE_INPUT_ACCEPT } from '@solveflow/image-input';
import { FREE_BATCH_CAPACITY } from '@solveflow/contracts/managed-exam';
import { EXAM_LABELS, ExamTypeSchema, type ExamType } from '@solveflow/contracts/exam';
import { Icon } from '@solveflow/web-ui/icons';
import { Select } from '@solveflow/web-ui/select';
import { RichText } from './rich-text.js';
import { Dialog, ErrorText, statusLabels } from './components.js';
import { ImageViewer } from './image-viewer.js';
import { QuestionEvidence } from './question-evidence.js';
import { BatchImportDialog, type BatchDraft } from './free-batch.js';
import { BatchCamera } from './batch-camera.js';
import { BatchEditor } from './batch-editor.js';
import { BatchRetry } from './batch-retry.js';
import { SharedMaterialsDialog } from './shared-materials-dialog.js';
import { prepareExamImageFile } from './image-draft.js';
import { overview, overviewClass } from './slot-state.js';
import { pending, usePracticeQueue, type PracticeItem } from './practice-queue.js';

function practiceState({progress}: PracticeItem) {
  switch (progress.status) {
    case 'queued': return overview('answering','排队中');
    case 'uploading': return overview('answering','上传中');
    case 'reconnecting': return overview('answering','正在重新连接');
    case 'running': return overview(progress.phase === 'verifying' ? 'checking' : 'answering',statusLabels[progress.phase] ?? '正在处理');
    case 'stopped':
    case 'cancelled': return overview('unanswered','已停止');
    case 'error': return overview('error','答题失败');
    case 'finished':
      if (progress.outcome?.status === 'completed') return progress.outcome.verified ? overview('passed','AI 已核验') : overview('checking','待核验');
      return overview('error',statusLabels[progress.outcome?.status ?? 'failed']);
  }
}

function PracticePhotos({item}:{item:PracticeItem}) {
  const [urls,setUrls] = useState<string[]>([]);
  const [preview,setPreview] = useState('');
  useEffect(() => {
    const images = [item.file,...item.materials].map(file=>URL.createObjectURL(file));
    setUrls(images);
    return () => images.forEach(url=>URL.revokeObjectURL(url));
  },[item.file,item.materials]);
  return <div className="practice-photos">
    {urls.map((url,index)=><button key={url} className="practice-photo" onClick={()=>setPreview(url)}
        aria-label={index?'查看补图 '+index:'查看题图'}>
      <img src={url} alt={index?'补图 '+index:'当前题图'}/>
    </button>)}
    {preview && <ImageViewer key={preview} src={preview} local onClose={()=>setPreview('')}/>}
  </div>;
}

type PickAction = 'camera' | 'album' | 'insert' | 'retake';
export function StudentPractice() {
  const queue = usePracticeQueue();
  const {items,selected,submitted} = queue;
  const current = items.find(row=>row.id===selected);
  const picker = useRef<HTMLInputElement>(null), action = useRef<PickAction>('album');
  const preparation = useRef<AbortController | null>(null);
  const [exam,setExam] = useState<ExamType>('general');
  const [preparing,setPreparing] = useState(false), [error,setError] = useState('');
  const [draft,setDraft] = useState<BatchDraft | null>(null);
  const [capturing,setCapturing] = useState(false);
  const [editing,setEditing] = useState(false);
  const [share,setShare] = useState(false), [confirm,setConfirm] = useState(false);
  const full = items.length>=FREE_BATCH_CAPACITY;
  const slots = items.map(({id},i)=>({id,position:i+1}));
  const waiting = items.filter(pending).length;
  const state = current?.progress.status === 'finished' ? current.progress : null;
  const outcome = state?.outcome;
  const explanation = outcome?.status === 'completed' ? answerExplanation(outcome.candidate) : null;
  useEffect(()=>()=>preparation.current?.abort(),[]);

  function choose(kind:PickAction) {
    const input = picker.current;
    if (submitted || preparing || !input) return;
    action.current=kind;
    input.value='';
    const camera = kind==='camera' || kind==='retake';
    input.multiple=!camera;
    if (camera) input.setAttribute('capture','environment');
    else input.removeAttribute('capture');
    input.click();
  }
  function stopPreparation() {
    preparation.current?.abort();
    preparation.current=null;
    setPreparing(false);
  }
  async function picked(event:ChangeEvent<HTMLInputElement>) {
    const files=Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value='';
    const kind=action.current;
    action.current='album';
    if (!files.length || submitted || preparation.current) return;
    setError('');
    if (files.length>1 || kind==='insert') {
      setDraft({existing:slots,beforeId:kind==='insert'?selected:null,files});
      return;
    }
    // A single camera or album image stays one-tap. Validate before replacing a retake.
    const controller=new AbortController();
    preparation.current=controller;
    setPreparing(true);
    try {
      const file=await prepareExamImageFile(files[0]!,controller.signal);
      if (controller.signal.aborted) return;
      if (kind==='retake' && current) queue.retry(current,file);
      else queue.add([{file,position:items.length+1}],exam);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '图片处理失败，请重试。');
    } finally {
      if (preparation.current===controller) { preparation.current=null; setPreparing(false); }
    }
  }

  return <section className="student-practice" aria-label="自由拍题">
    <div className="page-title"><h1>拍照解题</h1><Select label="考试类型" value={exam} onChange={value=>setExam(ExamTypeSchema.parse(value))} disabled={preparing || submitted} options={Object.entries(EXAM_LABELS).map(([value,label])=>({value,label}))}/></div>
    <p className="muted">每题上传后即单独记录，长期保存题图、补图、题目文字、解答与核验过程、最终答案及模型用量。仅系统管理员可查历史。</p>
    <section className="card free-batch practice-batch" aria-label="临时答题">
      <div className="section-head">
        <h2>临时答题{items.length?' · '+items.length+' 题':''}</h2>
        {current && !submitted && <button className="quiet" disabled={preparing || !!queue.paused} onClick={()=>setConfirm(true)}>提交批次</button>}
        {submitted && !queue.working && <button className="secondary" onClick={()=>{queue.reset();setError('');}}>开始新批次</button>}
      </div>
      {submitted ? <p role="status">批次已提交</p> : <>
        {!current && <p className="muted">单张直接答题，多张可先排序。每张图新建一题，同一题的其他图片可稍后补充。</p>}
        <div className="free-actions">
          <button className="primary" disabled={preparing || full} onClick={()=>choose('album')}>
            <Icon name="plus"/>{current?'追加题目':'从相册选择（可多选）'}
          </button>
          <button className="secondary" disabled={preparing || full} onClick={()=>choose('camera')}>
            <Icon name="camera"/><span>{current?'拍下一题':'拍摄题目'}</span>
          </button>
          <button className="batch-continuous" disabled={preparing || full} onClick={()=>setCapturing(true)}>连续拍摄</button>
          {current && <>
            <button disabled={preparing} onClick={()=>setEditing(true)}>调整题目</button>
            <button disabled={preparing || full} onClick={()=>choose('insert')}>插入题目</button>
            <button disabled={preparing} onClick={()=>setShare(true)}>批量补图</button>
            <BatchRetry disabled={preparing} source={{practice:items,retry:queue.retryFailed}}/>
          </>}
        </div>
        {full && <p className="muted">已达单批 {FREE_BATCH_CAPACITY} 题上限，还可以补图。</p>}
      </>}
      <input hidden multiple ref={picker} aria-label="选择批量题图" type="file" accept={IMAGE_INPUT_ACCEPT} onChange={e=>void picked(e)}/>
      {preparing && <div className="practice-progress" role="status">正在处理题图…<button onClick={stopPreparation}>停止</button></div>}
      <ErrorText error={error}/>
      {queue.paused && <div className="practice-progress"><ErrorText error={queue.paused}/><button onClick={queue.resume}>继续排队</button></div>}
      {!!waiting && <p role="status" className="muted">还有 {waiting} 题未完成，请留在本页。刷新会清空临时批次，排队中的题不会上传。</p>}
      {current && <>
        <nav className="slot-grid" aria-label="批次题目">{items.map((item,index)=>{
          const status=practiceState(item);
          return <button key={item.id} disabled={preparing} aria-pressed={item.id===selected} className={overviewClass(status)}
            title={status.detail} aria-label={'第'+(index+1)+'题 · '+status.detail} onClick={()=>{queue.select(item.id);setError('');}}>{index+1}</button>;
        })}</nav>
        <div className="practice-current">
          <PracticePhotos key={current.requestId} item={current}/>
          <div className="practice-progress">
            <strong>第{items.indexOf(current)+1}题</strong>
            {current.exam!=='general' && <span className="muted">{EXAM_LABELS[current.exam]}</span>}
            {outcome?.status!=='completed' && <span role="status">{practiceState(current).detail}</span>}
            {!submitted && !preparing && (pending(current)
              ? <button className="quiet" onClick={()=>queue.stop(current)}>停止</button>
              : <>
                <button className="quiet" onClick={()=>choose('retake')}>重拍</button>
                <button className="quiet" onClick={()=>queue.retry(current)}>重新答题</button>
              </>)}
          </div>
        </div>
        {current.progress.status==='error' && <ErrorText error={current.progress.message}/>}
      </>}
    </section>
    {editing && <BatchEditor items={items} target={{apply:queue.edit}} onClose={()=>setEditing(false)}/>}
    {capturing && <BatchCamera count={items.length} target={{add:(file,position)=>queue.add([{file,position}],exam)}}
      onClose={()=>setCapturing(false)}/>}
    {draft && <BatchImportDialog draft={draft} onClose={()=>setDraft(null)}
      onPracticeImport={photos=>{queue.add(photos,exam);setDraft(null);}}/>}
    {share && <SharedMaterialsDialog practice={{slots,apply:targets=>{queue.supplement(targets);setShare(false);}}}
      initialSlotId={selected} onClose={()=>setShare(false)}/>}
    {confirm && <Dialog title="提交本批次？" onClose={()=>setConfirm(false)}>
      <p>提交后不能再加题、补图或重答。未完成的题目会在当前页面继续处理，刷新后无法恢复。</p>
      <div className="dialog-footer"><button onClick={()=>setConfirm(false)}>返回</button>
        <button className="primary" onClick={()=>{queue.submit();setConfirm(false);}}>确认提交</button></div>
    </Dialog>}

    {outcome && (outcome.status === 'completed' || outcome.status === 'needs_clarification') && <QuestionEvidence problem={outcome.candidate.problem} outcome={outcome} actionLabel="重拍完整题目" onSupplement={() => choose('retake')} disabled={preparing || submitted}/>}
    {outcome?.status === 'completed' && <section key={selected} className="card answer-card"><div className="section-head"><h2>答案</h2><AnswerStatus answer={outcome} level={state?.questionLevel}/></div>
      <QuestionSummary text={outcome.candidate.problem.text}/>
      <AnswerSummary showBody={!explanation} answer={{ answer: outcome.candidate.answer, selectedOptions: outcome.candidate.selectedOptions ?? null,
          responseValue: outcome.candidate.responseValue, verified: outcome.verified, simulated: false }}/>
      <details className="answer-question-details" key={state?.requestId}><summary>题目与解析<Icon name="chevron-down"/></summary>
        <div className="answer-detail-body">
          {explanation && <div className="answer-explanation"><RichText text={explanation}/></div>}
          <RichText text={outcome.candidate.problem.text}/>{outcome.candidate.problem.options?.map(option => <div className="option" key={option.label}><b>{option.label}</b><RichText text={option.text}/></div>)}{outcome.candidate.steps.map((step, index) => <RichText key={index} text={step.explanation}/>)}
        </div>
      </details></section>}
    {(outcome?.status === 'failed' || outcome?.status === 'cancelled') && <ErrorText error={outcome.error.message}/>}
  </section>;
}
