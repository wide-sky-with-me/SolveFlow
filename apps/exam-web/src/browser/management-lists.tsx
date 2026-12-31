import { useListMemory, useListScroll, type ListKey } from './console-view.js';
import { useEffect, useState, type ReactNode } from 'react';
import type { z } from 'zod';
import { ExamAssignmentPageSchema, ExamChoicePageSchema, ExamForceLogoutResultSchema, ExamProgressPageSchema, ExamTemplatePageSchema, ExamUserPageSchema, type ExamUser, type ExamTemplate } from '@solveflow/contracts/managed-exam';
import { EXAM_LABELS } from '@solveflow/contracts/exam';
import { PracticeReviewDetailSchema, PracticePageSchema } from '@solveflow/contracts/exam-practice';
import { ReviewHistory, ReviewTime } from './practice-review.js';
import { RichText } from './rich-text.js';
import { Select, type SelectOption } from '@solveflow/web-ui/select';
import { Icon } from '@solveflow/web-ui/icons';
import { api } from './api.js';
import { Dialog, ErrorText, RefreshButton } from './components.js';
import { TrackingCardsBoard } from './tracking-cards.js';
import { RemoteSelect } from './remote-select.js';
import { assignmentDisplay, formatExamWindow } from './exam-presentation.js';
import './assignment-history.css';
import { ListSearch, Pagination, pageUrl, useCanonicalPage, useListQuery, usePageResource } from './paging.js';
import { FilterActions, useStagedFilters } from './list-filters.js';

type Page<T>={items:T[];selected:T|null;total:number;page:number;pageSize:number;onlineTotal?:number};
type Filter={key:string;label:string;options:SelectOption[]};
const roles={student:'学生',support:'老师 / 技术支持',manager:'场次管理员',admin:'系统管理员'};
const stateTones = { active: 'green', disabled: 'amber', archived: '' };
const states={active:'正常',disabled:'已停用',archived:'已归档'};

function ListPanel<T>({view,schema,endpoint,label,search,filters=[],render,version=0,scene,initialScene='',actions,params={},hideOnlineSummary=false}:{view:ListKey;schema:z.ZodType<Page<T>>;endpoint:string;label:string;search:string;filters?:Filter[];render:(items:T[],data:Page<T>)=>ReactNode;version?:number;scene?:boolean;initialScene?:string;actions?:ReactNode;params?:Record<string,string>;hideOnlineSummary?:boolean}) {
    const memory = useListMemory(view);
    const list=useListQuery(memory),query=useStagedFilters({q:'',sittingId:initialScene},memory);
    const resource=usePageResource(schema,pageUrl(endpoint,{...params,...query.applied,page:list.page,pageSize:list.pageSize}));
    useListScroll(memory, !!resource.data);
    function apply(){query.apply();list.setPage(1);}
    function reset(){query.reset();list.setPage(1);}
    useCanonicalPage(list.page,resource.data,list.setPage);
    useEffect(()=>{if(version)void resource.refresh(true);},[version]);
    return <section className="panel paged-panel" aria-label={label}>
      <div className="list-toolbar"><ListSearch label={search} value={query.draft.q??''} onDraftChange={value=>query.setField('q',value)} onSearch={apply}/>{filters.map(filter=><Select key={filter.key} label={filter.label} value={query.draft[filter.key]??''} onChange={value=>query.setField(filter.key,value)} options={filter.options}/>)}{scene&&<RemoteSelect label="具体考试" allLabel="全部考试" value={query.draft.sittingId??''} onChange={value=>query.setField('sittingId',value)} schema={ExamChoicePageSchema} endpoint="/admin/dashboard/sittings/page"/>}<FilterActions {...query} onApply={apply} onReset={reset}/><RefreshButton busy={resource.refreshing} disabled={resource.loading} onRefresh={resource.refreshManually}/>{actions&&<div className="list-actions">{actions}</div>}</div>
      <ErrorText error={resource.error}/>{!hideOnlineSummary&&resource.data?.onlineTotal!==undefined&&<div className="list-summary">{resource.data.onlineTotal} 位在线</div>}
      {!resource.data&&!resource.error&&<p className="empty">正在读取…</p>}{resource.data&&!resource.data.items.length&&<p className="empty">没有匹配记录</p>}{resource.data&&resource.data.items.length>0&&render(resource.data.items,resource.data)}
      <Pagination label={label} data={resource.data} pendingPage={list} disabled={resource.loading&&!resource.data} onPage={list.setPage} onPageSize={list.setPageSize}/>
    </section>;
}

export function UserList({admin,currentUserId,onEdit,onCreate,version}:{admin:boolean;currentUserId?:string;onEdit:(user:ExamUser)=>void;onCreate:()=>void;version:number}) {
    const [resetTarget,setResetTarget]=useState<ExamUser|null>(null),[busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState('');
    async function resetLogin(person:ExamUser) {
        if(busy)return;
        setBusy(true);setError('');setNotice('');
        try{
            const res=await api('/admin/users/'+person.id+'/logout',ExamForceLogoutResultSchema,{method:'POST'});
            setResetTarget(null);
            setNotice(res.revokedCount>0?`已重置 ${person.displayName} 的登录状态（清除 ${res.revokedCount} 个会话）。`:`${person.displayName} 当前无在线会话。`);
        }catch(e){setError(e instanceof Error?e.message:'重置登录失败，请重试。');}
        finally{setBusy(false);}
    }
    return <>
      {notice&&<p className="review-sent feedback-tone-success" role="status">{notice}</p>}
      <ListPanel view="users" schema={ExamUserPageSchema} endpoint="/admin/users/page" label="用户列表" search="搜索姓名或用户名" version={version} actions={<button className="primary" onClick={onCreate}><Icon name="plus"/>新建用户</button>} filters={[{key:'role',label:'身份',options:[{value:'',label:'全部身份'},...Object.entries(roles).map(([value,label])=>({value,label}))]},{key:'state',label:'用户状态',options:[{value:'',label:'全部状态'},...Object.entries(states).map(([value,label])=>({value,label}))]}]} render={items=><div className="table-wrap"><table className="record-table"><thead><tr><th>学生 / 用户</th><th>身份</th><th>状态</th><th>操作</th></tr></thead><tbody>{items.map(person=><tr key={person.id}><td><strong>{person.displayName}</strong><span className="table-sub">{person.username}</span></td><td data-label="身份">{person.roles.map(role=>roles[role]).join('、')}</td><td data-label="状态"><span className={'badge ' + stateTones[person.state]}>{states[person.state]}</span></td><td>{admin&&person.state!=='archived'&&<button className="quiet" onClick={()=>onEdit(person)}>编辑</button>}{person.state==='active'&&person.id!==currentUserId&&(admin||person.roles.length===1&&person.roles[0]==='student')&&<button className="quiet" onClick={()=>{setResetTarget(person);setError('');setNotice('');}}>重置登录</button>}</td></tr>)}</tbody></table></div>}/>
      {resetTarget&&<Dialog title="重置登录状态？" closeDisabled={busy} onClose={()=>setResetTarget(null)}><p>将强制下线 {resetTarget.displayName}（{resetTarget.username}）当前已登录的所有设备，使其可以重新登录。</p><ErrorText error={error}/><div className="dialog-footer"><button type="button" disabled={busy} onClick={()=>setResetTarget(null)}>取消</button><button type="button" className="primary" disabled={busy} onClick={()=>void resetLogin(resetTarget)}>{busy?'处理中…':'确认强制下线'}</button></div></Dialog>}
    </>;
}

const practiceTones = { running: 'blue', completed: '', needs_clarification: 'amber', cancelled: '', failed: 'red', interrupted: 'amber' };
const verdictTones = { pass: 'green', fail: 'red', unknown: 'amber' };
const practiceStatus={running:'进行中',completed:'已完成',needs_clarification:'待澄清',cancelled:'已取消',failed:'失败',interrupted:'已中断'};
const practiceVerdict={pass:'已通过',fail:'未通过',unknown:'无法确认'};

export function PracticeList() {
    const [selected,setSelected]=useState<z.infer<typeof PracticePageSchema>['selected']>(null);
    const path=selected?'/admin/practice/'+selected.id:null;
    const detail=usePageResource(PracticeReviewDetailSchema,path?path+'?review=1&materials=1':null,0);
    const imageUrl=path?'/api/v2'+path+'/image':undefined;
    return <>
      <ListPanel view="practice" schema={PracticePageSchema} endpoint="/admin/practice/page"
        label="临时答题记录" search="搜索临时答题学生" render={items=>
          <div className="table-wrap"><table className="record-table">
            <thead><tr><th>学生</th><th>提交时间</th><th>考试类型</th><th>状态</th><th>核验</th><th>模型调用</th><th>操作</th></tr></thead>
            <tbody>{items.map(row=><tr key={row.id}>
              <td><strong>{row.displayName}</strong><span className="table-sub">{row.username}</span></td>
              <td className="record-wide" data-label="提交时间">{new Date(row.createdAt).toLocaleString('zh-CN',{hour12:false})}</td><td data-label="考试类型">{EXAM_LABELS[row.exam]}</td>
              <td data-label="状态"><span className={'badge '+practiceTones[row.status]}>{practiceStatus[row.status]}</span></td>
              <td data-label="核验">{row.verdict
                ? <span className={'badge '+verdictTones[row.verdict]}>{practiceVerdict[row.verdict]}</span> : '—'}</td>
              <td data-label="模型调用">{row.status==='running'||row.status==='interrupted'?'—':row.calls}</td>
              <td><button className="quiet" onClick={()=>setSelected(row)}>查看</button></td>
            </tr>)}</tbody>
          </table></div>}/>
      {selected&&<Dialog key={selected.id} title={'临时答题 · '+selected.displayName} onClose={()=>setSelected(null)}>
        <ErrorText error={detail.error}/>
        {detail.loading&&<p role="status">正在读取…</p>}
        {detail.data&&<>
          <ReviewTime detail={detail.data}/>
          <h3>题图</h3>
          {detail.data.hasImage?<a href={imageUrl} target="_blank" rel="noreferrer">
            <img src={imageUrl} alt="临时答题题图" style={{width:'100%',maxHeight:'45vh',objectFit:'contain'}}/>
          </a>:<p>暂无题图</p>}
          {Array.from({length:detail.data.materialCount??0},(_,i)=>{
            const url=imageUrl+'?material='+(i+1);
            return <a key={i} href={url} target="_blank" rel="noreferrer">
              <img src={url} alt={'临时答题补图 '+(i+1)} style={{width:'100%',maxHeight:'45vh',objectFit:'contain'}}/>
            </a>;
          })}
          <h3>题目文字</h3><RichText text={detail.data.question??'暂无识别结果'}/>
          <h3>最终答案</h3><RichText text={detail.data.answer??'暂无最终答案'}/>
          <ReviewHistory review={detail.data.review}/>
        </>}
      </Dialog>}
    </>;
}

export function TrackingList({onWatch,initialScene=''}:{onWatch:(id:string)=>void;initialScene?:string}) {
    return <ListPanel view="tracking" schema={ExamProgressPageSchema} endpoint="/admin/progress/page" label="学生进度" search="搜索学生或考试" initialScene={initialScene} scene hideOnlineSummary filters={[{key:'status',label:'答题状态',options:[{value:'',label:'全部状态'},{value:'in_progress',label:'进行中'},{value:'online',label:'在线'},{value:'attention',label:'待处理'},{value:'active',label:'处理中'},{value:'ended',label:'已结束'}]}]} render={(items,data)=><TrackingCardsBoard items={items} total={data.total} onlineTotal={data.onlineTotal} onWatch={onWatch}/>}/>;
}

export function AssignmentList({version,onWatch,onManage}:{version:number;onWatch:(id:string)=>void;onManage?:(id:string)=>void}) {
    return <ListPanel view="assignments" schema={ExamAssignmentPageSchema} endpoint="/admin/assignments/page" label="考试分配列表" params={{entryState:'1'}} search="搜索学生或考试" version={version} scene filters={[{key:'state',label:'分配状态',options:[{value:'',label:'全部状态'},{value:'available',label:'可进入'},{value:'upcoming',label:'待开始'},{value:'ended',label:'已结束'},{value:'expired',label:'已过期'},{value:'attention',label:'待处理'},{value:'revoked',label:'已撤回'}]}]} render={items=><div className="table-wrap"><table className="record-table"><thead><tr><th>学生</th><th>考试</th><th>时间</th><th>待处理</th><th>操作</th></tr></thead><tbody>{items.map(item=><tr key={item.id}><td>{item.studentName}</td><td className="record-wide" data-label="考试">{item.title}<span className={'badge assignment-status feedback-tone-'+assignmentDisplay(item).tone}>{assignmentDisplay(item).label}</span></td><td data-label="时间">{formatExamWindow(item.opensAt,item.closesAt)}</td><td data-label="待处理">{item.pendingReviewCount ? <span className="badge red">{item.pendingReviewCount}</span> : '—'}</td><td><button className="quiet" disabled={!item.attemptId} onClick={()=>{if(item.attemptId)onWatch(item.attemptId);}}>查看</button>{onManage&&<button className="quiet" onClick={()=>onManage(item.sittingId)}>人员与错题配置</button>}</td></tr>)}</tbody></table></div>}/>;
}

export function TemplateList({version,onUse,actions}:{version:number;onUse:(template:ExamTemplate)=>void;actions?:ReactNode}) {
    return <ListPanel view="templates" schema={ExamTemplatePageSchema} endpoint="/admin/templates/page" label="考试模板列表" search="搜索模板名称或标识" version={version} actions={actions} filters={[{key:'exam',label:'考试类型',options:[{value:'',label:'全部考试'},...Object.entries(EXAM_LABELS).map(([value,label])=>({value,label}))]}]} render={items=><div className="table-wrap"><table className="record-table"><thead><tr><th>模板</th><th>考试</th><th>版本</th><th>操作</th></tr></thead><tbody>{items.map(item=><tr key={item.id}><td>{item.title}<span className="table-sub">{item.code} · {item.modules.length} 个模块</span></td><td data-label="考试">{EXAM_LABELS[item.exam]}</td><td data-label="版本">{item.version}</td><td><button className="quiet" onClick={()=>onUse(item)}>新建场次</button></td></tr>)}</tbody></table></div>}/>;
}
