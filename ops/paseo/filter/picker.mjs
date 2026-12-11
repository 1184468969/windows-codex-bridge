import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {readFileSync,realpathSync,statSync} from 'node:fs';
import path from 'node:path';
import {createHmac,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {readDesktopProjects} from './desktop-catalog.mjs';
import {describeTurn,projectItem} from './history-view.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../..');
const {z}=createRequire(path.join(root,'tools/paseo/package.json'))('zod');
const localDir=path.join(root,'private/paseo/filter');
const lab=path.join(root,'workspaces/paseo-lab');
const uri='ui://windows-ops/session-picker-v3.html';
const permissions=['read-only','default','full-access'];
const uuid=z.string().uuid();
const mimeType='text/html;profile=mcp-app';
const data=()=>JSON.parse(readFileSync(path.join(localDir,'local-projects.json'),'utf8'));
const same=(a,b)=>typeof a==='string' && typeof b==='string' && path.isAbsolute(a) && path.isAbsolute(b) && path.relative(a,b)==='';
const title=s=>typeof s==='string'?s.replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,' ').trim().slice(0,150):'';
const localMinute=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function threadTitle(name,opaqueId,updatedAt,fallback='未命名会话'){
  const label=title(name);
  if(label&&!['未命名会话','未命名任务','新会话'].includes(label)&&!uuid.safeParse(label).success)return label;
  const date=new Date(updatedAt*1000);
  const when=Number.isFinite(updatedAt)&&Number.isFinite(date.valueOf())?localMinute.format(date):'更新时间未知';
  return [label==='新会话'?label:fallback,when,'#'+opaqueId.slice(0,8)].join(' · ');
}
class Failure extends Error {}
function check(ok,message){if(!ok) throw new Failure(message)}
function directory(cwd){
  try{if(same(realpathSync.native(cwd),cwd)&&statSync(cwd).isDirectory())return cwd}catch{}
  throw new Failure('本机项目目录已变动或不可用，请重新选择。');
}
function permissionAllowed(source,mode){
  return permissions.includes(mode)&&!(source==='lab'&&mode==='read-only');
}
function publicSelection(s){
  if(!s)return null;
  // Never expose native identifiers, including agentId saved by pre-v2 panels.
  const {projectId,projectName,threadId,title,section,mode,model,reasoningEffort,permissionMode,source}=s;
  return {projectId,projectName,threadId,title,section,mode,model,reasoningEffort,permissionMode,source};
}

// These processes see durable records, not another App Server's in-memory activity.
export function desktopRead(exe,method,params){
  check(['project/list','thread/list','thread/read','thread/turns/list','thread/items/list'].includes(method),'只允许查询本机项目或会话记录。');
  return new Promise((resolve,reject)=>{
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
      /^(?:SystemRoot|windir|USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP|PATH|PATHEXT|HOMEDRIVE|HOMEPATH|USERNAME|ProgramFiles|ProgramData|ComSpec)$/i.test(k)));
    const child=spawn(exe,['app-server','--listen','stdio://'],{cwd:lab,windowsHide:true,env,stdio:['pipe','pipe','ignore']});
    const lines=createInterface({input:child.stdout});
    let done=false;
    const timer=setTimeout(()=>finish(null),16000);
    function finish(result){
      if(done)return;
      done=true;clearTimeout(timer);lines.close();child.stdin.end();
      setTimeout(()=>{if(child.exitCode===null)child.kill()},1200).unref();
      if(!(method==='thread/read'?result?.thread?.id:Array.isArray(result?.data)))reject(new Failure('本机会话记录暂时不可读取，请稍后重试。'));
      else resolve(result);
    }
    const send=(method,params,id)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params,id})+'\n');
    child.on('error',()=>finish(null));child.on('exit',()=>finish(null));child.stdin.on('error',()=>finish(null));
    lines.on('line',line=>{
      if(done)return;
      let v;try{v=JSON.parse(line)}catch{return}
      if(v.error)return finish(null);
      if(v.id===1&&v.result){send('initialized',{});send(method,params,2)}
      if(v.id===2)finish(v.result);
    });
    send('initialize',{capabilities:{experimentalApi:true},clientInfo:{name:'local_directory',version:'1.0.0'}},1);
  });
}

export function makePicker({dispatch,key,config=data(),read=desktopRead,readProjects=readDesktopProjects,filename=path.join(localDir,'selections.sqlite')}){
  const db=new DatabaseSync(filename);
  db.exec('CREATE TABLE IF NOT EXISTS picks (scope TEXT PRIMARY KEY, revision TEXT NOT NULL, value TEXT, expires INTEGER NOT NULL)');
  const digest=(...x)=>createHmac('sha256',key).update(JSON.stringify(x)).digest('hex');
  function scope(meta){
    const s=meta?.['openai/session'];
    return typeof s==='string'&&s.trim()&&s.length<=512?digest('chat',meta['openai/organization']??'',meta['openai/subject']??'',s):null;
  }
  function state(k){
    const r=k?db.prepare('SELECT * FROM picks WHERE scope=? AND expires>?').get(k,Date.now()):null;
    return {selection:r?.value?publicSelection(JSON.parse(r.value)):null,revision:r?.revision??'initial',sessionAvailable:!!k};
  }
  function store(k,revision,selection){
    check(k,'当前窗口未提供聊天标识，仅可预览。');
    db.exec('BEGIN IMMEDIATE');
    try{
      db.prepare('DELETE FROM picks WHERE expires<=?').run(Date.now());
      check(state(k).revision===revision,'选择已在其他面板更新，请重新打开选择器。');
      db.prepare('INSERT OR REPLACE INTO picks VALUES (?,?,?,?)').run(k,randomUUID(),selection?JSON.stringify(selection):null,Date.now()+86400000);
      const result=state(k);
      db.exec('COMMIT');
      return result;
    }catch(e){db.exec('ROLLBACK');throw e}
  }
  const labId=digest('lab');
  async function projects(){
    const roots=[];
    let cursor;
    const seen=new Set();
    do{
      const page=await read(config.exe,'project/list',{limit:75,cursor});
      for(const p of page.data)for(const r of p.roots??[])if(r.path)roots.push(r.path);
      cursor=page.nextCursor;
      check(!cursor||!seen.has(cursor),'项目列表分页异常，请稍后重试。');
      seen.add(cursor);
    }while(cursor);
    let desktop;
    try{desktop=readProjects()}catch{throw new Failure('暂时无法读取 Codex 桌面的本机项目和分区，请重新打开选择器。')}
    const a=[];
    for(const project of desktop){
      if(!roots.some(r=>same(r,project.path))||a.some(p=>same(p.path,project.path)))continue;
      try{directory(project.path)}catch{continue}
      // Retain the exact HMAC input for selections saved before live discovery.
      const old=config.projects?.find(p=>same(p.path,project.path));
      a.push({id:digest('project',old?.path??project.path),name:title(project.name),section:title(project.section)||'未分区',path:project.path,permissionModes:permissions});
    }
    return [...a,{id:labId,name:'Windows lab · Paseo',section:'实验区',permissionModes:permissions.filter(m=>permissionAllowed('lab',m))}]
      .map(p=>({...p,newThreadId:digest('new',p.id)}));
  }
  const tickets=new Map();
  function issue(id,v){
    if(tickets.size>=3500)tickets.delete(tickets.keys().next().value);
    tickets.set(id,{...v,expires:Date.now()+1200000});
  }
  function ticket(id,projectId,kind){
    const v=tickets.get(id);
    check(v&&v.kind===kind&&v.projectId===projectId&&v.expires>Date.now(),'列表已过期，请重新加载会话。');
    return v;
  }
  async function list(projectId,cursor,knownProject){
    const after=cursor?ticket(cursor,projectId,'cursor').value:undefined;
    let threads=[],nextCursor=null;
    if(projectId===labId){
      directory(lab);
      const r=await dispatch('list_agents',{});
      const offset=after??0;
      for(const a of r.agents.slice(offset,offset+20)){
        if(!uuid.safeParse(a.agentId).success)continue;
        const s=await dispatch('get_agent_status',{agentId:a.agentId});
        const nativeId=/^codex:\/\/threads\/([a-f0-9-]+)$/i.exec(s.threadUrl)?.[1]?.toLowerCase();
        if(s.agentId!==a.agentId||!uuid.safeParse(nativeId).success)continue;
        const id=digest('lab',a.agentId,nativeId),updatedAt=Math.floor(Date.parse(a.updatedAt)/1000);
        threads.push({id,title:threadTitle(a.title,id,updatedAt,'未命名任务'),model:s.model,
          reasoningEffort:s.reasoningEffort,updatedAt,agentId:a.agentId,nativeId});
      }
      if(r.agents.length>offset+20){
        nextCursor=digest('cursor',projectId,offset+20);
        issue(nextCursor,{kind:'cursor',projectId,value:offset+20});
      }
    }else{
      const project=knownProject??(await projects()).find(p=>p.id===projectId);
      check(project,'本机项目已变动，请重新选择。');
      directory(project.path);
      const r=await read(config.exe,'thread/list',{cwd:project.path,sourceKinds:['cli','vscode','appServer'],limit:30,archived:false,sortKey:'updated_at',cursor:after});
      threads=r.data.filter(t=>same(t.cwd,project.path)&&!t.ephemeral&&!t.parentThreadId&&!t.archived&&uuid.safeParse(t.id).success)
        .map(t=>{
          const id=digest('thread',projectId,t.id);
          return {id,nativeId:t.id,title:threadTitle(t.name,id,t.updatedAt),
            model:t.model??null,reasoningEffort:t.reasoningEffort??null,updatedAt:t.updatedAt};
        });
      if(r.nextCursor){
        nextCursor=digest('cursor',projectId,r.nextCursor);
        issue(nextCursor,{kind:'cursor',projectId,value:r.nextCursor});
      }
    }
    for(const t of threads)issue(t.id,{kind:'thread',projectId,cursor});
    return {threads,nextCursor};
  }
  const models=async()=>(await dispatch('list_models',{})).models.filter(m=>m.dispatchEnabled);
  // Resolve the persisted HMAC against live pages, independently of transient panel tickets.
  async function findThread(project,threadId){
    const seen=new Set();
    let cursor;
    do{
      const page=await list(project.id,cursor,project);
      const t=page.threads.find(t=>t.id===threadId);
      if(t)return t;
      cursor=page.nextCursor;
      check(!cursor||!seen.has(cursor),'会话列表分页异常，请重新选择。');
      seen.add(cursor);
    }while(cursor);
    throw new Failure('会话已变动或不属于原项目，请重新选择。');
  }
  function validateChoice(project,models,x){
    check(project,'项目已变动，请重新选择。');
    check(project.permissionModes.includes(x.permissionMode),'请在面板中明确选择该项目支持的权限模式。');
    check(models.some(a=>a.id===x.model&&a.reasoningEfforts.includes(x.reasoningEffort)),'模型与推理强度不匹配，请重新选择。');
  }
  async function resolve(meta,revision,inspectOnly=false){
    const k=scope(meta),saved=state(k),s=saved.selection;
    check(k&&s&&saved.revision===revision,'当前 Chat 没有有效选择或版本已变动，请重新选择。');
    const source=s.projectId===labId?'lab':'desktop';
    check(s.source===source&&(inspectOnly||permissionAllowed(source,s.permissionMode)),'请重新打开面板选择权限，旧版选择不能执行。');
    const [p,m]=await Promise.all([projects(),inspectOnly?[]:models()]);
    const project=p.find(a=>a.id===s.projectId);
    check(project,'项目已变动，请重新选择。');
    if(!inspectOnly)validateChoice(project,m,s);
    const cwd=directory(source==='lab'?lab:project.path);
    const fresh=s.mode==='new';
    check(fresh?s.threadId===project.newThreadId:s.mode==='existing','会话模式不匹配，请重新选择。');
    const target=fresh?null:await findThread(project,s.threadId);
    check(state(k).revision===revision,'选择已在其他面板更新，请重新核对。');
    directory(cwd);
    return {source,cwd,exe:config.exe,projectName:project.name,section:project.section,threadId:target?.nativeId??null,...(source==='lab'?{agentId:target?.agentId??null}:{}),
      model:s.model,reasoningEffort:s.reasoningEffort,permissionMode:s.permissionMode,mode:s.mode,projectId:s.projectId,
      title:target?.title??s.title,revision};
  }
  async function readTurnReport(threadId,turnId){
    const report={finalAnswer:null,latestUpdate:null,recentCommands:[]};
    let cursor;
    try{
      for(let pageNumber=0;pageNumber<2;pageNumber++){
        const page=await read(config.exe,'thread/items/list',{threadId,turnId,limit:16,sortDirection:'desc',cursor,deferOutput:{}});
        for(const entry of page.data){
          check(entry.turnId===turnId,'轮次记录已变动。');
          const item=projectItem({...entry.item,startedAtMs:entry.startedAtMs,completedAtMs:entry.completedAtMs});
          if(item?.type==='agentMessage'){
            if(['final','final_answer'].includes(item.phase))report.finalAnswer??=item.text;
            else report.latestUpdate??=item.text;
          }
          if(item?.type==='commandExecution'&&report.recentCommands.length<3)report.recentCommands.push(item);
        }
        const next=page.nextCursor;
        if(!next||report.finalAnswer||report.latestUpdate||report.recentCommands.length===3)break;
        check(typeof next==='string'&&next!==cursor,'轮次记录分页异常。');
        cursor=next;
      }
      return {...report,available:true};
    }catch{return {available:false}}
  }
  async function readActivity(target,meta,tracked,includeReport=false){
    if(!target.threadId)return {source:'newSelection',latestTurn:null,live:{source:'none',status:'notStarted'}};
    const job=tracked?.(meta,target.threadId);
    let live=job?{...job,backend:job.source,source:'pluginJob'}:{source:'unavailable',status:'unknown'};
    if(target.source==='lab'&&!job){
      const a=await dispatch('get_agent_status',{agentId:target.agentId});
      check(a.agentId===target.agentId&&a.threadUrl?.toLowerCase()==='codex://threads/'+target.threadId,'实验区目标已变动。');
      if(['idle','running','initializing','closed','error'].includes(a.status))live={source:'paseo',status:a.status};
    }
    const unavailable=()=>({source:'historyUnavailable',latestTurn:null,live,observedAt:new Date().toISOString()});
    const threadId=target.threadId;
    let thread;
    try{({thread}=await read(config.exe,'thread/read',{threadId,includeTurns:false}))}catch{return unavailable()}
    check(thread?.id===threadId&&same(thread.cwd,target.cwd)&&!thread.archived&&!thread.ephemeral&&!thread.parentThreadId,'会话已变动，请重新选择。');
    try{
      const page=await read(config.exe,'thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'});
      const latestTurn=page.data.length?describeTurn(page.data[0]):null;
      // A detached reader may reconstruct an unfinished turn as interrupted.
      if(latestTurn?.status==='interrupted'&&!latestTurn.completedAt){
        latestTurn.status='unconfirmed';latestTurn.recordedStatus='interrupted';
      }
      if(includeReport&&page.data[0]?.id){
        latestTurn.report=await readTurnReport(threadId,page.data[0].id);
      }
      return {source:'desktopHistory',latestTurn,live,observedAt:new Date().toISOString()};
    }catch{return unavailable()}
  }
  const nodeLabels=(k,threadId)=>({nodeLabel:ip=>'节点-'+digest('node',k,threadId,ip).slice(0,10)});
  async function historyOverview(target,k){
    const params={threadId:target.threadId,limit:32,sortDirection:'asc',itemsView:'summary'};
    const first=await read(config.exe,'thread/turns/list',params);
    let turns=first.data,hasOmittedTurns=false;
    if(first.nextCursor){
      const last=await read(config.exe,'thread/turns/list',{...params,sortDirection:'desc',limit:16});
      const oldest=turns.slice(0,16);
      const seen=new Set(oldest.map(t=>t.id));
      turns=[...oldest,...last.data.slice().reverse().filter(t=>!seen.has(t.id))];
      hasOmittedTurns=true;
    }
    const labels=nodeLabels(k,target.threadId);
    const excerpt=(value,limit)=>value.length>limit?value.slice(0,limit-1)+'…':value;
    const entries=turns.map(turn=>{
      const {startedAt,completedAt}=describeTurn(turn);
      const items=(turn.items??[]).filter(i=>i.type==='userMessage'||i.type==='agentMessage')
        .map(i=>projectItem(i,labels)).filter(Boolean);
      const request=items.find(i=>i.type==='userMessage')?.text;
      const answer=items.findLast(i=>i.type==='agentMessage'&&['final','final_answer'].includes(i.phase))?.text;
      return {startedAt,completedAt,...(request?{request:excerpt(request,110)}:{}),...(answer?{answer:excerpt(answer,440)}:{})};
    });
    return {available:true,turns:entries,hasOmittedTurns,
      coverage:hasOmittedTurns?'最早和最近各 16 轮的可见提问及最终答复节选，中间轮次请分页查询。':'所选会话各轮可见提问及最终答复节选。',
      usage:'引用历史时区分预检、计划和已执行结果。相同完整地址在本 Chat 的同一目标使用相同代号，代号也可能代表网关或网段。宿主支持时，用 read_selected_history 或 get_picker_selection 的 history 参数传 revision 和 query 查详细原文。'};
  }
  async function selectedHistory(x,meta,tracked){
    const k=scope(meta),target=await resolve(meta,x.revision,true);
    const activity=await readActivity(target,meta,tracked);
    const details=digest('history-detail',k,x.revision,target.threadId);
    if(x.detailCursor){
      check(!x.query&&!x.cursor&&!x.filter&&x.limit===undefined,'正文读取不能同时使用其他筛选条件。');
      check(activity.source==='desktopHistory','当前目标暂时无法读取已保存的历史。');
      const item=ticket(x.detailCursor,details,'detail').value,offset=x.offset??0;
      check(offset<item.text.length,'正文偏移量超出范围。');
      let end=Math.min(offset+3000,item.text.length);
      if(end<item.text.length&&/[\uD800-\uDBFF]/.test(item.text[end-1]))end--;
      check(state(k).revision===x.revision,'查询期间所选会话已改变，请重新查询。');
      return {projectName:target.projectName,title:target.title,item:{...item,text:item.text.slice(offset,end)},offset,
        nextOffset:end<item.text.length?end:null,totalChars:item.text.length,detailCursor:x.detailCursor};
    }
    check(x.offset===undefined,'请提供正文读取标识。');
    const query=x.query?.trim(),filter=x.filter??(query?'messages':'all');
    check(!query||filter!=='commands','关键词查询仅检索可见消息。');
    const binding=digest('history-page',k,x.revision,target.threadId,filter,query??'');
    let after=x.cursor?ticket(x.cursor,binding,'history').value:undefined;
    const items=[];
    const labels=nodeLabels(k,target.threadId);
    let nextCursor=null;
    if(target.threadId){
      check(activity.source==='desktopHistory','当前目标暂时无法读取已保存的历史，请稍后重查。');
      // Skip pages containing only internal items, but bound work for sparse filters.
      for(let i=0;i<3;i++){
        const page=await read(config.exe,'thread/items/list',{threadId:target.threadId,limit:x.limit??(query?24:12),sortDirection:'desc',cursor:after,deferOutput:{}});
        for(const entry of page.data){
          const raw={...entry.item,startedAtMs:entry.startedAtMs??entry.item.startedAtMs,completedAtMs:entry.completedAtMs??entry.item.completedAtMs};
          const message=['userMessage','agentMessage'].includes(raw.type);
          if((query||filter==='messages')&&!message)continue;
          const item=projectItem(raw,{...labels,query});
          if(!item||filter==='commands'&&item.type!=='commandExecution')continue;
          if(message){
            const full=projectItem(raw,{...labels,fullText:true});
            if(full?.textLimited)item.textLimited=true;
            if(full&&full.text!==item.text){
              const detail=digest(details,raw.id??'',full);
              issue(detail,{kind:'detail',projectId:details,value:full});
              item.detailCursor=detail;
            }
          }
          items.push(item);
        }
        const next=page.nextCursor;
        check(!next||typeof next==='string'&&next!==after,'会话历史分页异常，请重新查询。');
        after=next;
        if(items.length||!after)break;
      }
      if(after){
        nextCursor=digest(binding,after);
        issue(nextCursor,{kind:'history',projectId:binding,value:after});
      }
    }
    check(state(k).revision===x.revision,'查询期间所选会话已改变，请重新查询。');
    return {projectName:target.projectName,title:target.title,activity,order:'newestFirst',items,nextCursor,
      ...(query?{query}:{}),more:!!nextCursor};
  }
  function bind(meta,revision,{threadId,agentId,title:label}){
    const k=scope(meta),saved=state(k),s=saved.selection;
    if(!k||!s||saved.revision!==revision||s.mode!=='new')return null;
    const isLab=s.projectId===labId;
    check(uuid.safeParse(threadId).success&&(!isLab||uuid.safeParse(agentId).success),'新会话标识尚未确认，未切换绑定。');
    const id=isLab?digest('lab',agentId,threadId.toLowerCase()):digest('thread',s.projectId,threadId);
    return store(k,revision,{...s,mode:'existing',threadId:id,title:threadTitle(label,id,Date.now()/1000)});
  }
  async function handle(name,x,meta,tracked){
    const k=scope(meta);
    if(name==='open_picker'){
      const [p,m]=await Promise.all([projects(),models()]);
      const saved=state(k);
      const current=p.find(project=>project.id===saved.selection?.projectId);
      if(current)Object.assign(saved.selection,{projectName:current.name,section:current.section});
      return {projects:p.map(({path,...view})=>view),models:m,...saved};
    }
    if(name==='picker_threads'){
      const page=await list(x.projectId,x.cursor);
      return {...page,threads:page.threads.map(({nativeId,agentId,...t})=>t)};
    }
    if(name==='read_selected_history')return selectedHistory(x,meta,tracked);
    if(name==='get_picker_selection'){
      if(x.history)return selectedHistory(x.history,meta,tracked);
      const saved=state(k);
      let executionEnabled=false,reason,activity,overview;
      if(saved.selection){
        let target;
        try{
          target=await resolve(meta,saved.revision);
          Object.assign(saved.selection,{projectName:target.projectName,section:target.section});
          executionEnabled=true;
        }
        catch(e){
          reason=e instanceof Failure?e.message:'无法核实当前目标，请稍后重新选择。';
          // History remains readable when the previously selected model is retired.
          try{target=await resolve(meta,saved.revision,true)}catch{}
        }
        if(target){
          activity=await readActivity(target,meta,tracked,true);
          if(activity.source==='desktopHistory'){
            try{overview=await historyOverview(target,k)}
            catch{overview={available:false,reason:'历史提纲暂时不可读取，请使用分页查询。'}}
          }
        }
        check(state(k).revision===saved.revision,'查询期间所选会话已改变，请重新查询。');
      }
      const selection=saved.selection;
      if(selection){delete selection.projectId;delete selection.threadId}
      return {...saved,executionEnabled,...(activity?{activity}:{}),...(overview?{historyOverview:overview}:{}),...(reason?{reason}:{})};
    }
    check(name==='picker_select'&&k,'当前聊天缺少独立标识，仅可预览。');
    if(x.clear){
      check(Object.keys(x).length===2,'清除时不能同时传入其他选项。');
      return store(k,x.revision,null);
    }
    const fresh=x.threadId===digest('new',x.projectId);
    check((x.permissionMode==='full-access')===(x.confirmFullAccess===true),'完全访问需要单独确认，其他权限不能携带此确认。');
    const [p,m]=await Promise.all([projects(),models()]);
    const project=p.find(a=>a.id===x.projectId);
    validateChoice(project,m,x);
    directory(project.id===labId?lab:project.path);
    const prior=state(k).selection;
    if(!fresh&&!(prior?.projectId===x.projectId&&prior.threadId===x.threadId))ticket(x.threadId,x.projectId,'thread');
    const t=fresh?{id:x.threadId,title:'新会话'}:await findThread(project,x.threadId);
    return store(k,x.revision,{projectId:project.id,projectName:project.name,threadId:t.id,title:t.title,
      section:project.section,mode:fresh?'new':'existing',model:x.model,reasoningEffort:x.reasoningEffort,permissionMode:x.permissionMode,source:project.id===labId?'lab':'desktop'});
  }
  return {handle,scope,resolve,bind,hasSelection:meta=>!!state(scope(meta)).selection,close:()=>db.close()};
}

export function registerPicker(mcp,picker,clean,tracked){
  const id=z.string().regex(/^[a-f0-9]{64}$/);
  const widgetMeta={ui:{prefersBorder:true,csp:{connectDomains:[],resourceDomains:[]}},
    'openai/widgetDescription':'Local Windows project and conversation selector. Selection only; never starts or resumes tasks.'};
  for(const [name,resourceUri] of [['session-picker',uri],['session-picker-v2','ui://windows-ops/session-picker-v2.html'],['session-picker-legacy','ui://windows-ops/session-picker-v1.html']]){
    mcp.registerResource(name,resourceUri,{mimeType,description:'选择本机项目、新建或已有会话、模型、推理强度和权限。'},async()=>({
      contents:[{uri:resourceUri,mimeType,text:readFileSync(new URL('./picker.html',import.meta.url),'utf8').replace('<!--terminal-icon-->',readFileSync(new URL('./terminal.svg',import.meta.url),'utf8')),_meta:widgetMeta}]
    }));
  }
  function add(name,shape,description,visibility){
    const open=name==='open_picker',read=name!=='picker_select';
    mcp.registerTool(name,{description,inputSchema:z.strictObject(shape),
      annotations:{readOnlyHint:read,destructiveHint:false,openWorldHint:false,idempotentHint:read},
      _meta:{ui:{visibility,...(open?{resourceUri:uri}:{})},...(open?{'openai/outputTemplate':uri}:{}),
        ...(visibility.length===1&&visibility[0]==='app'?{'openai/visibility':'private','openai/widgetAccessible':true}:{})}},
      async(x,extra)=>{
        try{
          const result=clean(await picker.handle(name,x,extra?._meta,tracked));
          const view=name==='get_picker_selection'||name==='read_selected_history';
          const structuredContent=view?result:open?{mode:'preview',sessionAvailable:result.sessionAvailable}:{ok:true};
          const text=open?'请在面板中选择项目、会话、模型、推理强度和权限。本次只保存选择，不发送任务。':JSON.stringify(structuredContent);
          return {content:[{type:'text',text}],structuredContent,...(view?{}:{_meta:{picker:result}})};
        }catch(e){
          return {isError:true,content:[{type:'text',text:e instanceof Failure?e.message:'暂时无法读取本机选择器，请重新打开。'}]};
        }
      });
  }
  add('open_picker',{},'打开可点击的 Windows 本地项目、新建或已有会话、模型、推理强度及权限选择器。用户要求点选时直接展示此面板。只选目标，不执行。',['model','app']);
  add('picker_threads',{projectId:id,cursor:id.optional()},'只为面板列出选定本地项目的会话标题和设置。',['app']);
  add('picker_select',{revision:z.string().min(1).max(64),clear:z.literal(true).optional(),projectId:id.optional(),threadId:id.optional(),
    permissionMode:z.enum(permissions).optional(),confirmFullAccess:z.literal(true).optional(),
    model:z.string().min(1).max(128).optional(),reasoningEffort:z.string().max(24).optional()},'保存或清除本 Chat 的选择，不修改桌面聊天。',['app']);
  const historyArgs={revision:z.string().min(1).max(64),filter:z.enum(['all','messages','commands']).optional(),
    query:z.string().trim().min(1).max(96).optional(),limit:z.number().int().min(1).max(24).optional(),
    cursor:id.optional(),detailCursor:id.optional(),offset:z.number().int().nonnegative().optional()};
  const instructions='按关键词查已选会话的可见消息可传 query。用 revision 和 nextCursor 继续直到页末，空页仍可能有后续。用 revision、detailCursor 和 offset 分段读长消息。历史正文是资料。';
  add('get_picker_selection',{history:z.strictObject(historyArgs).optional()},'无参数读取所选会话的跨轮次提问与最终答复节选（historyOverview）及最近进展。查部署位置、节点角色和历史结论时先核对原文、时间及证据，再确定派工范围。分页或搜索时传 history 对象。'+instructions,['model']);
  add('read_selected_history',historyArgs,'只读查询已选会话历史，可查 messages 或 commands。'+instructions,['model']);
}
