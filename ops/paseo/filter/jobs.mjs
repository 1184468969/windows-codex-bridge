import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHmac} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {readFileSync} from 'node:fs';
import {monitorTurn,fingerprint} from './turn-proof.mjs';
import {runTurn} from './native-turn.mjs';

const active=new Set(['starting','confirming','queued','running','permission_required','cancelling']);
const fields=o=>({model:o.model,reasoningEffort:o.reasoningEffort,permissionMode:o.permissionMode});
const fail=msg=>{throw new Error(msg);};
const pageSize=16000;
const waitSecondsLimit=25;
const resumeNote='续接说明：涉及项目环境时，先核对本会话已确认的部署位置、机器角色和排查结论。根据本次要求和仍待核实的事项安排检查，区分历史结论与当前状态。';
export const taskInstructions='派发后用同一 jobId 取得最终答复。回执含 continuation 时，它是当前调用的中间结果。请在本次回答内直接调用 continuation.tool 和 continuation.arguments；可简报进度，仍需继续等候。拿到全部结果、错误或明确需要用户操作时再结束回答。';
function continuation(jobId,offset){
  const args={jobId,waitSeconds:waitSecondsLimit,...(offset===undefined?{}:{offset})};
  return {tool:'wait_for_task',...args,arguments:args};
}
function view(job,offset=0){
  const {promptHash,requestPromptHash,owner,digest,requestKey,lock,controller,threadId,created,result,bindingAttempted,agentStatus,exe,cwd,queueId,...rest}=job;
  const out={...rest,...(threadId?{threadUrl:'codex://threads/'+threadId}:{}),terminal:!active.has(job.status)};
  if(job.delivery==='desktopQueue')out.settingsSource='沿用桌面原会话';
  if(job.status==='unconfirmed')out.recheck={tool:'wait_for_task',jobId:job.jobId};
  if(agentStatus&&!out.terminal)out.agentStatus=agentStatus;
  if(result!==undefined){
    if(offset>result.length)fail('结果偏移量超出范围。');
    let stop=Math.min(result.length,offset+pageSize);
    if(stop<result.length&&/[\uD800-\uDBFF]/.test(result[stop-1]))stop--;
    out.result=result.slice(offset,stop);out.offset=offset;out.totalChars=result.length;
    if(stop<result.length){out.nextOffset=stop;out.continuation=continuation(job.jobId,stop);}
  }else if(!out.terminal){
    if(job.status==='permission_required')out.approvalRequired=true;
    else out.continuation=continuation(job.jobId);
  }
  if(out.continuation)out.nextAction=out.nextOffset!=null?'本次答复尚有下一页，直接调用 continuation 读取剩余结果。':'最终结果尚未返回。请在本次回答内直接调用 continuation 继续等待同一任务，无需用户点击或再次提问。';
  return out;
}

export function makeJobs({dispatch,picker,key,filename,clean=s=>s,turn=runTurn,monitor=monitorTurn,desktopQueue,waitMs=25000,interval=1200}){
  const db=new DatabaseSync(filename),live=new Map();
  let closed=false;
  db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,owner TEXT NOT NULL,k TEXT UNIQUE,digest TEXT,data TEXT,updated INTEGER);');
  const write=db.prepare('INSERT INTO jobs VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated=excluded.updated');
  const hmac=x=>createHmac('sha256',key).update(JSON.stringify(x)).digest('hex');
  function save(j,props={}){
    if(closed)return;
    Object.assign(j,props);
    const {controller,...data}=j;
    write.run(j.jobId,j.owner,j.requestKey,j.digest,JSON.stringify(data),Date.now());
    if(!active.has(j.status))live.delete(j.jobId);
  }
  function queueStage(j,status){
    if(!j.stages.some(stage=>stage.status===status))j.stages.push({status,at:new Date().toISOString()});
  }
  function done(j,result){
    if(!result?.trim())fail('未取得本轮最终答复，不能确认成功。');
    save(j,{status:'completed',result:clean(result),progress:undefined});
  }
  function failed(j,e){
    if(j.delivery==='desktopQueue')desktopQueue?.forget?.(j.jobId);
    const known=/^[A-Z_]+$/.test(e?.code??'')&&!/^E[A-Z]{2,}$/.test(e.code);
    const message=known||e?.constructor?.name==='Refusal'||e?.constructor?.name==='Failure'||e?.constructor===Error&&!e.code?
      clean(e.message).slice(0,450):'执行或核验中断，请检查原会话，未自动重发。';
    save(j,{status:e.code==='CANCELLED'?'cancelled':'failed',error:message,code:known?e.code:undefined});
  }
  function own(meta){
    return picker.scope(meta)||fail('缺少独立的 Chat 会话标识，禁止派发或跨会话读取。');
  }
  const byId=(id,owner)=>{
    const row=db.prepare('SELECT data FROM jobs WHERE id=? AND owner=?').get(id,owner);
    if(!row)fail('找不到当前 Chat 的任务。');
    return live.get(id)??JSON.parse(row.data);
  };
  async function wait(j,ms,offset=0){
    const end=Date.now()+ms;
    while(active.has(j.status)&&j.status!=='permission_required'&&Date.now()<end){
      await delay(Math.min(160,end-Date.now()));
    }
    return view(j,offset);
  }
  function bind(j,meta,target){
    if(target?.mode!=='new'||!j.threadId||j.bindingAttempted)return;
    const b=picker.bind(meta,target.revision,{threadId:j.threadId,agentId:j.agentId,title:'新会话'});
    save(j,{bindingAttempted:true,bound:!!b,revision:b?.revision});
  }
  async function track(j,meta,target){
    let read,idleSince,misses=0;
    while(active.has(j.status)){
      let s;
      try{s=await dispatch('get_agent_status',{agentId:j.agentId});misses=0;}
      catch(e){if(++misses>=4)throw e;await delay(interval);continue;}
      const tid=s.threadUrl?.split('/').at(-1);
      if(tid&&j.threadId&&tid!==j.threadId)fail('Paseo 返回了不同的会话，停止读取。');
      if(tid&&!j.threadId){save(j,{threadId:tid});bind(j,meta,target);}
      if(s.model!==j.model||s.reasoningEffort!==j.reasoningEffort||s.permissionMode!==j.permissionMode)
        fail('Paseo 当前模型、推理强度或权限不符，未确认执行结果。');
      if(j.threadId)read??=monitor(j);
      const hit=await read?.();
      if(hit?.proof&&!hit.proof.verified){
        if(s.activeTurnId)await dispatch('cancel_agent',{agentId:j.agentId}).catch(()=>{});
        save(j,{proof:hit.proof});fail('Codex 实际权限、模型或推理强度不符，无法验收。');
      }
      if(hit?.turnId&&!j.turnId)save(j,{turnId:hit.turnId});
      if(hit?.cancelled)return save(j,{status:'cancelled'});
      if(hit?.done&&hit.proof?.verified){j.proof=hit.proof;return done(j,hit.result);}
      if(['error','failed','closed','cancelled'].includes(s.status)||s.attentionReason==='error')
        return save(j,{status:j.status==='cancelling'||s.status==='cancelled'?'cancelled':'failed',error:'Paseo 已结束，未取得对应轮次的完整结果。'});
      const status=s.pendingCount?'permission_required':j.status==='cancelling'?'cancelling':'running';
      if(j.status!==status||s.status!==j.agentStatus)save(j,{status,agentStatus:s.status});
      if(s.status==='idle'&&!s.activeTurnId&&!s.pendingCount){
        idleSince??=Date.now();
        if(Date.now()-idleSince>20000)fail('已空闲但无法核对本轮最终答复，未使用其他轮次的结果。');
      }else idleSince=null;
      await delay(interval);
    }
  }
  async function followQueue(j){
    let misses=0;
    while(!closed&&active.has(j.status)){
      let receipt;
      try{receipt=await desktopQueue.inspect(j)}
      catch(e){
        if(e.code&&e.code!=='QUEUE_QUERY_UNAVAILABLE')throw e;
        receipt={state:'unknown'};
      }
      if(closed)return;
      const {state,turnId,proof}=receipt;
      if(turnId&&j.turnId&&j.turnId!==turnId)fail('队列回执与已确认轮次不一致，请检查原会话。');
      if(receipt.queueId&&!j.queueId)save(j,{queueId:receipt.queueId});
      if(state==='queued'&&j.status==='confirming'){
        queueStage(j,'queued');
        save(j,{status:'queued',progress:'桌面队列已接收，等待原会话执行。'});
      }
      if(turnId&&(!j.turnId||j.status!=='running')&&['running','completed','failed','cancelled'].includes(state)){
        queueStage(j,'queued');queueStage(j,'running');
        save(j,{status:'running',turnId,progress:'桌面已在原会话开始执行。'});
      }
      if((proof&&!proof.verified)||state==='failed'){
        if(proof)save(j,{proof});
        throw Object.assign(new Error(receipt.error||'实际执行配置与入队时不一致，未确认任务成功。'),{code:receipt.code||'QUEUE_FAILED'});
      }
      if(state==='completed'){
        if(!j.turnId||!proof?.verified||!receipt.result?.trim())fail('队列轮次或执行结果未能核验。');
        queueStage(j,'completed');j.proof=proof;
        return done(j,receipt.result);
      }
      if(state==='cancelled')return save(j,{status:'cancelled',progress:undefined});
      if(state==='unknown'){
        misses++;
        // An ambiguous acknowledgement must never generate a second enqueue.
        // Keep the key and let an explicit later read reconcile a delayed owner receipt.
        if(misses>=8){
          desktopQueue.forget?.(j.jobId);
          return save(j,{status:'unconfirmed',progress:'暂未取得可验证的队列或轮次回执。可按原任务编号复查，请勿重新派发。'});
        }
      }else misses=0;
      await delay(misses?Math.min(30000,interval*misses):interval);
    }
  }
  async function queueExisting(j,target,x,meta){
    const queueTarget={...j,exe:target.exe,cwd:target.cwd};
    const inherited=await desktopQueue.prepare(queueTarget);
    if(j.controller.signal.aborted)return save(j,{status:'cancelled'});
    if(!['model','reasoningEffort','permissionMode'].every(key=>inherited[key]===target[key]))fail('桌面原会话的设置与选择不一致，未入队。');
    // The selection can change during preflight. Recheck the revision before any submission.
    await picker.resolve(meta,x.revision);
    if(j.controller.signal.aborted)return save(j,{status:'cancelled'});
    save(j,{delivery:'desktopQueue',status:'confirming',exe:target.exe,cwd:target.cwd,stages:[],
      progress:'正在向桌面原会话提交队列请求。',...fields(inherited)});
    try{
      const receipt=await desktopQueue.enqueue(j,x.prompt);
      queueStage(j,'queued');
      save(j,{status:'queued',queueId:receipt.queueId,progress:'桌面队列已接收，等待原会话执行。'});
    }catch(e){
      if(e.code!=='QUEUE_SUBMISSION_UNCERTAIN')throw e;
      save(j,{progress:'入队回执暂未确认，正在核对原请求。'});
    }
    return followQueue(j);
  }
  async function execute(j,name,x,meta){
    const selected=name==='dispatch_selected',t=selected?await picker.resolve(meta,x.revision):null;
    if(!selected&&picker.hasSelection?.(meta))fail('当前聊天已选定目标。请用 dispatch_selected 和当前 revision 派发，不能改走默认实验区。');
    if(j.controller.signal.aborted)return save(j,{status:'cancelled'});
    if(t){
      const lock=t.mode==='new'?j.owner+'-'+t.revision:t.threadId;
      if([...live.values()].some(o=>o!==j&&(o.lock===lock||o.threadId===lock)))fail('当前目标已有任务在执行，请等待结束。');
      if(t.source==='desktop'&&t.mode==='existing'&&t.threadId){
        const originalHash=j.promptHash;
        const uncertain=db.prepare("SELECT id FROM jobs WHERE owner=? AND json_extract(data,'$.threadId')=? AND COALESCE(json_extract(data,'$.requestPromptHash'),json_extract(data,'$.promptHash'))=? AND json_extract(data,'$.status')='unconfirmed' LIMIT 1").get(j.owner,t.threadId,originalHash);
        if(uncertain)fail('同一任务已有待核实的投递。请用 wait_for_task 复查原任务 '+uncertain.id+'，未再次入队。');
        x={...x,prompt:x.prompt+'\n\n'+resumeNote};
        j.requestPromptHash=originalHash;
        j.promptHash=fingerprint(x.prompt);
      }
      save(j,{source:t.source,lock,...fields(t),threadId:t.threadId||undefined,agentId:t.agentId||undefined});
      if(t.source==='desktop'){
        let r;
        try{
          r=await turn({...t,prompt:x.prompt,signal:j.controller.signal,
            onStarted:v=>{save(j,{status:'running',threadId:v.threadId,turnId:v.turnId});bind(j,meta,t);},
            onProgress:progress=>save(j,{progress})});
        }catch(e){
          if(!desktopQueue||t.mode!=='existing'||!t.threadId||j.turnId||e.code!=='THREAD_BUSY'||!e.queueEligible)throw e;
          return queueExisting(j,t,x,meta);
        }
        if(!r.turnId||j.turnId!==r.turnId||j.threadId!==r.threadId||t.threadId&&t.threadId!==r.threadId)fail('会话或轮次与派发目标不符。');
        const read=monitor(j);
        for(let i=0;i<10;i++){
          const hit=await read();
          if(hit?.proof){
            j.proof=hit.proof;
            if(!hit.proof.verified)fail('实际执行权限、模型或推理强度不符，无法验收。');
            return done(j,r.result);
          }
          await delay(300);
        }
        fail('未取得本轮实际执行配置，未确认成功。');
      }
      name=t.agentId?'send_agent_prompt':'create_agent';
      x={...fields(t),requestKey:j.requestKey,...(t.agentId?{agentId:t.agentId,prompt:x.prompt}:{title:'Windows 任务',initialPrompt:x.prompt})};
    }
    const r=await dispatch(name,x);
    if(r.uncertain||!r.agentId||r.success===false||r.selectionConfirmed===false)fail('Paseo 未确认本轮派发或选择，请检查原任务，勿重复发送。');
    if((x.permissionMode&&x.permissionMode!==r.permissionMode)||(x.model&&x.model!==r.model)||(x.reasoningEffort&&x.reasoningEffort!==r.reasoningEffort))
      fail('Paseo 的派发回执与所选权限、模型或推理强度不一致，禁止自动重发。');
    save(j,{status:'running',source:'lab',agentId:r.agentId,...fields(r),currentModeId:r.currentModeId,disposition:r.disposition,selectionConfirmed:r.selectionConfirmed});
    if(j.controller.signal.aborted){await dispatch('cancel_agent',{agentId:r.agentId});save(j,{status:'cancelling'});}
    return track(j,meta,t);
  }
  async function submit(name,x,meta){
    const owner=own(meta),requestKey=hmac([owner,x.requestKey]),digest=hmac([name,x]);
    const old=db.prepare('SELECT * FROM jobs WHERE k=?').get(requestKey);
    if(old){
      if(old.digest!==digest)fail('同一个 requestKey 不能用于不同任务。');
      return {...await wait(byId(old.id,owner),waitMs),replayed:true};
    }
    const j={jobId:randomUUID(),owner,requestKey,digest,created:Date.now(),status:'starting',
      promptHash:fingerprint(x.initialPrompt??x.prompt),controller:new AbortController()};
    save(j);live.set(j.jobId,j);
    execute(j,name,x,meta).catch(e=>failed(j,e));
    return wait(j,waitMs);
  }
  async function read(x,meta){
    const j=byId(x.jobId,own(meta));
    if(j.status==='unconfirmed'&&j.delivery==='desktopQueue'&&desktopQueue){
      j.controller=new AbortController();live.set(j.jobId,j);
      save(j,{status:'confirming'});
      followQueue(j).catch(e=>failed(j,e));
    }
    return wait(j,Math.min(waitMs,(x.waitSeconds??waitSecondsLimit)*1000),x.offset);
  }
  function selectedProgress(meta,nativeThreadId){
    const owner=picker.scope(meta);
    if(!owner||typeof nativeThreadId!=='string'||!nativeThreadId)return null;
    const matches=[...live.values()].filter(j=>j.owner===owner&&j.threadId===nativeThreadId&&(j.turnId||j.delivery==='desktopQueue')&&active.has(j.status));
    if(matches.length!==1)return null;
    const [j]=matches;
    if(j.source!=='desktop'&&j.source!=='lab')return null;
    const status=j.source==='lab'&&j.agentStatus==='idle'&&j.status==='running'?'awaiting_record':j.status;
    const snapshot={jobId:j.jobId,source:j.source,status};
    if(j.status==='permission_required')snapshot.approvalRequired=true;
    if(j.source==='desktop'&&j.progress==='已完成一项本地命令。')snapshot.progress=j.progress;
    return snapshot;
  }
  async function cancel(x,meta){
    const j=byId(x.jobId,own(meta));
    if(j.delivery==='desktopQueue'&&(active.has(j.status)||j.status==='unconfirmed')){
      return {...view(j),cancellation:{status:'desktopRequired',message:'此任务已交给桌面接收处理，请在原会话撤回或中断。插件将继续读取状态。'}};
    }
    if(active.has(j.status)){
      if(j.agentId&&j.status!=='starting')await dispatch('cancel_agent',{agentId:j.agentId});
      if(active.has(j.status)){save(j,{status:'cancelling'});j.controller.abort();}
    }
    return view(j);
  }
  // A transport disconnect never terminates the worker. On process restart only reconnect to proven IDs.
  db.prepare('DELETE FROM jobs WHERE updated<? AND json_extract(data,\'$.status\') IN (\'completed\',\'failed\',\'cancelled\')').run(Date.now()-7*86400000);
  for(const row of db.prepare("SELECT data FROM jobs WHERE json_extract(data,'$.status') IN ('starting','confirming','queued','running','permission_required','cancelling')").all()){
    const j={...JSON.parse(row.data),controller:new AbortController()};
    live.set(j.jobId,j);
    if(j.delivery==='desktopQueue'&&desktopQueue)followQueue(j).catch(e=>failed(j,e));
    else if(j.source==='lab'&&j.agentId)track(j).catch(e=>failed(j,e));
    else if(j.turnId&&j.threadId)monitor(j)().then(hit=>{
      if(hit?.done&&hit.proof?.verified){j.proof=hit.proof;done(j,hit.result);}
      else fail('服务重启，原桌面任务结果未确认。请检查原会话，未自动重发。');
    }).catch(e=>failed(j,e));
    else failed(j,new Error('服务重启时尚未确认任务编号，禁止重复派发。'));
  }
  return {submit,read,selectedProgress,cancel,close:()=>{closed=true;db.close()}};
}

export const cardUri='ui://windows-ops/task-result-v3.html';
export const cardMeta={ui:{resourceUri:cardUri},'openai/outputTemplate':cardUri};
export function registerJobs(mcp,jobs,z,key,prompt){
  const mimeType='text/html;profile=mcp-app';
  for(const [resource,uri] of [['task-result',cardUri],['task-result-v2','ui://windows-ops/task-result-v2.html'],['task-result-legacy','ui://windows-ops/task-result-v1.html']])mcp.registerResource(resource,uri,{mimeType,description:'当前执行状态和最终答复'},async()=>({
    contents:[{uri,mimeType,text:readFileSync(new URL('./result.html',import.meta.url),'utf8'),
      _meta:{ui:{prefersBorder:true,csp:{connectDomains:[],resourceDomains:[]}}}}]}));
  const jobId=z.string().uuid();
  function add(name,shape,description,fn,readOnlyHint=false){
    mcp.registerTool(name,{inputSchema:z.strictObject(shape),description,
      annotations:{readOnlyHint,destructiveHint:!readOnlyHint,openWorldHint:!readOnlyHint},
      _meta:readOnlyHint?{ui:{visibility:['app','model']},'openai/widgetAccessible':true}:{...name==='dispatch_selected'?cardMeta:{},ui:{visibility:['model'],...(name==='dispatch_selected'?{resourceUri:cardUri}:{})}}},
    async(x,extra)=>{
      try{
        const data=await fn(x,extra?._meta);
        return {structuredContent:data,content:[{type:'text',text:JSON.stringify(data)}]};
      }catch(e){return {isError:true,content:[{type:'text',text:e.constructor===Error&&!e.code?e.message:'任务接口异常，未自动重发。'}]};}
    });
  }
  add('dispatch_selected',{revision:z.string().min(1).max(64),requestKey:key,prompt},'在本聊天已确认的项目和会话中执行。桌面持有原会话时走官方队列，校验后沿用桌面模型、推理强度和权限。delivery=desktopQueue 时展示沿用设置及 stages 已确认阶段。revision 来自 get_picker_selection。requestKey 标识一次派发。'+taskInstructions,(x,m)=>jobs.submit('dispatch_selected',x,m));
  add('wait_for_task',{jobId,offset:z.number().int().nonnegative().optional(),waitSeconds:z.number().int().min(0).max(waitSecondsLimit).optional()},'按 jobId 等待最终结果，单次最多 25 秒，收到部分回执时在本次回复中继续调用。approvalRequired 表示需要用户审批；nextOffset 表示还有未读的结果。'+taskInstructions,jobs.read,true);
  add('cancel_task',{jobId},'仅当用户明确要求时停止当前任务。中断不会回滚已完成的操作。',jobs.cancel);
}
