import { newRequestId } from './request-id.js';
import { useEffect, useState } from 'react';
import { Select } from '@solveflow/web-ui/select';
import { FREE_BATCH_TEMPLATE_ID, pointKind, writingRule, type PointPlan, type ExamModule, maxLoss, maxPoints, parseRule, EXAM_ALLOCATION_BATCH, ExamTemplatePageSchema, ExamUserPageSchema } from '@solveflow/contracts/managed-exam';
import { RemoteMultiSelect } from './remote-select.js';
import { ErrorText } from './components.js';
import { pageUrl, usePageResource } from './paging.js';
function ModuleBudget({module:m,exam,initial,count,disabled}:{
    module:ExamModule;exam:string;initial:PointPlan|undefined;count:number;disabled:boolean;
}) {
    const scheme=pointKind(exam,m);
    const [rewrite,setRewrite]=useState(!initial || initial.rewriteTolerance!==undefined);
    const [usePoints,setPoints]=useState(!!initial);
    const canTarget=m.questionCount===1 && (scheme==='act' || scheme==='sat');
    const [useScore,setScore]=useState(typeof initial?.target!=='number');
    const goal=typeof initial?.target==='object' ? initial.target : undefined;
    const mode=canTarget && useScore ? scheme : canTarget && scheme==='sat' ? 'sat-total' : 'raw';
    const canRewrite=exam==='ap' || mode!=='raw';
    const [rubric,setRubric]=useState(initial?.rows.join('\n')??'');
    const fixed=scheme==='ap-frq'?undefined:writingRule(exam);
    const rows=fixed?Array<string>(m.questionCount).fill(fixed):rubric.trim().split(/\r?\n/);
    const ceiling=maxPoints(rows);
    const valid=rows.length===m.questionCount && rows.every(row=>parseRule(row)) && ceiling<=300;
    const max=maxLoss(exam,rows);
    let marginMax=valid?ceiling:undefined;
    if (mode==='act') marginMax=10;
    if (mode==='sat') marginMax=3;
    if (mode==='sat-total') marginMax=max;
    const margin=initial?.rewriteTolerance??(mode==='act'||scheme==='ap-english'?1:0);
    const hideCount=usePoints || (!count && (m.responseKinds.every(kind=>kind==='essay') ||
        (scheme==='ap-frq' && !m.responseKinds.includes('numeric'))));
    return <div className="module-budget">
        {scheme && scheme!=='tara' && m.questionCount<=24 && <label className="check-label"><input type="checkbox" disabled={disabled}
            checked={usePoints} onChange={e=>setPoints(e.target.checked)}/>{m.title} · 按评分点模拟失分</label>}
        {scheme==='tara' && <p className="muted">{m.title} · TARA 写作只给评语</p>}
        {hideCount ? <input type="hidden" name="wrongCounts" value="0"/> :
          <label>{m.title} · 模拟错题数<input name="wrongCounts" type="number" min={0} max={m.questionCount} defaultValue={count} required disabled={disabled} aria-label={m.title+'模拟错题数'}/></label>}
        {usePoints && <fieldset className="point-settings">
            <legend>{m.title} · 评分与交付</legend>
            <div className="point-fields">
            <input type="hidden" name="pointModule" value={m.code}/>
            {fixed ? <><p className="muted">{scheme==='act'?'思想、论据、组织、语言各 2–12 分':scheme==='sat'?'阅读、分析、写作各 1–4 分':'论点 1、证据与评论 4、思想深度 1'}。</p>
                <input type="hidden" name="pointRows" value={rows.join('\n')}/></> :
                <label>确认评分细则，每题一行，共 {m.questionCount} 行
                  <textarea name="pointRows" aria-invalid={!valid}
                    ref={el=>el?.setCustomValidity(valid?'':'请检查每行的评分标签和分值。')} rows={Math.min(6,m.questionCount+1)} required disabled={disabled} value={rubric}
                    onChange={e=>setRubric(e.target.value)} placeholder="A2 B3 C1 | A 列式和结果各 1 分"/>
                  <span className="muted">A2 表示 A 问 2 分，B3! 表示 B 问已得分整组调整。竖线后可给评分说明。</span>
                </label>}
            {canTarget && scheme==='act' && <label className="check-label"><input type="checkbox" checked={useScore} disabled={disabled}
                onChange={e=>setScore(e.target.checked)}/>按四项平均值取整设置目标</label>}
            {canTarget && scheme==='sat' && <div className="point-modes" role="group" aria-label="SAT 目标方式">
                <label className="check-label"><input type="radio" name={'sat-mode-'+m.code} checked={useScore} disabled={disabled}
                    onChange={()=>setScore(true)}/>分别设置三项目标</label>
                <label className="check-label"><input type="radio" name={'sat-mode-'+m.code} checked={mode==='sat-total'} disabled={disabled}
                    onChange={()=>setScore(false)}/>按练习合计分</label>
            </div>}
            <input type="hidden" name="pointMode" value={mode}/>
            {mode==='sat-total' && <>
                <label>练习合计目标分（3–12）<input name="pointLoss" type="number" required min={3} max={12} disabled={disabled}
                    defaultValue={typeof initial?.target==='number'?12-initial.target:12}/></label>
                <p className="muted">合计分仅用于内部练习。三项可以互补，例如 3/2/3 和 4/1/3 都是 8 分。</p>
            </>}
            {mode==='act' && <label>ACT 写作目标分<input type="number" name="pointLoss" required min={2} max={12}
                disabled={disabled} defaultValue={goal && 'actScore' in goal ? goal.actScore : 12}/></label>}
            {mode==='sat' && <div className="point-targets">
                {['阅读','分析','写作'].map((name,i)=><label key={name}>{name}目标分
                    <input type="number" name={i===0?'pointLoss':'sat-'+m.code+'-'+i} required min={1} max={4} disabled={disabled}
                      defaultValue={goal && 'satScores' in goal ? goal.satScores[i] : 4}/></label>)}
            </div>}
            {mode==='raw' && <label>{canTarget?'原始分合计目标失分':'目标失分'}{valid?'（最多 '+max+' 分）':''}<input name="pointLoss" type="number" min={0} max={valid?max:undefined}
                required defaultValue={typeof initial?.target==='number'?initial.target:0} disabled={disabled}/></label>}
            {canRewrite && <label className="check-label">
                <input type="checkbox" checked={rewrite} disabled={disabled} onChange={e=>setRewrite(e.target.checked)}/>
                按目标改写后交付
            </label>}
            {canRewrite && rewrite ? <>
                <label>{mode==='sat'?'每项允许偏差':'允许偏差'}（分，0 表示精确命中）
                    <input key={mode} name={'tolerance-'+m.code} type="number" required min={0} max={marginMax}
                        defaultValue={marginMax!==undefined && margin>marginMax?0:margin} disabled={disabled}/>
                </label>
                <p className="muted">学生只看改写稿，原稿仅系统留存。多一次改写调用，盲评可能超出目标区间。</p>
            </> : <p className="muted">保留完整作答，仅教师查看模拟评分。</p>}
            {!valid && <div role="status">请逐行检查小问标签和分值，每题最多 12 项，模块最多 300 分。</div>}
            </div>
        </fieldset>}
    </div>;
}

export function pointInput(form:FormData):PointPlan[] {
    const rows=form.getAll('pointRows'), losses=form.getAll('pointLoss'), modes=form.getAll('pointMode');
    return form.getAll('pointModule').map((code,i):PointPlan=>{
        const module=String(code), value=Number(losses[i]);
        let target:PointPlan['target']=value;
        if (modes[i]==='act') target={actScore:value};
        if (modes[i]==='sat') target={satScores:[value,Number(form.get('sat-'+module+'-1')),Number(form.get('sat-'+module+'-2'))]};
        if (modes[i]==='sat-total') target=12-value;
        const margin=form.get('tolerance-'+module);
        return {...(margin===null?{}:{rewriteTolerance:Number(margin)}),module,target,rows:String(rows[i]).trim().split(/\r?\n/).map(line=>line.trim())};
    });
}

export function AllocationModeFields({templateId,disabled,onReady,initialMode='original',initialCounts=[],initialPlans=[]}:{templateId:string;disabled:boolean;onReady:(ready:boolean)=>void;initialMode?:string;initialCounts?:number[];initialPlans?:PointPlan[]}) {
    const [mode,setMode]=useState(initialMode);
    const template=usePageResource(ExamTemplatePageSchema,mode==='practice_simulation'&&templateId?pageUrl('/admin/templates/page',{selectedId:templateId,pageSize:1}):null,0);
    useEffect(()=>onReady(mode==='original'||!!template.data?.selected),[mode,template.data?.selected,onReady]);
    if (templateId === FREE_BATCH_TEMPLATE_ID) return <input type="hidden" name="mode" value="original"/>;
    return <><Select label="答案模式" name="mode" value={mode} onChange={setMode} disabled={disabled} options={[{value:'original',label:'正常答题'},{value:'practice_simulation',label:'错题模拟'}]}/>
      <ErrorText error={template.error}/>{mode==='practice_simulation'&&template.data?.selected?.modules.map((m,i)=><ModuleBudget key={templateId+':'+m.code}
          exam={template.data?.selected?.exam??'general'} module={m} initial={initialPlans.find(p=>p.module===m.code)} count={initialCounts[i]??0} disabled={disabled}/>)}</>;
}
export function AllocationFields({templateId,disabled,onReady}:{templateId:string;disabled:boolean;onReady:(ready:boolean)=>void}) {
    return <><RemoteMultiSelect label="学生" name="studentIds" schema={ExamUserPageSchema} endpoint="/admin/users/page" params={{purpose:'student-assignment'}} max={EXAM_ALLOCATION_BATCH} required disabled={disabled}/>
      <RemoteMultiSelect label="负责老师" name="supportIds" schema={ExamUserPageSchema} endpoint="/admin/users/page" params={{purpose:'support-assignment'}} disabled={disabled}/>
      <AllocationModeFields templateId={templateId} disabled={disabled} onReady={onReady}/></>;
}
export function allocationInput(form: FormData) {
    const plans=pointInput(form);
    return {...plans.length ? {pointPlans:plans} : {},studentIds:form.getAll('studentIds').map(String).sort(),supportIds:form.getAll('supportIds').map(String).sort(),mode:String(form.get('mode')),wrongCounts:form.getAll('wrongCounts').map(value=>Number(value))};
}
export function allocationToken(previous: {current:{key:string;id:string}|null}, value: unknown) {
    const key=JSON.stringify(value);
    if(previous.current?.key!==key)previous.current={key,id:newRequestId()};
    return previous.current.id;
}
