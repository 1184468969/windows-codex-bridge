import {spawn} from 'node:child_process';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';

const permissions = new Map([
  ['read-only',   {sandbox:'read-only',          type:'readOnly',         approvalPolicy:'never'}],
  ['default',     {sandbox:'workspace-write',    type:'workspaceWrite',   approvalPolicy:'on-request'}],
  ['full-access', {sandbox:'danger-full-access', type:'dangerFullAccess', approvalPolicy:'never'}]
]);
const isId = v => typeof v==='string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(v);
const same = (a,b) => typeof a==='string' && path.isAbsolute(a) && path.relative(a,b)==='';
const failure = (code,message) => Object.assign(new Error(message), {code});
const busy = () => failure('THREAD_BUSY','原会话仍由桌面 App 或其他执行器占用。即使显示空闲，也需先释放该会话的写入权。本次没有发出任务，也没有新建替代会话。');
const unavailable = () => failure('THREAD_UNAVAILABLE','原会话已归档、不可用或不属于选定项目，请重新选择。');
const cancelled = () => failure('CANCELLED','任务已取消。');
const disconnected = () => failure('DISCONNECTED','本地执行器连接中断，未确认执行结果。请先检查原会话，避免重复执行。');

function validateThread(t,cwd,id) {
  if (!isId(t?.id) || (id && t.id!==id) || !same(t.cwd,cwd) || t.ephemeral || t.parentThreadId ||
      t.archived || t.archivedAt || /(?:^|[\\/])archived_sessions[\\/]/i.test(t.path??'')) throw unavailable();
  if (t.canAcceptDirectInput===false || t.writeLocked || t.locked || !['idle','notLoaded'].includes(t.status?.type)) throw busy();
}

// thread/read can resolve archived threads. Only an active catalog entry may be resumed.
async function checkExisting(request,cwd,threadId) {
  const {thread}=await request('thread/read',{threadId,includeTurns:false});
  validateThread(thread,cwd,threadId);
  let cursor;
  const seen=new Set();
  do {
    const page=await request('thread/list',{cwd,archived:false,sourceKinds:['cli','vscode','appServer'],sortKey:'updated_at',limit:100,cursor});
    const match=page.data?.find(t=>t.id===threadId);
    if (match) return validateThread(match,cwd,threadId);
    cursor=page.nextCursor;
    if (seen.has(cursor)) break;
    seen.add(cursor);
  } while (cursor);
  throw unavailable();
}

function rpcFailure(method,error) {
  // The raw server message may contain command arguments, environment values or paths.
  const diagnostic=[error?.data?.type,error?.message].join(' ');
  if (method==='thread/resume' && (/already has an active writer/i.test(error?.message??'')||error?.data?.type==='threadWriteLocked')) {
    return Object.assign(busy(),{queueEligible:true});
  }
  if (/\block|writeLock|threadLock|already (?:running|in use|open)|busy|write lease|active writer|active turn|ownership/i.test(diagnostic)) return busy();
  if (/archiv|not found|does not exist/i.test(diagnostic)) return unavailable();
  if (/permission|approval|sandbox/i.test(diagnostic)) return failure('PERMISSION_MISMATCH','执行器拒绝所选权限，未切换权限模式。');
  return failure('RPC_ERROR',`本地执行器拒绝了 ${method} 请求，未自动重试。`);
}

function verifySettings(response,requested) {
  const expected=permissions.get(requested.permissionMode);
  validateThread(response.thread,requested.cwd,requested.threadId);
  if (!same(response.cwd,requested.cwd)) throw unavailable();
  const mismatch=[['sandbox',response.sandbox?.type,expected.type],['approvalPolicy',response.approvalPolicy,expected.approvalPolicy],
    ['approvalsReviewer',response.approvalsReviewer,'user']].filter(([,actual,wanted])=>actual!==wanted);
  if (mismatch.length) {
    throw failure('PERMISSION_MISMATCH',`执行器返回的 ${mismatch.map(([key])=>key).join('、')} 与所选权限不一致，已阻止派发。`);
  }
  if (response.model!==requested.model || response.reasoningEffort!==requested.reasoningEffort) {
    throw failure('MODEL_MISMATCH','实际模型或推理强度与选择不一致，已阻止派发。');
  }
}

// One stdio connection per turn. Only the locally configured executable and project are accepted
// by the caller. No HTTP credentials, API keys, proxy URLs or tunnel variables are inherited.
export async function runTurn(options,launch=spawn) {
  const {exe,cwd,threadId,model,reasoningEffort,permissionMode,prompt,signal,onStarted,onProgress}=options;
  const permission=permissions.get(permissionMode);
  if (!permission || !path.isAbsolute(exe??'') || !path.isAbsolute(cwd??'') || (threadId!==null && !isId(threadId)) ||
      ![model,reasoningEffort,prompt].every(v=>typeof v==='string' && v.trim())) {
    throw failure('INVALID_SELECTION','缺少有效的项目、会话、模型、推理强度、权限或任务。');
  }
  if (signal?.aborted) throw cancelled();
  try { if (!same(realpathSync.native(cwd),cwd)) throw unavailable(); }
  catch { throw unavailable(); }
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
    /^(?:SystemRoot|windir|USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP|PATH|PATHEXT|HOMEDRIVE|HOMEPATH|USERNAME|ProgramFiles|ProgramData|ComSpec)$/i.test(k)));
  let child;
  try { child=launch(exe,['app-server','--listen','stdio://'],{cwd,env,windowsHide:true,stdio:['pipe','pipe','ignore']}); }
  catch { throw disconnected(); }
  const lines=createInterface({input:child.stdout});
  let seq=0,pending,problem,activeId,turnId,starting=false,terminal=false;
  const finished=Promise.withResolvers();
  const early=[],messages=new Map();
  const send=payload=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...payload})+'\n');
  function fail(err) {
    if (problem || terminal) return;
    problem=err;
    pending?.reject(err);
    finished.resolve();
  }
  const abort=()=>fail(cancelled());
  const disconnect=()=>fail(disconnected());
  signal?.addEventListener('abort',abort,{once:true});
  child.on('error',disconnect);
  child.on('close',disconnect);
  child.stdin.on('error',disconnect);
  child.stdout.on('error',disconnect);
  lines.on('close',disconnect);

  async function request(method,params) {
    if (problem) throw problem;
    const id=++seq;
    const deferred=Promise.withResolvers();
    pending={...deferred,id,method};
    const timer=setTimeout(()=>fail(failure('RPC_TIMEOUT',`等待 ${method} 超时，未自动重试。`)),30000);
    try {
      send({id,method,params});
      return await deferred.promise;
    } finally { clearTimeout(timer); pending=undefined; }
  }
  function collect(item) {
    if (item?.type!=='agentMessage' || typeof item.text!=='string' || item.phase==='commentary') return;
    messages.set(item.id??messages.size,item.text);
  }
  function notification(method,p) {
    if (!starting || terminal || p?.threadId!==activeId) return;
    if (!turnId) {
      if (['turn/started','turn/completed','item/completed','model/rerouted'].includes(method)) early.push([method,p]);
      return;
    }
    if ((p.turnId??p.turn?.id)!==turnId) return;
    if (method==='model/rerouted' && p.toModel!==model) {
      fail(failure('MODEL_MISMATCH','上游切换了执行模型，已中止本轮任务。'));
    } else if (method==='item/completed') {
      collect(p.item);
      if (p.item?.type==='commandExecution') onProgress?.('已完成一项本地命令。');
    } else if (method==='turn/completed') {
      terminal=true;
      for (const item of p.turn.items??[]) collect(item);
      finished.resolve(p.turn);
    }
  }
  lines.on('line',line=>{
    try {
      const msg=JSON.parse(line);
      if (msg.method && msg.id!=null) {
        // Never forward an approval to another identity or synthesize a positive decision.
        const approval=/requestApproval|requestPermissions|Approval$/.test(msg.method);
        if (/^item\/(commandExecution|fileChange)\/requestApproval$/.test(msg.method)) send({id:msg.id,result:{decision:'cancel'}});
        else if (msg.method==='item/permissions/requestApproval') send({id:msg.id,result:{permissions:{},scope:'turn'}});
        else send({id:msg.id,error:{code:-32601,message:'Interactive request unavailable'}});
        fail(approval ? failure('APPROVAL_REQUIRED','需要交互审批，已停止任务且未批准。请在原会话处理。') :
          failure('INPUT_REQUIRED','执行器需要额外交互，已停止任务。请在原会话处理。'));
      } else if (msg.method) notification(msg.method,msg.params);
      else if (pending && pending.id===msg.id) {
        if (msg.error) pending.reject(rpcFailure(pending.method,msg.error));
        else pending.resolve(msg.result);
      }
    } catch { fail(failure('PROTOCOL_ERROR','执行器返回的消息无法处理，已停止任务。')); }
  });

  try {
    await request('initialize',{clientInfo:{name:'local_dispatch',version:'1.0.0'},capabilities:{experimentalApi:true}});
    send({method:'initialized',params:{}});
    if (threadId) await checkExisting(request,cwd,threadId);
    const params={cwd,model,config:{model_reasoning_effort:reasoningEffort},sandbox:permission.sandbox,
      approvalPolicy:permission.approvalPolicy,approvalsReviewer:'user'};
    const info=threadId ? await request('thread/resume',{...params,threadId,excludeTurns:true}) :
      await request('thread/start',{...params,ephemeral:false});
    verifySettings(info,options);
    activeId=info.thread.id;
    starting=true;
    // Inherit the verified sandbox unchanged. Rebuilding it can lose restrictions on writable roots.
    const {turn}=await request('turn/start',{threadId:activeId,model,effort:reasoningEffort,
      input:[{type:'text',text:prompt,text_elements:[]}]});
    if (!turn?.id) throw failure('PROTOCOL_ERROR','未收到本轮任务标识，请检查原会话。');
    turnId=turn.id;
    const metadata={threadId:activeId,turnId,model,reasoningEffort,permissionMode};
    await onStarted?.(metadata);
    for (const [method,p] of early) notification(method,p);
    early.length=0;
    const completed=await finished.promise;
    if (problem) throw problem;
    if (completed.status==='interrupted') throw cancelled();
    if (completed.status!=='completed') throw failure('TURN_FAILED','本轮执行失败，详情请查看原会话。');
    const result=[...messages.values()].join('\n\n');
    if (!result.trim()) throw failure('NO_RESULT','本轮未返回最终答复，不能确认任务成功。');
    return {...metadata,result};
  } finally {
    signal?.removeEventListener('abort',abort);
    if (starting && !terminal && child.stdin.writable) {
      const id=turnId??early.find(([m])=>m==='turn/started')?.[1].turn?.id;
      if (id) send({id:++seq,method:'turn/interrupt',params:{threadId:activeId,turnId:id}});
    }
    lines.close();
    child.stdin.end();
    if (child.exitCode===null) {
      const timer=setTimeout(()=>{if (child.exitCode===null) child.kill();},3000);
      timer.unref();
      child.once('close',()=>clearTimeout(timer));
    }
  }
}
