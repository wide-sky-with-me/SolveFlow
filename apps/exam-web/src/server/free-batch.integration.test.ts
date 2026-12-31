import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Server } from 'node:http';
import { serve } from '@hono/node-server';
import sharp from 'sharp';
import { chromium, webkit, expect as browserExpect } from '@playwright/test';
import { z } from 'zod';
import { WebStoredModelsSchema } from '@solveflow/contracts/local';
import { modelSolver, processJob } from './worker.js';
import { realtime } from './realtime.js';
import { bootstrap, connectDatabase, createUser, createExamEvent, createConcreteExam, dashboard, migrate, snapshot, startAttempt,
    slotDetail, claimJob, finishJob, attachSharedMaterials, endExamAttempt, importFreeBatch, recoverJobs } from '@solveflow/db';
import { FREE_BATCH_TEMPLATE_ID, type ExamUser } from '@solveflow/contracts/managed-exam';
import { SolveOutcomeSchema } from '@solveflow/contracts/agent';
import { LocalExamStorage } from './storage.js';
import { uploadFreeBatchImage, uploadAttemptMaterial } from './images.js';
import { createExamService, hashPassword } from './service.js';
import { finishTestCamera, launchCameraBrowser, openTestCamera } from './batch-camera.fixture.js';

const url=process.env.SOLVEFLOW_EXAM_TEST_DATABASE_URL;
if (url && (new URL(url).hostname!=='127.0.0.1'||!/^\/solveflow_exam_test_[a-f0-9]{12}$/.test(new URL(url).pathname)))
    throw new Error('ISOLATED_DATABASE_REQUIRED');
const db=url?connectDatabase(url):null;
function pool(){ if(!db)throw new Error('NO_DATABASE');return db.pool; }
const password='synthetic-password-123';
let admin:ExamUser, student:ExamUser, teacher:ExamUser, other:ExamUser;
let directory='', server:Server | undefined, storage:LocalExamStorage, origin='', image:Buffer;
let service:ReturnType<typeof createExamService>, stopLive:(()=>void)|undefined;
const controller=new AbortController();
function result(answer:string,verified=true) {
    return SolveOutcomeSchema.parse({schemaVersion:1,status:'completed',verified,warning:null,
        verification:verified
            ? {schemaVersion:1,verdict:'pass',checked:['transcription','logic'],issues:[]}
            : {schemaVersion:1,verdict:'unknown',checked:['transcription'],issues:[{code:'REVIEW_INCOMPLETE',message:'缺少核验依据'}]},
        candidate:{schemaVersion:1,kind:'answer',difficulty:{knowledge:2,solving:3,confidence:'high'},problem:{text:'Compute 2 + 2',subject:'math',uncertainties:[]},
            answer,steps:[],knowledgePoints:[],clarificationQuestions:[],citationIds:[]}});
}

// Run the normal solver, verifier, storage and billing gates. Only the model transport is synthetic.
function fixtureSolver(calls:{model:string;images:number}[]) {
    const profile=(model:string)=>({provider:'fixture',baseURL:'https://fixture.invalid/v1',model,api:'openai-responses',
        contextWindow:32768,maxTokens:8192,maxTokensField:'max_tokens'});
    const models=WebStoredModelsSchema.parse({schemaVersion:1,models:{solver:profile('solver'),verifier:profile('verifier'),backup:null},
        keys:{solver:'synthetic-local-only',verifier:'synthetic-local-only',backup:null}});
    return modelSolver(pool(),storage,models,{solver:2,verifier:2,daily:100},async(_url,init)=>{
        const raw=String(init?.body);
        const {model}=z.object({model:z.enum(['solver','verifier'])}).parse(JSON.parse(raw));
        calls.push({model,images:raw.match(/"input_image"/g)?.length??0});
        if (model==='solver') expect(raw).toContain('knowledge');
        const answer=result('4');
        if(answer.status!=='completed')throw new Error('NO_ANSWER');
        const value=model==='verifier'?answer.verification:answer.candidate;
        const item={type:'message',id:'msg_fixture',role:'assistant',content:[{type:'output_text',text:JSON.stringify(value),annotations:[]}]};
        const frames=[{type:'response.created',response:{id:'resp_fixture'}},
            {type:'response.output_item.added',output_index:0,item:{...item,content:[]}},
            {type:'response.output_item.done',output_index:0,item},
            {type:'response.completed',response:{id:'resp_fixture',status:'completed',output:[item],usage:{input_tokens:100,output_tokens:100,total_tokens:200}}}];
        return new Response(frames.map(frame=>'data: '+JSON.stringify(frame)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}});
    });
}

describe.skipIf(!db)('free batch',()=>{
    beforeAll(async()=>{
        await migrate(pool());
        await pool().query("INSERT INTO exam_app.execution_permits(role,slot_no) VALUES ('solver',1),('verifier',1)");
        const hash=await hashPassword(password);
        admin=await bootstrap(pool(),'admin','系统管理员',hash);
        async function user(username:string,role:string){
            return createUser(pool(),admin,{username,displayName:username,password,roles:[role]},hash);
        }
        student=await user('student','student');teacher=await user('teacher','support');other=await user('other','student');
        directory=await mkdtemp(join(tmpdir(),'free-batch-'));
        storage=new LocalExamStorage(directory);
        const started=serve({hostname:'127.0.0.1',port:0,fetch:req=>service.app.fetch(req)});
        if(!(started instanceof Server))throw new Error('NO_SERVER');
        server=started;
        await new Promise<void>(done=>started.listening?done():started.once('listening',()=>done()));
        const address=started.address();
        if(!address||typeof address==='string')throw new Error('NO_PORT');
        origin='http://127.0.0.1:'+address.port;
        service=createExamService({pool:pool(),storage,origin,publicDir:join(process.cwd(),'apps/exam-web/dist/public'),clientAddress:()=> 'free-test'});
        stopLive=realtime(started,pool(),origin,cookie=>service.session(cookie),[],notify=>{
            const stop=db?.listen(['exam_changes'],(_,payload)=>notify(payload),controller.signal);
            return ()=>{void stop?.();};
        });
        image=await sharp({create:{width:400,height:340,channels:3,background:'#fff'}}).jpeg().toBuffer();
    });
    afterAll(async()=>{
        controller.abort();stopLive?.();service?.close();
        const started=server;
        if(started){started.closeAllConnections();await new Promise<void>(done=>started.close(()=>done()));}
        await db?.close(); if(directory)await rm(directory,{recursive:true,force:true});
    });

    it('starts empty, preserves slot identity, merges overlapping supplements once and drains on manual submission',async()=>{
        const event=await createExamEvent(pool(),admin,{requestId:randomUUID(),title:'自由场次',templateId:FREE_BATCH_TEMPLATE_ID});
        const config={title:'分批作答',opensAt:new Date(Date.now()-60000).toISOString(),closesAt:null,studentIds:[student.id],supportIds:[teacher.id]};
        for(const bad of [{mode:'practice_simulation',wrongCounts:[1]},{closesAt:new Date(Date.now()+60000).toISOString()}])
            await expect(createConcreteExam(pool(),admin,event.id,{...config,...bad,requestId:randomUUID()})).rejects.toThrow();
        const sitting=await createConcreteExam(pool(),admin,event.id,{...config,requestId:randomUUID()});
        const assignment=(await pool().query<{id:string}>('SELECT id FROM exam_app.exam_assignments WHERE sitting_id=$1',[sitting.id])).rows[0];
        if(!assignment)throw new Error('NO_ASSIGNMENT');
        const before=await dashboard(pool(),teacher,{sittingId:sitting.id});
        expect([before.summary.total,before.students[0]?.total,before.modules.length]).toEqual([0,0,0]);
        const {id}=await startAttempt(pool(),student,assignment.id);
        expect(await snapshot(pool(),student,id)).toMatchObject({freeBatch:true,simulation:false,modules:[],slots:[]});
        expect((await dashboard(pool(),teacher,{sittingId:sitting.id})).students[0]?.total).toBe(0);
        const prepare=async(beforeId:string|null=null)=>({assetId:(await uploadFreeBatchImage(pool(),storage,student,id,randomUUID(),image)).id,beforeId});
        const first={requestId:randomUUID(),expectedCount:0,items:[await prepare(),await prepare()]};
        const add=(raw:unknown)=>importFreeBatch(pool(),student,id,raw);
        await expect(importFreeBatch(pool(),other,id,first)).rejects.toThrow();
        await expect(uploadFreeBatchImage(pool(),storage,teacher,id,randomUUID(),image)).rejects.toThrow();
        const [added,replayed]=await Promise.all([add(first),add(first)]);
        expect(added).toEqual(replayed);
        const [a,b]=added.slotIds;
        if(!a||!b)throw new Error('MISSING_SLOTS');
        await expect(add({...first,items:[first.items[1]]})).rejects.toThrow();
        const inFlight=await claimJob(pool());
        if(!inFlight)throw new Error('NO_JOB');
        const insert={requestId:randomUUID(),expectedCount:2,items:[await prepare(b),await prepare()]};
        await expect(add({...insert,items:[insert.items[1],await prepare(randomUUID())]})).rejects.toThrow();
        const middle=await add(insert);
        await expect(add({...insert,requestId:randomUUID()})).rejects.toThrow();
        await expect(add({...insert,expectedCount:4,requestId:randomUUID()})).rejects.toThrow();
        await finishJob(pool(),inFlight,result('original',false),null);
        const view=await snapshot(pool(),teacher,id);
        expect(view.slots.map(q=>q.id)).toEqual([a,middle.slotIds[0],b,middle.slotIds[1]]);
        expect(view.slots.find(q=>q.id===inFlight.slotId)?.presentation).toMatchObject({answer:'original',verified:false});
        expect((await slotDetail(pool(),student,inFlight.slotId,true)).questionLevel).toBeUndefined();
        expect(view.alerts).toMatchObject([{slotId:inFlight.slotId,reason:'verification_unknown'}]);
        const material=async()=> (await uploadAttemptMaterial(pool(),storage,teacher,id,randomUUID(),image)).id;
        const input={requestId:randomUUID(),items:[{slotIds:[a,b],assetIds:[await material()]},{slotIds:[b],assetIds:[await material()]}]};
        const applied=await attachSharedMaterials(pool(),teacher,id,input);
        expect([...applied.queuedSlotIds].sort()).toEqual([a,b].sort());
        expect(await attachSharedMaterials(pool(),teacher,id,input)).toEqual(applied);
        const running=await claimJob(pool());
        if(!running)throw new Error('NO_RUNNING');
        await endExamAttempt(pool(),student,id);
        await endExamAttempt(pool(),student,id);
        await expect(uploadFreeBatchImage(pool(),storage,student,id,randomUUID(),image)).rejects.toThrow();
        await expect(add({...insert,expectedCount:4,requestId:randomUUID()})).rejects.toThrow();
        await expect(attachSharedMaterials(pool(),teacher,id,{...input,requestId:randomUUID()})).rejects.toThrow();
        await recoverJobs(pool());
        await finishJob(pool(),running,result('final'),null);
        for(let i=0;i<4;i++){
            const job=await claimJob(pool()); if(!job)break;
            await finishJob(pool(),job,result('final'),null);
        }
        expect(await claimJob(pool())).toBeNull();
        const final=await snapshot(pool(),student,id);
        expect(final.state).toBe('closed');
        expect(final.alerts).toHaveLength(0);
        expect(await add(first)).toEqual(added);
        const completed=await dashboard(pool(),teacher,{sittingId:sitting.id});
        expect(completed.summary).toMatchObject({total:4,answered:4,verified:4});
        expect(completed.modules[0]).toMatchObject({freeBatch:true,total:4});
        expect(final.slots.map(q=>[q.position,q.revision,q.images.length])).toEqual([[1,2,2],[2,1,1],[3,2,3],[4,1,1]]);
        expect(final.slots.every(q=>q.presentation?.verified)).toBe(true);
        const detail = await slotDetail(pool(),student,a,true);
        expect(detail.questionLevel).toBe('medium');
        expect(JSON.stringify(detail)).not.toContain('difficulty');
        expect((await slotDetail(pool(),student,a)).questionLevel).toBeUndefined();
        expect((await pool().query('SELECT count(*)::int AS n FROM exam_app.answer_runs WHERE student_id=$1',[student.id])).rows).toEqual([{n:6}]);
    });

    for(const engine of ['chrome','webkit'] as const) it('publishes, tracks, supplements and submits in '+engine,async()=>{
        const browser=await(engine==='chrome'?chromium.launch({executablePath:'/usr/bin/google-chrome'}):webkit.launch());
        const errors:string[]=[];
        async function open(username:string,width=1280) {
            const page=await browser.newPage({viewport:{width,height:860}});
            page.setDefaultTimeout(7000);
            page.on('pageerror',error=>errors.push(error.message));
            const login=await page.request.post(origin+'/api/v2/auth/login',{headers:{origin},data:{username,password}});
            expect(login.status()).toBe(200);
            await page.goto(origin);
            return page;
        }
        const name='pupil_'+engine;
        const pupil=await createUser(pool(),admin,{username:name,displayName:name,password,roles:['student']},await hashPassword(password));
        const calls:{model:string;images:number}[]=[];
        const solve=fixtureSolver(calls);
        async function drain(count:number){
            const work=()=>processJob(pool(),solve,AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]));
            for(let i=0;i<count;i++)expect(await work()).toBe(true);
            expect(await work()).toBe(false);
        }
        try {
            const page=await open(admin.username);
            await page.getByRole('navigation',{name:'管理导航'}).getByRole('button',{name:'考试安排'}).click();
            await page.getByRole('tab',{name:'场次',exact:true}).click();
            await page.getByRole('button',{name:'新建场次'}).click();
            const create=page.getByRole('dialog',{name:'新建场次'});
            await create.getByLabel('场次名称').fill('批次'+engine);
            await create.getByRole('combobox',{name:'考试模式'}).click();
            await page.getByRole('option',{name:'自由批次'}).click();
            await browserExpect(create.getByRole('combobox',{name:'考试模板'})).toHaveCount(0);
            await create.getByRole('button',{name:'保存场次'}).click();
            await page.getByRole('article',{name:'批次'+engine}).getByRole('button',{name:'查看考试'}).click();
            await page.getByRole('button',{name:'新建具体考试'}).click();
            const exam=page.getByRole('dialog',{name:'新建具体考试'});
            await exam.getByLabel('考试名称').fill('练习'+engine);
            for(const [label,value] of [['学生',name],['负责老师',teacher.username]] as const) {
                await exam.getByRole('combobox',{name:label,exact:true}).click();
                await exam.getByRole('option',{name:new RegExp(value)}).click();
                await page.keyboard.press('Escape');
            }
            await browserExpect(exam.getByRole('combobox',{name:/考试时间|答案模式/})).toHaveCount(0);
            await exam.getByRole('button',{name:'保存考试'}).click();
            await exam.waitFor({state:'hidden'});
            await page.close();

            const studentPage=await open(name,390);
            await studentPage.getByRole('dialog',{name:'准备开始考试'}).getByRole('button',{name:'开始考试'}).click();
            const batch=studentPage.getByRole('region',{name:'自由批次'});
            await browserExpect(batch).toContainText('0 题');
            const staff=await open(teacher.username);
            let changes=0;
            staff.on('websocket',ws=>ws.on('framereceived',frame=>{
                if(String(frame.payload).includes('"changed"'))changes++;
            }));
            await staff.getByRole('navigation',{name:'管理导航'}).getByRole('button',{name:'实时跟踪'}).click();
            await staff.getByRole('article').filter({hasText:name}).getByRole('button',{name:'查看',exact:true}).click();
            const monitor=staff.getByRole('dialog',{name,exact:true});
            await browserExpect(monitor).toContainText('等待学生上传题目');
            const file=(n:number)=>({name:'photo-'+n+'.jpg',mimeType:'image/jpeg',buffer:image});
            const pick=async(label:string,ids:number[])=>{
                const picker=studentPage.waitForEvent('filechooser');
                await batch.getByRole('button',{name:label}).click();
                await (await picker).setFiles(ids.map(file));
                const dialog=studentPage.getByRole('dialog',{name:label});
                await browserExpect(dialog.locator('li')).toHaveCount(ids.length);
                return dialog;
            };
            const grid=monitor.locator('.monitor-navigation .slot-grid button');
            const first=await pick('批量上传',[10,2]);
            await browserExpect(first.locator('li').first()).toContainText('photo-2.jpg');
            const byName=first.getByRole('button',{name:'按文件名'});
            await browserExpect(byName).toHaveAttribute('aria-pressed','true');
            const move=first.getByRole('button',{name:'下移 photo-2.jpg'});
            expect(await move.evaluate(button=>{
                const { width, height }=button.getBoundingClientRect();
                return Math.min(width,height);
            })).toBeGreaterThanOrEqual(44);
            await move.click();
            await browserExpect(byName).toHaveAttribute('aria-pressed','false');
            await browserExpect(first.locator('li').first()).toContainText('photo-10.jpg');
            await byName.click();
            await browserExpect(byName).toHaveAttribute('aria-pressed','true');
            // Lose the receipt after commit. Only an explicit retry may submit the exact same request.
            let uploads=0;
            await studentPage.route('**/batch/images',async route=>{
                if(++uploads===2)await route.fulfill({status:409,json:{message:'请重试第二张图'}});
                else await route.continue();
            });
            await first.getByRole('button',{name:/确认并答题/}).click();
            await browserExpect(first).toContainText('请重试第二张图');
            expect(await claimJob(pool())).toBeNull();
            await studentPage.route('**/batch',async route=>{await route.fetch();await route.abort();},{times:1});
            await first.getByRole('button',{name:/确认并答题/}).click();
            await browserExpect(first).toContainText('暂未收到回执');
            await first.getByRole('button',{name:'重试确认'}).click();
            await first.waitFor({state:'hidden'});
            await browserExpect(grid).toHaveCount(2);
            expect(uploads).toBe(3);
            expect(changes).toBeGreaterThan(0);
            await drain(2);
            await browserExpect(monitor.locator('button.slot-overview-passed')).toHaveCount(2);
            await browserExpect(studentPage.locator('.current-answer .answer-status .badge')).toHaveText(['中等','AI 已核验']);
            await browserExpect(studentPage.locator('.current-answer .badge.orange')).toBeVisible();
            await browserExpect(studentPage.locator('.current-answer .question-summary-text')).toHaveText('Compute 2 + 2');
            const append=await pick('追加题目',[11]);
            await append.getByRole('button',{name:/确认并答题/}).click();
            await browserExpect(grid).toHaveCount(3);
            await batch.getByRole('button',{name:/第2题/}).click();
            const insert=await pick('插入题目',[12,13]);
            const placement=insert.getByRole('combobox',{name:'整组位置'});
            expect(await placement.evaluate(select=>{
                const label=select.closest('label');
                return label && label.clientHeight <= select.getBoundingClientRect().height + 2;
            })).toBe(true);
            await insert.getByLabel('photo-13.jpg 插入原题前').fill('4');
            await browserExpect(insert.getByRole('button',{name:/确认并答题/})).toBeDisabled();
            await insert.getByLabel('photo-13.jpg 插入原题前').fill('');
            await browserExpect(insert.locator('li').first()).toContainText('第2题');
            await browserExpect(insert.locator('li').last()).toContainText('第5题');
            expect(await studentPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
            await insert.getByRole('button',{name:/确认并答题/}).click();
            await browserExpect(grid).toHaveCount(5);
            await drain(3);
            await browserExpect(monitor.locator('button.slot-overview-passed')).toHaveCount(5);
            await batch.getByRole('button',{name:'批量补图'}).click();
            const share=studentPage.getByRole('dialog',{name:'批量补图'});
            const picker=studentPage.waitForEvent('filechooser');
            await share.getByRole('button',{name:/相册选择/}).click();
            await (await picker).setFiles([file(21),file(22)]);
            await browserExpect(share.locator('.shared-thumb')).toHaveCount(2);
            await share.getByRole('button',{name:'清空选择'}).click();
            await share.locator('.shared-slot-btn').nth(0).click();
            await share.locator('.shared-slot-btn').nth(1).click();
            await browserExpect(share.locator('.shared-slot-btn.selected')).toHaveCount(2);
            await share.getByRole('button',{name:'补图并重答'}).click();
            await share.waitFor({state:'hidden'});
            await browserExpect(monitor.locator('button.slot-overview-answering')).toHaveCount(2);
            await batch.getByRole('button',{name:'提交批次'}).click();
            await studentPage.getByRole('button',{name:'确认提交'}).click();
            await browserExpect(batch).toContainText('已提交，仍有 2 题继续处理');
            await browserExpect(monitor.getByRole('button',{name:'批量补图'})).toHaveCount(0);
            await drain(2);
            await browserExpect(batch).toContainText('批次已提交');
            await browserExpect(monitor.locator('button.slot-overview-passed')).toHaveCount(5);
            await browserExpect(batch.getByRole('button',{name:'追加题目'})).toHaveCount(0);
            expect(calls.map(c=>c.model)).toEqual(Array.from({length:7},()=>['solver','verifier']).flat());
            expect(calls.filter(c=>c.model==='solver').map(c=>c.images)).toEqual([1,1,1,1,1,3,3]);
            const counts=await pool().query('SELECT count(*)::int AS n FROM exam_app.answer_runs WHERE student_id=$1',[pupil.id]);
            expect(counts.rows).toEqual([{n:7}]);
            expect(errors).toEqual([]);
        }finally{await browser.close();}
    },65000);

    for (const engine of ['chrome','webkit'] as const) it('captures in order and safely edits open questions in '+engine,async()=>{
        const name='capture_'+engine;
        const owner=await createUser(pool(),admin,{username:name,displayName:name,password,roles:['student']},await hashPassword(password));
        const event=await createExamEvent(pool(),admin,{requestId:randomUUID(),title:'自由练习 '+engine,templateId:FREE_BATCH_TEMPLATE_ID});
        const sitting=await createConcreteExam(pool(),admin,event.id,{title:'数学与推理',opensAt:new Date(Date.now()-60000).toISOString(),
            closesAt:null,studentIds:[owner.id],supportIds:[teacher.id],requestId:randomUUID()});
        const browser=await launchCameraBrowser(engine);
        const page=await browser.newPage({viewport:{width:390,height:844}});
        const errors:string[]=[];
        page.on('pageerror',err=>errors.push(err.message));
        page.setDefaultTimeout(6500);
        try {
            const login=await page.request.post(origin+'/api/v2/auth/login',{headers:{origin},data:{username:name,password}});
            expect(login.status()).toBe(200);
            await page.goto(origin);
            await page.getByRole('dialog',{name:'准备开始考试'}).getByRole('button',{name:'开始考试',exact:true}).click();
            const camera=await openTestCamera(page);
            const shutter=camera.getByRole('button',{name:'拍一张'});
            await page.route('**/batch',async route=>{await route.fetch();await route.abort();},{times:1});
            await shutter.click();
            await camera.getByRole('button',{name:'重试保存'}).click();
            await browserExpect(camera).toContainText('已保存 1 张');
            await shutter.click();
            await shutter.click();
            await finishTestCamera(page);
            const batch=page.getByRole('region',{name:'自由批次'});
            await browserExpect(batch.locator('.slot-grid button')).toHaveCount(3);
            const job=await claimJob(pool());
            if(!job)throw new Error('NO_JOB');
            const id=job.attemptId;
            const before=await snapshot(pool(),owner,id);
            const expectedIds=before.slots.map(q=>q.id);
            const orderedIds=expectedIds.filter(value=>value!==job.slotId).reverse();
            const change={requestId:randomUUID(),expectedIds,orderedIds};
            const edit=(data:unknown)=>page.request.post(origin+'/api/v2/attempts/'+id+'/batch/edit',{headers:{origin,'content-type':'application/json'},data:JSON.stringify(data)});
            expect((await edit(change)).status()).toBe(200);
            expect((await edit(change)).status()).toBe(200);
            expect((await edit({...change,requestId:randomUUID()})).status()).toBe(409);
            expect((await snapshot(pool(),teacher,id)).slots.map(q=>q.id)).toEqual(orderedIds);
            expect((await dashboard(pool(),teacher,{sittingId:sitting.id})).students[0]?.total).toBe(2);
            expect(await finishJob(pool(),job,result('late'),null)).toBe(false);
            await expect(slotDetail(pool(),owner,job.slotId)).rejects.toThrow();
            for(const _slot of orderedIds) {
                const remaining=await claimJob(pool());
                if(!remaining)throw new Error('MISSING_RETAINED_JOB');
                if (remaining.slotId === orderedIds[0]) await finishJob(pool(),remaining,null,'MODEL_UNAVAILABLE');
                else await finishJob(pool(),remaining,result('4'),null);
            }
            expect(await claimJob(pool())).toBeNull();
            expect((await dashboard(pool(),teacher,{sittingId:sitting.id})).issues).toHaveLength(1);
            await batch.getByRole('button',{name:'调整题目'}).click();
            const editor=page.getByRole('dialog',{name:'调整批次图片'});
            await editor.getByRole('button',{name:'上移第2题'}).click();
            await editor.getByRole('button',{name:'删除第2题'}).click();
            await editor.getByRole('button',{name:'保存批次调整'}).click();
            await editor.getByRole('button',{name:'确认批次调整'}).click();
            await browserExpect(batch.locator('.slot-grid button')).toHaveCount(1);
            expect((await snapshot(pool(),teacher,id)).slots.map(s=>s.id)).toEqual([orderedIds[1]]);
            expect((await dashboard(pool(),teacher,{sittingId:sitting.id})).issues).toHaveLength(0);
            const extra=await openTestCamera(page);
            await extra.getByRole('button',{name:'拍一张'}).click();
            await extra.getByRole('button',{name:'拍一张'}).click();
            await finishTestCamera(page);
            for(let i=0;i<2;i++) {
                const failed=await claimJob(pool());
                if (!failed) throw new Error('NO_FAILED_JOB');
                await finishJob(pool(),failed,null,'MODEL_UNAVAILABLE');
            }
            await batch.getByRole('button',{name:'重试失败题（2）'}).click();
            const retry=page.getByRole('dialog',{name:'重试失败题'});
            await browserExpect(retry).toContainText('第 2、3 题');
            await retry.getByRole('button',{name:'确认重试'}).click();
            await retry.waitFor({state:'hidden'});
            const runs=await snapshot(pool(),teacher,id);
            expect(runs.slots.map(s=>s.status)).toEqual(['completed','queued','queued']);
            expect(runs.slots[0]?.runId).toBe(before.slots.find(s=>s.id===orderedIds[1])?.runId);
            for(let i=0;i<2;i++){
                const retried=await claimJob(pool());
                if(!retried)throw new Error('MISSING_RETRY');
                await finishJob(pool(),retried,result('4'),null);
            }
            expect(await claimJob(pool())).toBeNull();
            const activeIds=runs.slots.map(slot=>slot.id);
            expect((await edit({requestId:randomUUID(),expectedIds:activeIds,orderedIds:[]})).status()).toBe(200);
            expect((await snapshot(pool(),teacher,id)).slots).toHaveLength(0);
            await browserExpect(batch.locator('.slot-grid button')).toHaveCount(0);
            const next=await openTestCamera(page);
            await next.getByRole('button',{name:'拍一张'}).click();
            await finishTestCamera(page);
            const added=await claimJob(pool());
            if(!added) throw new Error('MISSING_ADDED_JOB');
            expect(activeIds).not.toContain(added.slotId);
            await finishJob(pool(),added,result('4'),null);
            expect((await snapshot(pool(),teacher,id)).slots.map(slot=>slot.position)).toEqual([1]);
            await endExamAttempt(pool(),owner,id);
            expect((await edit({requestId:randomUUID(),expectedIds:orderedIds,orderedIds:[]})).ok()).toBe(false);
            expect(errors).toEqual([]);
        }finally{await browser.close();}
    },35000);

    it('adds three full imports without losing any of the 300 slot identities',async()=>{
        const event=await createExamEvent(pool(),admin,{requestId:randomUUID(),title:'连续追加',templateId:FREE_BATCH_TEMPLATE_ID});
        const sitting=await createConcreteExam(pool(),admin,event.id,{title:'大批次',opensAt:new Date(Date.now()-60000).toISOString(),
            closesAt:null,studentIds:[other.id],supportIds:[teacher.id],requestId:randomUUID()});
        const assignment=(await pool().query<{id:string}>('SELECT id FROM exam_app.exam_assignments WHERE sitting_id=$1',[sitting.id])).rows[0];
        if(!assignment)throw new Error('NO_ASSIGNMENT');
        const {id}=await startAttempt(pool(),other,assignment.id);
        const expected:string[]=[];
        for(let batch=0;batch<3;batch++){
            const items=[];
            const beforeId=batch===2?expected[0]??null:null;
            for(let i=0;i<100;i++){
                const asset=await uploadFreeBatchImage(pool(),storage,other,id,randomUUID(),image);
                items.push({assetId:asset.id,beforeId});
            }
            const input={requestId:randomUUID(),expectedCount:expected.length,items};
            const added=await importFreeBatch(pool(),other,id,input);
            if(beforeId)expected.unshift(...added.slotIds);else expected.push(...added.slotIds);
            expect(added.slotIds).toHaveLength(100);
        }
        const view=await snapshot(pool(),teacher,id);
        expect(view.slots.map(q=>q.id)).toEqual(expected);
        expect(view.slots.map(q=>q.position)).toEqual(Array.from({length:300},(_,i)=>i+1));
        expect(new Set(view.slots.map(q=>q.runId)).size).toBe(300);
        expect(view.slots.every(q=>q.status==='queued'&&q.images.length===1)).toBe(true);
        await expect(importFreeBatch(pool(),other,id,{requestId:randomUUID(),expectedCount:300,
            items:[{beforeId:null,assetId:randomUUID()}]})).rejects.toThrow();
        await endExamAttempt(pool(),teacher,id);
        expect((await snapshot(pool(),other,id)).timing.endedBy).toBe('teacher');
    },90000);
});
