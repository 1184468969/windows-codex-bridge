import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmdirSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {makePicker} from './picker.mjs';
import {serve} from './server.mjs';

const A={'openai/session':'chat-a','openai/subject':'demo'};
const B={...A,'openai/session':'chat-b'};
async function fixture(t,{persist=false,historyRead}={}){
  const cwd=process.cwd(), key=randomUUID(),threadId=randomUUID();
  const agentId=randomUUID(),labThread=randomUUID();
  const row={id:threadId,name:'测试会话',cwd,model:'example',reasoningEffort:'low',preview:'DO_NOT_EXPOSE',updatedAt:5};
  const second={...row,id:randomUUID(),name:'第二页'};
  const model={id:'example',label:'Example',reasoningEfforts:['low','medium'],dispatchEnabled:true};
  const read=async(exe,method,params)=>{
    if(method==='project/list')return {data:[{roots:[{path:cwd}]},{roots:[{path:'Z:\\other'}]}]};
    if(['thread/read','thread/turns/list','thread/items/list'].includes(method)){
      if(historyRead){const result=await historyRead(method,params,{threadId,cwd});if(result!==undefined)return result}
      if(method==='thread/read')return {thread:{id:params.threadId,cwd,status:{type:'notLoaded'}}};
      return {data:[],nextCursor:null};
    }
    assert.equal(method,'thread/list');assert.equal(params.cwd,cwd);assert.equal(params.archived,false);
    assert.deepEqual(params.sourceKinds,['cli','vscode','appServer']);
    if(params.cursor){assert.equal(params.cursor,'untrusted-path');return {data:[second]}}
    return {data:[row,{...row,cwd:'Z:\\other',id:randomUUID()}],nextCursor:'untrusted-path'};
  };
  const labStatus={agentId,threadUrl:'codex://threads/'+labThread,model:'example',reasoningEffort:'medium'};
  const dispatch=async(name,x)=>{
    if(name==='list_agents')return {agents:[{agentId,title:'实验会话'}]};
    if(name==='get_agent_status'){assert.equal(x.agentId,agentId);return labStatus}
    assert.equal(name,'list_models');return {models:[model]};
  };
  const dir=persist?mkdtempSync(path.join(tmpdir(),'picker-check-')):null;
  const filename=dir?path.join(dir,'selections.sqlite'):':memory:';
  const opts={dispatch,key,read,readProjects:()=>[{name:'本机',path:cwd}],config:{exe:process.execPath,projects:[{name:'本机',path:cwd}]},filename};
  const picker=makePicker(opts);
  const server=serve(dispatch,key,[],picker);
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.close();picker.close();if(dir){unlinkSync(filename);rmdirSync(dir)}});
  const rpc=async(method,params={})=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/mcp',{method:'POST',
      headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream',Authorization:'Bearer '+key},
      body:JSON.stringify({jsonrpc:'2.0',method,params,id:randomUUID()})});
    const r=await res.json();assert.ok(r.result,JSON.stringify(r.error));return r.result;
  };
  const call=(name,args={},meta=A)=>rpc('tools/call',{name,arguments:args,_meta:meta});
  const open=await call('open_picker');
  const p=open._meta.picker;
  const projectId=p.projects[0].id;
  const listed=await call('picker_threads',{projectId});
  const args={projectId,threadId:listed._meta.picker.threads[0].id,model:'example',reasoningEffort:'medium',permissionMode:'read-only',revision:p.revision};
  return {rpc,call,p,open,listed,args,row,threadId,picker,model,opts,second,agentId,labThread,labStatus};
}
test('real MCP protocol exposes the UI resource and keeps lists out of model results',async t=>{
  const {rpc,p,open,listed,threadId}=await fixture(t);
  assert.equal(p.projects.length,2);
  assert.equal(p.sessionAvailable,true);
  assert.equal(listed._meta.picker.threads.length,1);
  assert.doesNotMatch(JSON.stringify([open.content,open.structuredContent,listed.content,listed.structuredContent]),/测试会话|Windows lab|本机 ·/);
  assert.ok(!JSON.stringify(listed).includes(threadId));
  assert.doesNotMatch(JSON.stringify(listed),/DO_NOT_EXPOSE|untrusted-path/);
  const {tools}=await rpc('tools/list');
  for(const name of ['open_picker','picker_threads','picker_select','get_picker_selection','read_selected_history'])assert.ok(tools.some(t=>t.name===name));
  assert.ok(tools.find(t=>t.name==='read_selected_history')._meta.ui.visibility.includes('model'));
  const resourceUri=tools.find(t=>t.name==='open_picker')._meta.ui.resourceUri;
  assert.deepEqual(tools.find(t=>t.name==='picker_select')._meta.ui.visibility,['app']);
  const r=await rpc('resources/read',{uri:resourceUri});
  assert.equal(r.contents[0].mimeType,'text/html;profile=mcp-app');
  assert.match(r.contents[0].text,/确认选择/);
  assert.match(resourceUri,/session-picker-v3\.html$/);
  assert.match(r.contents[0].text,/确认使用 Full Access/);
  for(const version of ['v1','v2']){
    const old=await rpc('resources/read',{uri:resourceUri.replace('v3.html',version+'.html')});
    assert.equal(old.contents[0].text,r.contents[0].text);
  }
});
test('session-scoped save, read, stale update rejection and clear, no fallback',async t=>{
  const {call,args}=await fixture(t);
  assert.equal((await call('picker_select',args,{})).isError,true);
  const selection=(await call('picker_select',args))._meta.picker;
  assert.equal(selection.selection.permissionMode,'read-only');
  assert.equal(selection.selection.title,'测试会话');
  const summary=(await call('get_picker_selection')).structuredContent;
  assert.equal(summary.executionEnabled,true);
  assert.equal(summary.revision,selection.revision);
  assert.equal(summary.selection.reasoningEffort,'medium');
  assert.equal(summary.selection.threadId,undefined);
  for(const other of [B,{}, {...A,'openai/subject':'another'}]){
    assert.equal((await call('get_picker_selection',{},other)).structuredContent.selection,null);
  }
  assert.equal((await call('picker_select',args)).isError,true);
  assert.equal((await call('picker_select',{clear:true,revision:selection.revision}))._meta.picker.selection,null);
  assert.equal((await call('picker_select',args)).isError,true);
});
test('new conversation is project scoped, carries no previous thread and creates no task',async t=>{
  const {call,p,args}=await fixture(t);
  const next={...args,threadId:p.projects[0].newThreadId};
  assert.equal((await call('picker_select',{...next,projectId:p.projects[1].id})).isError,true);
  assert.equal((await call('picker_select',{...next,reasoningEffort:'invalid'})).isError,true);
  const chosen=(await call('picker_select',next))._meta.picker.selection;
  assert.equal(chosen.mode,'new');assert.equal(chosen.section,p.projects[0].section);
  assert.equal(chosen.permissionMode,'read-only');assert.equal(chosen.agentId,undefined);
  assert.equal((await call('open_picker'))._meta.picker.selection.mode,'new');
});
test('explicit Full Access requires separate approval and never falls back',async t=>{
  const {call,args,picker,threadId,model}=await fixture(t);
  for(const patch of [{permissionMode:undefined},{permissionMode:'auto'},{permissionMode:'full-access'},{confirmFullAccess:true}]){
    assert.equal((await call('picker_select',{...args,...patch})).isError,true);
  }
  const saved=(await call('picker_select',{...args,permissionMode:'full-access',confirmFullAccess:true}))._meta.picker;
  const r=await picker.resolve(A,saved.revision);
  assert.equal(r.permissionMode,'full-access');assert.equal(r.threadId,threadId);assert.equal(r.cwd,process.cwd());
  assert.equal(r.model,args.model);assert.equal(r.reasoningEffort,args.reasoningEffort);
  await assert.rejects(picker.resolve(B,saved.revision));
  await assert.rejects(picker.resolve(A,args.revision));
  model.dispatchEnabled=false;
  await assert.rejects(picker.resolve(A,saved.revision));
  assert.equal((await call('get_picker_selection')).structuredContent.executionEnabled,false);
  assert.equal((await call('get_picker_selection',{},{})).structuredContent.executionEnabled,false);
});
test('new binding is one-shot, scoped to the saved revision and validated on reuse',async t=>{
  const {call,args,picker,p,threadId,row}=await fixture(t);
  const save=async revision=>(await call('picker_select',{...args,threadId:p.projects[0].newThreadId,revision}))._meta.picker;
  const first=await save(args.revision);
  const r=await picker.resolve(A,first.revision);
  assert.equal(r.threadId,null);
  const latest=await save(first.revision);
  assert.equal(picker.bind(A,first.revision,{threadId}),null);
  assert.equal(picker.bind(B,latest.revision,{threadId}),null);
  assert.throws(()=>picker.bind(A,latest.revision,{threadId:'wrong'}));
  const bound=picker.bind(A,latest.revision,{threadId,title:row.name});
  assert.equal(bound.selection.mode,'existing');
  assert.equal(bound.selection.permissionMode,'read-only');
  assert.equal(picker.bind(A,bound.revision,{threadId}),null);
  assert.equal((await picker.resolve(A,bound.revision)).threadId,threadId);
  row.cwd='Z:\\other';
  await assert.rejects(picker.resolve(A,bound.revision));
});
test('persisted choice resolves across pages and fresh picker instances, legacy rows are disabled',async t=>{
  const {call,args,picker,opts,listed,second,agentId}=await fixture(t,{persist:true});
  const page=(await call('picker_threads',{projectId:args.projectId,cursor:listed._meta.picker.nextCursor}))._meta.picker;
  const saved=(await call('picker_select',{...args,threadId:page.threads[0].id}))._meta.picker;
  const reopened=makePicker(opts);
  try{
    assert.equal((await reopened.resolve(A,saved.revision)).threadId,second.id);
    const resaved=await reopened.handle('picker_select',{...args,threadId:page.threads[0].id,revision:saved.revision},A);
    const db=new DatabaseSync(opts.filename);
    try{
      const old={...resaved.selection,agentId};delete old.permissionMode;
      db.prepare('UPDATE picks SET value=? WHERE scope=?').run(JSON.stringify(old),picker.scope(A));
    }finally{db.close()}
    const view=await call('get_picker_selection');
    assert.equal(view.structuredContent.executionEnabled,false);
    assert.ok(!JSON.stringify([view,await call('open_picker')]).includes(agentId));
    await assert.rejects(reopened.resolve(A,resaved.revision));
  }finally{reopened.close()}
});
test('lab refuses read-only, masks both IDs, and never follows a changed native thread',async t=>{
  const {call,args,p,picker,agentId,labThread,labStatus}=await fixture(t);
  const project=p.projects[1];
  assert.deepEqual(project.permissionModes,['default','full-access']);
  const listed=await call('picker_threads',{projectId:project.id});
  const input={...args,projectId:project.id,threadId:listed._meta.picker.threads[0].id};
  assert.equal((await call('picker_select',input)).isError,true);
  const saved=(await call('picker_select',{...input,permissionMode:'default'}))._meta.picker;
  const r=await picker.resolve(A,saved.revision);
  assert.equal(r.agentId,agentId);assert.equal(r.threadId,labThread);
  const exposed=JSON.stringify([listed,saved,await call('get_picker_selection'),await call('open_picker')]);
  assert.ok(!exposed.includes(agentId)&&!exposed.includes(labThread));
  labStatus.threadUrl='codex://threads/'+randomUUID();
  await assert.rejects(picker.resolve(A,saved.revision));
});
test('no path injection, foreign threads, unsupported model or changed workspace',async t=>{
  const {call,args,row}=await fixture(t);
  for(const patch of [{threadId:'b'.repeat(64)},{projectId:'a'.repeat(64)},{model:'fake'},{reasoningEffort:'max'},{cwd:'..'}]){
    assert.equal((await call('picker_select',{...args,...patch})).isError,true);
  }
  assert.equal((await call('picker_threads',{projectId:args.projectId,cursor:'f'.repeat(64)})).isError,true);
  row.cwd='Z:\\other';
  assert.equal((await call('picker_select',args)).isError,true);
  assert.equal((await call('get_picker_selection')).structuredContent.selection,null);
});

test('new local projects are discoverable and dispatchable without a snapshot or restart',async t=>{
  const cwd=process.cwd(),key=randomUUID();
  const projects=[],roots=[],model={id:'example',reasoningEfforts:['low'],dispatchEnabled:true};
  const picker=makePicker({key,config:{exe:process.execPath,projects:[]},filename:':memory:',
    readProjects:()=>projects,
    read:async(_exe,method,params)=>{
      if(method==='project/list')return {data:roots.map(path=>({roots:[{path}]}))};
      assert.equal(method,'thread/list');assert.equal(params.cwd,cwd);return {data:[]};
    },
    dispatch:async name=>{assert.equal(name,'list_models');return {models:[model]}}});
  t.after(()=>picker.close());
  const open=()=>picker.handle('open_picker',{},A);
  assert.equal((await open()).projects.length,1);
  roots.push(cwd);
  assert.equal((await open()).projects.length,1);
  const row={path:cwd,name:'新建项目',section:'新增分区'};
  projects.push(row);
  const panel=await open(),p=panel.projects[0];
  assert.equal(p.name,row.name);assert.equal(p.section,row.section);assert.equal(p.path,undefined);
  assert.equal((await picker.handle('picker_threads',{projectId:p.id},A)).threads.length,0);
  const saved=await picker.handle('picker_select',{projectId:p.id,threadId:p.newThreadId,revision:panel.revision,
    model:model.id,reasoningEffort:'low',permissionMode:'read-only'},A);
  const target=await picker.resolve(A,saved.revision);assert.equal(target.cwd,cwd);assert.equal(target.threadId,null);
  row.section='另一个分区';row.name='改名项目';
  const updated=await open(),moved=updated.projects[0];
  assert.equal(moved.id,p.id);assert.equal(moved.name,row.name);assert.equal(moved.section,row.section);
  assert.equal(updated.selection.projectName,row.name);assert.equal(updated.selection.section,row.section);
  projects.length=0;
  await assert.rejects(picker.resolve(A,saved.revision));
  await assert.rejects(picker.handle('picker_threads',{projectId:p.id},A));
});

test('selected history reads only the saved thread, scopes pages to revision and never reports cold idle',async t=>{
  const counters={reads:0};
  const historyRead=(method,params,{threadId})=>{
    assert.equal(params.threadId,threadId);counters.reads++;
    if(method==='thread/turns/list')return {data:[{id:'native-turn',status:'completed',completedAt:1700000000}]};
    if(method==='thread/items/list'){
      assert.equal(params.sortDirection,'desc');
      if(params.turnId){
        assert.equal(params.turnId,'native-turn');
        return {data:[
          {turnId:params.turnId,item:{type:'agentMessage',phase:'final_answer',text:'本轮检查了服务退出原因。'}},
          {turnId:params.turnId,item:{type:'commandExecution',command:'docker service ps private',status:'completed',exitCode:0,aggregatedOutput:'PRIVATE_OUTPUT'}},
        ]};
      }
      if(params.cursor){assert.equal(params.cursor,'private-native-page');return {data:[{item:{type:'userMessage',content:[{type:'text',text:'此前的问题'}]}}]}}
      return {data:[
        {item:{type:'reasoning',summary:['INTERNAL_CANARY']}},
        {item:{type:'agentMessage',phase:'final_answer',text:'服务验收通过。'}},
        {item:{type:'commandExecution',command:'docker ps',status:'completed',exitCode:0,aggregatedOutput:'PRIVATE_OUTPUT'}},
      ],nextCursor:'private-native-page'};
    }
  };
  const {args,call,model,threadId}=await fixture(t,{historyRead});
  assert.equal((await call('read_selected_history',{revision:'initial'})).isError,true);
  const saved=(await call('picker_select',args))._meta.picker;
  const q={revision:saved.revision};
  const status=(await call('get_picker_selection')).structuredContent.activity;
  assert.equal(status.latestTurn.status,'completed');assert.equal(status.live.status,'unknown');
  assert.equal(status.latestTurn.report.finalAnswer,'本轮检查了服务退出原因。');
  assert.equal(status.latestTurn.report.recentCommands[0].exitCode,0);
  assert.doesNotMatch(JSON.stringify(status),/PRIVATE_OUTPUT|native-turn|private/);
  const first=(await call('read_selected_history',q)).structuredContent;
  assert.deepEqual(first.items.map(i=>i.type),['agentMessage','commandExecution']);
  assert.equal(first.items[1].exitCode,0);assert.equal(first.items[0].text,'服务验收通过。');
  assert.doesNotMatch(JSON.stringify(first),/INTERNAL_CANARY|PRIVATE_OUTPUT|private-native-page|native-turn/);
  assert.ok(!JSON.stringify(first).includes(threadId));assert.match(first.nextCursor,/^[a-f0-9]{64}$/);
  assert.equal((await call('read_selected_history',{...q,cursor:first.nextCursor,filter:'commands'})).isError,true);
  assert.equal((await call('read_selected_history',{...q,threadId})).isError,true);
  const before=counters.reads;
  assert.equal((await call('read_selected_history',q,B)).isError,true);assert.equal(counters.reads,before);
  model.dispatchEnabled=false;
  const readOnly=await call('get_picker_selection');
  assert.equal(readOnly.structuredContent.executionEnabled,false);
  assert.equal(readOnly.structuredContent.activity.latestTurn.report.finalAnswer,'本轮检查了服务退出原因。');
  assert.ok(readOnly.content[0].text.includes('本轮检查了服务退出原因。'));
  const old=(await call('read_selected_history',{...q,cursor:first.nextCursor})).structuredContent;
  assert.equal(old.items[0].text,'此前的问题');assert.equal(old.nextCursor,null);
  assert.equal((await call('picker_select',{clear:true,revision:saved.revision}))._meta.picker.selection,null);
  assert.equal((await call('read_selected_history',q)).isError,true);
});

test('legacy status tool keeps progress distinct from a final reply and discards mismatched turn records',async t=>{
  let wrongTurn=false;
  const historyRead=(method,p)=>{
    if(method==='thread/turns/list')return {data:[{id:'current',status:'interrupted',startedAt:1700000000}]};
    if(method!=='thread/items/list')return;
    assert.equal(p.turnId,'current');
    if(!p.cursor)return {data:[{turnId:'current',item:{type:'reasoning',text:'PRIVATE'}}],nextCursor:'older'};
    return {data:[{turnId:'current',item:{type:'agentMessage',phase:'commentary',text:'正在检查。'}},
      {turnId:wrongTurn?'previous':'current',item:{type:'commandExecution',command:'docker ps',status:'completed'}}]};
  };
  const {args,call}=await fixture(t,{historyRead});
  await call('picker_select',args);
  const report=(await call('get_picker_selection')).structuredContent.activity.latestTurn.report;
  assert.equal(report.available,true);assert.equal(report.finalAnswer,null);
  assert.equal(report.latestUpdate,'正在检查。');assert.equal(report.recentCommands.length,1);
  wrongTurn=true;
  const next=(await call('get_picker_selection')).structuredContent.activity;
  assert.equal(next.latestTurn.status,'unconfirmed');
  assert.deepEqual(next.latestTurn.report,{available:false});
});

test('history does not read items on project mismatch or return a result after selection changes',async t=>{
  let moved=true,items=0,clear;
  const historyRead=async(method,params,{threadId,cwd})=>{
    if(method==='thread/read')return {thread:{id:threadId,cwd:moved?'Z:\\other':cwd}};
    if(method==='thread/items/list'){items++;await clear();return {data:[]}}
  };
  const {picker,args}=await fixture(t,{historyRead});
  const {revision}=await picker.handle('picker_select',args,A);
  await assert.rejects(picker.handle('read_selected_history',{revision},A));
  assert.equal(items,0);moved=false;
  clear=()=>picker.handle('picker_select',{clear:true,revision},A);
  await assert.rejects(picker.handle('read_selected_history',{revision},A));
  assert.equal(items,1);
});

test('a cold interruption without terminal time is inconclusive; a tracked job is reported separately',async t=>{
  const historyRead=method=>method==='thread/turns/list'?{data:[{status:'interrupted',startedAt:1700000000}]}:undefined;
  const {picker,args,threadId}=await fixture(t,{historyRead});
  const {revision}=await picker.handle('picker_select',args,A);
  const tracked=(meta,id)=>meta===A&&id===threadId?{source:'desktop',jobId:'fixture-job',status:'running'}:null;
  const {activity}=await picker.handle('read_selected_history',{revision},A,tracked);
  assert.equal(activity.latestTurn.status,'unconfirmed');assert.equal(activity.latestTurn.recordedStatus,'interrupted');
  assert.equal(activity.live.source,'pluginJob');assert.equal(activity.live.status,'running');
});

test('the old no-argument tool includes an earlier recorded request and conclusion before the latest status',async t=>{
  const question='之前选了哪种部署方式？';
  const answer='已核实独立的应用节点承载该服务。';
  const userMessage={id:'early-user',type:'userMessage',content:[{type:'text',text:question}]};
  const final={id:'early-final',type:'agentMessage',phase:'final_answer',text:answer};
  const turns=[
    {id:'new',status:'completed',startedAt:1700000100,completedAt:1700000105,
      items:[{id:'new-final',type:'agentMessage',phase:'final_answer',text:'本轮只核对了运行状态。'}]},
    {id:'early',status:'completed',startedAt:1700000000,completedAt:1700000010,
      items:[userMessage,{id:'early-internal',type:'reasoning',text:'HIDDEN_REASONING'},final]}
  ];
  const historyRead=(method,p)=>{
    if(method==='thread/turns/list'){
      const ordered=p.sortDirection==='asc'?[...turns].reverse():turns;
      const found=ordered.slice(0,p.limit);
      return {data:found.map(t=>({...t,items:p.itemsView==='summary'?t.items:[]})),nextCursor:null};
    }
    if(method==='thread/items/list'&&p.turnId){
      return {data:turns.find(t=>t.id===p.turnId).items.map(item=>({turnId:p.turnId,item})).reverse()};
    }
  };
  const {call,args,model}=await fixture(t,{historyRead});
  await call('picker_select',args);
  model.dispatchEnabled=false;
  const [allowed,other]=await Promise.all([call('get_picker_selection'),call('get_picker_selection',{},B)]);
  assert.equal(allowed.structuredContent.executionEnabled,false);
  const overview=allowed.structuredContent.historyOverview;
  assert.equal(overview.available,true);
  assert.equal(overview.hasOmittedTurns,false);
  const early=overview.turns.find(t=>t.request===question);
  assert.equal(early?.answer,answer);
  assert.equal(early.startedAt,new Date(1700000000000).toISOString());
  assert.ok(allowed.content[0].text.includes(answer));
  assert.doesNotMatch(JSON.stringify(allowed),/HIDDEN_REASONING/);
  assert.equal(other.structuredContent.selection,null);
  assert.equal(JSON.stringify(other).includes(answer),false);
});

test('a selection cleared while the historic overview is loading cannot return its old evidence',async t=>{
  let clear;
  const historyRead=async(method,p)=>{
    if(method==='thread/turns/list'&&p.itemsView==='summary'){
      await clear();
      return {data:[{id:'previous',status:'completed',items:[{
        type:'agentMessage',phase:'final_answer',text:'之前选定的目标节点'
      }]}]};
    }
  };
  const {call,args}=await fixture(t,{historyRead});
  const {revision}=(await call('picker_select',args))._meta.picker;
  let clearing;
  clear=()=>clearing??=call('picker_select',{revision,clear:true}).then(r=>assert.equal(r._meta.picker.selection,null));
  const response=await call('get_picker_selection');
  assert.equal(response.isError,true);
  assert.equal(JSON.stringify(response).includes('之前选定的目标节点'),false);
});

test('large overviews label an omitted middle and keep node references stable within each Chat',async t=>{
  const turns=Array.from({length:80},(_,n)=>({id:'turn-'+n,status:'completed',startedAt:1700000000+n,
    items:[{id:'answer-'+n,type:'agentMessage',phase:'final_answer',text:'记录【'+n+'】确认节点 10.90.80.70'}]}));
  const historyRead=(method,p)=>{
    if(method==='thread/turns/list'){
      const ordered=p.sortDirection==='asc'?turns:[...turns].reverse();
      return {data:ordered.slice(0,p.limit),nextCursor:p.limit<turns.length?'internal-cursor':null};
    }
  };
  const {call,args}=await fixture(t,{historyRead});
  await Promise.all([call('picker_select',args),call('picker_select',args,B)]);
  const [a,b]=await Promise.all([call('get_picker_selection'),call('get_picker_selection',{},B)]);
  const labels=[a,b].map(response=>{
    const history=response.structuredContent.historyOverview;
    assert.equal(history.hasOmittedTurns,true);
    const answers=history.turns.map(turn=>turn.answer);
    assert.ok(answers.some(s=>s?.includes('记录【0】')));
    assert.ok(answers.some(s=>s?.includes('记录【79】')));
    assert.ok(!answers.some(s=>s?.includes('记录【40】')));
    assert.doesNotMatch(JSON.stringify(response),/10\.90\.80\.70|internal-cursor/);
    const labels=answers.map(s=>s.match(/节点-[a-f0-9]+/)?.[0]);
    assert.ok(labels[0]);assert.equal(new Set(labels).size,1);
    return labels[0];
  });
  assert.notEqual(labels[0],labels[1]);
});

test('history can find and page the redacted body of a long message through either model tool',async t=>{
  const note='当时的部署记录已复核。\n';
  const body='原始记录开始\n'+note.repeat(160)+'Dify 独立应用节点。\n密码: HiddenFixtureKey\n'
    +note.repeat(1100)+'此处是记录末尾。';
  const entries=[
    {turnId:'first-turn',item:{id:'skip-reasoning',type:'reasoning',text:'HiddenFixtureKey Dify'}},
    {turnId:'first-turn',item:{id:'skip-hidden',type:'agentMessage',hidden:true,text:'HiddenFixtureKey Dify'}},
    {turnId:'first-turn',item:{id:'long-answer',type:'agentMessage',phase:'final_answer',text:body}},
    {turnId:'older-turn',item:{id:'older-request',type:'userMessage',content:[{type:'text',text:'请检查 Dify 组件。'}]}}
  ];
  const historyRead=(method,p)=>{
    if(method==='thread/turns/list')return {data:[{id:'first-turn',status:'completed'}]};
    if(method!=='thread/items/list')return;
    const scoped=p.turnId?entries.filter(e=>e.turnId===p.turnId):entries;
    const start=p.cursor?Number(p.cursor.slice('private-page-'.length)):0;
    const size=Math.min(p.limit??1,3);
    return {data:scoped.slice(start,start+size),nextCursor:start+size<scoped.length?'private-page-'+(start+size):null};
  };
  const {call,args}=await fixture(t,{historyRead});
  const {revision}=(await call('picker_select',args))._meta.picker;
  const other=(await call('picker_select',args,B))._meta.picker;
  const query={revision,filter:'messages',query:'Dify',limit:1};
  async function history(args,tool='read_selected_history',meta=A){
    const r=await call(tool,tool==='get_picker_selection'?{history:args}:args,meta);
    assert.notEqual(r.isError,true,r.content[0].text);
    assert.doesNotMatch(JSON.stringify(r),/skip-reasoning|skip-hidden|private-page-/);
    assert.doesNotMatch(JSON.stringify(r.structuredContent.items??r.structuredContent.item),/HiddenFixtureKey/);
    return r.structuredContent;
  }
  let page=await history(query,'get_picker_selection');
  while(!page.items.length&&page.nextCursor)page=await history({...query,cursor:page.nextCursor});
  assert.equal(page.items.length,1);
  const found=page.items[0];
  assert.match(found.text,/Dify 独立应用节点/);
  assert.ok(found.detailCursor);
  assert.ok(page.nextCursor);
  const cursor=page.nextCursor;
  const rejected=await Promise.all([
    call('read_selected_history',{...query,cursor,query:'组件'}),
    call('read_selected_history',{...query,cursor,filter:'all'}),
    call('read_selected_history',{...query,cursor,revision:other.revision},B),
    call('get_picker_selection',{history:{revision:other.revision,detailCursor:found.detailCursor}},B)
  ]);
  assert.ok(rejected.every(r=>r.isError));
  const next=await history({...query,cursor});
  assert.match(next.items[0].text,/检查 Dify 组件/);
  assert.equal(next.nextCursor,null);
  const detail={revision,detailCursor:found.detailCursor};
  let part=await history(detail,'get_picker_selection');
  assert.equal(part.item.type,'agentMessage');
  assert.ok(Number.isSafeInteger(part.nextOffset),'long record should span multiple bounded responses');
  let text=part.item.text;
  while(part.nextOffset!==null){
    const offset=part.nextOffset;
    assert.equal(offset,text.length);
    part=await history({...detail,offset});
    assert.ok(part.item.text.length>0);
    text+=part.item.text;
  }
  assert.equal(text,body.replace('密码: HiddenFixtureKey','〔内容已隐藏〕'));
  let missing=await history({...query,query:'HiddenFixtureKey'});
  while(missing.nextCursor){
    assert.deepEqual(missing.items,[]);
    missing=await history({...query,query:'HiddenFixtureKey',cursor:missing.nextCursor});
  }
  assert.deepEqual(missing.items,[]);
  const changed=(await call('picker_select',{...args,revision}))._meta.picker;
  for(const args of [detail,{...detail,revision:changed.revision},{...query,cursor,revision:changed.revision}]){
    assert.equal((await call('get_picker_selection',{history:args})).isError,true);
  }
});
