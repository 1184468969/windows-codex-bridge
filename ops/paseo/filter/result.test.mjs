import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const script=readFileSync(new URL('./result.html',import.meta.url),'utf8').split('<script>')[1].split('</script>')[0];
const settings={jobId:'example',delivery:'desktopQueue',model:'example-model',reasoningEffort:'medium',permissionMode:'read-only'};
const stages=['queued','running','completed'].map((status,n)=>({status,at:'2026-12-11T00:00:0'+n+'.000Z'}));

function card(openai){
  const elements={},timers=new Map(),posted=[],events={},documentEvents={};
  let seq=0;
  function element(){
    return {textContent:'',children:[],style:{},append(node){this.children.push(node)},replaceChildren(){this.children=[]},
      get childElementCount(){return this.children.length},get lastElementChild(){return this.children.at(-1)}};
  }
  const parent={postMessage(m){posted.push(m)}};
  const document={hidden:false,createElement:element,getElementById(id){return elements[id]??=element()},addEventListener(name,fn){documentEvents[name]=fn}};
  const ctx=vm.createContext({parent,window:{openai},document,
    addEventListener(name,fn){events[name]=fn},setTimeout(fn,ms){timers.set(++seq,{fn,ms});return seq},clearTimeout(id){timers.delete(id)}});
  vm.runInContext(script,ctx);
  const message=data=>events.message({source:parent,data:{jsonrpc:'2.0',...data}});
  const runTimer=async(ms)=>{
    const entry=[...timers.entries()].find(([,t])=>t.ms===ms);
    assert.ok(entry,'missing timer '+ms);timers.delete(entry[0]);await entry[1].fn();
  };
  return {render:ctx.render,refresh:ctx.refresh,elements,timers,posted,message,events,document,documentEvents,runTimer};
}

test('desktop queue card shows only confirmed stages, inherited settings and eventual result',async()=>{
  const {render,refresh,elements,timers,posted}=card();
  render({...settings,status:'confirming',stages:[]});
  assert.equal(elements.stages.hidden,true);
  assert.match(elements.settings.textContent,/拟沿用/);
  render({...settings,status:'queued',stages:stages.slice(0,1)});
  assert.equal(elements.state.textContent,'已排队');
  assert.match(elements.settings.textContent,/入队时的原会话设置.*example-model.*推理强度 中.*权限 只读/);
  assert.deepEqual(elements.stages.children.map(n=>n.textContent),['已排队']);
  assert.equal(elements.stages.children[0].children[0].dateTime,stages[0].at);
  assert.match(elements.stages.children[0].children[0].textContent,/08:00:00/);
  assert.ok([...timers.values()].some(t=>t.ms===1100));
  render({...settings,status:'running',stages:stages.slice(0,2),cancellation:{status:'desktopRequired',message:'请在原会话处理中断。'}});
  assert.equal(elements.state.textContent,'执行中');
  assert.equal(elements.hint.textContent,'请在原会话处理中断。');
  render({...settings,status:'completed',terminal:true,stages,proof:{verified:true},result:'完成回执',offset:0});
  assert.deepEqual(elements.stages.children.map(n=>n.textContent),['已排队','开始执行','已完成']);
  assert.match(elements.settings.textContent,/沿用原会话设置.*执行设置已核验/);
  assert.equal(elements.answer.textContent,'完成回执');
  assert.ok(![...timers.values()].some(t=>t.ms===1100));
  const count=posted.length;
  await refresh();
  assert.equal(posted.length,count);
});

test('a reopened card replays saved timestamps and pages the completed result',()=>{
  const {render,elements,timers}=card();
  const job={...settings,status:'completed',terminal:true,stages,proof:{verified:true}};
  render({...job,result:'第一段',offset:0,nextOffset:3});
  assert.equal(elements.stages.childElementCount,3);
  assert.ok([...timers.values()].some(t=>t.ms===20));
  render({...job,result:'第二段',offset:3});
  assert.equal(elements.answer.textContent,'第一段第二段');
  assert.equal(elements.stages.childElementCount,3);
  assert.equal(elements.share.hidden,false);
  assert.ok(![...timers.values()].some(t=>t.ms===20));
});

test('wrapped running acknowledgement automatically recovers after read error and a hidden tab',async()=>{
  const calls=[];
  const c=card({toolOutput:{call_tool_result:{structuredContent:{...settings,status:'running'}}},
    async callTool(name,args){
      calls.push([name,args.jobId]);if(calls.length===1)throw Error('offline');
      return {result:{mcp_tool_result:{content:[{type:'text',text:JSON.stringify({...settings,status:'completed',terminal:true,offset:0,result:'已返回'})}]}}};
    }});
  await c.runTimer(1100);
  assert.match(c.elements.hint.textContent,/自动重试/);
  c.document.hidden=true;await c.runTimer(12000);
  assert.equal(calls.length,1);
  c.document.hidden=false;c.documentEvents.visibilitychange();await c.runTimer(50);
  assert.equal(c.elements.answer.textContent,'已返回');
  assert.deepEqual(calls,[['wait_for_task','example'],['wait_for_task','example']]);
  assert.ok(c.posted.every(m=>m.method!=='ui/message'));
});

test('host final notification with a missing first page starts at zero and discards stale duplicate pages',async()=>{
  const got=[];
  const final={...settings,status:'completed',terminal:true,totalChars:6};
  const c=card({toolOutput:{...settings,status:'running'},async callTool(name,args){
    got.push(args.offset);
    return {structuredContent:args.offset===0?{...final,offset:0,result:'abc',nextOffset:3}:{...final,offset:3,result:'def'}};
  }});
  const notify=structuredContent=>c.message({method:'ui/notifications/tool-result',params:{structuredContent}});
  notify({...final,offset:3,result:'def'});
  await c.runTimer(100);
  notify({...final,offset:0,result:'abc',nextOffset:3});
  await c.runTimer(20);
  assert.deepEqual(got,[0,3]);assert.equal(c.elements.answer.textContent,'abcdef');
});

test('card restores only the saved job id and follows an explicit unresolved receipt without a send',async()=>{
  const id='44444444-3333-4222-8111-000000000000';
  let reads=0;
  const c=card({widgetState:{jobId:id},async callTool(name,args){
    assert.equal(name,'wait_for_task');assert.deepEqual([args.jobId,args.offset],[id,0]);
    const data=++reads===1?{jobId:id,status:'unconfirmed',terminal:true,recheck:{tool:'wait_for_task',jobId:id}}:
      {jobId:id,status:'completed',terminal:true,result:'回执',offset:0};
    return {structuredContent:data};
  }});
  await c.runTimer(50);
  const timer=[...c.timers.values()].find(t=>t.ms===30000&&t.fn.name==='refresh');
  assert.ok(timer);await timer.fn();
  assert.equal(c.elements.answer.textContent,'回执');assert.equal(reads,2);
});
