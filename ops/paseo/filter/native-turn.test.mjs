import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import path from 'node:path';
import {runTurn} from './native-turn.mjs';

const id='11111111-1111-4111-8111-111111111111';
const other='22222222-2222-4222-8222-222222222222';
const cwd=process.cwd();
const settings={
  exe:process.execPath,cwd,threadId:id,model:'test-model',reasoningEffort:'medium',permissionMode:'full-access',prompt:'只读回归'
};
const thread={id,cwd,status:{type:'notLoaded'},canAcceptDirectInput:null,ephemeral:false};
const policies={
  'read-only':['read-only','readOnly','never'],
  'default':['workspace-write','workspaceWrite','on-request'],
  'full-access':['danger-full-access','dangerFullAccess','never']
};
const replyText='完整答复'.repeat(16000);
const message=(id,text,phase='final_answer')=>({type:'agentMessage',id,text,phase});

function mock({options={},before,emit,info={},listed=[thread],read=thread}={}) {
  const opts={...settings,...options}, calls=[];
  let environment;
  const started=[],progress=[];
  const launch=(exe,argv,config)=>{
    environment=config.env;
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),exitCode:null});
    const write=msg=>child.stdout.write(JSON.stringify(msg)+'\n');
    const notify=(method,params)=>write({method,params:{threadId:id,turnId:'turn-1',...params}});
    child.stdin.on('finish',()=>{child.exitCode=0;child.stdout.end();child.emit('close',0)});
    createInterface({input:child.stdin}).on('line',line=>{
      const msg=JSON.parse(line);
      calls.push(msg);
      const reply=result=>write({id:msg.id,result});
      if (before?.(msg,write,reply,notify)) return;
      switch (msg.method) {
        case 'initialize': return reply({});
        case 'thread/read': return reply({thread:read});
        case 'thread/list': return reply({data:listed,nextCursor:null});
        case 'thread/resume':
        case 'thread/start': {
          const [,type,approvalPolicy]=policies[opts.permissionMode];
          return reply({thread:{...thread,status:{type:'idle'}},cwd,model:opts.model,reasoningEffort:opts.reasoningEffort,
            sandbox:{type},approvalPolicy,approvalsReviewer:'user',...info});
        }
        case 'turn/start': {
          const turn={id:'turn-1',status:'inProgress'};
          notify('turn/started',{turn});
          reply({turn});
          if (emit) return emit(notify,write,child);
          notify('item/completed',{item:message('a','过程文字','commentary')});
          notify('item/completed',{turnId:'old',item:message('a','错误轮次')});
          notify('item/completed',{threadId:other,item:message('a','其他会话')});
          notify('item/completed',{item:{type:'commandExecution',id:'cmd',aggregatedOutput:'不应作为最终结果'}});
          notify('item/completed',{item:message('b','第一部分','partial_answer')});
          notify('item/completed',{item:message('c',replyText)});
          notify('turn/completed',{turn:{id:'turn-1',status:'completed',items:[message('c',replyText)]}});
        }
      }
    });
    return child;
  };
  const run=()=>runTurn({onStarted:m=>started.push(m),onProgress:v=>progress.push(v),...opts},launch);
  return {run,calls,started,progress,env:()=>environment,methods:()=>calls.map(c=>c.method)};
}

for (const [permissionMode,[sandbox,,approvalPolicy]] of Object.entries(policies)) {
  test('new thread honors '+permissionMode+' and extracts only this turn',async()=>{
    const m=mock({options:{permissionMode,threadId:null}});
    const result=await m.run();
    assert.deepEqual(m.methods(),['initialize','initialized','thread/start','turn/start']);
    const p=m.calls[2].params;
    assert.deepEqual([p.sandbox,p.approvalPolicy,p.approvalsReviewer,p.config.model_reasoning_effort,p.model],
      [sandbox,approvalPolicy,'user',settings.reasoningEffort,settings.model]);
    assert.deepEqual(m.started,[{threadId:id,turnId:'turn-1',model:settings.model,reasoningEffort:'medium',permissionMode}]);
    assert.deepEqual(result,{...m.started[0],result:'第一部分\n\n'+replyText});
    assert.equal(m.progress.length,1);
    assert.ok(Object.keys(m.env()).every(k=>!/key|token|secret|password|proxy|tunnel/i.test(k)));
  });
}

test('existing chat must still appear in the unarchived project, including later pages',async()=>{
  const m=mock({before(msg,write,reply){
    if (msg.method==='thread/list' && !msg.params.cursor) {reply({data:[],nextCursor:'page2'}); return true}
  }});
  await m.run();
  assert.deepEqual(m.methods(),['initialize','initialized','thread/read','thread/list','thread/list','thread/resume','turn/start']);
  assert.equal(m.calls[3].params.archived,false);
  assert.deepEqual(m.calls[3].params.sourceKinds,['cli','vscode','appServer']);
  assert.equal(m.calls[4].params.cursor,'page2');
  assert.equal(m.calls[5].params.threadId,id);
  assert.equal(m.calls[5].params.excludeTurns,true);
  assert.deepEqual(m.calls[6].params,{threadId:id,model:settings.model,effort:'medium',input:[{type:'text',text:settings.prompt,text_elements:[]}]});
});

for (const [name,scenario,code] of [
  ['different project',{read:{...thread,cwd:path.join(cwd,'other')}},'THREAD_UNAVAILABLE'],
  ['archived path',{read:{...thread,path:path.join(cwd,'archived_sessions','old.jsonl')}},'THREAD_UNAVAILABLE'],
  ['no active entry',{listed:[]},'THREAD_UNAVAILABLE'],
  ['active chat',{read:{...thread,status:{type:'active'}}},'THREAD_BUSY'],
  ['read-only owner',{read:{...thread,canAcceptDirectInput:false}},'THREAD_BUSY'],
  ['write-locked resume',{before(msg,write){
    if (msg.method==='thread/resume') {write({id:msg.id,error:{message:'write lock held sensitive-example'}});return true}
  }},'THREAD_BUSY'],
  ['idle desktop owns writer',{before(msg,write){
    if(msg.method==='thread/resume'){write({id:msg.id,error:{code:-32600,message:'thread sensitive-example already has an active writer'}});return true}
  }},'THREAD_BUSY'],
  ['wrong resumed id',{info:{thread:{...thread,id:other}}},'THREAD_UNAVAILABLE'],
  ['changed working directory',{info:{cwd:path.join(cwd,'other')}},'THREAD_UNAVAILABLE'],
  ['downgrade to workspace',{info:{sandbox:{type:'workspaceWrite'}}},'PERMISSION_MISMATCH'],
  ['unexpected upgrade',{options:{permissionMode:'read-only'},info:{sandbox:{type:'dangerFullAccess'}}},'PERMISSION_MISMATCH'],
  ['approval mismatch',{info:{approvalPolicy:'on-request'}},'PERMISSION_MISMATCH'],
  ['automated reviewer',{info:{approvalsReviewer:'auto_review'}},'PERMISSION_MISMATCH'],
  ['model mismatch',{info:{model:'other-model'}},'MODEL_MISMATCH'],
  ['effort mismatch',{info:{reasoningEffort:null}},'MODEL_MISMATCH'],
  ['missing mode',{options:{permissionMode:undefined}},'INVALID_SELECTION'],
  ['missing thread selection',{options:{threadId:undefined}},'INVALID_SELECTION']
]) {
  test('rejects '+name+' without falling back to another chat or sending text',async()=>{
    const m=mock(scenario);
    await assert.rejects(m.run(),e=>e.code===code&&!e.message.includes('sensitive-example'));
    assert.ok(!m.methods().includes('thread/start'));
    assert.ok(!m.methods().includes('turn/start'));
    assert.ok(!m.methods().includes('thread/unarchive'));
  });
}

test('never grants a server approval and interrupts the right turn',async()=>{
  const m=mock({emit(notify,write){
    write({method:'item/commandExecution/requestApproval',id:61,params:{threadId:id,turnId:'turn-1'}});
  }});
  await assert.rejects(m.run(),{code:'APPROVAL_REQUIRED'});
  assert.deepEqual(m.calls.find(m=>m.id===61).result,{decision:'cancel'});
  assert.deepEqual(m.calls.at(-1).params,{threadId:id,turnId:'turn-1'});
  assert.equal(m.calls.at(-1).method,'turn/interrupt');
});

test('only an explicit writer rejection before input submission permits a queued dispatch',async()=>{
  for(const [method,message,eligible] of [
    ['thread/resume','thread example already has an active writer',true],
    ['thread/resume','busy acquiring unrelated lock',false],
    ['turn/start','thread example already has an active writer',false],
  ]){
    const m=mock({before(msg,write){
      if(msg.method===method){write({id:msg.id,error:{code:-32600,message}});return true}
    }});
    await assert.rejects(m.run(),e=>e.code==='THREAD_BUSY'&&Boolean(e.queueEligible)===eligible);
  }
});

test('cancellation sends a single targeted interrupt',async()=>{
  const controller=new AbortController();
  const m=mock({options:{signal:controller.signal,onStarted:()=>controller.abort()},emit(){}});
  await assert.rejects(m.run(),{code:'CANCELLED'});
  assert.deepEqual(m.methods().filter(v=>v==='turn/interrupt'),['turn/interrupt']);
});

test('server side model reroute cannot silently change the selected model',async()=>{
  const m=mock({emit(notify){notify('model/rerouted',{fromModel:settings.model,toModel:'other-model'})}});
  await assert.rejects(m.run(),{code:'MODEL_MISMATCH'});
  assert.equal(m.calls.at(-1).method,'turn/interrupt');
});

test('disconnect while waiting for the result is not treated as a complete answer',async()=>{
  const m=mock({emit(notify,write,child){
    notify('item/completed',{item:message('a','部分内容','partial_answer')});
    child.stdout.end();
  }});
  await assert.rejects(m.run(),{code:'DISCONNECTED'});
});

for (const [status,code] of [['interrupted','CANCELLED'],['failed','TURN_FAILED'],['completed','NO_RESULT']]) {
  test('does not report success for '+code,async()=>{
    const m=mock({emit(notify){
      notify('turn/completed',{turn:{id:'turn-1',status,items:[message('a','不算结果','commentary')]}});
    }});
    await assert.rejects(m.run(),{code});
  });
}
