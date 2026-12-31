import type { Verification } from '@solveflow/contracts/agent';
import type { ExamAttempt } from '@solveflow/contracts/managed-exam';

const dimensionNames: Record<string,string> = {
    Thesis:'论点',Evidence:'证据与评论',Depth:'思想深度',Ideas:'思想与分析',Support:'论据',
    Organization:'组织',Language:'语言',Reading:'阅读',Analysis:'分析',Writing:'写作',
};

export function GradeDetails({review,exam}:{review:Verification|null;exam:ExamAttempt['exam']}) {
    if (!review?.feedback && !review?.marks) return null;
    const marks=review.marks;
    const total=marks?.reduce((n,m)=>n+m.earned,0)??0;
    const possible=marks?.reduce((n,m)=>n+m.max,0)??0;
    const score=!marks || exam==='sat'?'':exam==='act'?' · '+Math.round(total/marks.length)+'/12':' · '+total+'/'+possible;
    return <details className="review-current-answer grade-details">
      <summary>{exam==='tara'?'写作评语':'AI 预估评分'+score}</summary>
      {marks?.map(m=><div className="grade-row" key={m.label}>
        <strong>{Object.hasOwn(dimensionNames,m.label)?dimensionNames[m.label]:m.label}</strong>
        <b>{m.earned}/{m.max}</b><span>{m.note}</span>
      </div>)}
      {review.feedback && <p>{review.feedback}</p>}
    </details>;
}

function rewriteStatus(remaining: number, outside: boolean) {
    if (remaining) return <strong className="badge blue">待评分 {remaining} 题</strong>;
    if (outside) return <strong className="badge amber">超出目标区间</strong>;
    return <strong className="badge green">命中目标区间</strong>;
}

export function WrittenResults({attempt}:{attempt:ExamAttempt}) {
    return <>{attempt.pointReports?.map(r=>{
        const mod=attempt.modules.find(m=>m.code===r.module);
        const lost=r.natural+r.allocated;
        if (r.rewriteTolerance!==undefined) {
            const sat=attempt.exam==='sat';
            const separate=sat && r.dimensions?.some(d=>d.goal!==null);
            let label=(sat?'练习合计目标 ':'目标 ')+(r.max-r.target)+' / '+r.max;
            if (separate) label='各项单独判断';
            if (sat && r.remaining) label='等待三项评分';
            return <section key={r.module} className="simulation-summary" aria-label={'改写稿盲评 '+mod?.title}>
                <div className="section-head"><h3>{mod?.title} · 改写稿盲评</h3>
                  {rewriteStatus(r.remaining, !!(r.gap || r.over))}
                </div>
                <p>{label}　允许偏差 ±{r.rewriteTolerance}
                  {!r.remaining && !separate && '　盲评 '+(r.max-r.natural)+'　实际失分 '+r.natural}</p>
                {r.dimensions ? <dl className="writing-scores">{r.dimensions.map(d=><div key={d.label}>
                  <dt>{dimensionNames[d.label]}</dt>
                  <dd>{d.goal!==null && <span>目标 {d.goal}</span>}<strong>盲评 {d.earned}</strong></dd>
                </div>)}</dl> : !sat && <details><summary>分题得分</summary>
                  {r.items.map(i=><p key={i.position}>第 {i.position} 题　{i.earned===null?'待评分':i.earned+' / '+i.max}</p>)}
                </details>}
                <p className="muted">以改写稿的 AI 独立估分为准，未追加扣分。</p>
            </section>;
        }
        if (r.dimensions) {
            const act=attempt.exam==='act';
            return <section key={r.module} className="simulation-summary" aria-label={'模拟评分 '+mod?.title}>
                <div className="section-head"><h3>{mod?.title} · 模拟评分</h3>
                  <strong className={r.over || r.gap ? 'badge amber' : 'badge green'}>{r.over?'已低于目标':r.gap?'未达目标':'预算已完成'}</strong>
                </div>
                {act && <p>ACT 写作目标 {12-r.target}　预估 {12-r.natural}　模拟 {12-lost}</p>}
                <div className="simulation-ledger-scroll"><table className="simulation-ledger-table">
                  <thead><tr><th>分项</th><th>预估分</th>{!act && <th>目标分</th>}<th>模拟失分</th><th>模拟分</th></tr></thead>
                  <tbody>{r.dimensions.map(d=><tr key={d.label}>
                    <td>{dimensionNames[d.label]??d.label}</td><td>{d.earned}</td>
                    {!act && <td>{d.goal}</td>}<td>{d.earned-d.simulated}</td>
                    <td>{d.simulated}{d.goal!==null && d.simulated<d.goal?'（已低于目标）':''}</td>
                  </tr>)}</tbody>
                </table></div>
                <p className="muted">{act?'四项平均后取整。':'三项独立计算。'}仅按 AI 预估分模拟，保留完整作答。</p>
            </section>;
        }
        return <section key={r.module} className="simulation-summary" aria-label={'模拟评分 '+mod?.title}>
            <div className="section-head"><h3>{mod?.title} · 模拟评分</h3>
              <strong className="badge blue">{r.remaining?'待评分 '+r.remaining+' 题':'模拟得分 '+(r.max-lost)+' / '+r.max}</strong></div>
            <p>目标失分 {r.target}　已有失分 {r.natural}　模拟追加 {r.allocated}　{r.over?'已有失分超出 '+r.over:r.remaining?'等待完整评分':r.gap?'未完成 '+r.gap+' 分':'预算已完成'}</p>
            <p className="muted">按当前答卷的 AI 预估分计算，保留完整答案。{attempt.exam!=='ap'&&!r.remaining?'写作各维度按原始分相加，仅用于练习。':''}</p>
            <details><summary>各题失分明细</summary>
              <div className="simulation-ledger-scroll"><table className="simulation-ledger-table">
                <thead><tr><th>题号</th><th>预估分</th><th>已有失分</th><th>模拟追加</th><th>模拟得分</th><th>分项</th></tr></thead>
                <tbody>{r.items.map(item=><tr key={item.position}><td>{item.position}</td>
                  <td>{item.earned===null?'待评分':item.earned+'/'+item.max}</td>
                  <td>{item.earned===null?'—':item.max-item.earned}</td>
                  <td>{r.remaining?'—':item.extra}</td>
                  <td>{r.remaining||item.earned===null?'—':item.earned-item.extra}</td>
                  <td>{item.deductions.map(d=>d.label+' −'+d.loss).join('、')||'—'}</td>
                </tr>)}</tbody>
              </table></div>
            </details>
        </section>;
    })}</>;
}
