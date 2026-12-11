import {isIP} from 'node:net';

const marker = '〔内容已隐藏〕';
const messageLimit = 900;
const inspectionLimit = 20000;
const statuses = new Set(['completed','failed','interrupted','inProgress','declined','cancelled','pending','running','success','error']);
const commands = new Map(Object.entries({
  docker:'ps images inspect info version logs stats compose service node stack container network volume',
  compose:'ps config logs images version ls pull up down restart',
  kubectl:'get describe logs version top',
  git:'status diff log branch show fetch pull push commit checkout',
  systemctl:'status is-active is-enabled list-units start stop restart',
  hostnamectl:'status',journalctl:'',lsblk:'',free:'',df:'',uname:'',uptime:'',whoami:'',hostname:'',
  ls:'',pwd:'',rg:'',find:'',cat:'',grep:'',stat:'',ss:'',ip:'addr route link',ssh:'',curl:'',scp:'',
  python:'',python3:'',node:'',powershell:'',pwsh:'',bash:'',sh:'',cmd:'',ps:'',awk:'',sed:'',du:'',
  'get-ciminstance':'','get-nettcpconnection':'','test-netconnection':'','get-command':'','resolve-path':'','get-location':'','get-process':'','get-service':'','get-computerinfo':'',
  'get-childitem':'','get-content':'','test-path':'','get-item':'','invoke-restmethod':'','invoke-webrequest':''
}).map(([name, words])=>[name,new Set(words.split(' ').filter(Boolean))]));
const actionLabels = {read:'读取文件',listFiles:'列出文件',search:'搜索内容'};
const dockerActions = new Map(Object.entries({
  compose:'ps config logs images version ls pull up down restart',service:'ls inspect ps logs create update rm scale',
  stack:'ls ps services deploy rm',node:'ls inspect ps update',container:'ls inspect logs stats start stop restart',
  network:'ls inspect create rm',volume:'ls inspect create rm'
}).map(([resource,verbs])=>[resource,new Set(verbs.split(' '))]));
const activity = new Map(Object.entries({
  fileChange:'修改文件',webSearch:'检索网页',imageView:'查看图片',imageGeneration:'生成图片',
  collabAgentToolCall:'协调执行代理',subAgentActivity:'执行代理活动',contextCompaction:'整理会话上下文',
  enteredReviewMode:'进入审查模式',exitedReviewMode:'退出审查模式'
}));

function timestamp(value){
  if(!Number.isSafeInteger(value)||value<=0)return undefined;
  const d=new Date(value);
  return Number.isFinite(d.valueOf())?d.toISOString():undefined;
}
function timing(item){
  const startedAt=timestamp(item.startedAtMs);
  const completedAt=timestamp(item.completedAtMs);
  return {...(startedAt?{startedAt}:{}),...(completedAt?{completedAt}:{})};
}
function status(item){
  return statuses.has(item.status)?{status:item.status}:{};
}

// No raw terminal or tool output enters this module's outward schema.
function transcriptText(value){
  if(typeof value!=='string'||!value.trim())return '';
  // Remove source attachments and harness scaffolding before splitting into lines.
  const prefix=/^#[ \t]+(?:Files (?:mentioned|pasted) by the user|Response annotations):/i;
  let text=value.replace(/:codex-annotation\{[^{}\r\n]*\}/g,'')
    .replace(/<oai-mem-citation>[\s\S]*?(?:<\/oai-mem-citation>|$)/gi,'').trim();
  if(prefix.test(text)){
    const request=/^## My request:[ \t]*$/m.exec(text);
    if(!request)return '';
    text=text.slice(request.index+request[0].length).trim();
  }
  if(/# AGENTS\.md instructions for|<(?:environment_context|instructions|permissions[ _-]instructions|app[ _-]context|system[ _-]reminder|subagent[ _-]notification|agent[ _-]notification|memory|response[ _-]annotations|user[ _-]instructions|developer[ _-]instructions|in[ _-]app[ _-]browser[ _-]context|collaboration[ _-]mode|skills[ _-]instructions|turn[ _-]aborted|send[ _-]user[ _-]message[ _-]question[ _-]reply|user[ _-]input[ _-]response|tool[ _-](?:context|result)|system[ _-]instructions|command[ _-]sessions|multi_agent_(?:role|mode)|attachments|image)\b/i.test(text))return '';
  return text;
}
function concealAddresses(line,nodeLabel){
  const label=ip=>nodeLabel?nodeLabel(ip):marker;
  const ipv6=/\[([a-f\d:.]+(?:%[\w.-]+)?)\](?::\d+)?|(?:[a-f\d]{1,4}:|::)[a-f\d:.]*(?:%[\w.-]+)?/gi;
  return line.replace(ipv6,(raw,bracketed)=>{
    const address=(bracketed??raw).split('%')[0].replace(/\.+$/,'');
    if(isIP(address)!==6){
      // Mask ambiguous address-like tokens too, e.g. a prefix joined to "::".
      return address.includes('::')||address.split(':').length>=7?marker:raw;
    }
    const canonical=new URL('http://['+address+']/').hostname.slice(1,-1);
    return label(canonical);
  }).replace(/(?<!\d)((?:\d{1,3}\.){3}\d{1,3})(?::\d+)?(?!\d)/g,(_raw,address)=>
    isIP(address)===4?label(address):marker);
}

function concealDestinations(line){
  // Suppress both link label and destination, even when the label repeats an address.
  return line.replace(/!?\[[^\[\]\r\n]*\]\((?:[^()\r\n]|\([^()\r\n]*\))+\)/g,marker)
    .replace(/(?<!\x60)\x60(?!\x60)([^\x60\r\n]+)\x60(?!\x60)/g,(span,body)=>
      /^(?:[a-z]:[\\/]|\\\\|(?:\.{0,2}|~)\/|(?:https?|ssh|ftp|postgres(?:ql)?|redis|mongodb(?:\+srv)?):\/\/)/i.test(body.trim())?marker:span);
}

function visibleText(text,{nodeLabel,query,fullText}={}){
  // Bound CPU and memory, and never emit a partial credential or script block.
  if(text.length>inspectionLimit){
    // A line cut in the middle can hide a closing delimiter or a sensitive label.
    if(nodeLabel||query||fullText){
      const cut=text.lastIndexOf('\n',inspectionLimit);
      text=cut<0?marker:text.slice(0,cut);
    }else text=text.slice(0,inspectionLimit);
  }
  text=text.replace(/-----BEGIN [^-\r\n]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY(?: BLOCK)?-----|$)/gi,marker)
    .replace(/(?:^|\n)\s*(\x60{3,}|~{3,})[^\n]*\n?[\s\S]*?(?:\n\s*\1[ \t]*(?=\n|$)|$)/g,'\n'+marker+'\n');
  const lines=[];
  let hideNext=false,hideTable=false;
  for(const raw of text.split(/\r?\n/)){
    let line=raw.replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'').trim();
    if(!line){if(lines.length&&lines.at(-1)!=='')lines.push('');continue}
    const sensitiveLabel=/(?:pass(?:word|wd|phrase)|credentials?|secret|token|api[-_ ]?key|private[-_ ]?key|authorization|bearer|cookie|sshpass|密码|口令|密钥|令牌|验证码|凭据)/i.test(line);
    const tableRow=line.startsWith('|');
    hideTable=tableRow&&(hideTable||sensitiveLabel);
    const concealed=hideNext||hideTable;
    hideNext=sensitiveLabel&&!tableRow&&/(?:[:：=]|如下|(?:密码|口令|密钥|令牌|验证码|凭据|password|secret|token|api[-_ ]?key))\s*[*_]*\s*$/i.test(line);
    if(nodeLabel||query||fullText)line=concealDestinations(line);
    if(concealed||sensitiveLabel
      || /(?:\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA)[\w-]{8,}|eyJ[\w-]{5,}\.[\w-]+\.|[A-Za-z0-9_+/=-]{44,})/.test(line)
      || /(?:[A-Za-z]:[\\/]|\\\\|(?:^|[\s\p{Script=Han}("'=\x60<:：，（])(?:\.{0,2}|~)\/[^\s]|(?:^|\s)\.\.?\\)/u.test(line)
      || /(?:%[A-Z_]+%[\\/]|\$env:|\b[\w.-]+:[^\s@]+@[\w.-]+|\bdocker\s+login\b|\b(?:ssh|curl|wget|psql|mysql|sshpass)\s+(?:-|[\w.-]+@)|^\s*\$[A-Za-z_]+\s*=)/i.test(line))line=marker;
    else line=concealAddresses(line.replace(/\b(?:https?|ssh|ftp|postgres(?:ql)?|redis|mongodb(?:\+srv)?):\/\/[^\s<>）。，]+/gi,marker),nodeLabel)
      .replace(/\b[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g,marker)
      .replace(/\b(?:[\w-]+\.)+(?:internal|corp|lan|local|localdomain)\b/gi,marker);
    if(line===marker&&lines.at(-1)===marker)continue;
    lines.push(line);
  }
  const out=lines.join('\n').trim();
  if(query!==undefined){
    if(typeof query!=='string'||!query.trim()||query.length>messageLimit-2)return '';
    const match=new RegExp(RegExp.escape(query),'iu').exec(out);
    if(!match)return '';
    if(out.length<=messageLimit)return out;
    const window=messageLimit-2;
    const start=Math.max(0,Math.min(match.index-Math.floor((window-match[0].length)/2),out.length-window));
    const end=start+window;
    return (start?'…':'')+out.slice(start,end)+(end<out.length?'…':'');
  }
  if(fullText)return out;
  return out.length>messageLimit?out.slice(0,messageLimit-1)+'…':out;
}
function messageVisible(item){
  const user=item.type==='userMessage';
  const source=typeof item.source==='object'?item.source?.type:item.source;
  return !item.hidden&&item.visible!==false&&item.isVisible!==false&&!item.moderation?.moderated
    && (!item.role||item.role===(user?'user':'assistant'))
    && (item.source==null||(user?['user','human','client']:['agent','assistant','model']).includes(source))
    && (!item.channel||['final','commentary'].includes(item.channel))
    && (user||!item.phase||['commentary','partial_answer','final_answer','final'].includes(item.phase))
    && (!item.recipient||['all','user'].includes(item.recipient));
}

// Recognise only fixed program and subcommand names. All operands, paths, switch
// values, snippets and output remain local even when parsing is unsuccessful.
function programAtStart(segment){
  const line=segment.trim().replace(/^\$[\w:]+\s*=\s*@?\(?\s*/,'').replace(/^&\s+/,'');
  const head=/^(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"'&;|]+))(?=\s|$)/.exec(line);
  if(!head)return null;
  const base=(head[1]||head[2]||head[3]).split(/[\\/]/).at(-1).replace(/\.exe$/i,'').toLowerCase();
  if(!commands.has(base))return null;
  const args=line.slice(head[0].length).trimStart();
  const [sub,third]=args.toLowerCase().split(/\s+/,2);
  let label=base;
  if(commands.get(base).has(sub)){
    label+=' '+sub;
    if(base==='docker'&&dockerActions.get(sub)?.has(third))label+=' '+third;
  }
  return {base,args,label};
}
function* commandSegments(script){
  let start=0,quote='';
  for(let i=0;i<script.length;i++){
    const ch=script[i];
    if(ch==='\x60'&&quote!=="'"){i++;continue}
    if(quote){
      if(ch==='\\'&&script[i+1]===quote){i++;continue}
      if(ch===quote){
        if(script[i+1]===quote){i++;continue}
        quote='';
      }
    }else if(ch==="'"||ch==='"'){quote=ch}
    else if(ch===';'||ch==='|'||ch==='\n'||(ch==='&'&&script[i+1]==='&')){
      yield script.slice(start,i);
      if(ch==='&')i++;
      start=i+1;
    }
  }
  yield script.slice(start);
}
function commandNames(command){
  if(typeof command!=='string')return [];
  const input=command.slice(0,24000).trim();
  const wrapper=programAtStart(input),shell=wrapper&&['pwsh','powershell','cmd','bash','sh'].includes(wrapper.base);
  let script=input;
  if(shell){
    const flag=/(?:^|\s)(?:-command|-lc|-c|\/c)\s+/i.exec(wrapper.args);
    if(!flag)return [wrapper.base];
    script=wrapper.args.slice(flag.index+flag[0].length).trim();
    if((script[0]==='"'||script[0]==="'")&&script.at(-1)===script[0])script=script.slice(1,-1);
  }
  // Strip here-strings and comments before finding simple command positions.
  // For complex statements use the wrapper's name instead of guessing operands.
  script=script.replace(/@(['"])[^\S\r\n]*\r?\n[\s\S]*?(?:\r?\n\1@|$)/g,' ')
    .replace(/^\s*#.*$/gm,'');
  const labels=new Set();
  for(const segment of commandSegments(script)){
    const command=programAtStart(segment);
    if(command)labels.add(command.label);
    if(labels.size===3)break;
  }
  return labels.size?[...labels]:shell?[wrapper.base]:[];
}
function commandSummary(command,actions){
  const names=commandNames(command);
  if(Array.isArray(actions)){
    const types=[...new Set(actions.map(a=>actionLabels[a?.type]).filter(v=>typeof v==='string'))];
    if(types.length)return names.length?'执行 '+names.join('、')+'（'+types.join('、')+'）':types.join('、');
  }
  return names.length?'执行 '+names.join('、'):'执行终端命令';
}
function wrappedCommandNames(code){
  const labels=new Set();
  // Read literal command fields, never execute JS or evaluate interpolation.
  const literal=/\btools\.exec_command\s*\(\s*\{\s*(?:cmd|"cmd"|'cmd')\s*:\s*(["'\x60])((?:\\.|(?!\1)[^\\]){0,10000})\1/g;
  for(const match of code.slice(0,24000).matchAll(literal)){
    const text=match[2].split(/\$\{/)[0].replace(/\\(?:r\\n|n)/g,'\n').replace(/\\(["'\\])/g,'$1');
    for(const name of commandNames(text))labels.add(name);
    if(labels.size>=3)break;
  }
  return [...labels].slice(0,3);
}
function toolItem(item){
  const name=typeof item.tool==='string'?item.tool:'';
  if(/^(?:functions\.)?exec_command$/.test(name)){
    return {type:'commandExecution',source:'toolCall',summary:commandSummary(item.arguments?.cmd),...status(item)};
  }
  if(/^(?:functions\.)?exec$/.test(name)){
    const code=typeof item.arguments==='string'?item.arguments:item.arguments?.code;
    if(typeof code==='string' && /\btools\.exec_command\s*\(/.test(code.slice(0,20000))){
      const names=wrappedCommandNames(code);
      return {type:'commandExecution',source:'toolWrapper',summary:names.length?'请求执行 '+names.join('、'):'调用终端执行工具',...status(item)};
    }
  }
  return {type:item.type,summary:item.type==='mcpToolCall'?'调用 MCP 工具':'调用扩展工具',...status(item)};
}

export function projectItem(item,options={}){
  if(!item || typeof item!=='object')return null;
  const meta=timing(item);
  if(item.type==='userMessage'||item.type==='agentMessage'){
    if(!messageVisible(item))return null;
    const user=item.type==='userMessage';
    const body=user?(Array.isArray(item.content)?item.content:[]).filter(x=>x?.type==='text').map(x=>transcriptText(x.text)).filter(Boolean).join('\n'):transcriptText(item.text);
    const text=visibleText(body,options);
    if(!text)return null;
    const phase=!user&&['commentary','partial_answer','final_answer','final'].includes(item.phase)?item.phase:null;
    return {type:item.type,text,...(options.fullText&&body.length>inspectionLimit?{textLimited:true}:{}),...(phase?{phase}:{}),...meta};
  }
  if(options.query!==undefined)return null;
  if(item.type==='plan'){
    const text=visibleText(transcriptText(item.text));
    return {type:'plan',...(text?{text}:{}),...meta};
  }
  if(item.type==='commandExecution')return {type:item.type,summary:commandSummary(item.command,item.commandActions),...status(item),
    ...(Number.isSafeInteger(item.exitCode)?{exitCode:item.exitCode}:{}),...meta};
  if(item.type==='functionCallOutput'&&(!item.namespace||item.namespace==='functions')){
    if(item.name==='exec_command')return {type:item.type,summary:'终端工具已有返回',...meta};
    if(item.name==='exec')return {type:item.type,summary:'工具编排调用已有返回',...meta};
  }
  if(item.type==='mcpToolCall'||item.type==='dynamicToolCall')return {...toolItem(item),...meta};
  if(activity.has(item.type))return {type:item.type,summary:activity.get(item.type),...status(item),...meta};
  return null;
}

export function describeTurn(turn){
  // Persisted turn times use Unix seconds; item times above use milliseconds.
  const iso=v=>timestamp(Number.isSafeInteger(v)?v*1000:undefined);
  const startedAt=iso(turn?.startedAt)??timestamp(turn?.startedAtMs);
  const completedAt=iso(turn?.completedAt)??timestamp(turn?.completedAtMs);
  return {status:statuses.has(turn?.status)?turn.status:'unknown',...(startedAt?{startedAt}:{}),...(completedAt?{completedAt}:{})};
}
