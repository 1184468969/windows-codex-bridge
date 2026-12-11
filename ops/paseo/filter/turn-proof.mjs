import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import path from 'node:path';
import {readdir,realpath,open} from 'node:fs/promises';
import {StringDecoder} from 'node:string_decoder';

export const fingerprint=text=>createHash('sha256').update(text.replace(/\r\n/g,'\n').trim()).digest('hex');
const sessions=path.join(homedir(),'.codex','sessions');
const policies={'default':['workspace-write','on-request'],'full-access':['danger-full-access','never'],'read-only':['read-only','never']};
export function evaluate(context,expected){
  const [sandbox,approval]=policies[expected.permissionMode]??[];
  const proof={model:context?.model,reasoningEffort:context?.effort,sandbox:context?.sandbox_policy?.type,approval:context?.approval_policy};
  const verified=!!sandbox&&proof.model===expected.model&&proof.reasoningEffort===expected.reasoningEffort&&proof.sandbox===sandbox&&proof.approval===approval;
  if(expected.requireQueueContext){
    const reviewer=context?.approvals_reviewer;
    const cwd=context?.cwd;
    return {...proof,reviewer,verified:verified&&(approval==='never'||reviewer==='user')&&typeof cwd==='string'&&path.isAbsolute(cwd)&&path.relative(expected.cwd,cwd)===''};
  }
  return {...proof,verified};
}
// The provider returns a UUIDv7. Only the exact active rollout in the user's local session tree is eligible.
async function locate(id,root){
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id))return;
  const stamp=parseInt(id.replaceAll('-','').slice(0,12),16);
  for(const ms of [stamp,stamp-86400000,stamp+86400000]){
    const d=new Date(ms),part=k=>String(k).padStart(2,'0');
    const dir=path.join(root,String(d.getFullYear()),part(d.getMonth()+1),part(d.getDate()));
    const names=(await readdir(dir).catch(()=>[])).filter(n=>n.startsWith('rollout-')&&n.endsWith('-'+id+'.jsonl'));
    if(names.length!==1)continue;
    const file=path.join(dir,names[0]);
    if(path.relative(file,await realpath(file))==='')return file;
  }
}
export function monitorTurn(expected,root=sessions){
  let file,offset=0,carry='',decoder=new StringDecoder('utf8'),current,hit;
  function consume(row){
    const p=row.payload;
    if(!p)return;
    if(row.type==='event_msg'&&p.type==='task_started'){
      current={turnId:p.turn_id,started:Date.parse(row.timestamp)};
      if(expected.turnId&&p.turn_id===expected.turnId)hit=current;
      return;
    }
    if(!current)return;
    if(row.type==='turn_context'&&p.turn_id===current.turnId)current.proof=evaluate(p,expected);
    // A steer can append user input to an already running turn. Match the new input time, not just turn start.
    if(!expected.turnId&&Date.parse(row.timestamp)>=expected.created&&row.type==='response_item'&&p.role==='user'&&
      p.content?.some(part=>part.type==='input_text'&&typeof part.text==='string'&&fingerprint(part.text)===expected.promptHash))hit=current;
    if(current!==hit)return;
    if(row.type==='response_item'&&p.role==='assistant'&&p.phase==='final_answer')
      hit.final=p.content?.filter(x=>x.type==='output_text').map(x=>x.text).join('\n');
    if(row.type==='event_msg'&&p.turn_id===hit.turnId){
      if(p.type==='turn_aborted'){hit.cancelled=true;hit.ended=Date.parse(row.timestamp)}
      if(p.type==='task_complete'){hit.done=true;hit.ended=Date.parse(row.timestamp);hit.result=p.last_agent_message||hit.final;}
    }
  }
  return async()=>{
    file??=await locate(expected.threadId,root);
    if(!file)return;
    const fd=await open(file,'r');
    try{
      const buf=Buffer.allocUnsafe(65536);
      for(;;){
        const {bytesRead:n}=await fd.read(buf,0,buf.length,offset);
        if(!n)break;
        offset+=n;
        const parts=(carry+decoder.write(buf.subarray(0,n))).split('\n');carry=parts.pop();
        for(const line of parts)if(line.trim())consume(JSON.parse(line));
      }
    }finally{await fd.close();}
    return hit;
  };
}
