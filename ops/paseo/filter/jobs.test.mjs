import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {makeJobs} from './jobs.mjs';
import {evaluate,fingerprint} from './turn-proof.mjs';
import {readFileSync,mkdtempSync,unlinkSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
const meta={session:'one'},x={requestKey:'readiness-001',prompt:'test',revision:'v1'};
const settings={model:'test',reasoningEffort:'medium',permissionMode:'read-only'};
const proof={verified:true},threadId=randomUUID(),turnId=randomUUID();
const picker={scope:m=>m?.session,resolve:async()=>({...settings,source:'desktop',mode:'new',revision:'v1'}),bind:()=>({revision:'v2'})};
const turn=async o=>{o.onStarted({threadId,turnId});return {threadId,turnId,result:'complete'}};
function fixture(t,overrides={}){
 const jobs=makeJobs({filename:':memory:',key:'test',picker,turn,monitor:()=>async()=>({proof}),waitMs:150,interval:3,...overrides});
 t.after(jobs.close);return jobs;
}
test('exact proof requires sandbox, approval, model and reasoning',()=>{
 const c={sandbox_policy:{type:'read-only'},model:'test',effort:'medium',approval_policy:'never'};
 assert.ok(evaluate(c,settings).verified);
 for(const field of Object.keys(c))assert.equal(evaluate({...c,[field]:null},settings).verified,false);
 assert.equal(evaluate(c,{...settings,permissionMode:'full-access'}).verified,false);
});
test('new conversation binds once, replay never resends or exposes another scope',async t=>{
 let n=0;
 const j=fixture(t,{turn:o=>{n++;return turn(o)}});
 const data=await j.submit('dispatch_selected',x,meta);
 assert.equal(data.result,'complete');assert.equal(data.revision,'v2');assert.equal(data.status,'completed');
 assert.equal((await j.submit('dispatch_selected',x,meta)).replayed,true);assert.equal(n,1);
 await assert.rejects(j.submit('dispatch_selected',{...x,prompt:'changed'},meta));
 await assert.rejects(j.read({jobId:data.jobId},{session:'two'}));
 await assert.rejects(j.submit('dispatch_selected',x,{}));
});
test('background work survives return, pages preserve Unicode and redaction',async t=>{
 const original='a'.repeat(15999)+'🌳'+'b'.repeat(16000)+'secret';
 const j=fixture(t,{waitMs:5,clean:v=>v.replaceAll('secret','hidden'),turn:async o=>{await delay(30);return {...await turn(o),result:original}}});
 let r=await j.submit('dispatch_selected',x,meta);assert.equal(r.terminal,false);await delay(70);
 let text='',offset=0;
 do {r=await j.read({jobId:r.jobId,offset},meta);text+=r.result;offset=r.nextOffset;}while(offset);
 assert.equal(text,original.replace('secret','hidden'));
});
test('no fallback when original thread or permission mismatches',async t=>{
 for(const extra of [{picker:{...picker,resolve:async()=>({...settings,source:'desktop',mode:'existing',threadId:randomUUID()})}},{monitor:()=>async()=>({proof:{verified:false}})}]){
   const j=fixture(t,extra);const r=await j.submit('dispatch_selected',x,meta);assert.equal(r.status,'failed');assert.equal(r.result,undefined);
 }
});
test('legacy route cannot override a selected desktop or full-access target',async t=>{
 let called=false;
 const j=fixture(t,{picker:{...picker,hasSelection:()=>true},dispatch:async()=>{called=true}});
 const r=await j.submit('create_agent',{...x,initialPrompt:'go'},meta);
 assert.equal(r.status,'failed');assert.match(r.error,/dispatch_selected/);assert.equal(called,false);
});
test('Paseo acknowledgement downgrade fails before reporting completion',async t=>{
 const j=fixture(t,{dispatch:async()=>({...settings,agentId:randomUUID(),permissionMode:'default'})});
 const r=await j.submit('create_agent',{...x,initialPrompt:'go',permissionMode:'full-access'},meta);
 assert.equal(r.status,'failed');assert.match(r.error,/权限/);assert.equal(r.result,undefined);
});
test('Paseo waits for a matching final even if idle and verifies settings',async t=>{
 let checks=0;
 const dispatch=async()=>({...settings,permissionMode:'full-access',agentId:randomUUID(),status:'idle',threadUrl:'codex://threads/'+threadId});
 const j=fixture(t,{dispatch,monitor:()=>async()=>({turnId,proof,done:++checks>2,result:'final'})});
 const r=await j.submit('create_agent',{...x,initialPrompt:'go'},meta);
 assert.equal(r.status,'completed');assert.equal(r.result,'final');assert.equal(r.turnId,turnId);assert.equal(checks,3);
});
test('duplicate while busy is refused, cancellation stays scoped',async t=>{
 const j=fixture(t,{waitMs:10,turn:async o=>{o.onStarted({threadId,turnId});await new Promise(r=>o.signal.addEventListener('abort',r));throw Object.assign(new Error('cancel'),{code:'CANCELLED'})}});
 const r=await j.submit('dispatch_selected',x,meta);
 const other=await j.submit('dispatch_selected',{...x,requestKey:'another-key'},meta);assert.equal(other.status,'failed');
 await assert.rejects(j.cancel(r,{session:'two'}));await j.cancel(r,meta);await delay(20);
 assert.equal((await j.read(r,meta)).status,'cancelled');
});
test('selected progress requires the same chat, native thread and a confirmed live turn',async t=>{
 const entered=Promise.withResolvers(),finish=Promise.withResolvers();
 const j=fixture(t,{
   picker:{...picker,resolve:async()=>({...settings,source:'desktop',mode:'existing',threadId})},
   turn:async options=>{entered.resolve(options);await finish.promise;return {threadId,turnId,result:'private final text'};}
 });
 assert.equal(j.selectedProgress(meta,threadId),null);
 const submission=j.submit('dispatch_selected',x,meta);
 const options=await entered.promise;
 try{
   assert.equal(j.selectedProgress(meta,threadId),null);
   options.onStarted({threadId,turnId});
   options.onProgress('private raw command or path');
   const snapshot=j.selectedProgress(meta,threadId);
   assert.deepEqual(snapshot,{jobId:snapshot.jobId,source:'desktop',status:'running'});
   assert.equal(j.selectedProgress({session:'two'},threadId),null);
   assert.equal(j.selectedProgress({},threadId),null);
   assert.equal(j.selectedProgress(meta,randomUUID()),null);
   assert.equal(j.selectedProgress(meta,null),null);
   options.onProgress('已完成一项本地命令。');
   assert.equal(j.selectedProgress(meta,threadId).progress,'已完成一项本地命令。');
 }finally{finish.resolve();}
 const result=await submission;
 assert.equal((await j.read({jobId:result.jobId,waitSeconds:1},meta)).status,'completed');
 assert.equal(j.selectedProgress(meta,threadId),null);
});
test('an idle lab agent awaiting the matched turn record is not reported as active execution',async t=>{
 let completed=false;
 const j=fixture(t,{waitMs:20,dispatch:async()=>({...settings,agentId:randomUUID(),status:'idle',threadUrl:'codex://threads/'+threadId}),
   monitor:()=>async()=>({turnId,proof,done:completed,result:'private result'})});
 const result=await j.submit('create_agent',{...x,initialPrompt:'go'},meta);
 try{
   assert.deepEqual(j.selectedProgress(meta,threadId),{jobId:result.jobId,source:'lab',status:'awaiting_record'});
 }finally{completed=true;}
 assert.equal((await j.read({jobId:result.jobId,waitSeconds:1},meta)).status,'completed');
 assert.equal(j.selectedProgress(meta,threadId),null);
});
test('result card polls without posting a chat message, sends only on click',async()=>{
 const elements={},events={},out=[];
 const frame={postMessage:m=>out.push(m)};
 const ctx={parent:frame,document:{hidden:false,getElementById:id=>elements[id]??={textContent:''},addEventListener(){}},
   window:{},addEventListener:(name,fn)=>events[name]=fn,setTimeout:()=>1,clearTimeout(){}};
 vm.runInNewContext(readFileSync(new URL('./result.html',import.meta.url),'utf8').split('<script>')[1].split('</script>')[0],ctx);
 const send=data=>events.message({source:frame,data:{jsonrpc:'2.0',...data}});
 send({id:out[0].id,result:{}});await delay(1);
 send({method:'ui/notifications/tool-result',params:{structuredContent:{jobId:'test',status:'running'}}});
 const waiting=ctx.refresh();const req=out.at(-1);assert.equal(req.params.name,'wait_for_task');
 send({id:req.id,result:{structuredContent:{jobId:'test',status:'completed',terminal:true,offset:0,result:'final'}}});await waiting;
 assert.equal(elements.answer.textContent,'final');assert.ok(!out.some(m=>m.method==='ui/message'));
 const click=elements.share.onclick();assert.equal(out.at(-1).method,'ui/message');send({id:out.at(-1).id,result:{}});await click;
});

const heldTarget={...settings,source:'desktop',mode:'existing',revision:'v1',threadId,exe:'private-exe',cwd:'private-project'};
const heldPicker={...picker,resolve:async()=>heldTarget};
const writerRejected=async()=>{throw Object.assign(new Error('existing writer'),{code:'THREAD_BUSY',queueEligible:true})};
test('dispatch keeps waiting through queued and running and can return a verified final in its first response',async t=>{
  let state='queued';
  const queue={prepare:async()=>settings,enqueue:async()=>({queueId:'item'}),
    inspect:async()=>state==='queued'?{state}:{state,turnId,proof,result:'finished without another call'}};
  const j=fixture(t,{picker:heldPicker,turn:writerRejected,desktopQueue:queue,waitMs:1500});
  const submitted=j.submit('dispatch_selected',x,meta);
  await delay(200);state='running';await delay(200);state='completed';
  const r=await submitted;
  assert.equal(r.status,'completed');assert.equal(r.result,'finished without another call');
  assert.deepEqual(r.stages.map(s=>s.status),['queued','running','completed']);
  assert.equal(r.continuation,undefined);
});
test('a nonterminal receipt includes callable continuation and the next wait spans the running transition',async t=>{
  let state='queued',submits=0;
  const queue={prepare:async()=>settings,enqueue:async()=>{submits++;return {queueId:'item'}},
    inspect:async()=>state==='queued'?{state}:{state,turnId,proof,result:'matched final'}};
  const j=fixture(t,{picker:heldPicker,turn:writerRejected,desktopQueue:queue,waitMs:550});
  const first=await j.submit('dispatch_selected',x,meta);
  assert.equal(first.terminal,false);assert.equal(first.continuation.tool,'wait_for_task');
  assert.deepEqual(first.continuation.arguments,{jobId:first.jobId,waitSeconds:25});
  const waiting=j.read(first.continuation.arguments,meta);
  await delay(20);state='running';await delay(230);state='completed';
  const last=await waiting;
  assert.equal(last.result,'matched final');assert.equal(last.continuation,undefined);assert.equal(submits,1);
});
test('writer-owned original is queued exactly once, reports progress and returns the matched result',async t=>{
  let submissions=0,phase='queued';
  const queue={prepare:async()=>settings,enqueue:async j=>{assert.equal(j.threadId,threadId);submissions++;return {queueId:'private-receipt'}},
    inspect:async()=>phase==='queued'?{state:phase}:{state:phase,turnId,proof,result:'通过'}};
  const j=fixture(t,{picker:heldPicker,turn:writerRejected,desktopQueue:queue,waitMs:35});
  let r=await j.submit('dispatch_selected',x,meta);
  assert.equal(r.status,'queued');assert.equal(r.terminal,false);assert.equal(r.delivery,'desktopQueue');
  assert.equal(r.model,settings.model);assert.equal(r.permissionMode,'read-only');assert.equal(r.reasoningEffort,'medium');
  assert.deepEqual(r.stages.map(s=>s.status),['queued']);assert.doesNotMatch(JSON.stringify(r),/private-project|private-exe|private-receipt/);
  assert.equal(j.selectedProgress(meta,threadId).status,'queued');
  assert.equal((await j.cancel(r,meta)).cancellation.status,'desktopRequired');
  assert.equal((await j.submit('dispatch_selected',x,meta)).replayed,true);assert.equal(submissions,1);
  phase='running';await delay(15);r=await j.read({jobId:r.jobId},meta);
  assert.equal(r.status,'running');assert.equal(r.turnId,turnId);
  phase='completed';r=await j.read({jobId:r.jobId,waitSeconds:1},meta);
  assert.equal(r.result,'通过');assert.equal(r.proof.verified,true);
  assert.deepEqual(r.stages.map(s=>s.status),['queued','running','completed']);
  assert.ok(r.stages.every(s=>Number.isFinite(Date.parse(s.at))));
});
test('existing desktop dispatch carries the same context reminder and evidence hash through the direct and queue paths',async t=>{
  let attempted,queued;
  const queue={prepare:async()=>settings,enqueue:async(job,body)=>{
    assert.equal(job.promptHash,fingerprint(body));
    queued=body;return {queueId:'test-receipt'};
  },inspect:async()=>({state:'completed',turnId,proof,result:'done'})};
  const j=fixture(t,{picker:heldPicker,turn:async o=>{attempted=o.prompt;return writerRejected()},desktopQueue:queue});
  const r=await j.submit('dispatch_selected',x,meta);
  assert.equal(r.status,'completed');assert.equal(queued,attempted);
  assert.ok(queued.startsWith(x.prompt+'\n\n'));assert.match(queued,/部署位置、机器角色/);
  assert.equal(r.promptHash,undefined);assert.equal(r.requestPromptHash,undefined);
  let fresh;
  const n=fixture(t,{turn:async o=>{fresh=o.prompt;return turn(o)}});
  assert.equal((await n.submit('dispatch_selected',x,meta)).status,'completed');
  assert.equal(fresh,x.prompt);
});
test('different inherited settings or an unrelated busy error never submit an input',async t=>{
  let count=0;
  for(const run of [writerRejected,async()=>{throw Object.assign(new Error('active'),{code:'THREAD_BUSY'})}]){
    const j=fixture(t,{picker:heldPicker,turn:run,desktopQueue:{prepare:async()=>({...settings,permissionMode:'full-access'}),enqueue(){count++}}});
    const r=await j.submit('dispatch_selected',x,meta);assert.equal(r.status,'failed');assert.equal(r.delivery,undefined);
  }
  assert.equal(count,0);
});
test('changed settings in the actual owner turn never produce a successful queue result',async t=>{
  const mismatch={verified:false,model:settings.model,reasoningEffort:'high',sandbox:'danger-full-access'};
  const queue={prepare:async()=>settings,enqueue:async()=>({queueId:'item'}),
    inspect:async()=>({state:'completed',turnId,proof:mismatch,result:'must not be published'})};
  const j=fixture(t,{picker:heldPicker,turn:writerRejected,desktopQueue:queue});
  const r=await j.submit('dispatch_selected',x,meta);
  assert.equal(r.status,'failed');assert.equal(r.result,undefined);assert.deepEqual(r.proof,mismatch);
  assert.deepEqual(r.stages.map(s=>s.status),['queued','running']);
});
test('restart with uncertain acknowledgement inspects the original client message without enqueueing twice',async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'delivery-recovery-')),filename=path.join(dir,'jobs.sqlite');
  t.after(()=>{unlinkSync(filename);rmdirSync(dir)});
  let count=0,phase='unknown';
  const queue={prepare:async()=>settings,enqueue:async()=>{count++;throw Object.assign(new Error('ack lost'),{code:'QUEUE_SUBMISSION_UNCERTAIN'})},
    inspect:async()=>phase==='unknown'?{state:phase}:{state:'completed',turnId,proof,result:'restored'}};
  const opts={filename,key:'test',picker:heldPicker,turn:writerRejected,desktopQueue:queue,interval:6,waitMs:15};
  const old=makeJobs(opts);
  const r=await old.submit('dispatch_selected',x,meta);
  assert.equal(r.status,'confirming');assert.equal(r.stages.length,0);old.close();
  phase='completed';
  const next=makeJobs(opts);
  try{
    const hit=await next.read({jobId:r.jobId,waitSeconds:1},meta);
    assert.equal(hit.result,'restored');assert.equal(hit.stages.at(-1).status,'completed');
    assert.equal((await next.submit('dispatch_selected',x,meta)).replayed,true);assert.equal(count,1);
  }finally{next.close()}
});
