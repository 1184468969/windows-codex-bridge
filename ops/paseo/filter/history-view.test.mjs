import test from 'node:test';
import assert from 'node:assert/strict';
import {projectItem,describeTurn} from './history-view.mjs';

test('only visible user content and assistant phases enter history',()=>{
  const result=projectItem({type:'userMessage',content:[
    {type:'text',text:'<environment_context>PRIVATE</environment_context>'},
    {type:'image',url:'data:image/jpeg;base64,PRIVATE'},
    {type:'text',text:'请检查部署记录。'}]});
  assert.deepEqual(result,{type:'userMessage',text:'请检查部署记录。'});
  assert.equal(projectItem({type:'userMessage',content:[{type:'text',text:'# AGENTS.md instructions for PRIVATE'}]}),null);
  for(const override of [{role:'developer'},{source:{type:'internal'}},{source:'tool'},{channel:'analysis'},{phase:'analysis'},{hidden:true},{recipient:'functions.exec'},{isVisible:false},{moderation:{moderated:true}}]){
    assert.equal(projectItem({type:'agentMessage',text:'PRIVATE',...override}),null);
  }
  for(const type of ['reasoning','hookPrompt','functionCallOutput','unsupported']){
    assert.equal(projectItem({type,summary:['PRIVATE'],text:'PRIVATE',output:{value:'PRIVATE'}}),null);
  }
  assert.deepEqual(projectItem({type:'agentMessage',text:'已完成检查。',phase:'final_answer',memoryCitation:{note:'PRIVATE'}}),
    {type:'agentMessage',text:'已完成检查。',phase:'final_answer'});
  const annotated=':codex-annotation{index="1" id="PRIVATE"}检查完成。\n<oai-mem-citation>PRIVATE</oai-mem-citation>';
  assert.equal(projectItem({type:'agentMessage',text:annotated}).text,'检查完成。');
});

test('notes and plans omit original paths, credentials, scripts, private keys and excess text',()=>{
  const text=['检查报告','路径：D:\\private folder\\PRIVATE\\x','Linux /srv/PRIVATE','账户的密码是 PRIVATE',
    '-----BEGIN OPENSSH PRIVATE KEY-----','PRIVATE','-----END OPENSSH PRIVATE KEY-----',
    '~~~powershell','Invoke-Command PRIVATE','~~~','地址 10.77.88.99','详细记录：https://internal.example/PRIVATE',
    '完成。','示例。'.repeat(450)].join('\n');
  for(const type of ['agentMessage','plan']){
    const output=projectItem({type,text});
    assert.doesNotMatch(output.text,/PRIVATE|internal\.example|10\.77|private folder/);
    assert.match(output.text,/检查报告/);assert.match(output.text,/完成/);
    assert.ok(output.text.length<=900);
  }
  const user=projectItem({type:'userMessage',content:[{type:'text',text:'# Files mentioned by the user:\n\n文件 PRIVATE\n\n## My request:\n\n总结。'}]});
  assert.equal(user.text,'总结。');
  const mixed=projectItem({type:'agentMessage',text:'密码如下：\nMULTILINE_PRIVATE\n已检查。\n|token|用途|\n|--|--|\n|TABLE_PRIVATE|x|\n检查完毕。'});
  assert.doesNotMatch(mixed.text,/MULTILINE_PRIVATE|TABLE_PRIVATE/);assert.match(mixed.text,/检查完毕/);
  assert.doesNotMatch(projectItem({type:'userMessage',content:[{type:'text',text:'密码如下：'},{type:'text',text:'CROSS_PART_PRIVATE'}]}).text,/CROSS_PART_PRIVATE/);
  assert.equal(projectItem({type:'userMessage',content:[{type:'text',text:'<permissions_instructions>PRIVATE</permissions_instructions>'}]}),null);
});

test('commands expose structural actions or known subcommands, never arguments, paths or output',()=>{
  const native=projectItem({type:'commandExecution',command:'docker compose ps --password PRIVATE',aggregatedOutput:'PRIVATE',cwd:'PRIVATE',
    commandActions:[],status:'completed',exitCode:0,startedAtMs:1700000000000});
  assert.deepEqual(native,{type:'commandExecution',summary:'执行 docker compose ps',status:'completed',exitCode:0,startedAt:'2023-11-14T22:13:20.000Z'});
  assert.equal(projectItem({type:'commandExecution',command:'PRIVATE',commandActions:[{type:'read',path:'PRIVATE'}]}).summary,'读取文件');
  assert.equal(projectItem({type:'commandExecution',command:'docker service ls --filter name=PRIVATE'}).summary,'执行 docker service ls');
  assert.equal(projectItem({type:'commandExecution',command:'$env:SECRET=\"PRIVATE\"; do_something'}).summary,'执行终端命令');
  const wrapped=projectItem({type:'dynamicToolCall',namespace:'functions',tool:'exec',arguments:{code:'await tools.exec_command({cmd:\"PRIVATE\"})'},status:'completed',contentItems:['PRIVATE']});
  assert.deepEqual(wrapped,{type:'commandExecution',summary:'调用终端执行工具',source:'toolWrapper',status:'completed'});
  const mcp=projectItem({type:'mcpToolCall',tool:'custom-tool',server:'PRIVATE',result:{text:'PRIVATE'},arguments:{key:'PRIVATE'},status:'completed'});
  assert.deepEqual(mcp,{type:'mcpToolCall',summary:'调用 MCP 工具',status:'completed'});
  assert.deepEqual(projectItem({type:'functionCallOutput',namespace:'functions',name:'exec_command',output:'PRIVATE'}),
    {type:'functionCallOutput',summary:'终端工具已有返回'});
});

test('visible deployment evidence uses consistent opaque nodes and keeps earlier roles distinct',()=>{
  const names=new Map();
  const nodeLabel=ip=>{
    if(!names.has(ip))names.set(ip,'节点-'+(names.size+1));
    return names.get(ip);
  };
  const project=text=>projectItem({type:'agentMessage',text,phase:'final_answer'},{nodeLabel}).text;
  assert.equal(project('部署节点 192.0.2.5:444，管理节点 192.0.2.6。'),'部署节点 节点-1，管理节点 节点-2。');
  assert.equal(project('复核 192.0.2.5。'),'复核 节点-1。');
  assert.equal(project('标记 node_192.0.2.5_sync。'),'标记 node_节点-1_sync。');
  assert.equal(project('节点 [2001:0db8::1]:443 与 2001:db8:0:0:0:0:0:1。'),'节点 节点-3 与 节点-3。');
  assert.equal(project('链路 [fe80::1%eth0]:443。'),'链路 节点-4。');
  const line='已验收 [内部地址](https://intranet.example/private) 和 '+String.fromCharCode(96)+'/srv/private'+String.fromCharCode(96)+'。';
  assert.match(project(line),/^已验收 〔内容已隐藏〕 和 〔内容已隐藏〕。$/);
  assert.equal(project('密码 [已交付](https://intranet.example/private)；已验收。'),'〔内容已隐藏〕');
  assert.equal(project('明文路径 /srv/private 已验收。'),'〔内容已隐藏〕');
  assert.equal(project('节点 192.0.2.5 密码未展示'),'〔内容已隐藏〕');
});

test('literal search finds later redacted evidence, never hidden or out-of-range hits',()=>{
  const line='部署目标 Dify[1] 已经在同步服务器上验收。';
  const body=['检查。'.repeat(450),'口令 SensitiveWord','路径 /hidden/PrivatePlace',line,'其他记录。'.repeat(300)].join('\n');
  const item={type:'agentMessage',phase:'final_answer',text:body,startedAtMs:1700000000000};
  assert.doesNotMatch(projectItem(item).text,/Dify/);
  const hit=projectItem(item,{query:'dIfY[1]'});
  assert.match(hit.text,/部署目标 Dify\[1\] 已经在同步服务器上验收/);
  assert.equal(hit.phase,'final_answer');assert.equal(hit.startedAt,'2023-11-14T22:13:20.000Z');
  assert.ok(hit.text.length<=900);
  for(const query of ['.*','SensitiveWord','PrivatePlace','dify1'])assert.equal(projectItem(item,{query}),null);
  const user={type:'userMessage',content:[{type:'text',text:body}]};
  assert.match(projectItem(user,{query:'DIFY[1]'}).text,/同步服务器/);
  assert.equal(projectItem({type:'commandExecution',command:'docker ps'},{query:'docker'}),null);
  const full=projectItem({...item,text:body+'\n'+'检查。\n'.repeat(5000)+'beyond-the-boundary'},{fullText:true});
  assert.equal(full.textLimited,true);assert.match(full.text,/同步服务器/);assert.ok(full.text.length>900);
  assert.doesNotMatch(full.text,/SensitiveWord|PrivatePlace|beyond-the-boundary/);
  assert.equal(projectItem({...item,text:'短句。\n'+'长'.repeat(21000)+'incomplete'},{query:'incomplete'}),null);
});

test('turn metadata uses recorded seconds and excludes raw errors and internal IDs',()=>{
  const cmd='"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "$value=Get-CimInstance -Class WIN32_PRIVATE\nGet-Process | Select-Object -First 2\ndocker compose ps --arg PRIVATE"';
  const item=projectItem({type:'commandExecution',command:cmd});
  assert.equal(item.summary,'执行 get-ciminstance、get-process、docker compose ps');
  const code='text(await tools.exec_command({cmd:'+JSON.stringify(cmd)+'}))';
  assert.equal(projectItem({type:'dynamicToolCall',tool:'exec',arguments:{code}}).summary,'请求执行 get-ciminstance、get-process、docker compose ps');
  assert.equal(projectItem({type:'commandExecution',command:"pwsh -Command \"Write-Output 'data; docker ps'\""}).summary,'执行 pwsh');
  assert.deepEqual(describeTurn({status:'failed',startedAt:1700000000,completedAt:1700000030,error:{message:'PRIVATE'},id:'PRIVATE'}),
    {status:'failed',startedAt:'2023-11-14T22:13:20.000Z',completedAt:'2023-11-14T22:13:50.000Z'});
  assert.deepEqual(describeTurn({status:'PRIVATE',startedAt:-2,completedAt:NaN}),{status:'unknown'});
});
