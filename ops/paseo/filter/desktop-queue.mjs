import {spawn} from 'node:child_process';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fingerprint,monitorTurn} from './turn-proof.mjs';

const failure=(code,message)=>Object.assign(new Error(message),{code});
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const samePath=(a,b)=>typeof a==='string'&&typeof b==='string'&&path.isAbsolute(a)&&path.isAbsolute(b)&&path.relative(a,b)==='';
const iso=msec=>Number.isFinite(msec)?new Date(msec).toISOString():undefined;
const queryUnavailable=()=>failure('QUEUE_QUERY_UNAVAILABLE','暂时无法向本机执行器核对队列状态。');
const uncertain=()=>failure('QUEUE_SUBMISSION_UNCERTAIN','已发送入队请求，但未取得完整回执。将查询原队列及原会话，不会再次入队。');

// One local stdio connection per inspection. No tokens, parent API environment or remote endpoint.
async function withLocalClient(job,operation){
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
    /^(?:SystemRoot|windir|USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP|PATH|PATHEXT|HOMEDRIVE|HOMEPATH|USERNAME|ProgramFiles|ProgramData|ComSpec)$/i.test(k)));
  let child;
  try{child=spawn(job.exe,['app-server','--listen','stdio://'],{cwd:job.cwd,env,windowsHide:true,stdio:['pipe','pipe','ignore']})}
  catch{throw queryUnavailable()}
  const lines=createInterface({input:child.stdout});
  let pending=null,closed=false,seq=0;
  const close=()=>{closed=true;pending?.reject(queryUnavailable())};
  child.on('error',close);child.stdin.on('error',close);child.stdout.on('error',close);child.once('close',close);
  lines.on('line',line=>{
    let msg;try{msg=JSON.parse(line)}catch{return}
    if(msg.method||!pending||msg.id!==pending.id)return;
    if(msg.error){
      // Queue/add can have committed before a server-side error. Only protocol
      // rejections for an unknown method or malformed parameters rule that out.
      if(pending.method==='thread/queue/add'&&[-32601,-32602].includes(msg.error.code)){
        pending.reject(failure('QUEUE_REJECTED','本地执行器不支持该队列接口或参数。'));
      }else pending.reject(queryUnavailable());
    }else pending.resolve(msg.result);
  });
  async function rpc(method,params){
    if(closed)throw queryUnavailable();
    const deferred=Promise.withResolvers(), id=++seq;
    pending={...deferred,id,method};
    const timer=setTimeout(()=>deferred.reject(queryUnavailable()),12000);
    try{
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
      return await deferred.promise;
    }finally{clearTimeout(timer);pending=null}
  }
  try{
    await rpc('initialize',{clientInfo:{name:'local_dispatch',version:'1.0.0'},capabilities:{experimentalApi:true}});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'initialized',params:{}})+'\n');
    return await operation(rpc);
  }finally{
    lines.close();child.stdin.end();
    if(child.exitCode===null){
      const timer=setTimeout(()=>{if(child.exitCode===null)child.kill()},1200);
      timer.unref();child.once('close',()=>clearTimeout(timer));
    }
  }
}

function validateJob(job){
  if(!uuid(job.jobId)||!uuid(job.threadId)||!path.isAbsolute(job.exe??'')||!path.isAbsolute(job.cwd??''))
    throw failure('INVALID_SELECTION','队列缺少有效的已选项目、会话或请求标识。');
  let real;try{real=realpathSync.native(job.cwd)}catch{}
  if(!samePath(real,job.cwd))throw failure('THREAD_UNAVAILABLE','原项目目录已移动或已不可用。');
}

const nextPage=(page,current)=>{
  if(!Array.isArray(page?.data)||page.nextCursor!=null&&(typeof page.nextCursor!=='string'||page.nextCursor===current))
    throw queryUnavailable();
  return page.nextCursor||undefined;
};
function validateMessage(item,job,key){
  if(!job.promptHash)return;
  const parts=item[key];
  if(!Array.isArray(parts)||parts.length!==1||parts[0]?.type!=='text'||typeof parts[0].text!=='string'||
    fingerprint(parts[0].text)!==job.promptHash)throw failure('QUEUE_INPUT_CHANGED','队列消息的正文发生变化，无法按原请求确认执行结果。');
}

export function makeDesktopQueue({withClient=withLocalClient,monitor=monitorTurn}={}){
  // Progress is only a read optimization. Durable recovery always uses the
  // client message ID stored by Codex, even if a queue/add response was lost.
  const scans=new Map(),readers=new Map();
  function forget(id){scans.delete(id);readers.delete(id)}
  async function readSettings(job,rpc){
    const {thread}=await rpc('thread/read',{threadId:job.threadId,includeTurns:false});
    if(thread?.id!==job.threadId||!samePath(thread.cwd,job.cwd)||thread.archived||thread.archivedAt||
      thread.parentThreadId||thread.ephemeral||/(?:^|[\\/])archived_sessions[\\/]/i.test(thread.path??'')){
      throw failure('THREAD_UNAVAILABLE','原会话或项目已变动，未入队。');
    }
    const page=await rpc('thread/turns/list',{threadId:job.threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'});
    const turnId=page.data?.[0]?.id;
    if(!turnId)throw failure('QUEUE_SETTINGS_UNVERIFIED','没有历史轮次可供核实桌面会话的执行设置，未入队。');
    const hit=await monitor({...job,turnId,requireQueueContext:true})();
    const proof=hit?.proof;
    if(!proof?.model||!proof?.reasoningEffort||!proof?.sandbox||!proof?.approval)
      throw failure('QUEUE_SETTINGS_UNVERIFIED','未取得原会话的模型、推理强度及权限记录，未入队。');
    if(!proof.verified||(thread.model!=null&&thread.model!==job.model)||
      (thread.reasoningEffort!=null&&thread.reasoningEffort!==job.reasoningEffort)){
      throw failure('QUEUE_SETTINGS_MISMATCH','桌面会话记录的模型、推理强度或权限与所选设置不一致，未入队。请核对桌面设置和当前选择。');
    }
    return {model:proof.model,reasoningEffort:proof.reasoningEffort,permissionMode:job.permissionMode,
      sandbox:proof.sandbox,approval:proof.approval,source:'desktopSession'};
  }
  async function prepare(job){
    validateJob(job);
    return withClient(job,rpc=>readSettings(job,rpc));
  }
  async function enqueue(job,prompt){
    validateJob(job);
    if(typeof prompt!=='string'||!prompt.trim()||job.promptHash&&fingerprint(prompt)!==job.promptHash)
      throw failure('INVALID_INPUT','要派发的消息与原请求不一致。');
    return withClient(job,async rpc=>{
      // Repeat against the native history immediately before sending. The
      // queue itself has no overrides for model, effort, sandbox or approvals.
      await readSettings(job,rpc);
      let receipt;
      try{
        receipt=(await rpc('thread/queue/add',{threadId:job.threadId,clientUserMessageId:job.jobId,
          input:[{type:'text',text:prompt,text_elements:[]}]}))?.queuedSubmission;
      }catch(e){if(e?.code==='QUEUE_REJECTED')throw e;throw uncertain()}
      if(receipt?.clientUserMessageId!==job.jobId||typeof receipt.id!=='string'||!receipt.id)throw uncertain();
      return {queueId:receipt.id};
    });
  }

  // Advance a bounded number of pages per poll. The scan cursor belongs
  // only to this server-local job; it is never supplied by the Chat client.
  async function pendingItem(job,rpc,scan){
    for(let i=0;i<2;i++){
      const cursor=scan.queueCursor;
      const page=await rpc('thread/queue/list',{threadId:job.threadId,limit:64,cursor});
      scan.queueCursor=nextPage(page,cursor);
      const item=page.data.find(row=>row.clientUserMessageId===job.jobId);
      if(item){
        if(!item.id||job.queueId&&item.id!==job.queueId)
          throw failure('QUEUE_RECEIPT_MISMATCH','原始排队回执与当前队列记录不一致。');
        validateMessage(item,job,'input');
        return item.id;
      }
      if(!scan.queueCursor)break;
    }
  }

  async function findTurn(job,rpc,scan){
    for(let i=0;i<5;i++){
      if(!scan.turns?.length){
        if(scan.end){scan.end=false;scan.turnCursor=undefined;return}
        const page=await rpc('thread/turns/list',{threadId:job.threadId,limit:12,sortDirection:'desc',itemsView:'notLoaded',cursor:scan.turnCursor});
        scan.turnCursor=nextPage(page,scan.turnCursor);
        // The queue starts a new turn. A turn already running before this
        // request cannot be its consumer. Allow for second-resolution clocks.
        scan.turns=page.data.filter(t=>!t.startedAt||!job.created||t.startedAt*1000>=job.created-2000);
        scan.end=!scan.turnCursor||scan.turns.length!==page.data.length;
        continue;
      }
      const turn=scan.turns[0];
      const page=await rpc('thread/items/list',{threadId:job.threadId,turnId:turn.id,limit:16,sortDirection:'asc',cursor:scan.itemCursor,deferOutput:{}});
      const after=nextPage(page,scan.itemCursor);
      for(const entry of page.data){
        if(entry.turnId!==turn.id)throw queryUnavailable();
        if(entry.item?.type==='userMessage'&&entry.item.clientId===job.jobId){
          validateMessage(entry.item,job,'content');return turn;
        }
      }
      scan.itemCursor=after;
      if(!after)scan.turns.shift();
    }
  }
  async function readMatched(job,turn){
    const turnId=turn.id;
    let reader=readers.get(job.jobId);
    if(reader?.turnId!==turnId){
      reader={turnId,read:monitor({...job,turnId,requireQueueContext:true})};
      readers.set(job.jobId,reader);
    }
    const hit=await reader.read();
    const startedAt=iso(hit?.started??(turn.startedAt==null?undefined:turn.startedAt*1000));
    const completedAt=iso(hit?.ended??(turn.completedAt==null?undefined:turn.completedAt*1000));
    const info={turnId,...(startedAt?{startedAt}:{}),...(completedAt?{completedAt}:{}),...(hit?.proof?{proof:hit.proof}:{})};
    function end(state,more={}){forget(job.jobId);return {state,...info,...more}}
    if(hit?.proof&&!hit.proof.verified)return end('failed',{code:'QUEUE_SETTINGS_MISMATCH',error:'原会话实际执行设置与入队时选择不一致，无法确认按所选配置完成。'});
    if(hit?.cancelled||turn.status==='interrupted'&&turn.completedAt!=null)return end('cancelled');
    if(turn.status==='failed')return end('failed',{code:'TURN_FAILED',error:'原会话的这一轮执行失败。'});
    if(hit?.done&&hit.proof?.verified&&hit.result?.trim())return end('completed',{result:hit.result});
    if(hit?.done&&!hit.result?.trim())return end('failed',{code:'NO_RESULT',error:'原会话已结束本轮，未取得最终答复。'});
    if(hit?.done&&!hit.proof)return end('failed',{code:'QUEUE_SETTINGS_UNVERIFIED',error:'原会话已结束本轮，但未取得本轮的设置证据。'});
    if(turn.status==='completed')return {state:'unknown',...info};
    return {state:'running',...info};
  }
  async function inspect(job){
    validateJob(job);
    return withClient(job,async rpc=>{
      const scan=scans.get(job.jobId)??{};
      scans.set(job.jobId,scan);
      if(job.turnId){
        const page=await rpc('thread/turns/list',{threadId:job.threadId,limit:12,sortDirection:'desc',itemsView:'notLoaded'});
        const turn=page.data?.find(t=>t.id===job.turnId)??{id:job.turnId};
        return readMatched(job,turn);
      }
      const queueId=await pendingItem(job,rpc,scan);
      if(queueId)return {state:'queued',queueId};
      const turn=await findTurn(job,rpc,scan);
      return turn?readMatched(job,turn):{state:'unknown'};
    });
  }
  return {prepare,enqueue,inspect,forget};
}
