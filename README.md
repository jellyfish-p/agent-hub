# Agent Hub 2

通过浏览器或支持 MCP 的编程助手，把任务交给已配对的电脑。你可以实时查看输出、追加指令和截图、恢复会话，也可以启动目标电脑预先登记的后台命令。

支持 Codex、Claude Code、Antigravity CLI、Gemini CLI、OpenCode 和 Ollama。不同客户端的能力见[实时输出与追加指令](#查看实时输出追加指令与续聊)。

> **仅在你管理的可信设备上部署。** Codex 默认使用 Full Access，配对端可以发起高权限任务。请保护配对文件，勿将密钥、运行目录或个人文件提交到仓库。

## 构建与运行

Agent Hub 2 使用 `a2` 协议。首次部署请在构建完成后[生成配对文件](#一次性配对)。

| 运行位置 | 程序 | 职责 |
| --- | --- | --- |
| 中转主机 | [Go Server](server/) | 接受 WSS 连接，转发加密消息，保存共享密文，提供内嵌网页 |
| 执行电脑 | [Node Client](apps/client/) 和 [Runner](apps/runner/) | 探测本地工具、启动任务、通过 Unix 域套接字追加指令与停止任务 |
| 调度电脑 | [Node MCP](apps/mcp/) | 通过 stdio 提供 22 个工具，多个请求复用一条 WSS 连接 |
| 浏览器 | [React Web](apps/web/) | 使用 shadcn/ui 响应式界面，与 MCP 共用 [TypeScript 协议和文件传输代码](packages/protocol/) |

完整构建需要 Node.js 24、pnpm 11 和 Go 1.26 或更高版本。执行端使用 macOS 或 Linux。克隆后直接在仓库根目录构建。

```bash
git clone https://github.com/jellyfish-p/agent-hub.git
cd agent-hub
pnpm install --frozen-lockfile
pnpm build
pnpm hub --help
```

- **中转服务器**只需要目标系统对应的 `bin/agent-hub-server` 和单独的服务端配置。构建时已将 Web 页面嵌入可执行文件。
- **执行端和 MCP** 只需在仓库根目录运行 `pnpm install --frozen-lockfile` 和 `pnpm build:node`，无需 Go。下文中的 `pnpm hub` 等同于 `node dist/apps/client/cli.js`。请在各台电脑上分别安装依赖。
- 在本地运行 `pnpm test`。测试使用临时配对文件、临时项目和模拟 Agent。

如果构建机与中转服务器的系统不同，先按上述命令完成构建，再用 Go 交叉编译。例如，目标为 Linux x86-64 时可执行以下命令，将生成的文件部署到服务器的 `bin/agent-hub-server`。

```bash
(cd server && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o ../bin/agent-hub-server-linux-amd64 .)
```

Web 使用 React、Tailwind CSS 4 和 shadcn/ui（Radix Nova）。[组件源码](apps/web/components/ui/)随仓库一起维护，主题色在 [style.css](apps/web/style.css)。在仓库根目录执行 `pnpm exec shadcn info` 可以检查组件和路径配置。修改界面后执行 `pnpm build:server`，将更新后的网页打入 Go 二进制文件。

## 部署示例

下图以两台异地笔记本为例。TZ 运行 Claude Code 和 MCP，US 托管网页并转发消息。各端主动通过 WSS 连接 US，任务在选定的电脑上执行。

```text
浏览器 · Web 控制台 ─────────┐
TZ · Claude Code + MCP ─────┤
                            ├── US · 中转、网页、加密共享库
笔记本 A · Client + Agent ───┤
笔记本 B · Client + Agent ───┘
```

例如，在 TZ 的 Claude Code 里可以说这段话。

> 查 mac-a、mac-b 的能力。把这里的 design.png 发给 mac-a 的 Codex 调整页面。若目录支持，指定 gpt-5.5 和 high，记录任务 ID。同时启动 mac-b 的 npm-test。让 A 把修改后的截图保存为 .agent-outbox/after.png。等 A 完成，取回截图并转发给 B 审核。保持两个任务独立，最后告诉我各自的结果。

## 部署

下文命令默认在仓库根目录运行。仅部署二进制文件的 US 使用包含 `bin/` 和 `vault-v2/` 的安装目录。

### 一次性配对

在自己信任的电脑执行一次，域名换成 US 的实际域名。

```bash
pnpm hub init wss://relay.example.com/ws
```

默认生成 `vault-v2/`。每台设备仅接收对应的文件，请走可信渠道单独发送配置，切勿把整个目录打包给 US 或上传到仓库。下文命令假设每台机器的配置在自己的 `vault-v2/` 子目录里。

| 配置 | 放置位置 | 用途 |
| --- | --- | --- |
| `server.secret.json` | US | 转发、网站和共享库，不运行模型 |
| `tz.secret.json` | TZ | 给 Claude Code 提供 MCP，也可启动电脑客户端接收任务 |
| `mac-a.secret.json`、`mac-b.secret.json` | 对应笔记本，各一份 | 主动连接 US 并在选定项目执行任务，也能调用其他电脑 |
| `web.secret.json` | 使用 Web 控制台的设备 | 在浏览器中选择此文件配对，可调度电脑，不能作为执行端 |

默认只生成一份 Web 配置。要为不同浏览器分配独立身份，在初始化命令后加 `--remotes web desk`，分别使用 `web.secret.json` 和 `desk.secret.json`。用 `--computers tz mac-a mac-b studio` 可自定义执行电脑列表。

更换整组密钥前，先从共享库下载要保留的文件，再分发新配置、重启各端并指定新的 `--library` 目录。

### US 服务器

有域名时推荐使用浏览器信任的 HTTPS 证书。确认域名已指向 US。默认服务仅在 `127.0.0.1:8765` 监听。

```bash
./bin/agent-hub-server vault-v2/server.secret.json --library ./library-v2
```

可用下面的 [Caddy 配置](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)同时提供页面和 WSS。保留请求的原始 Host，页面和 `/ws` 使用同一域名。TZ 和笔记本只需能连接这个地址。

```Caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8765
}
```

只有公网 IP 时，可在配对步骤改用 `pnpm hub init wss://203.0.113.10:8765/ws --self-signed`，替换示例 IP。US 执行 `./bin/agent-hub-server vault-v2/server.secret.json --bind 0.0.0.0`，只给所选端口开放必要的访问。电脑客户端会核对配置中的自签证书和地址。浏览器仍需信任该证书，配对 JSON 无法替代证书校验。自签证书有效期为一年。

### 笔记本 A 和 B

先在电脑的终端登录实际需要的 Agent。客户端在本机探测可执行文件和模型目录，不会把登录文件传给服务器。先检查探测结果，再指定项目。每台电脑只运行自己对应的命令。

```bash
pnpm hub probe
pnpm hub client vault-v2/mac-a.secret.json /Users/alice/code/shop
```

```bash
pnpm hub client vault-v2/mac-b.secret.json /Users/bob/code/shop
```

保持客户端在前台运行，普通断网约 4 秒后尝试重连。Ctrl+C 断开客户端会停止接收新任务，独立运行的后台进程仍可继续。退出客户端前要终止某个进程，请先在 Web 控制台点击「停止」。重新启动时沿用相同的设备配置、项目和状态目录。默认状态目录为 `~/.agent-hub/v2/state/<设备名>`，可通过 `client ... --state /绝对路径` 覆盖。不同项目请分开存状态。不要把状态目录、配对文件或共享库放进允许修改的项目。

| Agent | 识别范围和执行方式 |
| --- | --- |
| Codex | 查找 CLI 和 Mac 版 ChatGPT 内置路径，用 `codex debug models --bundled` 获取[随版本附带的模型目录](https://learn.chatgpt.com/docs/developer-commands?surface=cli)。支持原生图片参数和线程续聊。默认使用 Full Access。 |
| Antigravity CLI | 自动查找 `agy` 和 `agy acp --stdio`。用 `agy models` 读取本机模型目录，使用 [ACP](https://antigravity.google/docs/cli/acp/) 执行任务。 |
| Claude Code | 探测 `claude`，显示环境中的模型配置和 [Sonnet、Opus、Haiku 等模型别名](https://code.claude.com/docs/en/model-config)。目标端支持时使用双向 stream-json，在运行中接收指令、文件和图片，记录会话 ID。 |
| Ollama | 从本机 [模型列表](https://docs.ollama.com/api/tags) 获取安装项，使用本地 chat API。续聊追加上一轮文本。是否能理解图片取决于模型。 |
| Gemini CLI | 探测 `gemini` 和 `GEMINI_MODEL`，没有配置时采用 CLI 默认模型。 |
| OpenCode | 探测 `opencode` 和 `opencode models`，读取 JSON 事件。 |

探测结果只反映本机安装情况和模型目录。请在执行电脑上确认登录状态、权限和模型额度。没有原生会话 ID 时，续聊仅携带上轮输入和结果节选。

### TZ 的 Claude Code 和其他电脑上的 Agent

切换到需要使用 MCP 的项目目录，按实际路径将 `HUB` 设为 Agent Hub 仓库根目录。下面以 TZ 为例，US 无需安装 Claude Code。

```bash
HUB="$HOME/agent-hub"
claude mcp add --scope local --transport stdio agenthub -- node "$HUB/dist/apps/client/cli.js" mcp "$HUB/vault-v2/tz.secret.json"
claude mcp get agenthub
claude
```

TZ 只通过 MCP 发起任务时，无需运行 Client，也不会出现在在线执行目标中。如果需要从网页向 TZ 派单，可在 TZ 的另一个终端进入 Agent Hub 仓库根目录，运行 `pnpm hub client vault-v2/tz.secret.json /home/dev/project`。

在笔记本 A 的 Codex CLI 注册同一个 MCP，即可让 A 使用 B 的能力。B 用自己的配置注册后也能控制 A。其他支持 stdio MCP 的客户端可以用相同的程序和参数。

```bash
HUB="$HOME/agent-hub"
codex mcp add agenthub -- node "$HUB/dist/apps/client/cli.js" mcp "$HUB/vault-v2/mac-a.secret.json"
```

### 响应式 Web 控制台

在浏览器打开 `https://relay.example.com/`，选择 `web.secret.json` 配对。页面通过 Web Crypto 使用密钥，刷新后需重新选择文件。网页代码由 US 提供，只在你信任的服务器上部署。

宽屏下，任务历史常驻左侧。窗口变窄时，点击顶部「历史」展开侧栏。两种布局共用同一页面和配对文件。

1. 在顶部选电脑，进入「子代理」选客户端、模型和思考强度，添加附件后发任务。可粘贴图片。点历史任务会恢复当时的选择，续聊可以改强度。
2. 「终端」可在已有任务运行时启动其他命令。历史记录里能看日志、复制完整 ID、停止进程和按 ID 查询。
3. 「文件」提供临时目录、电脑发件箱和共享库。支持从共享库发往目标电脑，也支持把电脑上的结果加入共享库。

## 查看实时输出、追加指令与续聊

用 **TZ 上的 Claude Code 调度笔记本的 Codex** 时，Claude 只需通过 MCP 调用下列工具。接收指令的电脑负责运行模型。在 Web 控制台选择同一台电脑，打开对应的历史记录即可接手。

1. 用 `agent_spawn` 派单，保存返回的任务 `id`。通过 `agent_get` 查看 `status`、`output` 和最终 `result`。网页用任务状态版本和日志字节位置发起等待请求。出现新输出、状态变化或等待 12 秒后返回，断线后从上次位置接着读。上滚查看之前的文字时会暂停自动滚动。
2. 运行中只有 `status.can_steer` 为真时，才向该任务发送 `agent_steer`。网页此时显示「追加指令」，可附本地图片或目标电脑的临时文件。保留 Hub 任务 ID、会话、模型和思考强度。Claude Code 可能在同一任务内开始下一轮。
3. 当 `status.state` 是 `done` 时，用 `agent_resume` 或「继续对话」开始下一轮。它返回新的任务 ID，可调整模型和思考强度。
4. 断网后用原 ID 查询。若追加时没有收到回执，先核对 `status.steer_count`、`last_steer` 和后续输出，避免重复发送。追加无法撤销已完成的操作。Codex 收到原轮次确认后才返回成功。Claude Code 和 agy 的发送与确认状态见下文。

示例为 MCP 工具调用顺序。路径指向 MCP 所在的 TZ 机器，文件会自动传到笔记本。首次查询可能仍在排队，等 `can_steer` 为真再发送。

```python
job = agent_spawn(device="mac-a", agent="codex", prompt="检查页面，先汇报布局问题",
                  model="gpt-5.5", effort="high")
page = agent_get(device="mac-a", id=job["id"])
if page["status"]["can_steer"]:
    ack = agent_steer(device="mac-a", id=job["id"],
                      expected_turn_id=page["status"]["turn_id"],
                      message="按这张新截图检查窄屏布局", local_paths=["./narrow.png"])
page = agent_wait(device="mac-a", id=job["id"], offset=page["offset"], timeout=15)
```

`offset` 是服务端返回的 UTF-8 字节位置。每页最多 96,000 字节，`more=true` 时用新的 `offset` 继续读。保存设备名、任务 ID 和位置可从断点恢复。模型日志最多 16 MiB，`result` 单独保存最后答复的前 60,000 个字符。正文只记录客户端公开的回复，跳过内部推理和原始工具事件。支持 MCP 进度通知的调用方给 `agent_wait` 传入进度令牌后，会在等待期间收到输出片段。最终返回的页面仍从原始 `offset` 开始，不要把通知和页面重复拼接。

| 目标执行端 | 实时输出 | 在运行中追加 |
| --- | --- | --- |
| Codex | [App Server](https://learn.chatgpt.com/docs/app-server) 的公开消息增量 | 支持。使用 `turn/steer` 核对当前轮次，只有该轮返回确认才算成功 |
| agy | 读取 ACP `session/update` 的公开文本块 | 支持。向同一会话发送新的 `session/prompt` |
| Claude Code | [双向 stream-json](https://code.claude.com/docs/en/cli-reference) | 支持。按目标端的 `steer_priorities` 选择尽快、立即或下一轮 |
| Ollama | [chat API](https://docs.ollama.com/api/chat) 的分块文本 | 完成后续聊 |
| Gemini CLI | [stream-json](https://geminicli.com/docs/cli/headless/) | 完成后续聊 |
| OpenCode | [JSON 事件](https://opencode.ai/v1/docs/cli/#run)，部分版本按整段返回 | 完成后续聊 |

执行端上用 `pnpm hub probe` 查看探测结果，控制端用 `capabilities(device="mac-a", refresh=True)`。每个客户端的 `streaming` 和 `supports_steer` 表示当前适配器能力。Codex 帮助中没有 `app-server --stdio` 时沿用 `codex exec`，只回传最终结果。其他 CLI 未声明流式选项时也会使用原来的执行方式。任务运行时以 `can_steer` 为准。完成、停止、轮次不匹配或不支持追加时会拒绝请求，不自动派新任务。

### 向 TZ 的 Claude Code 追加指令

先在 TZ 启动 Client，用 Web 控制台或另一台电脑向 `tz` 派一个新的 `claude` 任务。Hub 只能接管它启动的任务。只注册 MCP 供 Claude 调用其他电脑时，原先手工打开的 Claude 会话没有 Hub 任务 ID。

在 Web 控制台打开正在运行的任务，在输入框上方选优先级，可附带图片或文件。MCP 通过 `agent_steer` 的 `priority` 传入同一个选项。该选项只适用于 Claude Code，其他客户端请省略它。

| 选项 | Claude Code 如何处理 |
| --- | --- |
| `next`（默认，尽快） | 等正在运行的工具结束后尽快读取。若本轮先结束，转到下一轮。 |
| `now`（立即） | 优先读取新指令，可能中断当前工作。中断不能撤销已经发生的操作。 |
| `later`（下一轮） | 等本轮完成再处理。追加后的回答仍通过原 Hub 任务 ID 查询。 |

示例以正在执行的任务为前提。`expected_turn_id` 使用最新查询中的值。

```python
page = agent_get(device="tz", id=job_id)
status = page["status"]
if status["can_steer"] and "now" in status["steer_priorities"]:
    ack = agent_steer(device="tz", id=job_id, expected_turn_id=status["turn_id"],
                      message="先暂停重构，优先检查登录失败", priority="now")
    result = agent_wait(device="tz", id=job_id, timeout=15, offset=page["offset"])
```

- **任务与回执**。Claude 的 `turn_id` 是 Hub 给这次执行分配的标识，能跨越 CLI 内的多轮回复。`delivery=sent` 表示已写入输入流，`confirmed` 表示 CLI 已接收或入队。用 `agent_get` 查看 `last_steer_priority`、`last_steer_delivery` 和最终状态。收到回执后无需重复发送。
- **实时与最终结果**。`output` 会保留中断前已经显示的文字和后续输出。`result` 只保存最后答复。Hub 优先用 [Claude 返回的消息 UUID 列表](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode#read-each-response)核对已处理的输入，允许一轮处理多条消息。
- **可用优先级**。在 TZ 执行 `pnpm hub probe` 或调用 `capabilities(device="tz", refresh=True)` 查看支持项。只有支持双向流和消息回显的 CLI 才能追加指令。其中 2.1.286 及以上版本提供三档优先级，其他版本仅提供默认 `next`。具体处理时机见 [Anthropic 优先级说明](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusermessage)。

### 用 agy 作为子代理

在装有 Antigravity CLI 的目标电脑上先通过交互式 `agy` 登录。运行 `agy models` 和 `pnpm hub probe` 查看目录，重启 Client 后在 Web 控制台的「子代理」中选择 `agy`。TZ 的 Claude Code 沿用现有 MCP 注册。以下为工具调用示例，使用目标端实际可用的模型。

```python
job = agent_spawn(device="mac-a", agent="agy", model="gemini-4-neon",
                  effort="xhigh", prompt="检查窄屏下导航栏的布局")
page = agent_get(device="mac-a", id=job["id"])
if page["status"]["can_steer"]:
    agent_steer(device="mac-a", id=job["id"], message="也检查这张宽屏截图",
                expected_turn_id=page["status"]["turn_id"], local_paths=["./wide.png"])
```

- **模型与强度**。Hub 将 `agy models` 返回的变体拆成两个选项，也能识别目录中带强度后缀的完整 ID。先选模型，再从 ACP 返回的最新配置选 `thought_level`。可在 `status.active_model` 和 `status.active_effort` 查看会话回报的当前值。若所选组合不可用，任务在发送提示词前失败。
- **追加与续聊**。[Antigravity 的同轮追加](https://antigravity.google/docs/ide/extensions/acp/#work-with-the-agent)使用同一会话上的多个请求。Hub 用本地 `turn_id` 拦截过期操作，ACP 没有 Codex 的服务端轮次校验。回执 `delivery=sent` 仅表示已写入客户端，`confirmed` 表示相应请求正常返回。用 `agent_get` 检查 `status.last_steer_delivery`，等待时不要重复发送。完成后续聊优先使用 `session/resume`，仅支持 `session/load` 时会过滤历史回放。停止时发送 `session/cancel`。
- **权限**。默认沿用这台电脑的 agy 权限。Hub 当前不会弹出 ACP 工具授权对话框，仍需交互确认的工具请求会被取消并写入日志。若确实希望在自己隔离的执行环境里启用 Full Access，可在目标端的 `agent-defaults.json` 中加入 `"agy": {"full_access": true}`。此设置让 agy 自动批准工具请求，所有已配对控制端都可通过任务使用相应权限。远程派单参数不能修改这一设置。

## 给子代理指定模型和思考强度

在 TZ 调用 MCP 时，先用 `capabilities(device="mac-a", refresh=True)` 查看目标电脑。以 `agents.codex` 为例，`models` 是模型列表，`model_efforts[模型 ID]` 是该模型支持的强度。只有在缺少该模型条目时才参考通用的 `efforts` 候选值。空数组表示没有可选强度。`model_defaults` 是目录里的建议值。实际可用性受目标机客户端版本、账号权限和模型服务限制。

下面的 MCP 调用示例假定目标机支持这个组合。第一个任务完成后，第二个任务用它返回的 ID 续聊，只改强度。

```python
first = agent_spawn(device="mac-a", agent="codex", model="gpt-5.5", effort="high",
                    prompt="检查登录模块的并发问题")
# 等 agent_get 返回 status.state == "done" 后再继续
agent_resume(device="mac-a", id=first["id"], effort="medium",
             prompt="针对刚才的问题补一个回归测试")
```

只想配一次时，在**执行任务的电脑**上创建 `~/.agent-hub/v2/state/<设备名>/agent-defaults.json`。如果使用了 `--state`，把文件放在指定的状态目录。每台电脑仅保留需要的项。例如笔记本可保留 `codex`，TZ 可保留 `claude`。此配置只作用于由 Hub 派给这台电脑的任务，不修改正在发起调度的 Claude Code 会话。

```json
{
  "codex": {"model": "gpt-5.5", "effort": "high"},
  "claude": {"model": "sonnet", "effort": "high"}
}
```

- 单次显式参数优先。MCP 和 `agent.start` 省略参数或传 `null` 时，续聊沿用上一轮，新任务读取目标机预设。没有预设时交给客户端决定。切换到不同模型时不会自动带入原模型的强度。Ollama 需要明确的已安装模型。
- 传 `""` 表示这一项不加 Hub 覆盖，客户端原生配置和已有会话设置仍可能生效。网页按当前选择提交两项。修改本地预设后重新打开页面可读取新值。
- `list_jobs` 和 `read_job` 的 `status` 可查看派单采用的 `model`、`effort`。未知模型支持手动输入 ID，目标端拒绝已知不支持的强度。记录反映 Hub 提交的参数，不能证明服务商实际用了哪一档。

| 客户端 | 如何传入强度 |
| --- | --- |
| [Codex](https://learn.chatgpt.com/docs/config-file/config-reference) | App Server 在 `turn/start` 传 `model` 与 `effort`。通过 `codex exec` 执行时使用 `--model` 和 `-c model_reasoning_effort=…`。 |
| [Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/#work-with-the-agent) | 通过 [session/set_config_option](https://agentclientprotocol.com/protocol/v1/session-config-options) 先设置 `model`，再设置 `thought_level`。 |
| [Claude Code](https://code.claude.com/docs/en/model-config#adjust-effort-level) | 本机帮助列出 `--effort` 时可用。显式指定时同步设置该子进程的 `CLAUDE_CODE_EFFORT_LEVEL`。模型和组织策略可能限制档位。 |
| [OpenCode](https://opencode.ai/docs/models/#variants) | 使用 `--model provider/model#high`。当本机 `run --help` 提供 [`--variant`](https://opencode.ai/v1/docs/cli/#run) 时单独传入。未列出具体变体的模型仅显示候选值，需由对应提供商支持。 |
| [Ollama](https://docs.ollama.com/capabilities/thinking) | 按本机 `/api/show` 的 `thinking.values` 传 `think`。开关使用 `on` 或 `off`，命名档位使用返回的原值。 |
| Gemini CLI | 当前 Hub 只传模型，思考强度沿用客户端设置。 |

## 终端与持久化

「终端」可以并行运行多个非交互式后台进程。每次启动都会返回一个 32 位十六进制任务 ID，系统 PID 仅用于显示。模型可以通过接口直接启动目标端登记过的程序和参数。内置名称包括 `git-status`、`node-version`、`npm-test`、`npm-build` 和 `npm-dev`。只显示能找到相关可执行程序的项，项目是否定义对应测试或脚本仍需实际检查。

在目标电脑登记其他指令。下面两条分别展示构建和测试。注册会保存完整的参数数组，使用同名别名再次注册会更新命令。若客户端指定过 `--state`，登记时也在 `register` 后、配置文件名前加相同的 `--state`。

```bash
pnpm hub register vault-v2/mac-a.secret.json web-build -- npm run build
pnpm hub register vault-v2/mac-a.secret.json unit-tests -- node --test
```

任务参数、状态、最终结果和请求去重记录保存在状态目录的 `jobs.sqlite`，正文按字节追加至 `logs/<任务 ID>.log`。请把数据库和日志当作项目数据保护。登记内容保存在目标端的 `commands.json`，刷新设备列表即可读取。当前没有透传交互式 Shell、键盘输入或任意命令字符串。命令在选定项目中运行，不要把密钥写进命令参数。后台任务由独立的本机进程管理。切换网络、关闭网页、重启客户端不会主动重启任务。整台机器重启后可以查看记录，原进程不会自动恢复执行。每台同时最多 12 个活动任务。单个终端保留前 16 MiB 日志，最近 100 项在列表中可见。更早的任务可按完整 ID 查询。程序不自动清理日志、输入、结果或上传文件。

## 文件怎么走

- **直传**。按 384 KiB 分块，接收端校验 SHA-256。重发同一文件时可从已落盘的整块继续。目标路径为 `<状态目录>/temp/<文件ID>/content/<原文件名>`。派单前再核验，提示词附上该电脑的绝对路径。Codex 同时接收 `localImage`（`codex exec` 使用 `--image`），Claude 双向输入同时发送原图内容块，agy 在 ACP 声明支持图片时接收原图和 MIME 类型，Ollama 接收图片字节。每次发送最多 8 个附件，其中图片最多 4 张。
- **图片**。原图支持 PNG、JPEG 和 WebP 静态图，单张最多 20 MiB、4000 万像素。其余类型可作为普通文件传输，单个非空文件最大 64 MiB。HEIC 要作为视觉附件使用时先导出为支持的格式。
- **取回结果**。让 Agent 在项目顶层创建 `.agent-outbox`，将要分享的文件写到里面。控制端只能通过导出接口获取该目录下的指定常规文件。`fetch_image` 额外回传不大于 4 MiB 的 MCP 内联原图。原图始终可以直接下载。
- **共享库**。所有配对设备共享库密钥，可以在目标电脑离线时存取。服务器保存密文，发布者可以删除自己发布的文件。临时分块计入配额，最多 512 项及约 2 GiB 密文。中断的共享库上传需重试，异常退出留下的无 manifest 目录需要管理员核实后清理。
- **访问范围**。电脑间的任务和直传使用每对设备独享的 AES-GCM 密钥。中转知道路由、时间、消息大小和在线状态。已配对的 Web 控制台和电脑均可向目标电脑派单。Codex 使用 [Full Access](https://learn.chatgpt.com/docs/sandboxing)，能访问其本机用户有权访问的其他文件和网络。项目目录只指定起点。配对文件和运行账户都应视为高权限凭据。请只在自己的授权设备中使用。

## MCP 工具清单

| 目的 | 工具与关键参数 |
| --- | --- |
| 找到设备 | `list_devices()`、`capabilities(device, refresh)` |
| 启动子代理 | `agent_spawn(device, agent, prompt, model, effort, files, local_paths)` |
| 查子代理 | `agent_list(device)`、`agent_get(device, id, offset)` |
| 运行中追加 | `agent_steer(device, id, message, files, local_paths, expected_turn_id, priority)` |
| 等待与停止 | `agent_wait(device, id, timeout, offset)`、`agent_stop(device, id)` |
| 完成后续聊 | `agent_resume(device, id, prompt, model, effort, files, local_paths)` |
| 后台命令 | `start_terminal(device, command)`，返回任务 ID |
| 读状态和结果 | `list_jobs(device)`、`read_job(device, id, offset)`、`wait_job(device, id, seconds)`。offset 为字节位置，单次等待最长 120 秒，超时后进程继续运行。 |
| 停止 | `stop_job(device, id)`，随后查看状态确认停止 |
| 文件与图片 | `send_file(device, path)`、`list_files(device)`、`fetch_file(device, name, target)`、`fetch_image(device, name)`。fetch_file 的可选 target 用于转发到第三台设备。 |
| 共享库 | `publish_file(path)`、`list_library()`、`get_shared(id, device)`、`delete_shared(id)` |

开发者可从终端走同一接口。客户端断线后先查列表，确认前一条请求是否执行，避免重复派单。

```bash
pnpm hub query vault-v2/tz.secret.json
pnpm hub query vault-v2/tz.secret.json catalog mac-a
pnpm hub query vault-v2/tz.secret.json agent.start mac-a '{"agent":"codex","model":"gpt-5.5","effort":"high","prompt":"检查登录模块的并发问题"}'
pnpm hub query vault-v2/tz.secret.json agent.list mac-a
pnpm hub query vault-v2/tz.secret.json agent.get mac-a '{"id":"替换为任务ID","offset":0}'
pnpm hub query vault-v2/tz.secret.json agent.steer mac-a '{"id":"替换为任务ID","expected_turn_id":"替换为当前轮次ID","message":"先检查窄屏布局"}'
pnpm hub query vault-v2/tz.secret.json terminal.start mac-a '{"command":"git-status"}'
pnpm hub query vault-v2/tz.secret.json job.list mac-a
```

## 验证

```bash
pnpm check
pnpm test
pnpm exec playwright install chromium --only-shell
pnpm run test:browser
(cd server && go test -race ./... && go vet ./...)
```

`pnpm test` 包含协议和适配器测试、真实 Go 中转、两台本机 Node 客户端、独立 Runner、stdio MCP 和 Go 测试。用例覆盖任务进行中重启客户端、避免重复派单、并发读取与追加、会话恢复、UTF-8 跨页、停止、图片与文件收发。浏览器测试使用 Chromium 操作内嵌网页，检查不同窗口宽度下的响应式布局。设置 `HUB_TEST_SCREENSHOTS=/绝对路径` 可保留截图。

这些测试使用模拟 Agent，不能证明模型账号可用或公网设备已经连通。正式派单前可通过 `pnpm hub query vault-v2/tz.secret.json` 检查设备在线状态。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
