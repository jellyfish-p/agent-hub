# Agent Hub 2

通过浏览器或支持 MCP 的编程助手，把任务交给已配对的电脑。你可以实时查看输出、追加指令和截图、恢复会话。Web 和 MCP 都可以启动目标电脑预先登记的后台命令。Web 端还可以打开交互式 Shell。

支持 Codex、Claude Code、Antigravity CLI、Gemini CLI、OpenCode 和 Ollama。不同客户端的能力见[实时输出与追加指令](#查看实时输出追加指令与续聊)。

> **仅在你管理的可信设备上部署。** Web 中的子代理权限只作用于当前任务。持有 Web Key 的人仍可在已配对的电脑上以客户端进程的用户身份运行任意 Shell 命令，项目目录只是初始工作目录。通过独立 MCP 新建的普通 Codex 开发任务沿用 Full Access。绑定任务与只读 Review 使用各自的权限。请保护 Web Key 和电脑配对文件，勿将密钥、运行目录或个人文件提交到仓库。

## 构建与运行

Agent Hub 2 使用 `a2` 协议。首次部署请在构建完成后[生成配对文件](#一次性配对)。

| 运行位置 | 程序                                                  | 职责                                                                                       |
| -------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 中转主机 | [Go Server](server/)                                  | 接受 WSS 连接，转发加密消息，保存共享密文，提供内嵌网页                                    |
| 执行电脑 | [Node Client](apps/client/) 和 [Runner](apps/runner/) | 探测本地工具、启动任务、通过 Unix 域套接字追加指令与停止任务                               |
| 调度电脑 | [Node MCP](apps/mcp/)                                 | 通过 stdio 提供 25 个工具和 3 个提示模板，多个请求复用一条 WSS 连接                        |
| 浏览器   | [React Web](apps/web/)                                | 使用 shadcn/ui 响应式界面，与 MCP 共用 [TypeScript 协议和文件传输代码](packages/protocol/) |

### 安装发布版

执行端和 MCP 使用 macOS 或 Linux，需要 Node.js 24 或更高版本。需要编译 `node-pty` 时请先安装 Python 3、Make 和 C++ 编译工具。

```bash
npm install -g --foreground-scripts @jellyfish-p/agent-hub
agent-hub --version
agent-hub --help
```

[npm 包](https://www.npmjs.com/package/@jellyfish-p/agent-hub)包含电脑客户端、Runner 和 MCP。安装后将下文的 `pnpm hub` 换成 `agent-hub`。如果 npm 要求批准安装脚本，请在安装命令中加上 `--allow-scripts=@jellyfish-p/agent-hub,node-pty,sharp`。

首次在交互式终端使用上述命令安装时，向导会询问服务端地址、名称、电脑配对文件和项目目录。输入地址后可先留空配对文件，稍后用 `agent-hub server edit 名称` 补齐。选择继续添加即可配置多个服务端。安装过程仅保存设置，不会启动客户端。

普通 `npm install -g` 默认隐藏安装脚本的交互。首次在终端运行 `agent-hub` 时，若没有配置也会打开向导。随时可运行 `agent-hub setup` 再添加服务端。已配置的电脑升级时不会重复询问，CI 和无终端安装会跳过向导。

中转主机可从 [GitHub Releases](https://github.com/jellyfish-p/agent-hub/releases) 下载 Linux、macOS 或 Windows 的 amd64 或 arm64 压缩包，按同一版本的 `SHA256SUMS` 核对文件后解压到 `bin/`。中转已经内嵌 Web，也可直接[使用容器](#使用容器运行中转)。

### 管理并同时连接多个服务端

每台中转独立[配对](#一次性配对)，使用各自为这台电脑签发的 `.secret.json`。可以输入域名、控制台首页地址或完整的 `wss://host/ws`。默认使用 WSS。本机明文测试可显式填写 `http://127.0.0.1:8765` 或 `ws://127.0.0.1:8765/ws`。

```bash
agent-hub server add home https://home.example.com --profile ~/pair/home/desk.secret.json --project ~/code/home
agent-hub server add work work.example.com --profile ~/pair/work/desk.secret.json --project ~/code/work
agent-hub server list
agent-hub client
```

`agent-hub client` 在前台同时连接所有已配对且指定了项目的服务端。要限制连接范围，使用 `agent-hub client --server home`，可重复传入 `--server`。每条连接独立重连。客户端运行期间可以在另一个终端新增、修改或移除服务端。只有受影响的连接会重新建立或断开，最后一条连接移除后重新运行 `agent-hub client` 即可启动。

```bash
agent-hub server edit home
agent-hub server edit work https://new.example.com --profile ~/pair/new/desk.secret.json
agent-hub query --server work devices
agent-hub register --server work check -- npm test
agent-hub mcp --server work
agent-hub server remove home
```

`query`、`register` 和 `mcp` 每次指定一个服务端。需要同时调度两台中转时，在 MCP 客户端分别注册两条命令。命名连接的任务、终端历史、临时文件和登记命令按地址、电脑凭据和项目分开保存。指向同一目录的服务端仍能访问同一项目和 `.agent-outbox`。所有连接共用本机用户权限，只连接可信的服务端。

`~/.agent-hub/v2/servers.json` 保存名称、地址和本机路径。请保留配对文件。修改地址时若未提供匹配的新文件，连接会暂停，旧凭据不会发送到新地址。移除连接会保留配对文件、历史和已启动的后台任务。原来的 `agent-hub client PROFILE PROJECT` 仍可使用，沿用原状态目录。

### 从源码构建

完整构建另需 pnpm 11 和 Go 1.26 或更高版本。克隆后直接在仓库根目录构建。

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

Web 使用 React、Tailwind CSS 4 和 shadcn/ui（Radix Nova）。[组件源码](apps/web/components/ui/)随仓库一起维护，主题色在 [style.css](apps/web/style.css)。在仓库根目录执行 `pnpm exec shadcn info` 可以检查组件和路径配置。正式发布时执行 `pnpm build:server`，然后用新的 Go 二进制文件重启中转，内嵌页面才会更新。

### 本地前端热更新

使用按 `ws://127.0.0.1:8765/ws` 配对的本地配置。已有这套配置可直接复用。首次开发且尚未配对时，可在构建后运行 `pnpm hub init ws://127.0.0.1:8765/ws --out vault-local`，并将下面的配置路径换成自己的路径。

在仓库根目录分别开两个终端运行以下命令。若原来的中转占用 8765，先停掉它。使用自定义 `--library` 的中转启动时仍需带上原目录。

```bash
# 终端 1
./bin/agent-hub-server vault-local/server.secret.json --bind 127.0.0.1 --port 8766

# 终端 2
pnpm dev:web
```

按原方式启动电脑客户端，浏览器打开 [本地控制台](http://127.0.0.1:8765/)。已打开旧页面时先刷新一次。Vite 在 8765 提供页面，将 `/api/session` 和 `/ws` 转发给 Go。配对地址和浏览器地址保持不变，Key 和电脑凭据可以继续使用。

保存 React 组件或 CSS 后，Vite 会自动更新页面。部分入口或配置变更可能触发整页重载。此模式仅供本机开发，Go 和 Node 客户端的修改仍需分别构建、重启。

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

> 查 mac-a、mac-b 的能力。把这里的 design.png 发给 mac-a 的 Codex 调整页面。选当前目录里第一个支持 high 的模型，记录任务 ID。同时启动 mac-b 的 npm-test。让 A 把修改后的截图保存为 .agent-outbox/after.png。等 A 完成，取回截图并转发给 B 审核。保持两个任务独立，最后告诉我各自的结果。

## 部署

下文命令默认在仓库根目录运行。仅部署二进制文件的 US 使用包含 `bin/` 和 `vault-v2/` 的安装目录。

### 一次性配对

在自己信任的电脑执行一次，域名换成 US 的实际域名。

```bash
pnpm hub init wss://relay.example.com/ws
```

默认生成 `vault-v2/`。每台设备仅接收对应的文件，请走可信渠道单独发送配置，切勿把整个目录打包给 US 或上传到仓库。下文命令假设每台机器的配置在自己的 `vault-v2/` 子目录里。

| 配置                                     | 放置位置           | 用途                                                               |
| ---------------------------------------- | ------------------ | ------------------------------------------------------------------ |
| `server.secret.json`                     | US                 | 转发、网站和共享库，不运行模型                                     |
| `tz.secret.json`                         | TZ                 | 给 Claude Code 提供 MCP，也可启动电脑客户端接收任务                |
| `mac-a.secret.json`、`mac-b.secret.json` | 对应笔记本，各一份 | 主动连接 US 并在选定项目执行任务，也能调用其他电脑                 |
| `web.key`                                | Web 账号持有人     | 在控制台输入文件中的整行 Key，使用所有已配对电脑的模型、终端和文件 |

默认生成一个名为 `web` 的账号。一把 Key 在整个控制台通用，无需按电脑或功能分别登录。每台电脑仍使用自己的配置，模型登录状态和额度由执行电脑上的客户端提供。初始化时可用 `--computers tz mac-a mac-b studio` 指定电脑，用 `--accounts web desk` 为不同操作者分别签发 Key。每个账号都有整组设备的控制权限，包括共用的子代理任务历史和共享库。终端窗口按 Web 账号和设备分别列出。只给可信操作者发放 Key。

### 管理 Web 账号

在保存完整 `vault-v2/` 的可信配对机上按需运行以下命令。自定义目录用 `--vault /绝对路径` 指定。命令只打印文件路径，Key 保存在对应的 `.key` 文件中。

| 操作               | 命令                           | 生效步骤                                                |
| ------------------ | ------------------------------ | ------------------------------------------------------- |
| 更换现有账号的 Key | `pnpm hub account rotate web`  | 分发新的 `web.key`，更新中转配置并重启中转              |
| 新增账号           | `pnpm hub account add desk`    | 分发 `desk.key`，更新中转和各台电脑的配置并重启相应进程 |
| 撤销账号           | `pnpm hub account revoke desk` | 更新中转配置并重启中转，原会话重连时会被拒绝            |

轮换和撤销无需更换电脑配置。它们影响之后的登录，无法收回已下载的文件，也不会停止已经派发的任务。若怀疑设备密钥或共享库密钥已泄露，应重新生成整组配置。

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

### 使用容器运行中转

[GHCR 镜像](https://github.com/jellyfish-p/agent-hub/pkgs/container/agent-hub)支持 Linux amd64 和 arm64。镜像只包含中转和 Web。先完成配对，只将 `server.secret.json` 放在中转主机。以下示例使用 Linux 主机网络，由同一主机上的 Caddy 终止 TLS。中转继续监听 `127.0.0.1:8765`。

```bash
mkdir -p -m 700 library-v2
docker run -d --name agent-hub --restart unless-stopped --read-only \
  --user "$(id -u):$(id -g)" --network host \
  -v "$PWD/vault-v2/server.secret.json:/config/server.secret.json:ro" \
  -v "$PWD/library-v2:/data" ghcr.io/jellyfish-p/agent-hub:latest
```

使用自签证书时，将 `--network host` 换成 `-p 443:8765`，在镜像名称后追加 `--bind 0.0.0.0`，外部端口按配对地址调整。容器固定使用 8765 端口。请保留 `/data` 的挂载以持久化共享库、设备名称和会话。替换配置文件后需重新创建容器。

### 笔记本 A 和 B

先在电脑的终端登录实际需要的 Agent。客户端在本机探测可执行文件和模型目录，不会把登录文件传给服务器。先检查探测结果，再指定项目。每台电脑只运行自己对应的命令。

```bash
pnpm hub probe
pnpm hub client vault-v2/mac-a.secret.json /Users/alice/code/shop
```

```bash
pnpm hub client vault-v2/mac-b.secret.json /Users/bob/code/shop
```

保持客户端在前台运行，普通断网约 4 秒后尝试重连。Ctrl+C 断开客户端会停止接收新任务，独立运行的后台进程仍可继续。退出客户端前要终止某个进程，请先在 Web 控制台点击子代理的「停止」或终端的「关闭窗口」。重新启动时沿用相同的设备配置、项目和状态目录。默认状态目录为 `~/.agent-hub/v2/state/<设备名>`，可通过 `client ... --state /绝对路径` 覆盖。不同项目请分开存状态。不要把状态目录、配对文件或共享库放进允许修改的项目。

| Agent           | 识别范围和执行方式                                                                                                                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex           | 查找 CLI 和 Mac 版 ChatGPT 内置路径。通过本机 [App Server 的 model/list](https://learn.chatgpt.com/docs/app-server#models) 读取当前项目和账号可见的模型、显示名称、顺序和思考档位。支持原生图片参数和线程续聊。 |
| Antigravity CLI | 自动查找 `agy` 和 `agy acp --stdio`。用 `agy models` 读取本机模型目录，使用 [ACP](https://antigravity.google/docs/cli/acp/) 执行任务。                                                                          |
| Claude Code     | 探测 `claude`，显示环境中的模型配置和 [Sonnet、Opus、Haiku 等模型别名](https://code.claude.com/docs/en/model-config)。目标端支持时使用双向 stream-json，在运行中接收指令、文件和图片，记录会话 ID。             |
| Ollama          | 从本机 [模型列表](https://docs.ollama.com/api/tags) 获取安装项，使用本地 chat API。续聊追加上一轮文本。是否能理解图片取决于模型。                                                                               |
| Gemini CLI      | 探测 `gemini`，将 `GEMINI_MODEL` 中的模型列为候选。也可直接输入模型 ID。                                                                                                                                        |
| OpenCode        | 探测 `opencode` 和 `opencode models`，读取 JSON 事件。                                                                                                                                                          |

请在执行电脑上确认登录状态、权限和模型额度。Ollama 续聊会传入最近的多轮消息。其他客户端没有返回原生会话 ID 时，续聊携带上轮输入和结果节选。

### 在 Web 中选择子代理权限

点击附件按钮右侧的盾牌。菜单随目标设备和 Harness 变化，具体可用性还受版本、账号和本机策略影响。换模型保留已选权限，任务运行中锁定权限，续聊前可调整。新任务会重新选择起始模式。如果设备只提供自动审批或更高权限，需要手动选择才能发送。

| Harness                                                                           | Web 中可用的权限                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex                                                                             | 支持时从「请求审批」开始，可在工作区内编辑，额外权限由你确认。[「替我审批」](https://learn.chatgpt.com/docs/sandboxing#approve-for-me)保留工作区沙箱，由 Codex 审查额外请求。「只读」不申请额外权限。「完全访问」关闭沙箱和审批。 |
| [Claude Code](https://code.claude.com/docs/en/permission-modes)                   | 按 CLI 支持情况提供请求审批、替我审批、自动接受编辑、计划模式、拒绝额外权限和跳过审批。手动审批需要双向流和工具授权通道。                                                                                                         |
| Antigravity CLI                                                                   | 默认请求审批。可选沙箱模式或拒绝额外权限。完全访问还需要在执行电脑上单独启用。                                                                                                                                                    |
| [Gemini CLI](https://geminicli.com/docs/cli/plan-mode/#non-interactive-execution) | 标准模式、自动接受编辑或跳过审批。当前非交互式连接器不向 Web 转发确认请求。                                                                                                                                                       |
| [OpenCode](https://opencode.ai/docs/cli/commands/)                                | 沿用本机规则。支持 `--auto` 时也可自动批准本机规则未禁止的操作。当前连接器不向 Web 转发确认请求。                                                                                                                                 |
| Ollama                                                                            | 仅对话，连接器不调用本机工具。                                                                                                                                                                                                    |

当客户端发来[审批请求](https://learn.chatgpt.com/docs/app-server#approvals)时，任务历史会标记「等待审批」。发起任务的 Web 账号可打开任务查看操作详情，选择「允许本次」或「拒绝」。Codex 单独请求的权限最多授权到当前轮次。每条请求从到达执行端开始计时，10 分钟无回应自动拒绝。撤回请求或停止任务后，原审批按钮失效。

审批面板的详情仅在执行进程中暂存，任务记录只保存权限模式和待处理请求的 ID。子代理自行输出的文字仍会保存到共享任务历史。Web 的选择不会修改 CLI 全局配置、MCP 派单规则或终端权限。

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

### 让 TZ 的 Claude 直接操作另一台电脑

以下流程面向纯自用、设备与操作均互信的环境。使用同一版本的 Go 中转和两台在线 Node Client。TZ 需要支持严格工具限制和独立 MCP 配置的 Claude Code，目标机要做原生 Review 时需要支持 App Server 和只读沙箱的 Codex。绑定的 MCP 由 Hub 单独启动，无需手动注册。

1. 在**目标机**的 `~/.agent-hub/v2/control.json` 写入下方配置。把示例根目录改成本机已存在的目录。这个文件对同一用户的所有已配对连接生效。未配置时直控关闭。
2. 在 Web 打开 TZ 上的新 Claude 对话，选在线目标和工作区，选择只读或「我来审批」。先请它读取文件、检查 Git 状态，再提出一次精确修改。在联动面板核对内容后确认，换另一个自用 Web 账号也能处理。
3. 若需要执行通用命令，在高级设置选择跨目录访问并确认。当前版本未提供 Hub 工作区命令隔离，工作区模式只能使用受限文件、搜索、Git 和支持的原生 Agent。跨目录模式可以读取系统用户可访问的其他目录，直接写入和运行命令仍需审批。
4. 在原对话继续操作。每个绑定有效七天，换目标或模式须重新授权。解除绑定会取消待审操作，已启动的进程需另行停止。若回执丢失，先按操作 ID 或任务 ID 核实结果。

```json
{
  "remote_control": true,
  "workspace_roots": ["~/code"],
  "allow_yolo": false
}
```

**离线解绑** 时，请在发起解绑的浏览器中保留站点数据。该浏览器会记录待撤销请求，目标机和控制台同时在线后自动重试，停留在总览页也可以。若浏览器拒绝本地存储，请保留当前页面。收到目标机确认前，其他设备上的现有授权仍可能有效。

**原生 Codex 开发** 在「我来审批」和「替我审批」下默认关闭。创建绑定时显式开启后，Codex 可在自身沙箱内自行写入和执行命令，只有额外权限请求才进入审批队列。

**YOLO** 需要在目标机显式开启 `allow_yolo` 并在 Web 确认。一次有效对话内不再逐项询问，命令、网络和文件均继承目标机系统用户的权限。调度机仍限制为该绑定的 MCP 工具。只读 Review 始终只读。

**替我审批** 需在 Go 主机单独设置[审批模型和密钥环境变量](docs/design/server-approval.md#独立配置)，再运行 `./bin/agent-hub-server vault-v2/server.secret.json --review-config /etc/agent-hub/review.json`。确认后，任务目标及本次动作所需参数会单独发给 Go 和模型提供方。检测到敏感内容、材料过长或申请整轮权限时交本人审批。模型失败不会自动放行。未启用代审时无需配置模型。

详见[跨设备控制与验收](docs/design/cross-device-control.md)和[实际权限与披露范围](docs/design/server-approval.md)。绑定和操作回执保存在对应状态目录的 `control.sqlite`。Worker 重启后未完成的审批不重放。已运行的命令仍由独立 Runner 管理。需要重新连接 MCP 或处理后续原生审批时，请在有效绑定下重新派发新轮次。

### 响应式 Web 控制台

在浏览器打开 `https://relay.example.com/`，粘贴 `web.key` 里的整行 Key，点击「登录控制台」。服务地址须与初始化时的主机和端口一致。本机调试可配对 `ws://127.0.0.1:8765/ws` 并打开 `http://127.0.0.1:8765/`。刷新页面可以恢复有效会话。

- **未勾选「保持登录」**（默认）时，浏览器使用会话 Cookie。它的生命周期由浏览器决定。如果浏览器开启了会话恢复，重启后仍可能保留登录。在共用电脑上请主动退出。
- **勾选「保持登录」** 时，浏览器保存有效期为 30 天的持久 Cookie。每次恢复登录都会续期。长时间打开控制台时，距上次续期满 24 小时后的首次请求会刷新 Cookie。
- 服务端对两种会话都按最后一次有效请求计算，连续 30 天没有请求即撤销。设备列表和任务轮询会续期，WebSocket 心跳不会。会话记录保存在中转 `--library` 目录的 `sessions/` 下，重启服务后仍有效。
- 点击「退出登录」会撤销当前浏览器会话，其他使用同一会话的标签页也会断开。其他浏览器的会话独立。轮换或撤销账号 Key 并更新、重启中转，会让该账号所有旧会话失效。

每个账号使用 32 字节随机秘密。页面在本地通过 HKDF 派生登录凭据和解密密钥。中转根据登录凭据的摘要验证身份，再返回对应账号的加密配置。浏览器用 AES-GCM 解开设备通信密钥与共享库密钥。浏览器通过 HttpOnly、SameSite=Strict Cookie 携带随机会话令牌，HTTPS 环境额外设置 Secure。中转只保存令牌摘要和会话元数据。浏览器在 IndexedDB 保存不可导出的解密密钥，退出时删除。清除站点数据后需重新登录。原始 Web Key 不写入 URL、Cookie 或站点存储。网页由中转提供，能控制页面内容的人也能读取输入。请确保域名、HTTPS 证书和中转主机均可信。

### 总览、上下文与额度

从首页登录后进入总览。可以查看设备、项目、进行中的任务和自己的待审批请求，也可以从近期任务直接进入对应电脑。设备离线时无法读取它的用量。

浏览器地址栏可以直接复制当前页面的链接。设备使用固定 ID，改名不会影响链接。

| 页面               | 地址                                 |
| ------------------ | ------------------------------------ |
| 总览               | `/`                                  |
| 设备工作区与新任务 | `/devices/:device`                   |
| 任务详情           | `/devices/:device/tasks/:jobId`      |
| 终端               | `/devices/:device/terminal`          |
| 终端窗口           | `/devices/:device/terminal/:shellId` |
| 文件               | `/devices/:device/files`             |

刷新、前进和后退会按地址恢复页面。直接打开链接时，登录后会回到目标页面。访问任务或终端窗口只读取已有记录，终端窗口仅对创建它的 Web 账号可见。设备离线时，页面会等待它重新连接。同一标签页内切换页面会保留草稿和未发送的附件，刷新或退出登录会清空它们。

- **上下文**表示当前会话最近一次上报的占用量，压缩后可能下降。只有同时拿到占用量和上限时才能算出百分比。**任务用量**累计本次任务的输入和输出。缓存命中、推理等明细可能已计入总数，不要重复相加。
- **近 7 天**按浏览器所在时区的任务开始日期汇总，仅计入在线电脑上有实际用量记录的 Agent 任务。旧任务和未上报的任务没有可回填的用量。任务仍在运行时，统计会随新的上报更新。终端命令和独立 Shell 不计入 Token 用量。
- **额度**来自执行电脑的客户端。Codex 与 agy 支持时可主动查询，Claude Code 使用任务期间收到的限额事件。其他客户端未提供额度时无法显示。多台电脑可能共用同一账号，额度按设备和客户端分别展示，不能相加。设备会复用 3 分钟内的查询结果，手动刷新间隔至少 10 秒。刷新失败时，旧记录仅供参考。

| 客户端                   | 可用的计量数据                                                                                                                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex                    | 使用 app-server 时读取最近一次调用的 Token 数和上下文窗口，按线程累计值的增量统计任务。续聊时若没有历史基线，首条事件只计最近一次调用，可能少计更早的调用。exec 模式只取本轮用量。 |
| agy                      | 通过 ACP 读取当前上下文和每轮用量，通过本机 `agy usage` 查询额度。仅在登录方式与客户端支持时可用。                                                                                 |
| Claude Code              | 流式上下文取最近一次主请求的输入及缓存，窗口上限来自对应模型的回包。按每轮结果累计用量。额度显示最近上报的记录。                                                                   |
| Gemini、OpenCode、Ollama | 读取各自上报的任务用量。OpenCode 和 Ollama 还可显示最近一步的 Token 数，拿不到窗口上限时不计算占用比例。                                                                           |

进入设备工作区后，宽屏下历史记录常驻左侧，切换到终端时显示窗口列表。窗口变窄时，点击顶部「历史」展开侧栏。两种布局共用同一登录会话。

设备菜单显示名称和客户端报告的系统，例如 `书房电脑 · macOS 26`、`Ubuntu 24.04` 或 `Windows 11`。点旁边的铅笔可以改名或恢复默认。显示名和最近一次上报的系统保存在中转的 `--library` 目录下的 `devices.json`，离线时也可见。名称对所有账号生效。Web 和 MCP 可以使用设备 ID 或唯一别名，命令行仍使用原始设备 ID。系统标签仅用于识别设备，执行端当前支持 macOS 和 Linux。

1. 在顶部选电脑，进入「子代理」。切换输入框底部的 Harness（如 Codex、Claude Code）时，网页会选中目录里的第一个可用模型。点旁边的模型按钮可搜索模型、输入自定义 ID 或调整思考强度。模型支持时还可以选择 Fast 或 Ultrafast。Codex 保留 Ultra 和持续思考档位，agy 可单独开启 Swarm。点左侧加号添加附件，也可直接粘贴图片。点右侧圆形上箭头发送任务。打开历史任务会恢复当时的选择，续聊时可调整强度。
2. 「终端」中点击「新建窗口」打开独立 Shell。历史记录里可以接回运行中的窗口，或回看已关闭窗口的输出。
3. 「文件」提供临时目录、电脑发件箱和共享库。支持从共享库发往目标电脑，也支持把电脑上的结果加入共享库。

### 切换工作区与接续历史对话

1. 选好设备后，点顶部的目录名。可以从最近打开的工作区中选择，也可输入目标电脑上已有的绝对路径、`~/` 开头的路径或相对默认项目的路径。点「扫描原生目录」可从已安装的客户端中查找其他项目。最近使用的目录按 Web 账号在执行端保存。
2. 打开侧栏的「会话」。选 **Hub** 可按标题或任务 ID 搜索已派发的多轮对话，点开后能回看先前的提问与答复，继续发送会沿用该任务的目录。选「任务」可单独查看某一轮、后台命令、输出和审批状态。直接打开任务链接也会恢复对应目录。
3. 要继续在目标电脑上手动开始的对话，选择 **Codex、agy、Claude、Gemini 或 OpenCode**，点开一条原生会话。先核对模型和权限，再发送消息。Hub 用原生会话 ID 发起新任务，后续可以从 Hub 历史继续。不要同时在本机和 Web 端往同一会话发送消息。

| 来源                                                                 | 原生历史与续聊方式                                                                                |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [Codex](https://learn.chatgpt.com/docs/app-server)                   | 通过 App Server 列出当前目录的会话、读取轮次并恢复线程，需要支持这些接口的 CLI。                  |
| [agy](https://antigravity.google/docs/ide/extensions/acp/)           | 使用 ACP 的 `session/list` 获取列表，按工作区过滤，再用 `session/load` 回放公开文字。             |
| [Claude Code](https://code.claude.com/docs/en/how-claude-code-works) | 读取本机配置目录下 `projects` 中的 JSONL 会话记录，用 `--resume` 续聊。                           |
| [Gemini CLI](https://geminicli.com/docs/cli/session-management/)     | 支持项目目录下的 JSON 和 JSONL 聊天记录，用 `--resume` 续聊。旧版只有项目哈希时需先打开对应目录。 |
| [OpenCode](https://opencode.ai/docs/cli/commands/)                   | 使用 `session list` 和会话导出命令读取当前项目的记录，用 `--session` 续聊。                       |
| [Ollama](https://docs.ollama.com/api/chat)                           | 在 Hub 中查看历史。续聊时按用户与助手角色传递最近的文字消息，最多 48 条、合计 2 万个字符。        |

**访问范围与保存方式**。工作区是新任务和新 Shell 的起始目录。切换工作区不会移动已运行的进程。快捷派单、跨设备直达和文件发件箱仍使用目标设备的默认项目。每个工作区的未发送草稿独立保存在当前页面内存中，刷新或退出会清空。建议更新执行端和 Web 服务后重新连接，旧版执行端仍使用原来的任务列表。

所有获授权的 Web 账号都能按需查看执行端用户的原生会话。使用前请确认这些账号都可信。浏览历史不会发送任务，Hub 不会把整份原生记录复制进任务库。回放只展示文字消息，超长内容可能截断，原生记录的可用范围取决于客户端版本、账号和本机保留策略。通过 Hub 新发送的消息与答复进入共享任务历史。MCP 没有原生历史浏览入口。

### 不切换当前页面，给另一台电脑派单

输入 `@` 可以按别名、ID 或系统查找电脑。两种发送方式都能在发送前切换，请先核对接收设备。设备 ID 精确匹配优先，别名忽略大小写。遇到重名，请用候选 ID 指定目标。发给中转的路由始终使用设备 ID。

| 输入                         | 发送结果                                                                                                        |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `@书房电脑 检查最近一次提交` | 在书房电脑上启动新任务，当前任务继续显示。点回执中的「查看」再切过去。                                          |
| `@mac-b/codex 检查页面布局`  | 指定目标设备和客户端，按目标目录选取模型和思考强度。                                                            |
| `@mac-b:git-status`          | 启动已登记的后台命令。命令不接受额外参数或附件，可从任务历史查看输出。                                          |
| `请让 @书房电脑 检查布局`    | 发给当前 Agent，附带设备 ID、别名、系统、在线状态和可用的项目与能力信息。当前 Agent 需已接入 MCP 才能继续调度。 |

- 按 **⌘K / Ctrl+K** 或从侧栏进入快捷面板。可跨设备搜索任务、处理待审批请求、选择设备派单和运行登记命令。交互式 Shell 仍在「终端」里管理。
- Web 快捷任务独立选择目标电脑的初始权限。若只有高权限选项，需手动选择。常用预设按 Web 账号和设备保存在当前浏览器，只记录名称、客户端、模型、思考强度、速度和 agy 的 Swarm 开关。
- 侧栏显示每台电脑的在线状态、项目名和活跃任务，当前账号的审批请求会有提醒。切换设备时保留最近打开的任务和未发送草稿，含附件。草稿仅在本页内存中，刷新或退出会清空。
- 任务结束后可以把最后的答复或输出片段交给另一台电脑，编辑草稿并按需选取发件箱文件后再派发。文件页也支持从临时目录或发件箱直接转发，或附带新任务。浏览器从来源设备分块取回并校验文件，再用目标设备的密钥上传，无需发布到共享库。

## 查看实时输出、追加指令与续聊

用 **TZ 上的 Claude Code 调度笔记本的 Codex** 时，Claude 只需通过 MCP 调用下列工具。接收指令的电脑负责运行模型。在 Web 控制台选择同一台电脑，打开对应的历史记录即可接手。

1. 用 `agent_spawn` 派单，保存返回的任务 `id`。通过 `agent_get` 查看 `status`、`output` 和最终 `result`。网页用任务状态版本和日志字节位置发起等待请求。出现新输出、状态变化或等待 12 秒后返回，断线后从上次位置接着读。上滚查看之前的文字时会暂停自动滚动。
2. 运行中只有 `status.can_steer` 为真时，才向该任务发送 `agent_steer`。此时点网页上的发送箭头可追加指令，也可附本地图片或目标电脑的临时文件。保留 Hub 任务 ID、会话、模型和思考强度。Claude Code 可能在同一任务内开始下一轮。
3. 当 `status.state` 是 `done` 时，用 `agent_resume` 或在网页上点发送箭头继续对话。新一轮返回新的任务 ID，可调整模型和思考强度。
4. 断网后用原 ID 查询。若追加时没有收到回执，先核对 `status.steer_count`、`last_steer` 和后续输出，避免重复发送。追加无法撤销已完成的操作。Codex 收到原轮次确认后才返回成功。Claude Code 和 agy 的发送与确认状态见下文。

示例假设目标机目录中有支持 `high` 的模型。路径指向 MCP 所在的 TZ 机器，文件会自动传到笔记本。首次查询可能仍在排队，等 `can_steer` 为真再发送。

```python
codex = capabilities(device="mac-a", refresh=True)["agents"]["codex"]
model = next(m for m in codex["models"] if "high" in codex["model_efforts"][m])
job = agent_spawn(device="mac-a", agent="codex", prompt="检查页面，先汇报布局问题",
                  model=model, effort="high")
page = agent_get(device="mac-a", id=job["id"])
if page["status"]["can_steer"]:
    ack = agent_steer(device="mac-a", id=job["id"],
                      expected_turn_id=page["status"]["turn_id"],
                      message="按这张新截图检查窄屏布局", local_paths=["./narrow.png"])
page = agent_wait(device="mac-a", id=job["id"], offset=page["offset"], timeout=15)
```

`offset` 是服务端返回的 UTF-8 字节位置。每页最多 96,000 字节，`more=true` 时用新的 `offset` 继续读。保存设备名、任务 ID 和位置可从断点恢复。模型日志最多 16 MiB，`result` 单独保存最后答复的前 60,000 个字符。正文只记录客户端公开的回复，跳过内部推理和原始工具事件。支持 MCP 进度通知的调用方给 `agent_wait` 传入进度令牌后，会在等待期间收到输出片段。最终返回的页面仍从原始 `offset` 开始，不要把通知和页面重复拼接。

| 目标执行端  | 实时输出                                                               | 在运行中追加                                                   |
| ----------- | ---------------------------------------------------------------------- | -------------------------------------------------------------- |
| Codex       | [App Server](https://learn.chatgpt.com/docs/app-server) 的公开消息增量 | 支持。使用 `turn/steer` 核对当前轮次，只有该轮返回确认才算成功 |
| agy         | 读取 ACP `session/update` 的公开文本块                                 | 支持。向同一会话发送新的 `session/prompt`                      |
| Claude Code | [双向 stream-json](https://code.claude.com/docs/en/cli-reference)      | 支持。按目标端的 `steer_priorities` 选择尽快、立即或下一轮     |
| Ollama      | [chat API](https://docs.ollama.com/api/chat) 的分块文本                | 完成后续聊                                                     |
| Gemini CLI  | [stream-json](https://geminicli.com/docs/cli/headless/)                | 完成后续聊                                                     |
| OpenCode    | [JSON 事件](https://opencode.ai/v1/docs/cli/#run)，部分版本按整段返回  | 完成后续聊                                                     |

执行端上用 `pnpm hub probe` 查看探测结果，控制端用 `capabilities(device="mac-a", refresh=True)`。每个客户端的 `streaming` 和 `supports_steer` 表示当前适配器能力。Codex 帮助中没有 `app-server --stdio` 时沿用 `codex exec`，只回传最终结果。其他 CLI 未声明流式选项时也会使用原来的执行方式。任务运行时以 `can_steer` 为准。完成、停止、轮次不匹配或不支持追加时会拒绝请求，不自动派新任务。

### 向 TZ 的 Claude Code 追加指令

先在 TZ 启动 Client，用 Web 控制台或另一台电脑向 `tz` 派一个新的 `claude` 任务。若已有手工打开的 Claude 会话，可在 Web 的「会话」中选 Claude 接续。通过 Hub 发送新消息后会获得 Hub 任务 ID。

在 Web 控制台打开正在运行的任务，在输入框上方选优先级，可附带图片或文件。MCP 通过 `agent_steer` 的 `priority` 传入同一个选项。该选项只适用于 Claude Code，其他客户端请省略它。

| 选项                 | Claude Code 如何处理                                           |
| -------------------- | -------------------------------------------------------------- |
| `next`（默认，尽快） | 等正在运行的工具结束后尽快读取。若本轮先结束，转到下一轮。     |
| `now`（立即）        | 优先读取新指令，可能中断当前工作。中断不能撤销已经发生的操作。 |
| `later`（下一轮）    | 等本轮完成再处理。追加后的回答仍通过原 Hub 任务 ID 查询。      |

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
- Web 在「请求审批」和「沙箱模式」下处理 [ACP 的单次工具授权](https://agentclientprotocol.com/protocol/v1/tool-calls)。只提供永久授权的请求会被拒绝。MCP 派单默认拒绝需交互确认的操作。如果在目标端的 `agent-defaults.json` 设置 `"agy": {"full_access": true}`，支持该选项的 Web 客户端可选择「完全访问」，MCP 派发的 agy 任务也会使用完全访问。远程派单参数无法修改这项本机设置。

## 给子代理指定模型和思考强度

在 TZ 调用 MCP 时，先用 `capabilities(device="mac-a", refresh=True)` 查看目标电脑。以 `agents.codex` 为例，`models` 是模型列表，`model_efforts[模型 ID]` 是该模型支持的强度。只有在缺少该模型条目时才参考通用的 `efforts` 候选值。空数组表示没有可选强度。实际可用性受目标机客户端版本、账号权限和模型服务限制。

**所有连接器的新任务都需要指定具体模型。** 网页会自动填入选择，发送前可以手动修改。

- 进入设备或切换 Harness 时，网页选中目录里的第一个有效模型。没有目录可选时可手动输入模型 ID。Ollama 只能选择本机已安装的模型。
- 选中新模型时，网页按 High、Medium、Low 的顺序选用支持的档位。只有开关时选「开启」，其他模型按目录选择可用档位。固定强度的模型无需选择。手动调整后，重复点击同一模型或刷新目录会保留仍可用的选择。
- 通过 MCP 的 `agent_spawn` 或底层 `agent.start` 创建任务时，需传入 `model` 和该模型可调时的 `effort`。续聊时省略这两项可沿用上一轮的选择。更换模型时，需提供新模型支持的档位。空字符串或 `default` 不能代替必填值。
- 执行端忽略 `agent-defaults.json` 中的模型和强度预设，仍读取其中的 `agy.full_access` 权限设置。

Codex 在执行端启动时读取目录。切换账号或调整本机配置后，点击网页历史栏的「刷新」，或调用 `capabilities(device="mac-a", refresh=True)` 重新读取。若读取失败，目录留空，仍可手动输入模型 ID。

### 选择速度、Codex Ultra 和 agy Swarm

在模型面板中，速度和思考强度可以分别选择。只有目标设备上报支持的模型才会显示相应按钮。网页和快捷派单从标准速度开始。打开任务历史可恢复仍可用的速度和思考强度。

- **Fast 和 Ultrafast** 加快生成速度，可能消耗更多额度。MCP 的 `agent_spawn`、`quick_dispatch`、`agent_resume` 可在目标客户端的 `model_speeds[模型 ID]` 中选择 `speed`。同模型续聊省略 `speed` 会沿用仍可用的选择，指定 `"standard"` 可关闭加速。支持的 [Codex 速度](https://learn.chatgpt.com/docs/agent-configuration/speed)取自 App Server 的模型目录。[Claude Code](https://code.claude.com/docs/en/fast-mode) 在支持的版本和模型上通过本次进程的 `--settings` 选择 Fast。实际可用性取决于账号、模型和组织策略。
- **Codex Ultra** 直接使用模型目录里的 `ultra` 思考档位。MCP 传入 `effort="ultra"`，可与模型支持的速度组合使用。
- **[agy Swarm](https://antigravity.google/docs/swarm/)** 让多个代理协作处理一项任务。该预览功能可能消耗更多额度，默认关闭。切换到 agy 后，在模型面板单独开启 Swarm，思考强度保持不变。Hub 发送前会检查当前 ACP 会话是否提供 `/swarm`，不支持时会报错。已有的 `/swarm` 前缀会保留一次。运行中追加和后续对话不会自动再加前缀，如需再次启动，请在续聊时重新开启。

在 MCP 中，先检查目标电脑的 `agents.agy.supports_swarm`。使用 `quick_dispatch`、`agent_spawn` 或 `agent_resume` 时传入 `swarm=True` 即可让 agy 用 `/swarm` 处理本次任务。

```python
agy = capabilities(device="mac-a", refresh=True)["agents"]["agy"]
if agy.get("supports_swarm"):
    quick_dispatch(device="mac-a", agent="agy", swarm=True,
                   prompt="分别检查前端布局和后端接口，再汇总发现的问题")
```

下面的例子从目标机选择同时支持 Fast 和 Ultra 的模型。

```python
codex = capabilities(device="mac-a", refresh=True)["agents"]["codex"]
model = next(m for m in codex["models"]
             if "ultra" in codex["model_efforts"][m]
             and "fast" in codex.get("model_speeds", {}).get(m, []))
agent_spawn(device="mac-a", agent="codex", model=model, speed="fast", effort="ultra",
            prompt="分别检查前端布局和后端接口，再汇总发现的问题")
```

### 调整思考强度

下面的 MCP 调用示例假定目标机有同时支持 `high` 和 `medium` 的模型。第一个任务完成后，第二个任务用它返回的 ID 续聊，只改强度。

```python
codex = capabilities(device="mac-a", refresh=True)["agents"]["codex"]
model = next(m for m in codex["models"] if {"high", "medium"} <= set(codex["model_efforts"][m]))
first = agent_spawn(device="mac-a", agent="codex", model=model, effort="high",
                    prompt="检查登录模块的并发问题")
# 等 agent_get 返回 status.state == "done" 后再继续
agent_resume(device="mac-a", id=first["id"], effort="medium",
             prompt="针对刚才的问题补一个回归测试")
```

通过 `list_jobs` 和 `read_job` 的 `status` 可查看派单采用的 `model`、`effort` 和 `speed`。执行端会拒绝不支持的强度和速度组合。这些记录反映 Hub 提交的参数，不能证明服务商实际用了哪一档。

| 客户端                                                                                     | 如何传入强度                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Codex](https://learn.chatgpt.com/docs/config-file/config-reference)                       | App Server 在 `turn/start` 传 `model` 与 `effort`。通过 `codex exec` 执行时使用 `--model` 和 `-c model_reasoning_effort=…`。                                                        |
| [Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/#work-with-the-agent) | 通过 [session/set_config_option](https://agentclientprotocol.com/protocol/v1/session-config-options) 先设置 `model`，再设置 `thought_level`。                                       |
| [Claude Code](https://code.claude.com/docs/en/model-config#adjust-effort-level)            | 本机帮助列出 `--effort` 时可用。显式指定时同步设置该子进程的 `CLAUDE_CODE_EFFORT_LEVEL`。模型和组织策略可能限制档位。                                                               |
| [OpenCode](https://opencode.ai/docs/models/#variants)                                      | 使用 `--model provider/model#high`。当本机 `run --help` 提供 [`--variant`](https://opencode.ai/v1/docs/cli/#run) 时单独传入。未列出具体变体的模型仅显示候选值，需由对应提供商支持。 |
| [Ollama](https://docs.ollama.com/capabilities/thinking)                                    | 按本机 `/api/show` 的 `thinking.values` 传 `think`。开关使用 `on` 或 `off`，命名档位使用返回的原值。                                                                                |
| Gemini CLI                                                                                 | 当前连接器只传模型，不提供思考强度选项。                                                                                                                                            |

## 终端与持久化

### Web 交互式窗口

选择设备后，打开「终端」并点击「新建窗口」。客户端在所选工作区下启动本机交互式 Shell，优先使用 `$SHELL`，其次使用系统为当前用户配置的 Shell，最后尝试 `/bin/sh`。每个窗口有独立的伪终端、工作目录和环境变量。可以连续输入命令、使用 Tab 补全和方向键、按 Ctrl+C 中断前台程序。窄屏下可使用底部快捷键。

- **返回窗口**。切换标签页、刷新浏览器或暂时断开网络后，运行中的 Shell 会保留。重新进入「终端」会优先连接活动窗口。从「历史」选择其他窗口，也可以输入最近列表中唯一的 ID 前缀，或用完整的 32 位 ID 查找更早的窗口。点击窗口标题旁的 ID 可复制完整值。
- **释放窗口**。输入 `exit` 或点击「关闭窗口」可以结束 Shell。电脑端每分钟检查一次进程。连续 30 分钟没有输入、输出或检测到的活动程序时，自动释放窗口。查看历史和读取输出不会续期。前台程序、后台作业和无法确认的进程状态都会阻止回收。
- **回看输出**。已关闭和自动释放的窗口都可以只读查看。每个窗口保留最近两个约 8 MiB 的输出分段，浏览器可回滚约 10,000 行。Hub 不单独保存按键，终端回显、程序输出以及 Shell 自身的命令历史仍可能包含敏感信息。
- **访问范围**。中转验证 Web 会话，执行端按窗口所属账号校验读写、调整尺寸及关闭请求。每个 Web 账号都能以相同的本机用户身份新开 Shell。若要隔离不同操作者的文件和权限，请使用独立系统用户或执行环境。

### Web 和 MCP 后台命令

MCP 的 `start_terminal` 继续按目标端登记的名称启动非交互式后台命令，返回 32 位十六进制任务 ID。可以用 `list_jobs`、`read_job` 和 `stop_job` 管理任务。MCP 的任务接口不提供交互窗口的读写和控制。内置名称包括 `git-status`、`node-version`、`npm-test`、`npm-build` 和 `npm-dev`。只显示能找到相关可执行程序的项，项目是否定义对应测试或脚本仍需实际检查。

在目标电脑登记其他指令。下面两条分别展示构建和测试。注册会保存完整的参数数组，使用同名别名再次注册会更新命令。若客户端指定过 `--state`，登记时也在 `register` 后、配置文件名前加相同的 `--state`。

```bash
pnpm hub register vault-v2/mac-a.secret.json web-build -- npm run build
pnpm hub register vault-v2/mac-a.secret.json unit-tests -- node --test
```

登记内容保存在目标端的 `commands.json`。命令在选定项目中运行，不要把密钥写进命令参数。命令日志按约 8 MiB 轮转并保留最近两段。用 `read_job` 的 `tail_lines` 看末尾，或按绝对字节偏移续读，`truncated` 表示更早的内容已轮转。

### 记录与运行限制

任务参数、状态、最终结果和请求去重记录保存在状态目录的 `jobs.sqlite`，输出保存在 `logs/`。请保护数据库和日志。每台电脑最多同时运行 12 个子代理任务、后台命令和交互窗口，按三类合计。任务与终端窗口列表各显示最近 100 项，更早的记录可按完整 ID 查询。Hub 会话支持分页加载和跨页搜索。每个任务或窗口由独立的本机进程管理。重启客户端不会重启这些进程。整台电脑重启后可以查看历史记录，原进程不会自动恢复。

## 文件怎么走

- **直传**。按 384 KiB 分块，接收端校验 SHA-256。重发同一文件时可从已落盘的整块继续。目标路径为 `<状态目录>/temp/<文件ID>/content/<原文件名>`。派单前再核验，提示词附上该电脑的绝对路径。Codex 同时接收 `localImage`（`codex exec` 使用 `--image`），Claude 双向输入同时发送原图内容块，agy 在 ACP 声明支持图片时接收原图和 MIME 类型，Ollama 接收图片字节。每次发送最多 8 个附件，其中图片最多 4 张。
- **图片**。原图支持 PNG、JPEG 和 WebP 静态图，单张最多 20 MiB、4000 万像素。其余类型可作为普通文件传输，单个非空文件最大 64 MiB。HEIC 要作为视觉附件使用时先导出为支持的格式。
- **取回结果**。让 Agent 在项目顶层创建 `.agent-outbox`，将要分享的文件写到里面。控制端只能通过导出接口获取该目录下的指定常规文件。`fetch_image` 额外回传不大于 4 MiB 的 MCP 内联原图。原图始终可以直接下载。
- **共享库**。所有配对设备共享库密钥，可以在目标电脑离线时存取。服务器保存密文，发布者可以删除自己发布的文件。临时分块计入配额，最多 512 项及约 2 GiB 密文。中断的共享库上传需重试，异常退出留下的无 manifest 目录需要管理员核实后清理。
- **访问范围**。电脑间的任务和直传使用每对设备独享的 AES-GCM 密钥。中转知道设备 ID、显示名、系统标签、路由、时间、消息大小和在线状态。已配对的 Web 控制台和电脑均可向目标电脑派单。Codex 处于 [Full Access](https://learn.chatgpt.com/docs/sandboxing) 时，能访问其本机用户有权访问的其他文件和网络。项目目录只指定起点。配对文件和运行账户都应视为高权限凭据。请只在自己的授权设备中使用。

## MCP 工具清单

独立 MCP 的 `agent_spawn` 和 `quick_dispatch` 可用 `review: true` 新建只读 Codex Review。该任务续聊仍保持只读。若回执丢失，可使用同一设备的 `control_operation_get(device, action, operation_id)` 查询，操作名为 `agent.review` 或 `agent.resume-review`。原生 Codex 历史无法核实原权限时也只允许可验证的只读续聊。需要写入时请新建开发任务。

`agent_wait_many` 接受最多 12 个带 `device`、`id` 和可选 `offset` 的任务。设置 `mode` 为 `any` 或 `all`，等待默认 30 秒，最长 120 秒。遇到待人工审批会提前返回，其他任务继续执行。绑定 MCP 的设备固定，调用时省略 `device`。

所有工具的 `device` 和转发用的 `target` 均支持设备 ID 或唯一别名。每次操作开始时解析一次，上传、启动和等待期间始终使用同一台电脑的 ID。下面是两次独立的调用示例，快捷派单不要求先查询目录。

```python
list_devices(include_capabilities=True)
quick_dispatch(device="书房电脑", prompt="检查窄屏导航", local_paths=["./narrow.png"], wait_seconds=30)
```

- `list_devices()` 只查设备清单。加上 `include_capabilities` 后，一次获取在线设备的项目路径、模型目录、已登记命令、活跃任务以及运行和待审批数量。单台设备查询失败时，该行返回 `error`。绑定任务的审批由自用 Web 账号共享，普通任务仍由发起账号审批。
- `quick_dispatch` 从目标目录选出有可用模型的首个客户端及首个模型。可调思考强度优先 `high`。可指定 `agent`、`model`、`effort` 和 `speed`，使用自定义模型 ID 时请同时指定客户端。权限沿用 `agent_spawn` 的本机策略，包括 Codex 的 Full Access 和 agy 的本机授权设置。Web 预设和权限不会传给 MCP。
- 回执提供 `device`、`agent`、`model`、`effort`、`speed`、`job_id`、`state` 和 `status`。传入 `wait_seconds` 可附带等待最多 120 秒。超时会保留任务，用回执的设备 ID 和任务 ID 继续调用 `agent_wait`。若收到 `wait_error`，先用 `agent_get` 查询已有任务。
- 支持 MCP Prompts 的客户端可使用 `delegate(device, task)`、`handoff_review(device, note, files?)` 和 `run_command(device, command)`。`handoff_review` 使用 Codex 只读 Review，`files` 每行填写一个 MCP 主机上的文件路径。模板只生成指示，实际操作由助手调用工具完成。

| 目的         | 工具与关键参数                                                                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 找到设备     | `list_devices(include_capabilities)`、`capabilities(device, refresh)`                                                                                             |
| 快捷派单     | `quick_dispatch(device, prompt, agent?, model?, effort?, speed?, swarm?, review?, files?, local_paths?, wait_seconds?)`                                           |
| 启动子代理   | `agent_spawn(device, agent, prompt, model, effort, speed?, swarm?, review?, files, local_paths)`                                                                  |
| 查子代理     | `agent_list(device)`、`agent_get(device, id, offset)`                                                                                                             |
| 运行中追加   | `agent_steer(device, id, message, files, local_paths, expected_turn_id, priority)`                                                                                |
| 等待与停止   | `agent_wait(device, id, timeout, offset)`、`agent_wait_many(jobs, mode?, timeout_sec?)`、`agent_stop(device, id)`                                                 |
| 完成后续聊   | `agent_resume(device, id, prompt, model, effort, speed?, swarm?, files, local_paths)`                                                                             |
| 后台命令     | `start_terminal(device, command)`，返回任务 ID                                                                                                                    |
| 读状态和结果 | `list_jobs(device)`、`read_job(device, id, offset)`、`wait_job(device, id, seconds)`。offset 为字节位置，单次等待最长 120 秒，超时后进程继续运行。                |
| 停止         | `stop_job(device, id)`，随后查看状态确认停止                                                                                                                      |
| 文件与图片   | `send_file(device, path)`、`list_files(device)`、`fetch_file(device, name, target)`、`fetch_image(device, name)`。fetch_file 的可选 target 用于转发到第三台设备。 |
| 共享库       | `publish_file(path)`、`list_library()`、`get_shared(id, device)`、`delete_shared(id)`                                                                             |

开发者可从终端走同一接口。客户端断线后先查列表，确认前一条请求是否执行，避免重复派单。

```bash
pnpm hub query vault-v2/tz.secret.json
pnpm hub query vault-v2/tz.secret.json catalog mac-a '{"refresh":true}'
pnpm hub query vault-v2/tz.secret.json agent.start mac-a '{"agent":"codex","model":"替换为目录中支持high的模型ID","effort":"high","prompt":"检查登录模块的并发问题"}'
pnpm hub query vault-v2/tz.secret.json agent.list mac-a
pnpm hub query vault-v2/tz.secret.json agent.get mac-a '{"id":"替换为任务ID","offset":0}'
pnpm hub query vault-v2/tz.secret.json agent.steer mac-a '{"id":"替换为任务ID","expected_turn_id":"替换为当前轮次ID","message":"先检查窄屏布局"}'
pnpm hub query vault-v2/tz.secret.json terminal.start mac-a '{"command":"git-status"}'
pnpm hub query vault-v2/tz.secret.json job.list mac-a
```

## 验证

[GitHub Actions](.github/workflows/ci.yml) 在提交到 `main`、创建或更新 PR 时运行，也支持手动触发。CI 使用 `package.json` 指定的 pnpm 版本和锁文件安装依赖。可在仓库根目录运行同样的检查。

```bash
pnpm run format:check
pnpm run lint
pnpm check
(cd server && gofmt -l . && go mod tidy -diff && go vet ./...)
pnpm exec playwright install chromium --only-shell
pnpm run test:browser
(cd server && go test -race ./...)
```

用 `pnpm run format` 修复 Prettier 格式，用 `gofmt -w server` 修复 Go 格式。`gofmt -l` 应当没有输出。ESLint 检查 JavaScript、TypeScript 和 React Hooks。`eslint-suppressions.json` 只记录各文件中已有的显式 `any` 数量，超过记录会导致检查失败。减少后运行 `pnpm exec eslint . --prune-suppressions` 更新记录。

`pnpm run test:browser` 包含 `pnpm test` 的全部步骤。Linux 上首次安装 Chromium 可加 `--with-deps` 安装系统依赖。

`pnpm test` 包含协议和适配器测试、真实 Go 中转、两台本机 Node 客户端、独立 Runner、stdio MCP 和 Go 测试。用例覆盖任务进行中重启客户端、避免重复派单、并发读取与追加、会话恢复、UTF-8 跨页、停止、图片与文件收发。浏览器测试使用 Chromium 操作内嵌网页，检查不同窗口宽度下的响应式布局。设置 `HUB_TEST_SCREENSHOTS=/绝对路径` 可保留截图。

这些测试使用模拟 Agent，不能证明模型账号可用或公网设备已经连通。正式派单前可通过 `pnpm hub query vault-v2/tz.secret.json` 检查设备在线状态。

## 构建产物与发版

[CI](.github/workflows/ci.yml) 通过上述检查后，打包 npm 和六个中转压缩包，生成 `SHA256SUMS`，再用临时目录全局安装 npm 包并通过 HTTPS 验证容器内的 Web。可在完成 `pnpm build` 后运行 `pnpm run pack:release` 和 `bash scripts/test-release.sh` 复现，需安装 tar、zip、shasum 和 Docker。产物写入 `release/`。

| 触发方式                           | 通过验证后执行的操作                                                                |
| ---------------------------------- | ----------------------------------------------------------------------------------- |
| PR 或手动运行                      | 在 Actions 上传可下载的构建产物                                                     |
| 推送 `main`                        | 上传产物，推送 GHCR 的 `main` 和 `sha-<完整提交哈希>` 镜像                          |
| 推送 `vX.Y.Z` 标签                 | 发布 npm `latest`、GHCR 的 `X.Y.Z` 和 `latest`，并将包与校验文件附到 GitHub Release |
| 推送预发布标签，如 `v2.1.0-beta.1` | 发布 npm `next`、对应版本的镜像和 GitHub 预发布版，保留原来的 `latest`              |

发布时先更新 `package.json` 里的版本并提交到 `main`，再为同一提交推送对应的 `v` 标签。版本不一致会中止构建。npm 使用 [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) 授权 `jellyfish-p/agent-hub` 的 `ci.yml` 直接发布。GHCR 使用工作流自带的 `GITHUB_TOKEN`。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
