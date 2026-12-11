import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {makeDesktopQueue} from './desktop-queue.mjs';
import {fingerprint,evaluate} from './turn-proof.mjs';

const body='read-only check', different='a different request';
function fixture(){
  const opts={exe:process.execPath,cwd:process.cwd(),jobId:randomUUID(),threadId:randomUUID(),model:'example',
    reasoningEffort:'medium',permissionMode:'read-only',promptHash:fingerprint(body),created:1699999999900};
  const prior={id:randomUUID(),status:'completed',startedAt:1699990000};
  const target={id:randomUUID(),status:'inProgress',startedAt:1700000000};
  const thread={id:opts.threadId,cwd:opts.cwd,model:opts.model,reasoningEffort:opts.reasoningEffort};
  const ctx={cwd:opts.cwd,model:opts.model,effort:opts.reasoningEffort,sandbox_policy:{type:'read-only'},approval_policy:'never'};
  const commands=[],queue=[],turns=[prior],history=new Map(),observations=new Map();
  const fields=text=>[{type:'text',text}];
  const clientEntry=(id=opts.jobId,text=body)=>({turnId:target.id,item:{type:'userMessage',clientId:id,content:fields(text)}});
  const handlers={
    'thread/read':()=>({thread}),
    'thread/turns/list':()=>({data:[...turns]}),
    'thread/queue/list':()=>({data:[...queue]}),
    'thread/items/list':p=>({data:history.get(p.turnId)??[]}),
    'thread/queue/add':p=>{
      assert.deepEqual(p,{threadId:opts.threadId,clientUserMessageId:opts.jobId,input:[{type:'text',text:body,text_elements:[]}]});
      const row={id:randomUUID(),input:fields(body),clientUserMessageId:p.clientUserMessageId};queue.push(row);
      return {queuedSubmission:row};
    },
  };
  const monitor=expected=>async()=>({turnId:expected.turnId,started:1700000000000,proof:evaluate(ctx,expected),...observations.get(expected.turnId)});
  const withClient=(job,operation)=>operation(async(name,p)=>{
    assert.equal(job.jobId,opts.jobId);assert.equal(p.threadId,opts.threadId);commands.push(name);
    assert.ok(handlers[name],name);return handlers[name](p);
  });
  const make=()=>makeDesktopQueue({withClient,monitor});
  const accept=()=>{queue.length=0;turns.unshift(target);history.set(target.id,[clientEntry()])};
  return {opts,target,thread,ctx,commands,queue,handlers,observations,history,clientEntry,make,accept};
}

test('desktop queue returns separate accepted, executing, and verified result receipts for the exact message',async()=>{
  const m=fixture(),api=m.make();
  const settings=await api.prepare(m.opts);
  assert.deepEqual(settings,{model:'example',reasoningEffort:'medium',permissionMode:'read-only',sandbox:'read-only',approval:'never',source:'desktopSession'});
  const receipt=await api.enqueue(m.opts,body);
  Object.assign(m.opts,receipt);
  assert.deepEqual(await api.inspect(m.opts),{state:'queued',...receipt});
  m.accept();
  const running=await api.inspect(m.opts);
  assert.equal(running.state,'running');assert.equal(running.turnId,m.target.id);assert.equal(running.startedAt,'2023-11-14T22:13:20.000Z');
  m.target.status='completed';m.target.completedAt=1700000012;
  m.observations.set(m.target.id,{done:true,result:'checked 27'});
  const finished=await m.make().inspect({...m.opts,turnId:running.turnId});
  assert.equal(finished.state,'completed');assert.equal(finished.result,'checked 27');
  assert.equal(finished.completedAt,'2023-11-14T22:13:32.000Z');
  assert.equal(m.commands.filter(n=>n==='thread/queue/add').length,1);
});

test('lost add receipt recovers from durable user message, including after restart and consumption',async()=>{
  const m=fixture(),api=m.make();
  m.handlers['thread/queue/add']=()=>{m.accept();throw Error('dropped')};
  await assert.rejects(api.enqueue(m.opts,body),{code:'QUEUE_SUBMISSION_UNCERTAIN'});
  // A same-prompt user message in the target chat has no authority to identify this job.
  const pending=m.history.get(m.target.id);m.history.set(m.target.id,[m.clientEntry(randomUUID())]);
  assert.equal((await m.make().inspect(m.opts)).state,'unknown');
  m.history.set(m.target.id,pending);
  const recovered=await m.make().inspect(m.opts);
  assert.equal(recovered.state,'running');assert.equal(recovered.turnId,m.target.id);
  assert.equal(m.commands.filter(n=>n==='thread/queue/add').length,1);
});

test('preflight fails closed for moved targets, stale settings and unknown approval reviewer',async()=>{
  for(const modify of [
    m=>m.ctx.sandbox_policy.type='danger-full-access',m=>m.ctx.effort='high',m=>m.thread.reasoningEffort='low',
    m=>m.ctx.cwd+='-changed',m=>m.thread.archived=true,m=>m.ctx.model=undefined,
    m=>{m.opts.permissionMode='default';m.ctx.sandbox_policy.type='workspace-write';m.ctx.approval_policy='on-request'},
  ]){
    const m=fixture();modify(m);
    await assert.rejects(m.make().enqueue(m.opts,body));
    assert.ok(!m.commands.includes('thread/queue/add'));
  }
});

test('queued input edits, receipt substitution, execution mode drift and native cancellation stay distinct',async()=>{
  const m=fixture(),api=m.make(),receipt=await api.enqueue(m.opts,body);
  await assert.rejects(api.inspect({...m.opts,queueId:randomUUID()}),{code:'QUEUE_RECEIPT_MISMATCH'});
  m.queue[0].input[0].text=different;
  await assert.rejects(api.inspect({...m.opts,...receipt}),{code:'QUEUE_INPUT_CHANGED'});
  m.accept();m.history.set(m.target.id,[m.clientEntry(m.opts.jobId,different)]);
  await assert.rejects(api.inspect(m.opts),{code:'QUEUE_INPUT_CHANGED'});
  m.history.set(m.target.id,[m.clientEntry()]);m.ctx.effort='high';
  const drift=await m.make().inspect(m.opts);assert.equal(drift.state,'failed');assert.equal(drift.proof.verified,false);
  m.ctx.effort='medium';m.target.status='interrupted';
  assert.equal((await m.make().inspect(m.opts)).state,'running');
  m.observations.set(m.target.id,{cancelled:true});
  assert.equal((await m.make().inspect(m.opts)).state,'cancelled');
});

test('bounded reads continue over pending and historical pages without replaying submissions',async()=>{
  const m=fixture(),api=m.make();m.accept();
  let visited=0;
  m.handlers['thread/items/list']=p=>{
    const n=Number(p.cursor??0);
    assert.equal(n,visited++);
    return n<11?{data:[],nextCursor:String(n+1)}:{data:[m.clientEntry()]};
  };
  let hit;
  for(let i=0;i<5;i++){hit=await api.inspect(m.opts);if(hit.turnId)break}
  assert.equal(hit.turnId,m.target.id);assert.equal(visited,12);
  assert.ok(!m.commands.includes('thread/queue/add'));
});
