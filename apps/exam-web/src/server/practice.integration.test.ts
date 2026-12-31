import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Server } from 'node:http';
import { chromium, webkit, type Browser } from '@playwright/test';
import { build } from 'esbuild';
import sharp from 'sharp';
import { bootstrap, connectDatabase, createAssignment, createSitting, createTemplate, createUser, migrate } from '@solveflow/db';
import { SolveOutcomeSchema, type SolveOutcome } from '@solveflow/contracts/agent';
import { createExamService, hashPassword } from './service.js';
import { PracticeJobs } from './practice.js';
import { practiceSolver } from './practice-solver.js';
import { WebStoredModelsSchema } from '@solveflow/contracts/local';
import { recordPractice } from './practice-records.js';
import { LocalExamStorage } from './storage.js';
import { finishTestCamera, launchCameraBrowser, openTestCamera } from './batch-camera.fixture.js';

const url = process.env.SOLVEFLOW_EXAM_TEST_DATABASE_URL;
if (url && (new URL(url).hostname !== '127.0.0.1' || !/^\/solveflow_exam_test_[a-f0-9]{12}$/.test(new URL(url).pathname))) throw new Error('ISOLATED_DATABASE_REQUIRED');
const database = url ? connectDatabase(url) : null;
const firstSentence = 'Two more counters are added to a box containing two counters.';
const question = firstSentence + ' What is 2 + 2?';
const outcome = () => SolveOutcomeSchema.parse({ schemaVersion: 1, status: 'completed', verified: true, verification: { schemaVersion: 1, verdict: 'pass', checked: ['transcription','logic'], issues: [] }, warning: null, candidate: { schemaVersion: 1, kind: 'answer', difficulty: { knowledge: 4, solving: 4, confidence: 'high' }, problem: { text: question, subject: 'math', uncertainties: [], options: [{ label: 'A', text: '3' }, { label: 'B', text: '4' }] }, selectedOptions: ['B'], answer: 'B. 4', steps: [], knowledgePoints: [], citationIds: [], clarificationQuestions: [] } });
let root = '', origin = '', server: ReturnType<typeof serve>, service: ReturnType<typeof createExamService>, practice: PracticeJobs, bytes: Buffer, calls = 0;
let complete: ((value: SolveOutcome) => void) | null = null, hold = false;
let batchInputs: number[][] | null = null;
let failuresLeft=0;
function releasePractice() {
  hold=false;
  complete?.(outcome());
  complete=null;
}
async function request(path: string, cookie = '', method = 'GET', body?: BodyInit, headers: Record<string, string> = {}) {
  return service.app.request('/api/v2' + path, { method, headers: { origin, cookie, ...headers }, ...body ? { body } : {} });
}
async function login(username: string) {
  const response = await request('/auth/login', '', 'POST', JSON.stringify({ username, password: 'synthetic-password-123' }), { 'content-type': 'application/json' });
  expect(response.status).toBe(200); return response.headers.get('set-cookie')?.split(';')[0] ?? '';
}
async function start(cookie: string, id = randomUUID()) { return request('/practice', cookie, 'POST', Uint8Array.from(bytes), { 'content-type': 'image/jpeg', 'x-request-id': id, 'x-exam-type': 'general' }); }
describe.skipIf(!url)('temporary practice integration', () => {
  beforeAll(async () => {
    if (!database) throw new Error('NO_DATABASE');
    await migrate(database.pool);
    const password = await hashPassword('synthetic-password-123'), admin = await bootstrap(database.pool, 'admin', '测试管理员', password);
    // Student sessions are exclusive; a browser closing does not sign the student out.
    for (const username of ['student', 'other', 'logout_student', 'camera_chrome', 'camera_webkit', 'exam_gate','archive_reader','restart_student','material_owner','batch_chrome','batch_webkit']) {
      await createUser(database.pool, admin, { username, displayName: username, password: 'synthetic-password-123', roles: ['student'] }, password);
    }
    for (const role of ['support','manager']) {
      await createUser(database.pool, admin, {username:role,displayName:role,password:'synthetic-password-123',roles:[role]}, password);
    }
    root = await mkdtemp(join(tmpdir(), 'solveflow-practice-')); await mkdir(join(root, 'media'));
    bytes = await sharp({ create: { width: 4032, height: 3024, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    practice = new PracticeJobs(async (req,_signal,_report,_authorize,onDispatch) => {
      onDispatch(); calls++;
      if (batchInputs) batchInputs.push(await Promise.all([req.image,...req.materials.map(m=>m.image)].map(async img=>(await sharp(img.bytes).metadata()).width)));
      if(failuresLeft>0){ failuresLeft--;throw new Error('SYNTHETIC_UNAVAILABLE'); }
      return hold ? new Promise(resolve => { complete = resolve; }) : outcome();
    });
    const built = await build({ entryPoints: ['src/browser/main.tsx'], absWorkingDir: join(process.cwd(), 'apps/exam-web'), outdir: root, bundle: true, platform: 'browser', jsx: 'automatic', format: 'esm', loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl' }, define: { 'process.env.NODE_ENV': '"production"' }, write: false });
    for (const file of built.outputFiles) await writeFile(file.path, file.contents);
    await writeFile(join(root, 'index.html'), '<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/main.css"><div id="root"></div><script type="module" src="/main.js"></script>');
    server = serve({ hostname: '127.0.0.1', port: 0, fetch: req => service.app.fetch(req) });
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('NO_PORT'); origin = 'http://127.0.0.1:' + address.port;
    service = createExamService({ pool: database.pool, origin, publicDir: root, storage: new LocalExamStorage(join(root, 'media')), practice,
      clientAddress: req => new URL(req.url).origin === origin ? 'browser' : 'synthetic' });
  }, 30000);
  afterAll(async () => { await practice?.close(); if (server instanceof Server) server.closeAllConnections(); if (server) await new Promise<void>(resolve => server.close(() => resolve())); await database?.close(); if (root) await rm(root, { recursive: true, force: true }); });
  it('keeps practice outside exams and restricts the retained record and image to admins', async () => {
    expect((await start('')).status).toBe(401);
    expect((await start(await login('admin'))).status).toBe(404);
    const cookie = await login('student'), id = randomUUID(), before = calls;
    const response = await start(cookie, id); expect(response.status).toBe(202);
    await vi.waitFor(async () => expect((await (await request('/practice/' + id, cookie)).json()).status).toBe('finished'));
    const legacy = await (await start(cookie, id)).json();
    expect(legacy.questionLevel).toBeUndefined();
    expect(JSON.stringify(legacy)).not.toContain('difficulty');
    const current = await (await request('/practice/' + id, cookie, 'GET', undefined, {'x-solveflow-question-level':'1'})).json();
    expect(current.questionLevel).toBe('hard');
    expect(JSON.stringify(current)).not.toContain('difficulty');
    expect((await start(cookie, id)).status).toBe(202); expect(calls).toBe(before + 1);
    expect((await request('/practice/' + id, await login('other'))).status).toBe(404);
    for (const table of ['media_assets', 'question_revisions', 'answer_runs', 'run_results', 'exam_attempts']) expect((await database?.pool.query('SELECT count(*)::integer AS n FROM exam_app.' + table))?.rows[0]?.n).toBe(0);
    const admin=await login('admin'), path='/admin/practice';
    const page=await request(path+'/page?q=student',admin);
    expect(page.status).toBe(200);
    const result=await page.json();
    expect(result).toMatchObject({total:1,items:[{username:'student',exam:'general',status:'completed',calls:1}]});
    expect(JSON.stringify(result)).not.toMatch(/What is|B\. 4|\.jpg/);
    const detail=path+'/'+result.items[0].id;
    const review=await (await request(detail+'?review=1',admin)).json();
    expect(review).toMatchObject({createdAt:expect.any(String),finishedAt:expect.any(String),
      review:{schemaVersion:1,outcome:outcome()}});
    expect(current).not.toHaveProperty('review');
    expect(await (await request(detail,admin)).json()).toMatchObject({
      question:expect.stringContaining('What is 2 + 2?'),answer:'B. 4',hasImage:true,
    });
    const image=await request(detail+'/image',admin);
    expect(image.headers.get('cache-control')).toContain('no-store');
    const jpeg=Buffer.from(await image.arrayBuffer());
    expect((await sharp(jpeg).metadata()).width).toBe(2048);
    expect((await database?.pool.query('SELECT image_sha256 FROM exam_app.practice_records WHERE request_id=$1',[id]))?.rows)
      .toEqual([{image_sha256:createHash('sha256').update(jpeg).digest('hex')}]);
    for (const session of [cookie,await login('manager'),await login('support')]) {
      for (const url of [path+'/page',detail,detail+'?review=1',detail+'/image']) expect((await request(url,session)).status).toBe(404);
      expect((await request(detail+'/image',session,'HEAD')).status).toBe(404);
    }
  });
  it('keeps ordered supplements with one verified practice run, including admin-only images', async()=>{
    const cookie=await login('material_owner'), id=randomUUID(), before=calls;
    const form=(widths:number[])=>Promise.all(widths.map(width=>sharp({create:{width,height:65,channels:3,background:'#ccc'}}).png().toBuffer())).then(files=>{
      const body=new FormData();
      for(const file of files) body.append('image',new Blob([Uint8Array.from(file)],{type:'image/png'}),'test.png');
      return body;
    });
    const send=async(widths:number[])=>request('/practice',cookie,'POST',await form(widths),{'x-request-id':id,'x-exam-type':'general'});
    expect((await send([51,52,53])).status).toBe(202);
    await vi.waitFor(async()=>expect(await (await request('/practice/'+id,cookie)).json()).toMatchObject({status:'finished',outcome:{verified:true}}));
    expect((await send([51,52,53])).status).toBe(202);
    expect((await send([51,53,52])).status).toBe(409);
    expect(calls).toBe(before+1);
    const admin=await login('admin');
    const list=await (await request('/admin/practice/page?q=material_owner',admin)).json();
    expect(list.total).toBe(1);
    const path='/admin/practice/'+list.items[0].id;
    const legacy=await (await request(path+'?review=1',admin)).json();
    expect(legacy.review).not.toHaveProperty('materials');
    expect(legacy).not.toHaveProperty('materialCount');
    expect(await (await request(path+'?review=1&materials=1',admin)).json()).toMatchObject({materialCount:2,review:{outcome:outcome()}});
    for (const i of [0,1,2]) {
      const url=path+'/image'+(i?'?material='+i:'');
      expect((await request(url,cookie)).status).toBe(404);
      expect((await sharp(Buffer.from(await (await request(url,admin)).arrayBuffer())).metadata()).width).toBe(51+i);
    }
    expect((await request(path+'/image?material=3',admin)).status).toBe(404);
    expect((await request('/practice',cookie,'POST',await form(Array.from({length:9},(_,i)=>60+i)),
        {'x-request-id':randomUUID(),'x-exam-type':'general'})).status).toBe(400);
    expect(calls).toBe(before+1);
  });
  it('archives the selected option even when the answer text only contains its value', async()=>{
    if (!database) throw new Error('NO_DATABASE');
    const requestId=randomUUID(), result=outcome();
    if (result.status!=='completed') throw new Error('BAD_FIXTURE');
    const user=await database.pool.query<{id:string}>("SELECT id FROM exam_app.users WHERE username='other'");
    const owner=user.rows[0]?.id;
    if (!owner) throw new Error('MISSING_STUDENT');
    const save=await recordPractice(database.pool,new LocalExamStorage(join(root,'media')),owner,{requestId,exam:'general'},bytes);
    await save({...result,candidate:{...result.candidate,answer:'4'}},1);
    expect((await database.pool.query('SELECT answer_text FROM exam_app.practice_records WHERE request_id=$1',[requestId])).rows)
      .toEqual([{answer_text:'选项 B\n4'}]);
  });
  it('keeps already stored images accessible if a later supplement cannot be archived',async()=>{
    if (!database) throw Error('NO_DATABASE');
    const admin=await login('admin');
    const owner=(await database.pool.query<{id:string}>("SELECT id FROM exam_app.users WHERE username='material_owner'")).rows[0]?.id;
    if (!owner) throw Error('MISSING_STUDENT');
    const storage=new LocalExamStorage(join(root,'media'));
    const save=storage.put.bind(storage);
    const write=vi.spyOn(storage,'put').mockImplementationOnce(save).mockImplementationOnce(save)
      .mockRejectedValueOnce(new Error('SYNTHETIC_STORAGE_FAILURE'));
    const requestId=randomUUID();
    const images=[1,2].map(()=>({id:randomUUID(),image:{bytes:Uint8Array.from(bytes),mimeType:'image/jpeg' as const}}));
    await expect(recordPractice(database.pool,storage,owner,{requestId,exam:'general'},bytes,images)).rejects.toThrow('SYNTHETIC_STORAGE_FAILURE');
    expect(write).toHaveBeenCalledTimes(3);
    const id=(await database.pool.query<{id:string}>('SELECT id FROM exam_app.practice_records WHERE request_id=$1',[requestId])).rows[0]?.id;
    const path='/admin/practice/'+id;
    expect(await (await request(path+'?review=1&materials=1',admin)).json()).toMatchObject({
      hasImage:true,materialCount:1,review:{reason:'image_storage',calls:[],outcome:null},
    });
    expect((await request(path+'/image?material=1',admin)).status).toBe(200);
    expect((await request(path+'/image?material=2',admin)).status).toBe(404);
  });
  it('reads legacy rows and preserves drafts across interruption without late checkpoint overwrites', async()=>{
    if (!database) throw Error('NO_DATABASE');
    const pool=database.pool;
    const admin=await login('admin');
    const owner=(await pool.query<{id:string}>("SELECT id FROM exam_app.users WHERE username='other'")).rows[0]?.id;
    const result=outcome();
    if(!owner||result.status!=='completed') throw Error('BAD_FIXTURE');
    const legacy=await pool.query<{id:string}>(`INSERT INTO exam_app.practice_records
      (student_id,request_id,exam,finished_at,status,question_text) VALUES($1,$2,'general',now(),'needs_clarification','legacy')
      RETURNING id`,[owner,randomUUID()]);
    const read=async(id:string)=> (await request('/admin/practice/'+id+'?review=1',admin)).json();
    expect(await read(legacy.rows[0]?.id??'')).toMatchObject({question:'legacy',review:null});
    const requestId=randomUUID();
    const save=await recordPractice(pool,new LocalExamStorage(join(root,'media')),owner,{requestId,exam:'general'},bytes);
    const id=(await pool.query<{id:string}>("SELECT id FROM exam_app.practice_records WHERE request_id=$1",[requestId])).rows[0]?.id;
    if (!id) throw Error('NO_RECORD');
    const trace={schemaVersion:1 as const,service:null,calls:[],rounds:[{candidate:result.candidate,verification:null}],outcome:null};
    await save.checkpoint(trace);
    expect(await read(id)).toMatchObject({finishedAt:null,question:expect.stringContaining('What is 2 + 2?'),answer:null,review:{outcome:null,rounds:trace.rounds}});
    await save(result,1);
    await save.checkpoint(trace);
    expect(await read(id)).toMatchObject({answer:'B. 4',review:{outcome:result}});
  });
  it('retains the answer across a service restart and refuses to charge the same request again', async () => {
    if (!database) throw new Error('NO_DATABASE');
    const cookie=await login('restart_student'), id=randomUUID();
    expect((await start(cookie,id)).status).toBe(202);
    await vi.waitFor(async()=>expect((await (await request('/practice/'+id,cookie)).json()).status).toBe('finished'));
    const solve=vi.fn(async()=>outcome()), restarted=new PracticeJobs(solve);
    const api=createExamService({pool:database.pool,origin,publicDir:root,storage:new LocalExamStorage(join(root,'media')),
      practice:restarted,clientAddress:()=>'synthetic'});
    try {
      const replay=await api.app.request('/api/v2/practice',{method:'POST',headers:{origin,cookie,
        'content-type':'image/jpeg','x-request-id':id,'x-exam-type':'general'},body:Uint8Array.from(bytes)});
      expect(replay.status).toBe(202);
      await vi.waitFor(async()=>{
        const result=await api.app.request('/api/v2/practice/'+id,{headers:{origin,cookie}});
        expect(await result.json()).toMatchObject({status:'finished',outcome:{status:'failed'}});
      });
      expect(solve).not.toHaveBeenCalled();
      expect((await database.pool.query('SELECT status,answer_text FROM exam_app.practice_records WHERE request_id=$1',[id])).rows)
        .toEqual([{status:'completed',answer_text:'B. 4'}]);
    } finally {await restarted.close();}
  });
  it('stops active work on logout and prevents a late answer from reopening it', async () => {
    const cookie = await login('logout_student'), id = randomUUID(); hold = true;
    try {
      expect((await start(cookie, id)).status).toBe(202);
      await vi.waitFor(()=>expect(complete).not.toBeNull());
      expect((await request('/auth/logout', cookie, 'POST')).status).toBe(200);
    } finally {
      hold = false;
      complete?.(outcome());
      complete = null;
    }
    expect((await request('/practice/' + id, cookie)).status).toBe(401);
    expect((await (await request('/practice/' + id, await login('logout_student'))).json()).status).toBe('cancelled');
    await vi.waitFor(async()=>expect((await database?.pool.query(
      'SELECT status,answer_text,question_text FROM exam_app.practice_records WHERE request_id=$1',[id]))?.rows)
      .toEqual([{status:'cancelled',answer_text:null,question_text:null}]));
  });
  for (const engine of ['chrome', 'webkit']) it('supports camera, gallery, transient answers and responsive layout in ' + engine, async () => {
    const browser: Browser = await (engine === 'chrome' ? chromium.launch({ executablePath: '/usr/bin/google-chrome' }) : webkit.launch());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } }), errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(origin); await page.getByLabel('用户名').fill('camera_' + engine); await page.getByLabel('密码', { exact: true }).fill('synthetic-password-123'); await page.getByRole('button', { name: '登录', exact: true }).click();
      await page.getByRole('heading', { name: '拍照解题', exact: true }).waitFor();
      expect(await page.getByText(/长期保存.*系统管理员/).count()).toBe(1);
      expect(await page.getByRole('combobox', { name: '考试类型' }).textContent()).toContain('未指定');
      const chooser = page.waitForEvent('filechooser'); await page.getByRole('button', { name: '拍摄题目' }).click(); await (await chooser).setFiles([]);
      expect(await page.locator('input[type=file]').getAttribute('capture')).toBe('environment');
      const selection = page.waitForEvent('filechooser'); await page.getByRole('button', { name: '从相册选择' }).click(); await (await selection).setFiles({ name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer: bytes });
      await page.getByRole('heading', { name: '答案', exact: true }).waitFor();
      expect(await page.getByText('B. 4', { exact: true }).count()).toBe(1);
      const summary = page.locator('.answer-card .question-summary-text');
      expect(await summary.allTextContents()).toEqual([firstSentence]);
      const full = page.getByText(question, { exact: true });
      expect(await full.isVisible()).toBe(false);
      await page.getByText('题目与解析', {exact:true}).click();
      await full.waitFor();
      await page.getByText('题目与解析', {exact:true}).click();
      const badge = page.getByText('AI 已核验', { exact: true });
      for (const theme of ['light','dark']) {
        await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
        const background = await badge.evaluate(el => getComputedStyle(el).backgroundColor);
        expect(await page.locator('.answer-options').evaluate(el => getComputedStyle(el).backgroundColor)).toBe(background);
      }
      expect(await page.locator('.answer-card .badge.red + .badge.green').allTextContents()).toEqual(['AI 已核验']);
      expect(await page.locator('.answer-card .badge.red').allTextContents()).toEqual(['困难']);
      expect(await page.locator('input[type=file]').getAttribute('capture')).toBeNull();
      for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        const line = await summary.evaluate(el => ({
          height: el.clientHeight, lineHeight: parseFloat(getComputedStyle(el).lineHeight),
          overflow: el.scrollWidth > el.clientWidth, truncation: getComputedStyle(el).textOverflow,
        }));
        expect(line.height).toBeLessThanOrEqual(Math.ceil(line.lineHeight));
        if (width <= 390) expect(line).toMatchObject({ overflow: true, truncation: 'ellipsis' });
        await mkdir('.runtime/iphone-camera-practice', { recursive: true });
        await page.screenshot({ path: '.runtime/iphone-camera-practice/practice-' + engine + '-' + width + '.png', fullPage: true });
      }
      const before = calls; await page.reload(); await page.getByRole('button', { name: '拍摄题目' }).waitFor();
      expect(await page.getByRole('heading', { name: '答案', exact: true }).count()).toBe(0); expect(calls).toBe(before); expect(errors).toEqual([]);
    } finally { await page.close(); await browser.close(); }
  }, 30000);
  for (const engine of ['chrome', 'webkit']) it('batches, inserts during solving, appends, shares images and finishes practice in '+engine, async()=>{
    const browser=await launchCameraBrowser(engine);
    const page=await browser.newPage({viewport:{width:390,height:844}});
    page.setDefaultTimeout(6500);
    const errors:string[]=[];
    page.on('pageerror',error=>errors.push(error.message));
    const file=async(width:number,name=String(width))=>({name:name+'.png',mimeType:'image/png',
      buffer:await sharp({create:{width,height:68,channels:3,background:'#fcf'}}).png().toBuffer()});
    const pick=async(label:string,files:Awaited<ReturnType<typeof file>>[])=>{
      const chooser=page.waitForEvent('filechooser');
      await page.getByRole('button',{name:label}).click();
      const picker=await chooser;
      expect(picker.isMultiple()).toBe(true);
      await picker.setFiles(files);
    };
    const grid=page.getByRole('navigation',{name:'批次题目'});
    const passed=(n:number)=>grid.getByRole('button',{name:'第'+n+'题 · AI 已核验'}).waitFor();
    try {
      await page.goto(origin);
      await page.getByLabel('用户名').fill('batch_'+engine);
      await page.getByLabel('密码',{exact:true}).fill('synthetic-password-123');
      await page.getByRole('button',{name:'登录',exact:true}).click();
      batchInputs=[];hold=true;
      await pick('从相册选择',[await file(60,'10'),await file(50,'2')]);
      await page.getByRole('button',{name:'确认并答题（2）'}).waitFor();
      expect(batchInputs).toEqual([]);
      expect(await page.locator('.free-import-list li').first().innerText()).toContain('2.png');
      await page.getByRole('button',{name:'确认并答题（2）'}).click();
      await vi.waitFor(()=>expect(complete).not.toBeNull());
      await grid.getByRole('button',{name:/第2题/}).click();
      await pick('插入题目',[await file(55)]);
      await page.getByRole('button',{name:'确认并答题（1）'}).click();
      await grid.getByRole('button',{name:/第3题/}).waitFor();
      releasePractice();
      await passed(3);
      expect(batchInputs).toEqual([[50],[55],[60]]);
      await pick('追加题目',[await file(70)]);
      await passed(4);
      await grid.getByRole('button',{name:/第1题/}).click();
      await page.getByRole('button',{name:'批量补图'}).click();
      await pick('相册选择（可多选）',[await file(81),await file(82)]);
      await page.getByRole('button',{name:'逐图独立绑定'}).waitFor();
      await page.getByRole('group',{name:'目标题号'}).getByRole('button').nth(2).click();
      await page.getByRole('button',{name:'补图并重答'}).click();
      await vi.waitFor(()=>expect(batchInputs).toHaveLength(6),{timeout:5000});
      await passed(3);
      expect(batchInputs).toEqual([[50],[55],[60],[70],[50,81,82],[60,81,82]]);
      await page.getByRole('button',{name:'批量补图'}).click();
      await pick('相册选择（可多选）',[await file(83),await file(84)]);
      await page.getByRole('button',{name:'逐图独立绑定'}).click();
      await page.getByAltText('共享材料2').click();
      const targets=page.getByRole('group',{name:'目标题号'}).getByRole('button');
      await targets.nth(0).click();
      await targets.nth(1).click();
      await page.getByRole('button',{name:'补图并重答'}).click();
      await vi.waitFor(()=>expect(batchInputs?.slice(6)).toEqual([[50,81,82,83],[55,84]]),{timeout:5000});
      await passed(2);
      hold=true;
      await page.getByRole('button',{name:'重新答题'}).click();
      await vi.waitFor(()=>expect(complete).not.toBeNull());
      await page.getByRole('button',{name:'停止',exact:true}).click();
      await grid.getByRole('button',{name:'第1题 · 已停止'}).waitFor();
      releasePractice();
      await page.getByRole('button',{name:'重新答题'}).click();
      await page.getByRole('button',{name:'提交批次'}).click();
      await page.getByRole('button',{name:'确认提交'}).click();
      await passed(1);
      expect(batchInputs?.slice(8)).toEqual([[50,81,82,83],[50,81,82,83]]);
      await page.getByText('批次已提交',{exact:true}).waitFor();
      expect(await page.getByRole('button',{name:'批量补图'}).count()).toBe(0);
      expect(await grid.getByRole('button').count()).toBe(4);
      for (const width of [320,390,1280]) {
        await page.setViewportSize({width,height:844});
        expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      }
      await page.getByRole('button',{name:'开始新批次'}).click();
      expect(await grid.count()).toBe(0);
      const camera=await openTestCamera(page);
      const captureWidth=await camera.locator('video').evaluate((v:HTMLVideoElement)=>
        Math.round(v.videoWidth*Math.min(1,2048/Math.max(v.videoWidth,v.videoHeight))));
      await camera.getByRole('button',{name:'拍一张'}).click();
      await camera.getByRole('button',{name:'拍一张'}).click();
      await finishTestCamera(page);
      await passed(2);
      expect(batchInputs?.slice(10)).toEqual([[captureWidth],[captureWidth]]);
      await page.getByRole('button',{name:'调整题目'}).click();
      const editor=page.getByRole('dialog',{name:'调整批次图片'});
      await editor.getByRole('button',{name:'上移第2题'}).click();
      await editor.getByRole('button',{name:'删除第2题'}).click();
      await editor.getByRole('button',{name:'保存批次调整'}).click();
      await editor.getByRole('button',{name:'确认批次调整'}).click();
      expect(await grid.getByRole('button').count()).toBe(1);
      await passed(1);
      expect(batchInputs).toHaveLength(12);
      failuresLeft=2;
      await pick('追加题目',[await file(84),await file(86)]);
      await page.getByRole('button',{name:'确认并答题（2）'}).click();
      await page.getByRole('button',{name:'重试失败题（2）'}).click();
      const retry=page.getByRole('dialog',{name:'重试失败题'});
      await retry.getByText(/第 2、3 题/).waitFor();
      await retry.getByRole('button',{name:'确认重试'}).click();
      await passed(3);
      expect(batchInputs?.slice(12)).toEqual([[84],[86],[84],[86]]);
      expect(errors).toEqual([]);
    } finally {
      releasePractice();batchInputs=null;failuresLeft=0;
      await browser.close();
    }
  },35000);
  it('lets the admin search persisted records and open the archived image after a reload', async () => {
    const cookie=await login('archive_reader'),id=randomUUID();
    expect((await start(cookie,id)).status).toBe(202);
    await vi.waitFor(async()=>expect((await (await request('/practice/'+id,cookie)).json()).status).toBe('finished'));
    const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome'});
    const page=await browser.newPage({viewport:{width:1280,height:850}});
    page.setDefaultTimeout(5000);
    const errors:string[]=[];
    page.on('pageerror',error=>errors.push(error.message));
    try {
      await page.goto(origin);
      await page.getByLabel('用户名').fill('admin');
      await page.getByLabel('密码',{exact:true}).fill('synthetic-password-123');
      await page.getByRole('button',{name:'登录',exact:true}).click();
      await page.getByRole('navigation',{name:'管理导航'}).getByRole('button',{name:'临时答题记录'}).click({timeout:6000});
      await page.reload();
      const search=page.getByLabel('搜索临时答题学生');
      await search.fill('archive_reader'); await search.press('Enter');
      await page.getByRole('row').filter({hasText:'archive_reader'}).getByRole('button',{name:'查看'}).click();
      const dialog=page.getByRole('dialog');
      await dialog.getByText('B. 4',{exact:true}).waitFor();
      await dialog.getByText(/处理耗时/).waitFor();
      await dialog.getByText(/知识难度 4/).waitFor();
      await dialog.getByText('核验详情',{exact:true}).click();
      await dialog.getByText(/原图与题干/).waitFor();
      await page.waitForFunction(()=>document.querySelector<HTMLImageElement>('img[alt="临时答题题图"]')?.naturalWidth===2048);
      for (const width of [1280,390]) {
        await page.setViewportSize({width,height:844});
        expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
        expect(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
      }
      expect(errors).toEqual([]);
    } finally {await browser.close();}
  },30000);
  it('accepts six simultaneous photos and retains each answer and image through 30 rounds',async()=>{
    if (!database) throw Error('NO_DATABASE');
    const {pool}=database;
    const students=Array.from({length:6},(_,index)=>'simultaneous_'+index);
    const admin=(await service.session(await login('admin'))).user;
    const password=await hashPassword('synthetic-password-123');
    for (const username of students) await createUser(pool,admin,{username,displayName:username,password:'synthetic-password-123',roles:['student']},password);
    const ids=students.map(()=>randomUUID());
    const barrier=Promise.withResolvers<void>();
    const profile={provider:'fixture',baseURL:'https://solver.invalid/v1',model:'solve',api:'openai-completions',
      streaming:false,contextWindow:32768,maxTokens:8192,maxTokensField:'max_tokens'};
    const models=WebStoredModelsSchema.parse({schemaVersion:1,models:{solver:profile,verifier:{...profile,model:'check',baseURL:'https://check.invalid/v1'},backup:null},
      keys:{solver:'synthetic-key',verifier:'synthetic-check',backup:null}});
    const fixture=outcome();
    if (fixture.status!=='completed') throw Error('BAD_FIXTURE');
    const network=vi.fn(async(url:Parameters<typeof fetch>[0])=>{
      await barrier.promise;
      const output=String(url).startsWith('https://check.invalid/')?
        {...fixture.verification,independentChoices:[{selectedOptions:['B'],decisiveEvidence:'Two pairs make four.'}]}:fixture.candidate;
      return Response.json({id:'example',usage:{prompt_tokens:41,completion_tokens:9,cost:'¥0.00250'},
        choices:[{index:0,message:{role:'assistant',content:JSON.stringify(output)},finish_reason:'stop'}]});
    });
    const jobs=new PracticeJobs(practiceSolver(models,async()=>{},network));
    const storage=new LocalExamStorage(join(root,'media'));
    const api=createExamService({pool,origin,publicDir:root,storage,
      practice:jobs,clientAddress:()=>'concurrent-group'});
    try {
      const cookies=await Promise.all(students.map(async username=>{
        const res=await api.app.request('/api/v2/auth/login',{method:'POST',headers:{origin,'content-type':'application/json'},
          body:JSON.stringify({username,password:'synthetic-password-123'})});
        expect(res.status).toBe(200);
        return res.headers.get('set-cookie')?.split(';')[0]??'';
      }));
      const photos=await Promise.all(students.map((_,i)=>sharp({create:{width:4032,height:3024,channels:3,background:{r:20*i,g:160,b:200}}}).jpeg().toBuffer()));
      const responses=await Promise.all(cookies.map((cookie,i)=>api.app.request('/api/v2/practice',{method:'POST',headers:{
        cookie,origin,'content-type':'image/jpeg','x-request-id':ids[i]??'','x-exam-type':'general'},body:Uint8Array.from(photos[i]??bytes)})));
      expect(responses.map(r=>r.status)).toEqual([202,202,202,202,202,202]);
      await vi.waitFor(()=>expect(network).toHaveBeenCalledTimes(6),{timeout:5000});
      barrier.resolve();
      await vi.waitFor(async()=>expect((await pool.query(`SELECT count(DISTINCT student_id)::int AS students,count(DISTINCT image_sha256)::int AS images
        FROM exam_app.practice_records WHERE request_id=ANY($1::uuid[]) AND status='completed' AND calls=2 AND verdict='pass'
        AND review->'outcome'->>'status'='completed' AND review->'rounds'->0->'verification'->>'verdict'='pass'
        AND jsonb_array_length(review->'calls')=2 AND review->'calls'->1->>'model'='check'`,[ids])).rows)
          .toEqual([{students:6,images:6}]),{timeout:5000});
      expect(network).toHaveBeenCalledTimes(12);
      for (let round=1;round<30;round++) {
        const batch=await Promise.all(cookies.map(async(cookie,i)=>{
          const id=randomUUID();
          const photo=await sharp({create:{width:300,height:200,channels:3,background:{r:7*round,g:32*i,b:80}}}).jpeg().toBuffer();
          const response=await api.app.request('/api/v2/practice',{method:'POST',headers:{
            cookie,origin,'content-type':'image/jpeg','x-request-id':id,'x-exam-type':'general'},body:Uint8Array.from(photo)});
          expect(response.status).toBe(202);
          return id;
        }));
        ids.push(...batch);
        await vi.waitFor(async()=>expect((await pool.query(`SELECT count(*)::int AS n FROM exam_app.practice_records
          WHERE request_id=ANY($1::uuid[]) AND status='completed'`,[batch])).rows).toEqual([{n:6}]),{interval:10,timeout:5000});
      }
      const records=await pool.query<{key:string;hash:string}>(`SELECT student_id::text||'/'||id::text||'.jpg' AS key,image_sha256 AS hash
        FROM exam_app.practice_records WHERE request_id=ANY($1::uuid[]) AND status='completed' AND calls=2 AND verdict='pass'
        AND question_text IS NOT NULL AND answer_text='B. 4' AND finished_at>=created_at
        AND jsonb_array_length(review->'calls')=2 AND review->'rounds'->0->'verification'->>'verdict'='pass'`,[ids]);
      expect(records.rows).toHaveLength(180);
      expect(new Set(records.rows.map(row=>row.hash)).size).toBe(180);
      for (const row of records.rows) expect(createHash('sha256').update(await storage.get(row.key)).digest('hex')).toBe(row.hash);
      expect(network).toHaveBeenCalledTimes(360);
    } finally {barrier.resolve(); await jobs.close();}
  });
  it('allows practice before a future exam and blocks dispatch once an assigned exam opens', async () => {
    if (!database) throw new Error('NO_DATABASE');
    const admin = (await service.session(await login('admin'))).user;
    const cookie = await login('exam_gate'), id = randomUUID();
    const student = (await service.session(cookie)).user;
    const template = await createTemplate(database.pool, admin, { code: 'practice-gate', title: '合成门槛', exam: 'sat', modules: [{ code: 'm1', title: '模块一', sectionCode: 'math', questionCount: 1, durationSeconds: null }] });
    const sitting = await createSitting(database.pool, admin, { templateId: template.id, title: '未来考试', opensAt: new Date(Date.now() + 60000).toISOString(), closesAt: new Date(Date.now() + 3600000).toISOString() });
    const assignment = await createAssignment(database.pool, admin, { sittingId: sitting.id, studentId: student.id });
    expect((await start(cookie, id)).status).toBe(202);
    await vi.waitFor(async () => expect((await (await request('/practice/' + id, cookie)).json()).status).toBe('finished'));
    await database.pool.query("UPDATE exam_app.exam_assignments SET opens_at=now()-interval '1 minute' WHERE id=$1", [assignment.id]);
    const before = calls;
    expect((await start(cookie)).status).toBe(409); expect(calls).toBe(before);
  });
});
