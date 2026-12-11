# Windows Codex Bridge

在普通 ChatGPT 对话中选择 Windows 上的 Codex 项目和会话，让 Chat 负责解释和派工，桌面 Codex 执行任务。插件可读取所选会话的历史依据、跟踪执行状态并将结果交给 Chat 总结。

## 运行环境

这套方案用于个人 Windows 电脑。本机 Codex、Paseo 服务和隧道客户端使用同一个 Windows 用户身份。以下是已验证的环境和脚本约定。

| 项目 | 运行条件 |
| --- | --- |
| Windows 与运行时 | 已验证 PowerShell 7.7、Node.js 24.14.1、Paseo 0.20.3、Windows x64 版 tunnel-client 0.0.22。PowerShell 脚本要求 7.4 或以上，Node.js 需要内置的 `node:sqlite`。 |
| 部署目录 | 可选择任意目录。脚本根据自身位置定位同一目录下的 `ops`、`tools`、`private`、`logs` 和 `workspaces`。 |
| 程序位置 | Node.js 可从 `PATH` 查找，也可通过 `BRIDGE_NODE_EXE` 指定。启动器支持用 `BRIDGE_PWSH_EXE` 指定 PowerShell 7，用 `BRIDGE_PYTHONW_EXE` 指定登录自启所需的无窗口 Python。自定义值填写可执行文件的完整路径。登录自启所需的变量应保存在部署用户的环境中。 |
| 网络与 ChatGPT | ChatGPT 工作区需支持配置自定义 MCP 连接和 OpenAI Tunnel。Paseo 和插件服务只监听本机回环地址。随附隧道模板通过 `127.0.0.1:7897` 代理连接控制面；使用其他代理时，须同步调整模板、启动检查及经核对的配置摘要。 |
| Codex 桌面会话 | 先用部署用户登录 Codex 桌面端并打开目标项目。插件通过 App Server 读写会话，同时从该用户的 `.codex/.codex-global-state.sqlite` 读取项目及分区，从 `.codex/sessions/` 中核验执行记录。桌面存储格式和 App Server 接口可能随版本变化，升级后请复测历史读取和桌面排队。 |

凭据使用 Windows 当前用户的 DPAPI 保护。新机器需重新配置凭据、目录访问权限和部署用户身份。完全访问模式允许 Codex 以该用户的权限执行本地操作，部署时应只把隧道关联到受信任的工作区。

## 一次任务怎么走

1. Chat 通过 OpenAI Tunnel 调用 Windows 本机的 MCP 服务。选择面板列出桌面上的本机项目、分区、已有会话，也允许新建会话。模型、推理强度和权限由用户选择。
2. 查项目背景时，旧版无参数查询入口也能读到跨轮次的提问与答复节选。完整工具目录另支持关键词、分页和长消息分段读取。历史输出经过脱敏，数据只在所选 Chat 与项目会话范围内查询。
3. 桌面项目通过 Codex App Server 新建或续接。当桌面端持有已有会话的写入权时，插件向同一会话的官方队列投递，核对实际模型、推理强度和权限后报告结果。Paseo 提供模型目录，并管理单独的实验区任务。
4. 派发工具每次最多等待 25 秒。任务仍在运行时，工具返回任务编号和下一次等待调用。Chat 可在同一轮接着等。Chat 已经结束回复时，打开的结果卡片仍可刷新，当前实现无法唤醒已结束的普通 Chat 生成新总结。

桌面项目支持只读、默认权限和完全访问。完全访问需要在选择面板单独确认。实验区提供默认权限和完全访问。任务回执中的核验结果用于判断实际执行配置。

## 快照内容

| 路径 | 用途 |
| --- | --- |
| `ops/paseo/filter/` | MCP 服务、桌面会话读写、队列、历史查询、选择卡片、结果卡片和回归测试 |
| `ops/paseo/daemon.ps1`、`filter.ps1` | 启停并核对 Paseo 和 MCP 服务 |
| `ops/paseo/tunnel/` | 录入本机隧道凭据、校验配置和连接状态 |
| `ops/paseo/manage.ps1`、`run-recovery.pyw` | 管理服务和登录自启，无窗口运行登录检查 |
| `tools/paseo/` | Paseo 的 npm 依赖及版本锁 |
| `examples/` | 本机配置及实验区示例；[Chat 项目指令](examples/chat-instructions.txt)可按个人习惯选用 |

## 在仓库中运行测试

请从仓库根目录在 PowerShell 中执行。测试使用本地临时数据和回环 HTTP，实验区目录要真实存在。

```powershell
npm.cmd ci --prefix .\tools\paseo --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw '安装测试依赖失败' }
New-Item -ItemType Directory -Force -Path .\workspaces\paseo-lab | Out-Null
Push-Location .\ops\paseo\filter
try {
    node --test
    if ($LASTEXITCODE -ne 0) { throw '回归测试失败' }
} finally {
    Pop-Location
}
```

## 在 Windows 上恢复运行

本仓库保存源码和运行脚本。首次在新机部署需要完成以下本机配置。现有机器上的会话、授权和运行数据库由原 Windows 用户保管。

1. **准备目录和程序。** 将仓库检出到选定的部署目录，打开 PowerShell 并进入该目录。运行 `npm.cmd ci --prefix .\tools\paseo` 安装锁定版本的依赖。创建 `workspaces\paseo-lab`、`logs`、`private\paseo\daemon`、`private\paseo\filter` 和 `private\paseo\tunnel`，将 `examples/lab-instructions.md` 复制为 `workspaces\paseo-lab\AGENTS.md`。将官方 tunnel-client 0.0.22 放入 `tools\tunnel-client\tunnel-client.exe`。
2. **准备 Codex。** 安装并登录本机 Codex，以部署用户打开需要使用的桌面项目。按 `examples/local-projects.example.json` 准备 `private\paseo\filter\local-projects.json`，将 `exe` 指向本机 Codex 可执行文件。项目和分区从桌面目录读取，旧项目列表用于兼容已有选择。升级 Codex 后，应复测 App Server 的项目、历史和队列接口。
3. **准备本机认证。** 按 `examples/daemon.config.example.json` 配置 `private\paseo\daemon\config.json`，设置 Codex provider 的命令与 Paseo 生成的密码哈希。Paseo 监听 `127.0.0.1:6767`，插件监听 `127.0.0.1:6768`。脚本分别从 `private\paseo\daemon\secret.dpapi` 和 `private\paseo\filter.dpapi` 读取凭据。两者分别生成，以当前 Windows 用户的 DPAPI 保护原始随机字节。Paseo 使用第一份字节的 Base64 表示作为口令，须与配置中的哈希对应。过滤层和隧道共用第二份字节，至少 32 字节。
4. **配置隧道和 ChatGPT 插件。** 在官方管理页创建或复用绑定目标工作区的 Tunnel，并准备具有 Tunnels Read + Use 权限的运行密钥。将 `examples/tunnel.example.yaml` 原样复制为 `private\paseo\tunnel\tunnel.yaml`。该模板指向本机过滤层，从环境变量读取认证头，其字节与脚本固定的配置摘要匹配。以部署用户执行 `[Security.Principal.WindowsIdentity]::GetCurrent().User.Value`，把本机脚本 `tunnel.ps1` 中的 `<DEPLOYMENT_USER_SID>` 替换为该值。保留仓库里的占位值。核对二进制及配置文件 SHA-256、回环代理地址和目录 ACL。当前实现要求隧道脚本及私有目录仅允许当前用户访问。运行 `ops\paseo\manage.ps1 start` 启动本机服务，在本机交互运行 `ops\paseo\tunnel\connect.cmd` 录入 Tunnel ID 和运行密钥并验连。将 ChatGPT 自定义 MCP 连接关联到该隧道，并刷新工具目录。
5. **启用登录自启。** 服务连接正常后运行 `ops\paseo\manage.ps1 enable`。Windows 计划任务仅在当前用户登录时运行。自启没有定时触发器；运行中组件退出时可使用 `manage.ps1 start` 恢复。使用 `manage.ps1 status` 检查本机状态。

端到端验收可选一个专用桌面会话，以只读权限查询一项本机信息，再在同一普通 Chat 查询上一轮结果。核对目标会话、实际执行配置和最终答复。仅看到在线状态或排队回执时，验收仍在进行。
