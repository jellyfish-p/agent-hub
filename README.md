# Agent Hub

Agent Hub 让你从手机、浏览器或支持 MCP 的编程助手，把任务交给已配对的电脑。你可以实时查看输出、追加指令和截图、恢复会话，也可以启动本机预先登记的后台命令。

支持 Codex、Claude Code、Antigravity CLI、Gemini CLI、OpenCode 和 Ollama。不同客户端的能力见[实时输出与追加指令](#查看实时输出追加指令与续聊)。

> **仅在你管理的可信设备上部署。** Codex 默认使用 Full Access，配对端可以发起高权限任务。请保护配对文件，勿将密钥、运行目录或个人文件提交到仓库。

## 本地试用

安装 [uv](https://docs.astral.sh/uv/getting-started/installation/) 后，运行以下命令。uv 会准备 Python 3.12+ 和依赖。测试使用临时项目、临时密钥和模拟模型，实际运行 WSS、MCP 与后台进程。

```bash
git clone https://github.com/jellyfish-p/agent-hub.git
cd agent-hub
uv run --script test_hub.py
```

## 部署示例

下图以两台异地笔记本为例。`tz` 是运行 Claude Code 的电脑，`US` 代表托管网页和转发连接的服务器。各设备主动连接中转服务器，手机和 Web 只负责遥控。

```text
手机 / 浏览器 ────── WSS ─────┐
TZ · Claude Code + MCP ──────┤
                         US · 转发、Web 页面、加密共享库
笔记本 A · 客户端 + Agent ────┤
笔记本 B · 客户端 + Agent ────┘
```

例如，在 TZ 的 Claude Code 里可以说这段话。

> 查 mac-a、mac-b 的能力。把这里的 design.png 发给 mac-a 的 Codex 调整页面。若目录支持，指定 gpt-5.5 和 high，记录任务 ID。同时启动 mac-b 的 npm-test。让 A 把修改后的截图保存为 .agent-outbox/after.png。等 A 完成，取回截图并转发给 B 审核。保持两个任务独立，最后告诉我各自的结果。

## 部署

请在各机器上使用相同版本的源码，在各自的项目目录下运行命令。示例以 macOS / Linux 为准。首次部署从一次性配对开始。升级已有 Agent Hub 时，保留各机的 vault 和状态目录，更新服务端、电脑客户端以及 MCP，重启并刷新页面即可。

### 一次性配对

在自己信任的电脑执行一次，域名换成 US 的实际域名。

```bash
uv run --script hub.py init wss://relay.example.com/ws
```

默认生成 `vault/`。每台设备仅接收对应的文件，请走可信渠道单独发送配置，切勿把整个目录打包给 US 或上传到仓库。下文命令假设每台机器的配置在自己的 `vault/` 子目录里。

| 配置 | 放置位置 | 用途 |
| --- | --- | --- |
| `server.secret.json` | US | 转发、网站和共享库，不运行模型 |
| `tz.secret.json` | TZ | 给 Claude Code 提供 MCP，也可启动电脑客户端接收任务 |
| `mac-a.secret.json`、`mac-b.secret.json` | 对应笔记本，各一份 | 主动连接 US 并在选定项目执行任务，也能调用其他电脑 |
| `phone.secret.json`、`web.secret.json` | 手机、浏览器使用的设备，各一份 | 在网页选择文件配对，不能注册成执行电脑 |

自定义设备名或数量时，在初始化命令后添加 `--computers tz mac-a mac-b studio --remotes phone tablet web`。文件名按设备名生成。若更换整组密钥，须同步分发新配置、重启各端。旧共享库用旧密钥加密，换密钥前先下载需要保留的文件，新服务使用新的 `--library` 目录。

### US 服务器

有域名时推荐使用浏览器信任的 HTTPS 证书。确认域名已指向 US。默认服务仅在 `127.0.0.1:8765` 监听。

```bash
uv run --script hub.py server vault/server.secret.json --library ./library
```

可用下面的 [Caddy 配置](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)同时提供页面和 WSS。保留请求的原始 Host，页面和 `/ws` 使用同一域名。TZ 和笔记本只需能连接这个地址。

```Caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8765
}
```

只有公网 IP 时，可在配对步骤改用 `uv run --script hub.py init wss://203.0.113.10:8765/ws --self-signed`，替换示例 IP。US 执行 `uv run --script hub.py server vault/server.secret.json --bind 0.0.0.0`，只给所选端口开放必要的访问。电脑客户端会核对配置中的自签证书和地址。手机与浏览器需要系统信任的证书，配对 JSON 无法替浏览器完成证书信任。自签证书一年到期。生产使用不要跳过 TLS 校验。

### 笔记本 A 和 B

先在电脑的终端登录实际需要的 Agent。客户端在本机探测可执行文件和模型目录，不会把登录文件传给服务器。先检查探测结果，再指定项目。每台电脑只运行自己对应的命令。

```bash
uv run --script hub.py probe
uv run --script hub.py client vault/mac-a.secret.json /Users/alice/code/shop
```

```bash
uv run --script hub.py client vault/mac-b.secret.json /Users/bob/code/shop
```

保持客户端在前台运行，普通断网约 4 秒后尝试重连。Ctrl+C 断开客户端会停止接收新任务，独立运行的后台进程仍可继续。退出客户端前要终止某个进程，请先通过控制端点「停止」。重新启动时沿用相同的设备配置、项目和状态目录。默认状态目录为 `~/.agent-hub/state/<设备名>`，可通过 `client ... --state /绝对路径` 覆盖。不同项目请分开存状态。不要把状态目录、配对文件或共享库放进允许修改的项目。

| Agent | 识别范围和执行方式 |
| --- | --- |
| Codex | 查找 CLI 和 Mac 版 ChatGPT 内置路径，用 `codex debug models --bundled` 获取[随版本附带的模型目录](https://learn.chatgpt.com/docs/developer-commands?surface=cli)。支持原生图片参数和线程续聊。默认使用 Full Access。 |
| Antigravity CLI | 自动查找 `agy` 和 `agy acp --stdio`。用 `agy models` 读取本机模型目录，使用 [ACP](https://antigravity.google/docs/cli/acp/) 执行任务。 |
| Claude Code | 探测 `claude`，显示环境中的模型配置和 [Sonnet、Opus、Haiku 等模型别名](https://code.claude.com/docs/en/model-config)。目标端支持时使用双向 stream-json，在运行中接收指令、文件和图片，记录会话 ID。 |
| Ollama | 从本机 [模型列表](https://docs.ollama.com/api/tags) 获取安装项，使用本地 chat API。续聊追加上一轮文本。是否能理解图片取决于模型。 |
| Gemini CLI | 探测 `gemini` 和 `GEMINI_MODEL`，没有配置时采用 CLI 默认模型。 |
| OpenCode | 探测 `opencode` 和 `opencode models`，读取 JSON 事件。 |

客户端目录、模型别名和实际可用额度是三件事。其余 Agent 沿用各自的登录和权限设置。没有原生会话 ID 时，续聊仅携带上轮输入和结果节选。程序不会将检测到的应用一律当作已登录。

### TZ 的 Claude Code 和其他电脑上的 Agent

在需要使用 MCP 的项目目录注册。以 TZ 为例，`HUB` 是源码解压位置。无需在 US 安装 Claude Code。

```bash
HUB="$HOME/agent-hub"
claude mcp add --scope local --transport stdio agenthub -- uv run --script "$HUB/hub.py" mcp "$HUB/vault/tz.secret.json"
claude mcp get agenthub
claude
```

在 TZ 的 Claude Code 里输入 `/rc`，即可使用受支持的 [Claude Remote Control](https://code.claude.com/docs/en/remote-control)。若希望网页也能直接向 TZ 派单，可在 TZ 另一个终端启动 `uv run --script hub.py client vault/tz.secret.json /home/dev/project`。只用 MCP 发起任务时，TZ 不需要启动执行端，也不会显示为在线执行目标。

在笔记本 A 的 Codex CLI 注册同一个 MCP，即可让 A 使用 B 的能力。B 用自己的配置注册后也能控制 A。其他支持 stdio MCP 的客户端可以用相同的程序和参数。

```bash
HUB="$HOME/agent-hub"
codex mcp add agenthub -- uv run --script "$HUB/hub.py" mcp "$HUB/vault/mac-a.secret.json"
```

### 手机和 Web

打开 `https://relay.example.com/`，选择该设备的配对 JSON。网页通过 Web Crypto 使用密钥，刷新后重新选文件。手机可直接上传原始图片，或从电脑发件箱下载结果。使用浏览器访问时也要信任提供网页代码的 US 服务器。浏览器不会在手机上执行终端或模型。

1. 在顶部选电脑，进入「子代理」选客户端、模型和思考强度，添加附件后发任务。可粘贴图片。点历史任务会恢复当时的选择，续聊可以改强度。
2. 「终端」可在已有任务运行时启动其他命令。历史记录里能看日志、复制完整 ID、停止进程和按 ID 查询。
3. 「文件」提供临时目录、电脑发件箱和共享库。支持从共享库发往目标电脑，也支持把电脑上的结果加入共享库。

## 查看实时输出、追加指令与续聊

用 **TZ 上的 Claude Code 调度笔记本的 Codex** 时，Claude 只需通过 MCP 调用下列工具。接收指令的电脑负责运行模型。手机和 Web 打开同一条历史记录即可接手。升级后请创建一个新任务测试，旧进程仍使用原执行方式。

1. 用 `agent_spawn` 派单，保存返回的任务 `id`。通过 `agent_get` 查看 `status`、`output` 和最终 `result`。网页在前台约每 360 毫秒拉取一次新增内容，上滚查看之前的文字时会暂停自动滚动。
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
                      message="按这张新截图检查窄屏布局", local_paths=["./mobile.png"])
page = agent_wait(device="mac-a", id=job["id"], offset=page["offset"], timeout=15)
```

`offset` 是服务端返回的 UTF-8 字节位置。每页最多 96,000 字节，`more=true` 时用新的 `offset` 继续读。保存设备名、任务 ID 和位置可从断点恢复。模型日志最多 16 MiB，`result` 单独保存最后答复的前 60,000 个字符。正文只记录客户端公开的回复，跳过内部推理和原始工具事件。支持 MCP 进度通知的调用方给 `agent_wait` 传入进度令牌后，会在等待期间收到输出片段。最终返回的页面仍从原始 `offset` 开始，不要把通知和页面重复拼接。

| 目标执行端 | 实时输出 | 在运行中追加 |
| --- | --- | --- |
| 新版 Codex | [App Server](https://learn.chatgpt.com/docs/app-server) 的公开消息增量 | 支持。使用 `turn/steer` 核对当前轮次，只有该轮返回确认才算成功 |
| agy | 读取 ACP `session/update` 的公开文本块 | 支持。向同一会话发送新的 `session/prompt` |
| Claude Code | [双向 stream-json](https://code.claude.com/docs/en/cli-reference) | 支持。按目标端的 `steer_priorities` 选择尽快、立即或下一轮 |
| Ollama | [chat API](https://docs.ollama.com/api/chat) 的分块文本 | 完成后续聊 |
| Gemini CLI | [stream-json](https://geminicli.com/docs/cli/headless/) | 完成后续聊 |
| OpenCode | [JSON 事件](https://opencode.ai/v1/docs/cli/#run)，部分版本按整段返回 | 完成后续聊 |

执行端上用 `uv run --script hub.py probe` 查看探测结果，控制端用 `capabilities(device="mac-a", refresh=True)`。每个客户端的 `streaming` 和 `supports_steer` 表示当前适配器能力。Codex 帮助中没有 `app-server --stdio` 时沿用 `codex exec`，只回传最终结果。其他 CLI 未声明流式选项时也会使用原来的执行方式。任务运行时以 `can_steer` 为准。完成、停止、轮次不匹配或不支持追加时会拒绝请求，不自动派新任务。

### 向 TZ 的 Claude Code 追加指令

先在 TZ 运行电脑客户端，用手机或另一台电脑向 `tz` 派一个新的 `claude` 任务。Hub 只能接管它启动的任务。只注册 MCP 供 Claude 调用其他电脑时，原先手工打开的 Claude 会话没有 Hub 任务 ID。

手机和浏览器打开该运行中任务，在输入框上方选优先级，可附带图片或文件。MCP 通过 `agent_steer` 的 `priority` 传入同一个选项。该选项只适用于 Claude Code，其他客户端请省略它。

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
- **兼容性**。在 TZ 执行 `uv run --script hub.py probe` 或调用 `capabilities(device="tz", refresh=True)` 查看支持项。支持双向流和消息回显的 CLI 可追加。Hub 保守地为 2.1.286 及以上版本开放三档，较早或无法识别版本的双向客户端仅提供默认 `next`。这是 Hub 的兼容策略。缺少双向输入或回显参数时保留原有输出、停止和完成后续聊功能。具体处理时机见 [Anthropic 优先级说明](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusermessage)。

### 用 agy 作为子代理

在装有 Antigravity CLI 的目标电脑上先通过交互式 `agy` 登录。运行 `agy models` 和 `uv run --script hub.py probe` 查看目录，重启电脑客户端后在手机或 Web 的「子代理」中选择 `agy`。TZ 的 Claude Code 沿用现有 MCP 注册。以下为工具调用示例，使用目标端实际可用的模型。

```python
job = agent_spawn(device="mac-a", agent="agy", model="gemini-4-neon",
                  effort="xhigh", prompt="检查窄屏下导航栏的布局")
page = agent_get(device="mac-a", id=job["id"])
if page["status"]["can_steer"]:
    agent_steer(device="mac-a", id=job["id"], message="也检查这张平板截图",
                expected_turn_id=page["status"]["turn_id"], local_paths=["./tablet.png"])
```

- **模型与强度**。Hub 将 `agy models` 返回的变体拆成两个选项，也能识别目录中带强度后缀的完整 ID。先选模型，再从 ACP 返回的最新配置选 `thought_level`。可在 `status.active_model` 和 `status.active_effort` 查看会话回报的当前值。若所选组合不可用，任务在发送提示词前失败。
- **追加与续聊**。[Antigravity 的同轮追加](https://antigravity.google/docs/ide/extensions/acp/#work-with-the-agent)使用同一会话上的多个请求。Hub 用本地 `turn_id` 拦截过期操作，ACP 没有 Codex 的服务端轮次校验。回执 `delivery=sent` 仅表示已写入客户端，`confirmed` 表示相应请求正常返回。用 `agent_get` 检查 `status.last_steer_delivery`，等待时不要重复发送。升级前的任务仍由原执行进程处理。完成后续聊优先使用 `session/resume`，仅支持 `session/load` 时会过滤历史回放。停止时发送 `session/cancel`。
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

只想配一次时，在**执行任务的电脑**上创建 `~/.agent-hub/state/<设备名>/agent-defaults.json`。如果使用了 `--state`，把文件放在指定的状态目录。每台电脑仅保留需要的项。例如笔记本可保留 `codex`，TZ 可保留 `claude`。此配置只作用于由 Hub 派给这台电脑的任务，不修改正在发起调度的 Claude Code 会话。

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
| [Codex](https://learn.chatgpt.com/docs/config-file/config-reference) | App Server 在 `turn/start` 传 `model` 与 `effort`。旧版 CLI 使用 `--model` 和 `-c model_reasoning_effort=…`。 |
| [Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/#work-with-the-agent) | 通过 [session/set_config_option](https://agentclientprotocol.com/protocol/v1/session-config-options) 先设置 `model`，再设置 `thought_level`。 |
| [Claude Code](https://code.claude.com/docs/en/model-config#adjust-effort-level) | 本机帮助列出 `--effort` 时可用。显式指定时同步设置该子进程的 `CLAUDE_CODE_EFFORT_LEVEL`。模型和组织策略可能限制档位。 |
| [OpenCode](https://opencode.ai/docs/models/#variants) | 使用 `--model provider/model#high`。当本机 `run --help` 提供 [`--variant`](https://opencode.ai/v1/docs/cli/#run) 时单独传入。未列出具体变体的模型仅显示候选值，需由对应提供商支持。 |
| [Ollama](https://docs.ollama.com/capabilities/thinking) | 按本机 `/api/show` 的 `thinking.values` 传 `think`。开关使用 `on` 或 `off`，命名档位使用返回的原值。 |
| Gemini CLI | 当前 Hub 只传模型，思考强度沿用客户端设置。 |

## 终端与持久化

Terminal 是可并行的非交互后台进程。每次启动都会返回一个 32 位十六进制任务 ID，系统 PID 仅用于显示。模型可以通过接口直接启动目标端登记过的程序和参数。内置名称包括 `git-status`、`python-version`、`python-tests`、`npm-test`、`npm-build` 和 `npm-dev`。只显示能找到相关可执行程序的项，项目是否定义对应测试或脚本仍需实际检查。

在目标电脑登记其他指令。下面两条分别展示构建和测试。注册会保存完整的参数数组，使用同名别名再次注册会更新命令。若客户端指定过 `--state`，登记时也在 `register` 后、配置文件名前加相同的 `--state`。

```bash
uv run --script hub.py register vault/mac-a.secret.json web-build -- npm run build
uv run --script hub.py register vault/mac-a.secret.json unit-tests -- python3 -m unittest discover
```

登记内容保存在目标端的 `commands.json`，刷新设备列表即可读取。当前没有透传交互式 Shell、键盘输入或任意命令字符串。命令在选定项目中运行，不要把密钥写进命令参数。后台任务由独立的本机进程管理。切换网络、关闭网页、重启客户端不会主动重启任务。整台机器重启后可以查看记录，原进程不会自动恢复执行。每台同时最多 12 个活动任务。单个终端保留前 16 MiB 日志，最近 100 项在列表中可见。旧任务可按完整 ID 查询。程序不自动清理日志、输入、结果或上传文件。

## 文件怎么走

- **直传**。按 384 KiB 分块，接收端校验 SHA-256。重发同一文件时可从已落盘的整块继续。目标路径为 `<状态目录>/temp/<文件ID>/content/<原文件名>`。派单前再核验，提示词附上该电脑的绝对路径。Codex 同时接收 `localImage`（旧版为 `--image`），Claude 双向输入同时发送原图内容块，agy 在 ACP 声明支持图片时接收原图和 MIME 类型，Ollama 接收图片字节。每次发送最多 8 个附件，其中图片最多 4 张。
- **图片**。原图支持 PNG、JPEG 和 WebP 静态图，单张最多 20 MiB、4000 万像素。其余类型可作为普通文件传输，单个非空文件最大 64 MiB。HEIC 要作为视觉附件使用时先导出为支持的格式。
- **取回结果**。让 Agent 在项目顶层创建 `.agent-outbox`，将要分享的文件写到里面。控制端只能通过导出接口获取该目录下的指定常规文件。`fetch_image` 额外回传不大于 4 MiB 的 MCP 内联原图。原图始终可以直接下载。
- **共享库**。所有配对设备共享库密钥，可以在目标电脑离线时存取。服务器保存密文，发布者可以删除自己发布的文件。临时分块计入配额，最多 512 项及约 2 GiB 密文。中断的共享库上传需重试，异常退出留下的无 manifest 目录需要管理员核实后清理。
- **访问范围**。电脑间的任务和直传使用每对设备独享的 AES-GCM 密钥。中转知道路由、时间、消息大小和在线状态。所有配对的遥控器与电脑都可对对应电脑发起操作。Codex 使用 [Full Access](https://learn.chatgpt.com/docs/sandboxing)，能访问其本机用户有权访问的其他文件和网络。项目目录只指定起点。配对文件和运行账户都应视为高权限凭据。请只在自己的授权设备中使用。

## MCP 工具清单

| 目的 | 工具与关键参数 |
| --- | --- |
| 找到设备 | `list_devices()`、`capabilities(device, refresh)` |
| 启动子代理 | `agent_spawn(device, agent, prompt, model, effort, files, local_paths)` |
| 查子代理 | `agent_list(device)`、`agent_get(device, id, offset)` |
| 运行中追加 | `agent_steer(device, id, message, files, local_paths, expected_turn_id, priority)` |
| 等待与停止 | `agent_wait(device, id, timeout, offset)`、`agent_stop(device, id)` |
| 完成后续聊 | `agent_resume(device, id, prompt, model, effort, files, local_paths)` |
| 旧版派单 | `delegate(device, agent, prompt, model, effort, files, local_paths, parent)`。`files` 是目标机的临时文件 ID 数组，`local_paths` 是 MCP 所在机的路径。`parent` 是同台电脑已完成的子代理任务 ID。 |
| 后台命令 | `start_terminal(device, command)`，返回任务 ID |
| 读状态和结果 | `list_jobs(device)`、`read_job(device, id, offset)`、`wait_job(device, id, seconds)`。offset 为字节位置，单次等待最长 120 秒，超时后进程继续运行。 |
| 停止 | `stop_job(device, id)`，随后查看状态确认停止 |
| 文件与图片 | `send_file(device, path)`、`list_files(device)`、`fetch_file(device, name, target)`、`fetch_image(device, name)`。fetch_file 的可选 target 用于转发到第三台设备。 |
| 共享库 | `publish_file(path)`、`list_library()`、`get_shared(id, device)`、`delete_shared(id)` |

开发者可从终端走同一接口。客户端断线后先查列表，确认前一条请求是否执行，避免重复派单。

```bash
uv run --script hub.py query vault/tz.secret.json
uv run --script hub.py query vault/tz.secret.json catalog mac-a
uv run --script hub.py query vault/tz.secret.json agent.start mac-a '{"agent":"codex","model":"gpt-5.5","effort":"high","prompt":"检查登录模块的并发问题"}'
uv run --script hub.py query vault/tz.secret.json agent.list mac-a
uv run --script hub.py query vault/tz.secret.json agent.get mac-a '{"id":"替换为任务ID","offset":0}'
uv run --script hub.py query vault/tz.secret.json agent.steer mac-a '{"id":"替换为任务ID","expected_turn_id":"替换为当前轮次ID","message":"先检查移动端布局"}'
uv run --script hub.py query vault/tz.secret.json terminal.start mac-a '{"command":"git-status"}'
uv run --script hub.py query vault/tz.secret.json job.list mac-a
```

## 验证范围

`test_hub.py` 使用临时证书、两个真实电脑客户端进程、模拟 Codex、Claude Code 和 agy、真实 MCP 和后台进程。带浏览器的验证需额外准备 Playwright Chromium。以下测试只在本机回环地址运行，不连接真实的 TZ 或 US。

```bash
uv run --script test_effort.py -v
uv run --script test_live_clients.py -v
uv run --script test_agy.py -v
uv run --script test_claude.py -v
uv run --with playwright==1.66.0 python -m playwright install chromium --only-shell
uv run --script test_hub.py --browser
```

在 macOS 上可选运行 `uv run --script test_claude_native.py /绝对路径/claude`。测试只在临时目录使用本机 Claude Code 和回环模拟 Messages 服务，不需要登录。已对 2.1.346 测试三种优先级，验证 `now` 可在首个响应返回完毕前开始处理新消息，`next` 和 `later` 在纯文本测试里均等首段答复结束后处理。手机与 MCP 测试使用模拟 CLI。

另可在已安装 Codex 和 sandbox-exec 的 macOS 上运行 `uv run --script test_codex_native.py`。测试在临时目录中运行真实 Codex CLI，仅连接本机模拟服务。已验证首段文字在响应结束前可见，图片和文字可追加到原轮次，最终答案不重复，续聊保留线程并可修改思考强度。

`test_hub.py --browser` 覆盖真实 WSS、两个本机电脑客户端、23 个 MCP 工具的注册、新旧接口、连续追加、按字节分页、过期轮次拒绝、重启客户端后接管运行中的任务、停止、续聊、图片和共享库、终端并发、桌面和手机视口。在本机真实 agy 1.5.30 上核对了模型目录，并在禁止外网的临时环境验证了 ACP 初始化、会话创建、模型与强度切换。agy 的回答、追加、停止以及手机端联调用模拟进程验证。未调用真实模型，未验证公网 TZ、US 和多台物理设备的实际链路。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
