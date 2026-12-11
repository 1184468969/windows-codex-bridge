import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {serve,scheduler} from './server.mjs';

const cwd=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../workspaces/paseo-lab');
const agentId=randomUUID(), workspaceId='wks_example';
const task={requestKey:'test-key-1',title:'Sample',initialPrompt:'Read README',model:'gpt-6.2-astra',reasoningEffort:'low'};
const catalog={models:[task.model,'gpt-6.2-sol','gpt-6-luna'].map(id=>({provider:'codex',id,
  thinkingOptions:(id.endsWith('luna')?['low','medium']:['low','medium','ultra']).map(id=>({id}))}))};
const provider={provider:'codex',enabled:true,modes:[{id:'auto',label:'Default Permissions'},{id:'full-access',label:'Full Access'},{id:'auto-review'}]};
function fixture(t,{forceDefault=false}={}){
  const calls=[], snap={id:agentId,provider:'codex',cwd,currentModeId:'auto',pendingPermissions:[],status:'running',model:'gpt-6.2-astra'};
  const mock=async (name,x)=>{
    calls.push({name,x});
    switch(name){
      case 'list_models':return catalog;
      case 'inspect_provider':return provider;
      case 'update_agent':
        if(x.settings.modeId && !forceDefault)snap.currentModeId=x.settings.modeId;
        snap.model=x.settings.model??snap.model;
        snap.thinkingOptionId=x.settings.thinkingOptionId;
        return {success:true};
      case 'list_workspaces':return {workspaces:[{workspaceId,isolation:'local',cwd}]};
      case 'create_agent':
        snap.labels=x.labels;
        snap.currentModeId=forceDefault?'auto':x.settings.modeId;
        snap.model=x.provider.split('/')[1];
        snap.thinkingOptionId=x.settings.thinkingOptionId;
        snap.persistence={provider:'codex',sessionId:randomUUID()};
        return {agentId,type:'codex',currentModeId:snap.currentModeId,workspaceId,cwd,status:snap.status};
      case 'get_agent_status':return {snapshot:snap};
      case 'get_agent_activity':return {agentId,updateCount:3,content:'sample'};
      case 'list_agents':{
        const owned={agentId,provider:'codex',cwd,labels:snap.labels};
        return {agents:x.labels?[owned]:[owned,{...owned,agentId:randomUUID()}]};
      }
      case 'send_agent_prompt':return {success:true,disposition:'steered',status:'running'};
      case 'respond_to_permission':return {success:true};
      default:throw Error('Unexpected operation '+name);
    }
  };
  const gate=scheduler(mock,':memory:');
  t.after(()=>gate.close());
  return {gate,calls,snap};
}

test('strict HTTP MCP catalog, authorization, unknown operations, no privilege overrides',async t=>{
  const token=randomUUID();
  const seen=[];
  const http=serve(async (name,x)=>{seen.push({name,x});return {content:'Bearer '+token};},token);
  http.listen(0,'127.0.0.1');await once(http,'listening');t.after(()=>http.close());
  const url='http://127.0.0.1:'+http.address().port+'/mcp';
  const rpc=async (method,params={},auth=token)=>{
    const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream',Authorization:'Bearer '+auth},
       body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method,params})});
    return {code:r.status,...await r.json()};
  };
  assert.equal((await rpc('tools/list',{},'invalid')).code,401);
  const tools=(await rpc('tools/list')).result.tools;
  assert.equal(tools.length,15);
  assert.deepEqual(tools.filter(tool=>!tool.annotations.readOnlyHint).map(tool=>tool.name).sort(),['cancel_agent','create_agent','respond_to_permission','send_agent_prompt']);
  const deny=async(name,args)=>{
    const r=await rpc('tools/call',{name,arguments:args});
    assert.ok(r.error||r.result?.isError,name+JSON.stringify(args));
  };
  await deny('run_terminal_command',{command:'whoami'});
  await deny('set_agent_mode',{modeId:'full-access'});
  await deny('inspect_provider',{provider:'codex',settings:{modeId:'full-access'}});
  await deny('list_models',{provider:'claude'});
  await deny('list_workspaces',{cwd:'..'});
  await deny('list_hosts',{serverId:'other'});
  for(const key of ['workspaceId','serverId','cwd','settings','provider','modeId','worktreeName','systemPrompt','labels']){
    await deny('create_agent',{...task,[key]:'forbidden'});
  }
  await deny('send_agent_prompt',{agentId,prompt:'steer',requestKey:'steer-key',sessionMode:'full-access'});
  await deny('create_agent',{...task,permissionMode:'danger-full-access'});
  await deny('respond_to_permission',{agentId,requestId:'pending',decision:'always'});
  assert.equal(seen.length,0);
  const r=await rpc('tools/call',{name:'list_agents',arguments:{}});
  assert.equal(r.result.structuredContent.content,'Bearer [hidden]');
  assert.equal(seen.length,1);
});

test('Full Access is explicit, preserved, cross-checked and changeable while idle',async t=>{
  const {gate,calls,snap}=fixture(t);
  const modes=(await gate.execute('inspect_provider',{})).modes;
  assert.deepEqual(modes.map(m=>[m.permissionMode,m.approvalPolicy,m.sandbox]),[
    ['default','on-request','workspace-write'],['full-access','never','danger-full-access']]);
  const start=await gate.execute('create_agent',{...task,permissionMode:'full-access'});
  assert.equal(start.permissionMode,'full-access');
  assert.equal(calls.find(c=>c.name==='create_agent').x.settings.modeId,'full-access');
  assert.equal(start.threadUrl,'codex://threads/'+snap.persistence.sessionId);
  const send=(requestKey,permissionMode)=>gate.execute('send_agent_prompt',{agentId,prompt:'continue',requestKey,permissionMode});
  await assert.rejects(send('busy-switch','default'),/idle/);
  snap.activeTurn={turnId:'local-turn',startedAt:'2026-12-10T15:58:14.455Z'};
  const kept=await send('keep-selected');
  assert.equal(kept.permissionMode,'full-access');
  assert.equal(kept.turnId,'local-turn');
  assert.equal(calls.some(c=>c.name==='update_agent'),false);
  snap.status='idle';
  snap.activeTurn=null;
  assert.equal((await send('to-default','default')).permissionMode,'default');
  assert.equal((await send('to-full-mode','full-access')).permissionMode,'full-access');
  assert.deepEqual(calls.filter(c=>c.name==='update_agent').map(c=>c.x.settings.modeId),['auto','full-access']);
  const status=await gate.execute('get_agent_status',{agentId});
  assert.equal(status.permissionMode,'full-access');
  assert.equal(status.threadUrl,start.threadUrl);
  snap.runtimeInfo={modeId:'auto'};
  await assert.rejects(send('runtime-change'),/policy mismatch/);
  assert.equal(calls.filter(c=>c.name==='send_agent_prompt').length,3);
});
test('unsupported or silently downgraded modes never appear successful or trigger a follow-up',async t=>{
  const {gate,calls,snap}=fixture(t,{forceDefault:true});
  await assert.rejects(gate.execute('create_agent',{...task,permissionMode:'read-only'}),/does not offer/);
  assert.ok(!calls.some(c=>c.name==='create_agent'));
  await gate.execute('create_agent',{...task,requestKey:'start-default'});
  snap.status='idle';
  await assert.rejects(gate.execute('send_agent_prompt',{agentId,prompt:'continue',requestKey:'change-001',permissionMode:'full-access'}),/policy mismatch/);
  assert.ok(!calls.some(c=>c.name==='send_agent_prompt'));
  const other=fixture(t,{forceDefault:true});
  const start=()=>other.gate.execute('create_agent',{...task,permissionMode:'full-access'});
  await assert.rejects(start(),/permission mismatch/);
  await assert.rejects(start(),/policy mismatch/);
  assert.equal(other.calls.filter(c=>c.name==='create_agent').length,1);
});

test('require selection, validate models, restrict switches to idle and keep selection',async t=>{
  const {gate,snap,calls}=fixture(t);
  for(const model of [undefined,'unknown','other/provider'])await assert.rejects(gate.execute('create_agent',{...task,model}));
  const model='gpt-6.2-sol';
  await gate.execute('create_agent',{...task,model});
  assert.equal(calls.find(c=>c.name==='create_agent').x.provider,'codex/'+model);
  snap.model=model;
  const send={agentId,prompt:'follow up',requestKey:'switch-001',model:task.model};
  await assert.rejects(gate.execute('send_agent_prompt',send),/idle/);
  snap.status='idle';
  await gate.execute('send_agent_prompt',{...send,requestKey:'switch-002'});
  assert.deepEqual(calls.filter(c=>c.name==='update_agent').map(c=>c.x),[{agentId,settings:{model:task.model,thinkingOptionId:'low'}}]);
  assert.equal((await gate.execute('send_agent_prompt',{agentId,prompt:'continue',requestKey:'inherit-01'})).model,task.model);
});
test('fixed workspace, no duplicate dispatch, steer, owned sessions only',async t=>{
  const {gate,calls,snap}=fixture(t);
  const start=await gate.execute('create_agent',task);
  assert.equal(start.agentId,agentId);
  const a=calls.find(c=>c.name==='create_agent').x;
  assert.equal(a.workspaceId,workspaceId);assert.equal(a.provider,'codex/gpt-6.2-astra');assert.deepEqual(a.settings,{modeId:'auto',thinkingOptionId:'low'});
  assert.equal((await gate.execute('create_agent',task)).replayed,true);
  await assert.rejects(gate.execute('create_agent',{...task,title:'different'}),/requestKey/);
  assert.equal(calls.filter(c=>c.name==='create_agent').length,1);
  const send={agentId,requestKey:'steer-key',prompt:'more'};
  const [x,y]=await Promise.all([gate.execute('send_agent_prompt',send),gate.execute('send_agent_prompt',send)]);
  assert.equal(x.disposition,'steered');assert.ok(y.uncertain||y.replayed);
  assert.equal(calls.filter(c=>c.name==='send_agent_prompt').length,1);
  assert.equal(calls.find(c=>c.name==='send_agent_prompt').x.activeTurnBehavior,'steer');
  assert.equal((await gate.execute('list_agents',{})).agents.length,1);
  await assert.rejects(gate.execute('get_agent_activity',{agentId:randomUUID()}),/Unknown/);
  snap.currentModeId='full-access';
  await assert.rejects(gate.execute('get_agent_activity',{agentId}),/policy/);
  snap.currentModeId='auto';snap.cwd=path.dirname(cwd);
  await assert.rejects(gate.execute('get_agent_activity',{agentId}),/policy/);
});

test('local permit bound to operation, grant at most once, refusal and unsupported payloads',async t=>{
  const {gate,snap,calls}=fixture(t);await gate.execute('create_agent',task);
  const requestId='permission-1';
  const p={id:requestId,provider:'codex',name:'CodexBash',kind:'tool',input:{cwd,command:'Get-Date'}};
  snap.pendingPermissions=[p];
  const allow=()=>gate.execute('respond_to_permission',{agentId,requestId,decision:'allow'});
  await assert.rejects(allow(),/confirmation/);
  await gate.confirm(agentId,requestId,async()=>true);
  p.input.command='Get-Location';
  await assert.rejects(allow(),/confirmation/);
  await gate.confirm(agentId,requestId,async()=>true);
  await allow();
  await assert.rejects(allow(),/confirmation/);
  assert.deepEqual(calls.at(-2).x.response,{behavior:'allow'});
  p.kind='question';
  await assert.rejects(gate.confirm(agentId,requestId,async()=>true),/Only/);
  await gate.execute('respond_to_permission',{agentId,requestId,decision:'deny'});
  assert.deepEqual(calls.at(-1).x.response,{behavior:'deny',interrupt:true});
});

test('lost upstream response is recovered by private label and exact workspace without a second create', async t=>{
  let created=0, labels;
  const gate=scheduler(async (name,x)=>{
    if(name==='list_models')return catalog;
    if(name==='inspect_provider')return provider;
    if(name==='list_workspaces')return {workspaces:[{workspaceId,isolation:'local',cwd}]};
    if(name==='create_agent'){
      created++;labels=x.labels;throw new Error('Simulated lost acknowledgement');
    }
    if(name==='list_agents'){
      assert.deepEqual(x.labels,labels);
      return {agents:[{agentId,labels,cwd}]};
    }
    if(name==='get_agent_status')return {snapshot:{id:agentId,cwd,labels,currentModeId:'auto',provider:'codex',model:'gpt-6.2-astra',status:'running'}};
    throw Error(name);
  },':memory:');
  t.after(()=>gate.close());
  await assert.rejects(gate.execute('create_agent',task),/Simulated/);
  const result=await gate.execute('create_agent',task);
  assert.equal(result.agentId,agentId);assert.equal(result.recovered,true);
  assert.equal(created,1);
});

test('require explicit effort, reject unsupported combos, preserve or switch while idle only',async t=>{
  const {gate,calls,snap}=fixture(t);
  const models=(await gate.execute('list_models',{})).models;
  assert.deepEqual(models.at(-1).reasoningEfforts,['low','medium']);
  for(const reasoningEffort of [undefined,'auto','ultra']){
    await assert.rejects(gate.execute('create_agent',{...task,model:'gpt-6-luna',reasoningEffort}));
  }
  assert.equal(calls.some(c=>c.name==='create_agent'),false);
  assert.equal((await gate.execute('create_agent',{...task,reasoningEffort:'ultra'})).selectionConfirmed,true);
  const send=(requestKey,extra={})=>gate.execute('send_agent_prompt',{agentId,requestKey,prompt:'continue',...extra});
  await assert.rejects(send('effort-01',{reasoningEffort:'medium'}),/idle/);
  snap.status='idle';
  await assert.rejects(send('effort-02',{model:'gpt-6-luna'}),/Unsupported/);
  assert.ok(!calls.some(c=>c.name==='update_agent'||c.name==='send_agent_prompt'));
  assert.equal((await send('effort-03',{reasoningEffort:'medium'})).reasoningEffort,'medium');
  assert.equal((await send('effort-04')).reasoningEffort,'medium');
  assert.equal(calls.filter(c=>c.name==='update_agent').length,1);
  snap.effectiveThinkingOptionId='medium';
  await assert.rejects(send('effort-05',{reasoningEffort:'low'}),/unconfirmed/);
  assert.equal(calls.filter(c=>c.name==='send_agent_prompt').length,2);
});
test('links match owned threads only without importing other chats',async t=>{
  const {gate,calls,snap}=fixture(t);
  await gate.execute('create_agent',task);
  const url='codex://threads/'+snap.persistence.sessionId;
  const lookup=threadUrl=>gate.execute('list_agents',{threadUrl});
  assert.equal((await gate.execute('get_agent_status',{agentId})).threadUrl,url);
  assert.deepEqual((await lookup(url)).agents.map(a=>a.agentId),[agentId]);
  assert.equal((await lookup('codex://threads/'+randomUUID())).agents.length,0);
  await assert.rejects(lookup(url+'?path=other'));
  assert.ok(calls.filter(c=>c.name==='get_agent_status').every(c=>c.x.agentId===agentId));
});
test('an ambiguous or non-local workspace cannot receive a task',async t=>{
  for(const workspaces of [[{workspaceId,cwd,isolation:'worktree'}],[{workspaceId,cwd},{workspaceId:'second',cwd}]]){
    let requests=0;
    const gate=scheduler(async(name)=>{if(name==='list_models')return catalog;requests++;assert.equal(name,'list_workspaces');return {workspaces};},':memory:');
    t.after(()=>gate.close());
    await assert.rejects(gate.execute('create_agent',task),/workspace/);
    assert.equal(requests,1);
  }
});
