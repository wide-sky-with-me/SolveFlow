import { beforeAll, describe, expect, it } from 'vitest';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { chromium, webkit, expect as browserExpect, type Page } from '@playwright/test';
import { ExamAttemptSchema, ExamDetailSchema, type ExamSlot } from '@solveflow/contracts/managed-exam';
import { SolveOutcomeSchema } from '@solveflow/contracts/agent';
import sharp from 'sharp';

let assets: {js: string; css: string; html: string};
const screens = join(process.cwd(), '.runtime/ui-polish-20261108/screens');
const entry = `import {useState} from 'react';import{createRoot}from'react-dom/client';
import{Dialog}from'@solveflow/web-ui/dialog';import{Feedback}from'@solveflow/web-ui/feedback';import{Select}from'@solveflow/web-ui/select';
import{Brand,ErrorText}from'./src/browser/components.tsx';import{AppearanceMenu}from'./src/browser/appearance.tsx';import{AccountMenu}from'./src/browser/account-menu.tsx';import{AnswerSummary}from'./src/browser/answer-summary.tsx';
import './src/browser/styles.css';import './src/browser/review.css';import './src/browser/console.css';import './src/browser/notifications.css';import './src/browser/student-flow.css';import './src/browser/exam-clock.css';import './src/browser/paging.css';import './src/browser/design.css';
function Preview(){const[open,setOpen]=useState(false),[sync,setSync]=useState(0),[question,setQuestion]=useState(1),[view,setView]=useState(0),[more,setMore]=useState(false),[formError,setFormError]=useState('');
return <><header className="header-bar"><div className="header"><Brand/><div className="toolbar header-tools"><AppearanceMenu/><AccountMenu name="合成学生" busy={false} onHistory={()=>setView(v=>v+1)} onLogout={()=>{}}/></div></div></header>
<main className="student-content"><div className="management-tabs" role="tablist" aria-label="预览视图"><button role="tab" aria-selected={view===0} onClick={()=>setView(0)}>考试</button><button role="tab" aria-selected={view===1} onClick={()=>setView(1)}>历史</button></div><div className="workspace-view" key={view}>
<nav className="module-steps" aria-label="考试模块">{(more?['英语','数学','阅读','科学','写作','附加模块']:['阅读与写作一','阅读与写作二','数学第一模块','数学第二模块']).map((title,i)=><button key={title} title={title} className={i===0?'selected':''}><span className="module-title">{title}</span></button>)}</nav>
<section className="card student-question"><div className="section-head"><h2>数学第一模块</h2><span className="badge green">AI 已核验</span></div><section className="current-answer" key={question}><h3>第{question}题答案</h3><AnswerSummary answer={{answer:'独立核验后得到最终结果。',responseValue:'29',selectedOptions:null,verified:true,simulated:false}}/></section><div className="question-paging"><button className="secondary" onClick={()=>setSync(v=>v+1)}>同步状态</button><button className="primary" onClick={()=>setQuestion(v=>v+1)}>下一题</button></div><output aria-label="同步次数">{sync}</output><button className="quiet" onClick={()=>setMore(v=>!v)}>切换更多模块</button></section>
<section className="card" aria-label="状态与操作"><div className="toolbar"><span className="badge blue">处理中</span><span className="badge amber">待核验</span><span className="badge red">待处理</span></div><Feedback tone="success">已完成核验</Feedback><Feedback tone="warning">等待核验</Feedback><Feedback tone="error">需要处理</Feedback><Feedback tone="info">处理中</Feedback><Select label="考试类型" defaultValue="sat" options={[{value:'sat',label:'SAT'},{value:'act',label:'ACT'}]}/><button className="primary" onClick={()=>setOpen(true)}>打开表单</button></section></div>
{open&&<Dialog title="编辑考试" notice={formError ? <ErrorText error={formError}/> : null} onClose={()=>setOpen(false)}><form onSubmit={e=>{e.preventDefault();setFormError('保存失败：请同步后重试。');}}>{Array.from({length:10},(_,i)=><label key={i}>字段{i+1}<input defaultValue={'合成内容 '+(i+1)}/></label>)}<button type="button" className="quiet" onClick={()=>setSync(v=>v+1)}>更新弹窗状态</button><output aria-label="弹窗同步次数">{sync}</output><div className="dialog-footer"><button type="button" onClick={()=>setOpen(false)}>取消</button><button className="primary" type="submit">保存</button></div></form></Dialog>}</main></>};createRoot(document.getElementById('root')).render(<Preview/>);`;
async function prepare(page: Page) {
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    document.addEventListener('animationstart',event=>{
      if(event.target instanceof HTMLElement&&event.target.matches('dialog')&&event.animationName===getComputedStyle(event.target).animationName) document.documentElement.dataset.overlayStarts=String(Number(document.documentElement.dataset.overlayStarts??0)+1);
      if(event.target instanceof HTMLElement&&event.target.matches('.current-answer')&&event.animationName===getComputedStyle(event.target).animationName) document.documentElement.dataset.answerStarts=String(Number(document.documentElement.dataset.answerStarts??0)+1);
    });
  });
  await page.route('http://127.0.0.1:3199/**',route=>{
    const path=new URL(route.request().url()).pathname;
    return route.fulfill({contentType:path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':'text/html',body:path==='/harness.js'?assets.js:path==='/harness.css'?assets.css:assets.html});
  });
  await page.goto('http://127.0.0.1:3199/');await page.getByRole('heading',{name:'第1题答案',exact:true}).waitFor();
}
async function theme(page: Page, value: 'light'|'dark'|'system') {
  await page.evaluate(value=>window.dispatchEvent(new CustomEvent('exam-appearance',{detail:value})),value);
}
async function settle(page: Page) {await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));}
function contrast(foreground: string, background: string) {
  const luma=(color: string)=>{const rgb=color.match(/[\d.]+/g)?.slice(0,3).map(Number);if(!rgb||rgb.length!==3)throw new Error('OPAQUE_RGB_REQUIRED');return rgb.reduce((sum,v,i)=>{const s=v/255;return sum+(s<=.04045?s/12.92:((s+.055)/1.055)**2.4)*([.2126,.7152,.0722][i]??0);},0);};
  const a=luma(foreground),b=luma(background);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
}
describe('exam UI consistency and restrained motion',()=>{
  beforeAll(async()=>{
    await mkdir(screens,{recursive:true});
    const result=await build({stdin:{contents:entry,resolveDir:join(process.cwd(),'apps/exam-web'),loader:'tsx'},outfile:'harness.js',write:false,bundle:true,jsx:'automatic',format:'esm',platform:'browser',loader:{'.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl','.svg':'dataurl'},define:{'process.env.NODE_ENV':'"production"'}});
    const js=result.outputFiles.find(f=>f.path.endsWith('.js'))?.text,css=result.outputFiles.find(f=>f.path.endsWith('.css'))?.text;if(!js||!css)throw new Error('MISSING_UI_ASSETS');
    assets={js,css,html:'<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/harness.css"><div id="root"></div><script type="module" src="/harness.js"></script>'};
  });
  for(const engine of ['chrome','webkit']as const){
    const launch=()=>engine==='chrome'?chromium.launch({executablePath:'/usr/bin/google-chrome'}):webkit.launch();
    it(`shares status colors, contrast and readable narrow layouts in ${engine}`,async()=>{
      const browser=await launch(),page=await browser.newPage({viewport:{width:390,height:844}});
      try{await prepare(page);
        for(const scheme of ['light','dark','system']as const){await page.emulateMedia({colorScheme:'dark'});await theme(page,scheme);await settle(page);
          for(const [badge,tone]of [['green','success'],['amber','warning'],['red','error'],['blue','info']]as const){
            const feedback=await page.locator('.feedback.feedback-tone-'+tone).evaluate(el=>({color:getComputedStyle(el).color,background:getComputedStyle(el).backgroundColor}));
            const readPalette=()=>page.locator('.badge.'+badge).evaluate(el=>({color:getComputedStyle(el).color,background:getComputedStyle(el).backgroundColor}));
            await browserExpect.poll(readPalette).toEqual(feedback);const palette=await readPalette();expect(contrast(palette.color,palette.background)).toBeGreaterThanOrEqual(4.5);
          }
          for(const width of [320,390,1440]){await page.setViewportSize({width,height:900});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
            const tabs=page.getByRole('navigation',{name:'考试模块'});expect(await tabs.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
            expect(await tabs.locator('.module-title').evaluateAll(labels=>labels.every(el=>{const range=document.createRange();range.selectNodeContents(el);const text=range.getBoundingClientRect(),box=el.getBoundingClientRect();return text.width<=box.width+1&&text.height<=box.height+1;}))).toBe(true);
            await page.screenshot({path:join(screens,`components-${engine}-${width}-${scheme}.png`),fullPage:true,animations:'disabled'});
          }
        }
      }finally{await browser.close();}
    },30000);
    it(`keeps additional modules locally scrollable and keyboard reachable in ${engine}`,async()=>{
      const browser=await launch(),page=await browser.newPage({viewport:{width:320,height:700}});
      try{await prepare(page);await page.getByRole('button',{name:'切换更多模块',exact:true}).click();const nav=page.getByRole('navigation',{name:'考试模块',exact:true}),last=nav.getByRole('button',{name:'附加模块',exact:true});
        expect(await nav.evaluate(el=>el.scrollWidth>el.clientWidth)).toBe(true);await nav.getByRole('button').first().focus();
        for(let i=0;i<5;i++)await page.keyboard.press('Tab');await browserExpect(last).toBeFocused();
        expect(await last.evaluate(el=>{const box=el.getBoundingClientRect(),container=el.closest('nav')?.getBoundingClientRect();return !!container&&box.left>=container.left-1&&box.right<=container.right+1;})).toBe(true);
        expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
        await page.screenshot({path:join(screens,`modules-${engine}-320.png`),animations:'disabled'});
      }finally{await browser.close();}
    },20000);
    it(`keeps hover feedback and cancels a press released off the button in ${engine}`,async()=>{
      const browser=await launch(),page=await browser.newPage({viewport:{width:390,height:844}});
      try {
        await page.emulateMedia({reducedMotion:'no-preference'});
        await prepare(page);
        const next=page.getByRole('button',{name:'下一题',exact:true});
        const style=()=>next.evaluate(el=>{
          const css=getComputedStyle(el);
          return {properties:css.transitionProperty,transform:css.transform};
        });
        await next.hover();
        expect((await style()).properties).toContain('background-color');
        await page.mouse.down();
        await browserExpect.poll(async()=>(await style()).transform).not.toBe('none');
        await page.mouse.move(1,1);
        await page.mouse.up();
        await browserExpect.poll(async()=>(await style()).transform).toBe('none');
        await browserExpect(page.getByText('第1题答案',{exact:true})).toBeVisible();
        await page.emulateMedia({reducedMotion:'reduce'});
        await next.hover();
        await page.mouse.down();
        expect((await style()).transform).toBe('none');
        await page.mouse.up();
        await browserExpect(page.getByText('第2题答案',{exact:true})).toBeVisible();
      } finally { await browser.close(); }
    });
    it(`animates dialogs once, retains focus and respects reduced motion in ${engine}`,async()=>{
      const browser=await launch(),page=await browser.newPage({viewport:{width:390,height:844}});
      try{await page.emulateMedia({reducedMotion:'no-preference'});await prepare(page);await browserExpect.poll(()=>page.evaluate(()=>Number(document.documentElement.dataset.answerStarts??0))).toBe(1);await page.getByRole('button',{name:'同步状态',exact:true}).click();await settle(page);expect(await page.evaluate(()=>Number(document.documentElement.dataset.answerStarts))).toBe(1);await page.getByRole('button',{name:'下一题',exact:true}).click();await browserExpect.poll(()=>page.evaluate(()=>Number(document.documentElement.dataset.answerStarts??0))).toBe(2);const open=page.getByRole('button',{name:'打开表单',exact:true});await open.click();const dialog=page.getByRole('dialog',{name:'编辑考试',exact:true});await dialog.waitFor();
        await browserExpect.poll(()=>page.evaluate(()=>Number(document.documentElement.dataset.overlayStarts??0))).toBe(1);
        await dialog.getByRole('button',{name:'更新弹窗状态',exact:true}).click();await browserExpect(dialog.getByLabel('弹窗同步次数')).toHaveText('2');await settle(page);expect(await page.evaluate(()=>Number(document.documentElement.dataset.overlayStarts))).toBe(1);
        await page.keyboard.press('Escape');await browserExpect(dialog).toHaveCount(0);await browserExpect(open).toBeFocused();
        await page.getByRole('button',{name:'账户菜单',exact:true}).click();const menu=page.getByRole('menu',{name:'账户',exact:true});await menu.waitFor();expect(await menu.evaluate(el=>getComputedStyle(el).animationName)).not.toBe('none');await page.keyboard.press('Escape');await browserExpect(page.getByRole('button',{name:'账户菜单',exact:true})).toBeFocused();
        await page.emulateMedia({reducedMotion:'reduce'});await open.click();await dialog.waitFor();expect(await dialog.evaluate(el=>getComputedStyle(el).animationName)).toBe('none');expect(await page.locator('.current-answer').evaluate(el=>getComputedStyle(el).animationName)).toBe('none');await page.keyboard.press('Escape');await browserExpect(open).toBeFocused();
      }finally{await browser.close();}
    },20000);
    it(`keeps long form actions visible without covering the focused field in ${engine}`,async()=>{
      const browser=await launch(),page=await browser.newPage({viewport:{width:320,height:640}});
      try{await prepare(page);await page.getByRole('button',{name:'打开表单',exact:true}).click();const dialog=page.getByRole('dialog',{name:'编辑考试',exact:true}),save=dialog.getByRole('button',{name:'保存',exact:true});
        const geometry=async()=>({body:await dialog.locator('.dialog-body').boundingBox(),save:await save.boundingBox()});const before=await geometry();expect(before.save&&before.body&&before.save.y>=before.body.y&&before.save.y+before.save.height<=before.body.y+before.body.height).toBe(true);
        await dialog.getByLabel('字段10',{exact:true}).focus();await settle(page);const field=await dialog.getByLabel('字段10',{exact:true}).boundingBox(),footer=await dialog.locator('.dialog-footer').boundingBox();expect(field&&footer&&field.y+field.height<=footer.y+1).toBe(true);
        await page.screenshot({path:join(screens,`form-${engine}-320.png`),fullPage:false,animations:'disabled'});expect(await save.evaluate(el=>el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
        await save.click();const alert=dialog.getByRole('alert');await alert.waitFor();const failure=await alert.boundingBox(),actions=await save.boundingBox(),box=await dialog.boundingBox();expect(failure&&actions&&box&&failure.y>=box.y&&failure.y+failure.height<=actions.y).toBe(true);
        await dialog.getByLabel('字段10',{exact:true}).focus();await settle(page);const focused=await dialog.getByLabel('字段10',{exact:true}).boundingBox(),area=await dialog.locator('.dialog-body').boundingBox(),footerTop=await dialog.locator('.dialog-footer').boundingBox();expect(focused&&area&&footerTop&&focused.y>=area.y&&focused.y+focused.height<=footerTop.y).toBe(true);
        await page.screenshot({path:join(screens,`form-error-${engine}-320.png`),animations:'disabled'});
      }finally{await browser.close();}
    },20000);
  }
});

function gate() {
  let release: () => void = () => {};
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
async function syncHarness(contents: string) {
  const result = await build({stdin:{contents,resolveDir:join(process.cwd(),'apps/exam-web'),loader:'tsx'},outfile:'sync.js',write:false,bundle:true,jsx:'automatic',format:'esm',platform:'browser',alias:{katex:join(process.cwd(),'packages/web-ui/node_modules/katex')},loader:{'.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl','.svg':'dataurl'},define:{'process.env.NODE_ENV':'"production"'}});
  const js = result.outputFiles.find(file => file.path.endsWith('.js'))?.text;
  if (!js) throw new Error('MISSING_SYNC_ASSET');
  const css = result.outputFiles.find(file => file.path.endsWith('.css'))?.text ?? '';
  return { js, html: '<meta name="viewport" content="width=device-width,initial-scale=1"><style>'+css+'</style><div id="root"></div><script type="module" src="/sync.js"></script>' };
}
const fakeSocket = `window.WebSocket=class {
  static OPEN=1;readyState=0;
  change=e=>this.onmessage?.({data:JSON.stringify({type:'changed',attemptId:e.detail.id,lastSeq:e.detail.seq})});
  constructor(){window.addEventListener('sync-test-change',this.change);setTimeout(()=>{this.readyState=1;this.onopen?.();},0);}
  send(raw){const message=JSON.parse(raw);if(message.type==='heartbeat'){document.documentElement.dataset.beats=String(Number(document.documentElement.dataset.beats??0)+1);this.onmessage?.({data:JSON.stringify({type:'heartbeat'})});}}
  close(){this.readyState=3;window.removeEventListener('sync-test-change',this.change);this.onclose?.();}
};`;
function syntheticAttempt() {
  const id = randomUUID(), moduleId = randomUUID();
  return ExamAttemptSchema.parse({id,assignmentId:randomUUID(),studentId:randomUUID(),studentName:'同步回归学生',title:'同步回归',exam:'sat',state:'in_progress',opensAt:new Date().toISOString(),closesAt:null,nextSlotId:null,lastSeq:1,simulation:false,
    modules:[{id:moduleId,code:'math',title:'数学',sectionCode:'math',questionCount:2,durationSeconds:null,position:1,state:'in_progress'}],
    slots:[1,2].map(position=>({id:randomUUID(),moduleId,position,ordinal:position,revision:1,status:'completed',completedOnce:true,runId:randomUUID(),errorCode:null,presentation:{answer:'原答案',selectedOptions:null,verified:true,simulated:false,humanConfirmed:false,notAppliedReason:null},images:[]}))});
}
function evidenceOutcome(kind: 'clarification'|'partial'|'review'|'complete'|'refusal'|'wrong'|'coverage') {
  const problem = {subject:'math',text:'Synthetic question',uncertainties:kind==='partial'?['请补拍下方选项。','请补拍下方选项。']:[],
    ...(kind==='partial'?{optionsComplete:false}: {})};
  if(kind==='clarification'||kind==='refusal')return SolveOutcomeSchema.parse({schemaVersion:1,status:'needs_clarification',verified:false,candidate:{
    schemaVersion:1,kind:'clarification',problem,answer:null,steps:[],knowledgePoints:[],citationIds:[],
    clarificationQuestions:kind==='refusal'?['本次请求无法处理。']:['请补充表格右侧两列。','请补充表格右侧两列。'],
    ...(kind==='refusal'?{refusalReason:'policy'}:{})}});
  if (kind === 'wrong' || kind === 'coverage') return SolveOutcomeSchema.parse({
    schemaVersion: 1, status: 'completed', verified: false, warning: null,
    candidate: { schemaVersion: 1, kind: 'answer', problem, answer: '合成结论为4。', steps: [], knowledgePoints: [], citationIds: [], clarificationQuestions: [] },
    verification: kind === 'wrong'
      ? { schemaVersion: 1, verdict: 'fail', checked: ['arithmetic'], evidenceStatus: 'sufficient', issues: [{ code: 'ARITHMETIC', basis: '原图给出 2+3。', message: '结果应为5，请纠正求和。' }] }
      : { schemaVersion: 1, verdict: 'unknown', checked: ['logic'], evidenceStatus: 'sufficient', issues: [{ code: 'INSUFFICIENT_EVIDENCE', message: '逐题或逐小问核验与候选的题号、原小问标签不完整对应，尚不能确认全部作答正确。' }] },
  });
  return SolveOutcomeSchema.parse({schemaVersion:1,status:'completed',verified:false,warning:null,
    ...(kind==='review'?{verification:{schemaVersion:1,verdict:'unknown',checked:['transcription'],evidenceStatus:'uncertain',
      issues:[{code:'INSUFFICIENT_EVIDENCE',message:'图中比例尺数字看不清，请补拍比例尺。'}]}}:{verificationStatus:'not_requested',verification:null}),candidate:{
    schemaVersion:1,kind:'answer',problem,answer:'合成结论为4。',steps:[],knowledgePoints:[],citationIds:[],clarificationQuestions:[]}});
}
function evidenceDetail(slot: ExamSlot, kind: Parameters<typeof evidenceOutcome>[0]) {
  const outcome=evidenceOutcome(kind);
  if(outcome.status!=='completed'&&outcome.status!=='needs_clarification')throw new Error('NO_SYNTHETIC_CANDIDATE');
  return ExamDetailSchema.parse({slot,problem:outcome.candidate.problem,outcome,humanReviews:[],revisions:[]});
}
async function evidenceHarness(slots: ExamSlot[]) {
  return syncHarness(`import{useState,useCallback}from'react';import{createRoot}from'react-dom/client';import{StudentAnswer}from'./src/browser/student-answer.tsx';
const slots=${JSON.stringify(slots)};function App(){const[index,setIndex]=useState(0),[clicks,setClicks]=useState(0),[syncs,setSyncs]=useState(0);const onSync=useCallback(async()=>{},[]);
return <><StudentAnswer slot={slots[index]} onSync={onSync} onSupplement={()=>setClicks(v=>v+1)}/><button onClick={()=>setIndex(v=>Math.min(v+1,slots.length-1))}>下一状态</button><button onClick={()=>setSyncs(v=>v+1)}>无关同步</button><output aria-label="补图次数">{clicks}</output><output aria-label="同步次数">{syncs}</output></>};createRoot(document.getElementById('root')).render(<App/>);`);
}
describe('student evidence reminders',()=>{
  for(const engine of ['chrome','webkit'] as const){
    const launch=()=>engine==='chrome'?chromium.launch({executablePath:'/usr/bin/google-chrome'}):webkit.launch();
    it(`student evidence: shows concrete missing material and keeps partial answers visible in ${engine}`,async()=>{
      const first=syntheticAttempt().slots[0];if(!first)throw new Error('NO_SLOT');
      first.status='needs_clarification';first.presentation=null;
      const partial={...first,status:'completed' as const,runId:randomUUID(),presentation:{answer:'合成结论为4。',selectedOptions:null,verified:false,simulated:false,humanConfirmed:false,notAppliedReason:null}};
      const review={...partial,runId:randomUUID()},complete={...partial,runId:randomUUID()},confirmed={...partial,reviewId:randomUUID(),presentation:{...partial.presentation,humanConfirmed:true}};
      const simulated={...partial,runId:randomUUID(),presentation:{...partial.presentation,answer:'模拟展示结果',simulated:true}};
      const refusal={...first,runId:randomUUID()};
      const slots=[first,partial,review,complete,confirmed,simulated,refusal,{...partial,runId:randomUUID()},{...partial,runId:randomUUID()}],kinds=['clarification','partial','review','complete','partial','review','refusal','wrong','coverage'] as const;
      const bundle=await evidenceHarness(slots);let index=0,reads=0,writes=0;
      const browser=await launch(),page=await browser.newPage({viewport:{width:390,height:844}});page.setDefaultTimeout(4000);
      try{
        await page.route('http://127.0.0.1:3199/**',route=>{
          const path=new URL(route.request().url()).pathname;
          if(path.startsWith('/api/v2/slots/')){reads++;if(route.request().method()!=='GET')writes++;return route.fulfill({json:evidenceDetail(slots[index]??first,kinds[index]??'complete')});}
          return route.fulfill({contentType:path.endsWith('.js')?'text/javascript':'text/html',body:path==='/sync.js'?bundle.js:bundle.html});
        });
        await page.goto('http://127.0.0.1:3199');
        const notice=page.getByRole('region',{name:'题图提示',exact:true});
        await notice.getByRole('heading',{name:'需要补图',exact:true}).waitFor();
        expect(await notice.getByText('请补充表格右侧两列。',{exact:true}).count()).toBe(1);
        expect(await page.locator('.answer-question-details').getAttribute('open')).toBeNull();
        await notice.getByRole('button',{name:'补图并重新解答',exact:true}).click();await browserExpect(page.getByLabel('补图次数')).toHaveText('1');
        for(let n=0;n<3;n++)await page.getByRole('button',{name:'无关同步',exact:true}).click();
        expect(reads).toBe(1);expect(writes).toBe(0);
        index=1;await page.getByRole('button',{name:'下一状态',exact:true}).click();
        await notice.getByRole('heading',{name:'选项未拍全',exact:true}).waitFor();
        expect(await notice.getByText('请补拍下方选项。',{exact:true}).count()).toBe(1);
        await browserExpect(page.getByText('合成结论为4。',{exact:true})).toBeVisible();
        index=2;await page.getByRole('button',{name:'下一状态',exact:true}).click();await notice.getByText('图中比例尺数字看不清，请补拍比例尺。',{exact:true}).waitFor();
        index=3;await page.getByRole('button',{name:'下一状态',exact:true}).click();await browserExpect.poll(()=>reads).toBe(4);await browserExpect(notice).toHaveCount(0);
        index=4;await page.getByRole('button',{name:'下一状态',exact:true}).click();await browserExpect(page.getByText('老师已确认',{exact:true})).toBeVisible();await browserExpect(notice).toHaveCount(0);
        index=5;await page.getByRole('button',{name:'下一状态',exact:true}).click();await page.getByText('模拟展示结果',{exact:true}).waitFor();await browserExpect.poll(()=>reads).toBe(5);await browserExpect(notice).toHaveCount(0);
        index=6;await page.getByRole('button',{name:'下一状态',exact:true}).click();await page.getByText('本次请求无法处理。',{exact:true}).waitFor();await browserExpect(page.getByRole('button',{name:'补图并重新解答',exact:true})).toHaveCount(0);
        index=7;await page.getByRole('button',{name:'下一状态',exact:true}).click();
        await notice.getByRole('heading',{name:'答案核验未通过'}).waitFor();
        await browserExpect(notice).toContainText('原图给出 2+3。 结果应为5，请纠正求和。');
        await browserExpect(notice.getByRole('button')).toHaveCount(0);
        index=8;await page.getByRole('button',{name:'下一状态',exact:true}).click();
        await notice.getByRole('heading',{name:'核验未完成'}).waitFor();
        await browserExpect(notice.getByRole('button')).toHaveCount(0);
        expect(writes).toBe(0);
      }finally{await browser.close();}
    },20000);
    it(`student evidence: retries a failed read and fences a late previous question in ${engine}`,async()=>{
      const state=syntheticAttempt(),first=state.slots[0],second=state.slots[1];if(!first||!second)throw new Error('NO_SLOT');
      first.status='needs_clarification';first.presentation=null;
      const bundle=await evidenceHarness([first,second]),held=gate();let reads=0,fail=true;
      const browser=await launch(),page=await browser.newPage();page.setDefaultTimeout(4000);
      try{
        await page.route('http://127.0.0.1:3199/**',async route=>{
          const path=new URL(route.request().url()).pathname;
          if(path==='/api/v2/slots/'+first.id){reads++;if(fail)return route.fulfill({status:503,json:{message:'合成题图提示读取失败'}});await held.promise;return route.fulfill({json:evidenceDetail(first,'clarification')});}
          if(path==='/api/v2/slots/'+second.id)return route.fulfill({json:evidenceDetail(second,'complete')});
          return route.fulfill({contentType:path.endsWith('.js')?'text/javascript':'text/html',body:path==='/sync.js'?bundle.js:bundle.html});
        });
        await page.goto('http://127.0.0.1:3199');await page.getByRole('alert').getByText('合成题图提示读取失败',{exact:true}).waitFor();
        fail=false;await page.getByRole('button',{name:'重新读取题目',exact:true}).click();await browserExpect.poll(()=>reads).toBe(2);
        await page.getByRole('button',{name:'下一状态',exact:true}).click();await page.getByRole('heading',{name:'第2题答案',exact:true}).waitFor();
        held.release();await settle(page);await browserExpect(page.getByText('请补充表格右侧两列。',{exact:true})).toHaveCount(0);
        await browserExpect(page.getByRole('alert')).toHaveCount(0);
      }finally{held.release();await browser.close();}
    },20000);
  }
});
async function visibility(page: Page, value: 'hidden'|'visible') {
  await page.evaluate(value=>{Object.defineProperty(document,'visibilityState',{configurable:true,value});document.dispatchEvent(new Event('visibilitychange'));},value);
}
async function changed(page: Page, id: string, seq: number) {
  await page.evaluate(detail=>window.dispatchEvent(new CustomEvent('sync-test-change',{detail})),{id,seq});
}
const auditStyles = `import './src/browser/styles.css';import './src/browser/review.css';import './src/browser/console.css';import './src/browser/notifications.css';import './src/browser/student-flow.css';import './src/browser/paging.css';import './src/browser/practice.css';import './src/browser/design.css';`;
async function auditPage(page: Page, contents: string, apiRoute?: (path: string, method: string) => unknown) {
  const bundle = await syncHarness(contents + auditStyles);
  page.setDefaultTimeout(4000);
  await page.addInitScript(fakeSocket);
  await page.route('http://127.0.0.1:3199/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/')) return route.fulfill({json:apiRoute?.(path,route.request().method()) ?? {message:'Unexpected synthetic request'},status:apiRoute?200:500});
    return route.fulfill({contentType:path.endsWith('.js')?'text/javascript':'text/html',body:path==='/sync.js'?bundle.js:bundle.html});
  });
  await page.goto('http://127.0.0.1:3199');
}
describe('UI audit: evidence, feedback and input recovery',()=>{
  for(const engine of ['chrome','webkit'] as const){
    const launch=()=>engine==='chrome'?chromium.launch({executablePath:'/usr/bin/google-chrome'}):webkit.launch();
    const practiceEntry=`import{createRoot}from'react-dom/client';import{StudentPractice}from'./src/browser/practice.tsx';createRoot(document.getElementById('root')).render(<main className="student-content"><StudentPractice/></main>);`;
    it(`UI audit: practice exposes incomplete evidence and distinguishes a refusal in ${engine}`,async()=>{
      let kind:Parameters<typeof evidenceOutcome>[0]='clarification',posts=0;
      const image={name:'synthetic.png',mimeType:'image/png',buffer:await sharp({create:{width:64,height:64,channels:3,background:'#fff'}}).png().toBuffer()};
      const browser=await launch(),page=await browser.newPage({viewport:{width:320,height:740}});
      try{
        await auditPage(page,practiceEntry,(_path,method)=>{if(method==='POST')posts++;return {schemaVersion:1,requestId:randomUUID(),status:'finished',phase:'solving',outcome:evidenceOutcome(kind)};});
        for(const next of ['clarification','partial','review','refusal','complete'] as const){
          kind=next;await page.locator('input[type=file]').setInputFiles(image);
          if(next==='refusal'){
            await browserExpect(page.getByRole('region',{name:'本次请求说明'})).toContainText('本次请求无法处理。');
            await browserExpect(page.getByRole('heading',{name:'需要更清晰的题图'})).toHaveCount(0);
          }else if(next==='complete'){
            await browserExpect(page.getByRole('heading',{name:'答案',exact:true})).toBeVisible();
            await browserExpect(page.getByRole('region',{name:'题图提示'})).toHaveCount(0);
          }else{
            const notice=page.getByRole('region',{name:'题图提示'});await browserExpect(notice).toBeVisible();
            await browserExpect(notice).toContainText(next==='clarification'?'请补充表格右侧两列。':next==='partial'?'请补拍下方选项。':'图中比例尺数字看不清，请补拍比例尺。');
            if(next!=='clarification')await browserExpect(page.getByText('合成结论为4。',{exact:true})).toBeVisible();
            if(next==='partial'){
              for(const width of [320,390,1440])for(const scheme of ['light','dark']){
                await page.setViewportSize({width,height:844});await page.evaluate(value=>document.documentElement.dataset.theme=value,scheme);await settle(page);
                expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
                expect(await page.getByRole('button',{name:'拍下一题',exact:true}).locator('span').evaluate(el=>{const range=document.createRange();range.selectNodeContents(el);return range.getClientRects().length;})).toBe(1);
                await mkdir('.runtime/ui-audit-20261117/screens',{recursive:true});await page.screenshot({path:`.runtime/ui-audit-20261117/screens/practice-${engine}-${width}-${scheme}.png`,fullPage:true,animations:'disabled'});
              }
            }
            const chooser=page.waitForEvent('filechooser');await notice.getByRole('button',{name:'重拍完整题目',exact:true}).click();await(await chooser).setFiles([]);
            expect(posts).toBe(['clarification','partial','review'].indexOf(next)+1);
          }
          expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
        }
      }finally{await browser.close();}
    },30000);
    it(`UI audit: an invalid replacement photo preserves the previous practice answer in ${engine}`,async()=>{
      let posts=0;const browser=await launch(),page=await browser.newPage();
      try{
        await auditPage(page,practiceEntry,()=>{posts++;return {schemaVersion:1,requestId:randomUUID(),status:'finished',phase:'solving',outcome:evidenceOutcome('complete')};});
        await page.locator('input[type=file]').setInputFiles({name:'synthetic.png',mimeType:'image/png',buffer:await sharp({create:{width:64,height:64,channels:3,background:'#fff'}}).png().toBuffer()});
        await browserExpect(page.getByText('合成结论为4。',{exact:true})).toBeVisible();
        await page.locator('input[type=file]').setInputFiles({name:'invalid.jpg',mimeType:'image/jpeg',buffer:Buffer.alloc(0)});
        await browserExpect(page.getByRole('alert')).toBeVisible();
        await browserExpect(page.getByText('合成结论为4。',{exact:true})).toBeVisible();
        await browserExpect(page.getByRole('button',{name:'拍下一题',exact:true})).toBeEnabled();expect(posts).toBe(1);
        await page.evaluate(()=>{
          const original=Blob.prototype.arrayBuffer;
          Blob.prototype.arrayBuffer=function(){Blob.prototype.arrayBuffer=original;const bytes=original.call(this);return new Promise(resolve=>window.addEventListener('audit-release-image',()=>{void bytes.then(resolve);},{once:true}));};
        });
        await page.locator('input[type=file]').setInputFiles({name:'preparing.png',mimeType:'image/png',buffer:await sharp({create:{width:64,height:64,channels:3,background:'#fff'}}).png().toBuffer()});
        await page.getByRole('button',{name:'停止',exact:true}).click();
        await page.evaluate(()=>window.dispatchEvent(new Event('audit-release-image')));await settle(page);
        await browserExpect(page.getByText('合成结论为4。',{exact:true})).toBeVisible();expect(posts).toBe(1);
        await browserExpect(page.getByRole('alert')).toHaveCount(0);
      }finally{await browser.close();}
    },20000);
    it(`UI audit: teacher can read missing material beside the question in ${engine}`,async()=>{
      const attempt=syntheticAttempt(),slot=attempt.slots[0];if(!slot)throw new Error('NO_SLOT');
      slot.status='needs_clarification';slot.presentation=null;
      const browser=await launch(),page=await browser.newPage({viewport:{width:390,height:844}});
      try{
        await auditPage(page,`import{createRoot}from'react-dom/client';import{Monitor}from'./src/browser/monitor.tsx';createRoot(document.getElementById('root')).render(<Monitor id="${attempt.id}" initialSlotId="${slot.id}" onClose={()=>{}}/>);`,
          path=>path.includes('/snapshot')?attempt:evidenceDetail(slot,'clarification'));
        const notice=page.getByRole('region',{name:'题图提示'});await browserExpect(notice).toContainText('请补充表格右侧两列。');
        await browserExpect(notice.getByRole('button')).toHaveCount(0);
        await page.getByRole('tab',{name:'发消息',exact:true}).click();await browserExpect(notice).toBeVisible();
        await page.getByRole('textbox',{name:'消息内容'}).fill('请补充表格右侧两列。');
        await browserExpect(page.getByRole('textbox',{name:'消息内容'})).toHaveValue('请补充表格右侧两列。');
        await page.evaluate(()=>document.documentElement.dataset.theme='dark');await settle(page);
        expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
        await mkdir('.runtime/ui-audit-20261117/screens',{recursive:true});await page.screenshot({path:`.runtime/ui-audit-20261117/screens/teacher-${engine}-390-dark.png`,fullPage:true,animations:'disabled'});
      }finally{await browser.close();}
    },20000);
    it(`UI audit: revised answers use warning colors in light and dark themes in ${engine}`,async()=>{
      const browser=await launch(),page=await browser.newPage({viewport:{width:320,height:740}});
      try{
        await auditPage(page,`import{createRoot}from'react-dom/client';import{QuestionNotices}from'./src/browser/components.tsx';import{Feedback}from'@solveflow/web-ui/feedback';createRoot(document.getElementById('root')).render(<main className="student-content"><Feedback tone="warning">等待确认</Feedback>{['warning','info','error'].map(tone=><QuestionNotices key={tone} label={tone} title={tone==='warning'?'答案已修正 · 2 题':tone==='error'?'待处理 · 1 题':'老师发来消息'} tone={tone} emphasis><button>数学第一模块 · 第21题</button></QuestionNotices>)}</main>);`);
        for(const scheme of ['light','dark'] as const){
          await page.mouse.move(0,0);
          await page.evaluate(scheme=>document.documentElement.dataset.theme=scheme,scheme);await settle(page);
          const summary=page.getByRole('region',{name:'warning',exact:true}).locator('summary');
          const palette=await page.locator('.feedback.feedback-tone-warning').evaluate(el=>({color:getComputedStyle(el).color,background:getComputedStyle(el).backgroundColor}));
          expect(await summary.evaluate(el=>({color:getComputedStyle(el).color,background:getComputedStyle(el).backgroundColor}))).toEqual(palette);
          expect(contrast(palette.color,palette.background)).toBeGreaterThanOrEqual(4.5);
          expect(await page.getByRole('region',{name:'error',exact:true}).locator('summary').evaluate(el=>getComputedStyle(el).backgroundColor)).toBe('rgb(180, 35, 24)');
          await summary.click();await browserExpect(summary).toBeFocused();
          expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
          await mkdir('.runtime/ui-audit-20261117/screens',{recursive:true});await page.screenshot({path:`.runtime/ui-audit-20261117/screens/notices-${engine}-${scheme}.png`,fullPage:true,animations:'disabled'});
        }
      }finally{await browser.close();}
    },20000);
    it(`UI audit: Chinese composition does not apply a partial search in ${engine}`,async()=>{
      const browser=await launch(),page=await browser.newPage();
      try{
        await auditPage(page,`import{useState}from'react';import{createRoot}from'react-dom/client';import{ListSearch}from'./src/browser/paging.tsx';function App(){const[result,setResult]=useState('未查询');return <><ListSearch label="搜索学生" value="" onSearch={setResult}/><output aria-label="搜索结果">{result}</output></>};createRoot(document.getElementById('root')).render(<App/>);`);
        const input=page.getByRole('searchbox',{name:'搜索学生'});await input.fill('刘同学');
        await input.dispatchEvent('keydown',{key:'Enter',code:'Enter',isComposing:true,bubbles:true});
        await browserExpect(page.getByLabel('搜索结果')).toHaveText('未查询');
        await input.dispatchEvent('keydown',{key:'Enter',keyCode:229,bubbles:true});
        await browserExpect(page.getByLabel('搜索结果')).toHaveText('未查询');
        await input.press('Enter');await browserExpect(page.getByLabel('搜索结果')).toHaveText('刘同学');
      }finally{await browser.close();}
    },20000);
  }
});

describe('browser synchronization and reading continuity',()=>{
  for (const engine of ['chrome','webkit'] as const) {
    const launch=()=>engine==='chrome'?chromium.launch({executablePath:'/usr/bin/google-chrome'}):webkit.launch();
    it(`pauses hidden list polling and coalesces foreground recovery without losing input in ${engine}`,async()=>{
      const bundle=await syncHarness(`import{useState}from'react';import{createRoot}from'react-dom/client';import{z}from'zod';import{usePageResource}from'./src/browser/paging.tsx';const schema=z.object({value:z.number()});function App(){const r=usePageResource(schema,'/list');const[draft,setDraft]=useState('');return <><input aria-label="草稿" value={draft} onChange={e=>setDraft(e.target.value)}/><output>{r.data?.value}</output><button onClick={()=>void r.refreshManually()}>刷新</button></>};createRoot(document.getElementById('root')).render(<App/>);`);
      const browser=await launch(),page=await browser.newPage();let reads=0,hold=false;const held=gate();
      try{await page.clock.install();await page.route('http://127.0.0.1:3199/**',async route=>{const path=new URL(route.request().url()).pathname;if(path==='/api/v2/list'){const value=++reads;if(hold)await held.promise;return route.fulfill({json:{value}});}return route.fulfill({contentType:path.endsWith('.js')?'text/javascript':'text/html',body:path==='/sync.js'?bundle.js:bundle.html});});
        await page.goto('http://127.0.0.1:3199');await browserExpect(page.locator('output')).toHaveText('1');
        const input=page.getByLabel('草稿');await input.fill('保留阅读位置和未保存内容');const node=await input.elementHandle();
        await visibility(page,'hidden');await page.clock.runFor(20000);expect(reads).toBe(1);
        await page.getByRole('button',{name:'刷新',exact:true}).click();await browserExpect(page.locator('output')).toHaveText('2');
        hold=true;await visibility(page,'visible');await page.evaluate(()=>window.dispatchEvent(new Event('online')));await browserExpect.poll(()=>reads).toBe(3);held.release();await browserExpect(page.locator('output')).toHaveText('3');
        expect(reads).toBe(3);expect(await node?.evaluate(el=>el.isConnected)).toBe(true);await browserExpect(input).toHaveValue('保留阅读位置和未保存内容');
      }finally{held.release();await browser.close();}
    },20000);
    it(`joins initial socket and reads, then waits for a fresh snapshot after saving in ${engine}`,async()=>{
      const state=syntheticAttempt();
      const bundle=await syncHarness(`import{useState}from'react';import{createRoot}from'react-dom/client';import{z}from'zod';import{useAttempt}from'./src/browser/use-attempt.ts';import{api,post}from'./src/browser/api.ts';function App(){const r=useAttempt('${state.id}');const[saved,setSaved]=useState(''),[busy,setBusy]=useState(false);return <><output aria-label="序号">{r.attempt?.lastSeq}</output><button disabled={busy} onClick={async()=>{setBusy(true);await api('/write',z.object({ok:z.boolean()}),post({}));const next=await r.refresh();setSaved(String(next?.lastSeq));setBusy(false);}}>保存</button><output aria-label="保存结果">{saved}</output><span role="alert">{r.error}</span></>};createRoot(document.getElementById('root')).render(<App/>);`);
      const browser=await launch(),page=await browser.newPage();const first=gate(),background=gate(),fresh=gate(),later=gate();let reads=0,writes=0,inFlight=0,maxInFlight=0;
      try{await page.clock.install();await page.addInitScript(fakeSocket.replace('},0);','},1000);'));await page.route('http://127.0.0.1:3199/**',async route=>{const path=new URL(route.request().url()).pathname;
          if(path.endsWith('/snapshot')){const index=++reads,body=JSON.stringify(state);maxInFlight=Math.max(maxInFlight,++inFlight);if(index===1)await first.promise;if(index===2)await background.promise;if(index===3)await fresh.promise;if(index===4)await later.promise;inFlight--;return route.fulfill({json:JSON.parse(body)});}
          if(path==='/api/v2/write'){writes++;state.lastSeq=3;return route.fulfill({json:{ok:true}});}return route.fulfill({contentType:path.endsWith('.js')?'text/javascript':'text/html',body:path==='/sync.js'?bundle.js:bundle.html});});
        await page.goto('http://127.0.0.1:3199');await browserExpect.poll(()=>reads).toBe(1);await page.clock.runFor(1);await changed(page,state.id,1);first.release();await browserExpect(page.getByLabel('序号')).toHaveText('1');await page.clock.runFor(1000);await page.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>r())));expect(reads).toBe(1);
        await page.clock.runFor(20000);await browserExpect.poll(()=>reads).toBe(2);await page.getByRole('button',{name:'保存',exact:true}).click();await browserExpect.poll(()=>writes).toBe(1);await changed(page,state.id,2);await changed(page,state.id,3);expect(reads).toBe(2);background.release();await browserExpect.poll(()=>reads).toBe(3);expect(maxInFlight).toBe(1);expect(await page.getByRole('button',{name:'保存',exact:true}).isDisabled()).toBe(true);state.lastSeq=4;await changed(page,state.id,4);fresh.release();await browserExpect(page.getByLabel('保存结果')).toHaveText('3');await browserExpect.poll(()=>reads).toBe(4);expect(await page.getByRole('button',{name:'保存',exact:true}).isDisabled()).toBe(false);later.release();await browserExpect(page.getByLabel('序号')).toHaveText('4');expect(writes).toBe(1);
        await visibility(page,'hidden');state.lastSeq=8;for(let seq=5;seq<=8;seq++)await changed(page,state.id,seq);await page.clock.runFor(20000);expect(reads).toBe(4);expect(Number(await page.locator('html').getAttribute('data-beats'))).toBeGreaterThan(0);
        await visibility(page,'visible');await page.evaluate(()=>window.dispatchEvent(new Event('online')));await browserExpect(page.getByLabel('序号')).toHaveText('8');expect(reads).toBe(5);expect(maxInFlight).toBe(1);
      }finally{first.release();background.release();fresh.release();later.release();await browser.close();}
    },20000);
    it(`does not drop a socket change that arrives during the first snapshot in ${engine}`,async()=>{
      const state=syntheticAttempt(),held=gate();let reads=0;
      const bundle=await syncHarness(`import{createRoot}from'react-dom/client';import{useAttempt}from'./src/browser/use-attempt.ts';function App(){const r=useAttempt('${state.id}');return <output>{r.attempt?.lastSeq}</output>};createRoot(document.getElementById('root')).render(<App/>);`);
      const browser=await launch(),page=await browser.newPage();
      try{await page.addInitScript(fakeSocket);await page.route('http://127.0.0.1:3199/**',async route=>{const path=new URL(route.request().url()).pathname;if(path.endsWith('/snapshot')){const body=JSON.stringify(state);if(++reads===1)await held.promise;return route.fulfill({json:JSON.parse(body)});}return route.fulfill({contentType:path.endsWith('.js')?'text/javascript':'text/html',body:path==='/sync.js'?bundle.js:bundle.html});});await page.goto('http://127.0.0.1:3199');await browserExpect.poll(()=>reads).toBe(1);state.lastSeq=2;await changed(page,state.id,2);held.release();await browserExpect(page.locator('output')).toHaveText('2');expect(reads).toBe(2);
      }finally{held.release();await browser.close();}
    },20000);
    it(`fences old attempts and recovers a failed snapshot through HTTP fallback in ${engine}`,async()=>{
      const old=syntheticAttempt(),next=syntheticAttempt(),held=gate();next.lastSeq=20;let oldReads=0,nextReads=0,fail=false;
      const bundle=await syncHarness(`import{useState}from'react';import{createRoot}from'react-dom/client';import{useAttempt}from'./src/browser/use-attempt.ts';function Reader({id}){const r=useAttempt(id);return <><output>{r.attempt?.id+':'+r.attempt?.lastSeq}</output><span role="alert">{r.error}</span></>};function App(){const[id,setId]=useState('${old.id}');return <><button onClick={()=>setId('${next.id}')}>切换考试</button><Reader id={id}/></>};createRoot(document.getElementById('root')).render(<App/>);`);
      const browser=await launch(),page=await browser.newPage();page.setDefaultTimeout(4000);
      try{await page.clock.install();await page.addInitScript(`window.WebSocket=class{static OPEN=1;readyState=3;constructor(){setTimeout(()=>this.onclose?.(),0)}send(){}close(){}};`);await page.route('http://127.0.0.1:3199/**',async route=>{const path=new URL(route.request().url()).pathname;if(path==='/api/v2/attempts/'+old.id+'/snapshot'){oldReads++;await held.promise;return route.fulfill({json:old});}if(path==='/api/v2/attempts/'+next.id+'/snapshot'){nextReads++;return route.fulfill(fail?{status:503,json:{message:'合成同步失败'}}:{json:next});}return route.fulfill({contentType:path.endsWith('.js')?'text/javascript':'text/html',body:path==='/sync.js'?bundle.js:bundle.html});});
        await page.goto('http://127.0.0.1:3199');await browserExpect.poll(()=>oldReads).toBe(1);await page.getByRole('button',{name:'切换考试',exact:true}).click();await browserExpect(page.locator('output')).toHaveText(next.id+':20');held.release();await page.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>r())));await browserExpect(page.locator('output')).toHaveText(next.id+':20');
        fail=true;await page.clock.runFor(5000);await browserExpect(page.getByRole('alert')).toHaveText('合成同步失败');const failedReads=nextReads;await page.clock.runFor(1);expect(nextReads).toBe(failedReads);await browserExpect(page.locator('output')).toHaveText(next.id+':20');fail=false;next.lastSeq=21;await page.clock.runFor(5000);await browserExpect(page.locator('output')).toHaveText(next.id+':21');await browserExpect(page.getByRole('alert')).toBeEmpty();expect(oldReads).toBe(1);
      }finally{held.release();await browser.close();}
    },20000);
    it(`keeps the teacher question stable on unrelated updates and reloads changed material in ${engine}`,async()=>{
      const state=syntheticAttempt(),first=state.slots[0];if(!first)throw new Error('MISSING_SYNTHETIC_SLOT');let detailReads=0;
      const bundle=await syncHarness(`import{createRoot}from'react-dom/client';import{Monitor}from'./src/browser/monitor.tsx';createRoot(document.getElementById('root')).render(<Monitor id="${state.id}" initialSlotId="${first.id}" onClose={()=>{}}/>);`);
      const browser=await launch(),page=await browser.newPage();page.setDefaultTimeout(4000);
      try{await page.addInitScript(fakeSocket);await page.route('http://127.0.0.1:3199/**',route=>{const path=new URL(route.request().url()).pathname;if(path.endsWith('/snapshot'))return route.fulfill({json:state});if(path==='/api/v2/slots/'+first.id){detailReads++;return route.fulfill({json:{slot:first,problem:{subject:'math',text:'STABLE QUESTION',uncertainties:[]},outcome:null,humanReviews:[],revisions:[]}});}return route.fulfill({contentType:path.endsWith('.js')?'text/javascript':'text/html',body:path==='/sync.js'?bundle.js:bundle.html});});
        await page.goto('http://127.0.0.1:3199');await page.getByText('STABLE QUESTION',{exact:true}).waitFor();expect(detailReads).toBe(1);
        await page.getByRole('tab',{name:'手动作答',exact:true}).click();const note=page.getByLabel('处理意见',{exact:true});await note.fill('保留教师草稿');const node=await note.elementHandle();
        const second=state.slots[1];if(!second)throw new Error('MISSING_SECOND_SLOT');second.status='verifying';state.lastSeq++;await changed(page,state.id,state.lastSeq);await browserExpect(page.getByRole('button',{name:'数学 · 第2题',exact:true})).toHaveText(/校验/);expect(detailReads).toBe(1);expect(await node?.evaluate(el=>el.isConnected)).toBe(true);await browserExpect(note).toHaveValue('保留教师草稿');
        first.presentation={answer:'NEW ANSWER',selectedOptions:null,verified:false,simulated:false,humanConfirmed:true,notAppliedReason:null};first.reviewId=randomUUID();state.lastSeq++;await changed(page,state.id,state.lastSeq);await browserExpect(page.getByLabel('填空答案')).toHaveText('NEW ANSWER');await browserExpect(page.getByRole('button',{name:'数学 · 第1题',exact:true}).locator('.section-answer-value')).toHaveText('NEW ANSWER');expect(detailReads).toBe(2);await browserExpect(note).toHaveValue('保留教师草稿');
      }finally{await browser.close();}
    },20000);
    it(`keeps teacher attention red when hard errors exist beyond page 1 and avoids duplicate student detail reads on resolution open in ${engine}`,async()=>{
      const state=syntheticAttempt(),first=state.slots[0];if(!first)throw new Error('MISSING_RESOLUTION_SLOT');
      const noticeId=randomUUID(),heldSnapshot=gate();
      state.viewedSlotId=first.id;state.nextSlotId=first.id;
      first.presentation={answer:'A',selectedOptions:['A'],verified:false,simulated:false,humanConfirmed:false,notAppliedReason:null};
      state.resolutions=[{id:noticeId,slotId:first.id,moduleId:first.moduleId,moduleTitle:'数学',position:1,revision:1,resolution:'ai_pass',resolvedAt:new Date().toISOString()}];
      const issueBase={attemptId:state.id,studentId:state.studentId,studentName:state.studentName,title:state.title,slotId:first.id,moduleId:first.moduleId,moduleTitle:'数学',position:1,revision:1,openedAt:new Date().toISOString()};
      let errorTotal=1,detailReads=0,holdSnapshot=false;
      const bundle=await syncHarness(`import{createRoot}from'react-dom/client';import{StudentAttempt}from'./src/browser/student.tsx';import{TeacherAttention}from'./src/browser/teacher-attention.tsx';import'./src/browser/notifications.css';createRoot(document.getElementById('root')).render(<><TeacherAttention hidden={false} onOpen={()=>{}} onViewAll={()=>{}} onSpaceChange={()=>{}}/><main className="student-content"><StudentAttempt id="${state.id}" onExit={()=>{}}/></main></>);`);
      const browser=await launch(),page=await browser.newPage();page.setDefaultTimeout(4000);
      try{
        await page.addInitScript(fakeSocket);
        await page.route('http://127.0.0.1:3199/**',async route=>{
          const req=route.request(),path=new URL(req.url()).pathname;
          if(path==='/api/v2/admin/issues')return route.fulfill({json:{items:[{...issueBase,id:randomUUID(),reason:'verification_unknown'}],total:4,errorTotal,nextCursor:'more'}});
          if(path.endsWith('/snapshot')){if(holdSnapshot)await heldSnapshot.promise;return route.fulfill({json:state});}
          if(path.endsWith('/navigation'))return route.fulfill({json:{id:state.id,slotId:first.id,navigationVersion:++state.navigationVersion}});
          if(path==='/api/v2/slots/'+first.id){detailReads++;const resolvedSlot={...first,presentation:{...first.presentation!,verified:true}};return route.fulfill({json:{slot:resolvedSlot,problem:{subject:'math',text:'RESOLVED QUESTION',uncertainties:[]},outcome:null,humanReviews:[],revisions:[]}});}
          if(path==='/api/v2/resolutions/'+noticeId+'/read'){first.presentation={...first.presentation!,verified:true};state.resolutions=[];state.lastSeq++;return route.fulfill({json:{ok:true}});}
          return route.fulfill({contentType:path.endsWith('.js')?'text/javascript':'text/html',body:path==='/sync.js'?bundle.js:bundle.html});
        });
        await page.goto('http://127.0.0.1:3199');
        const reminder=page.getByRole('complementary',{name:'教师待处理提醒'});await reminder.waitFor();
        expect(await reminder.evaluate(el=>el.classList.contains('pending-verification'))).toBe(false);
        errorTotal=0;await page.evaluate(()=>window.dispatchEvent(new Event('online')));
        await browserExpect.poll(()=>reminder.evaluate(el=>el.classList.contains('pending-verification'))).toBe(true);
        const dialog=page.getByRole('dialog',{name:'答案已更新',exact:true});await dialog.waitFor();
        await browserExpect.poll(()=>detailReads).toBe(1);
        holdSnapshot=true;
        await dialog.locator('.alert-links button').first().click();
        await browserExpect.poll(()=>detailReads).toBe(2);
        await page.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>r())));
        expect(detailReads).toBe(2);
        heldSnapshot.release();
        await page.getByRole('dialog',{name:'第1题',exact:true}).getByText('RESOLVED QUESTION',{exact:true}).waitFor();
        // Wait for the refreshed snapshot to reach the answer card behind the dialog.
        await browserExpect(page.locator('.current-answer .badge')).toHaveText('AI 已核验');
        await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
        expect(detailReads).toBe(2);
      }finally{heldSnapshot.release();await browser.close();}
    },20000);
    it(`reuses unchanged math while showing the next answer immediately in ${engine}`,async()=>{
      const bundle=await syncHarness(`import{useState}from'react';import{createRoot}from'react-dom/client';import katex from'katex';import{RichText}from'./src/browser/rich-text.tsx';const render=katex.renderToString;katex.renderToString=(...args)=>{document.documentElement.dataset.mathRenders=String(Number(document.documentElement.dataset.mathRenders??0)+1);return render(...args);};function App(){const[n,setN]=useState(0),[text,setText]=useState('答案：$x=29$');return <><output>{n}</output><button onClick={()=>setN(v=>v+1)}>同步</button><button onClick={()=>setText('答案：$x=30$')}>更新答案</button><section aria-label="答案"><RichText text={text}/></section></>};createRoot(document.getElementById('root')).render(<App/>);`);
      const browser=await launch(),page=await browser.newPage();
      try{await page.route('http://127.0.0.1:3199/**',route=>{const path=new URL(route.request().url()).pathname;return route.fulfill({contentType:path.endsWith('.js')?'text/javascript':'text/html',body:path==='/sync.js'?bundle.js:bundle.html});});await page.goto('http://127.0.0.1:3199');await page.locator('.katex').waitFor();const node=await page.locator('.katex').elementHandle();for(let i=0;i<8;i++)await page.getByRole('button',{name:'同步',exact:true}).click();await browserExpect(page.locator('output')).toHaveText('8');expect(await page.locator('html').getAttribute('data-math-renders')).toBe('1');expect(await node?.evaluate(el=>el.isConnected)).toBe(true);await page.getByRole('button',{name:'更新答案',exact:true}).click();await browserExpect(page.locator('annotation')).toHaveText('x=30');expect(await page.locator('html').getAttribute('data-math-renders')).toBe('2');
      }finally{await browser.close();}
    },20000);
  }
});
