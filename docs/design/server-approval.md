# YOLO 与 Go 服务端代审

> 本文说明[跨设备控制](cross-device-control.md)中哪些操作需要询问本人、Go 能看到什么，以及执行端什么时候可以执行。实施阶段和[验收清单](cross-device-control.md#验收清单)统一放在主文档。

## 设备配置

纯自用，已配对设备、操作者和操作之间互信。每台执行设备只在自己的用户配置 `~/.agent-hub/v2/control.json` 中保存一份直控设置，对所有已配对调度机生效。示例中的设备允许本人选用 YOLO。

```json
{
  "remote_control": true,
  "allow_yolo": true,
  "workspace_roots": ["~/code"]
}
```

- `remote_control` 和 `allow_yolo` 默认关闭。配置缺失或无效时停用新增直控，仍可查看和停止已有任务。`workspace_roots` 默认只建议当前项目，实际范围收窄到本次选择的真实工作区。当前版本不提供工作区通用命令，受限文件工具仍可使用。
- `catalog` 公布实际可用能力。目标机在[登记绑定](cross-device-control.md#登记与启动)和每次执行前核对当前设置。收紧设置使不符合的绑定失效，放宽设置不自动扩大已有权限。
- 普通 Web 操作与独立 MCP 派单沿用原行为，包括独立派单可能使用的原生完全访问权限。绑定内的工具和已绑定任务始终按目标机记录处理，不能省略绑定字段转走普通入口。

## 模式与实际权限

Web 只显示四种常用模式。内部由 `control_mode` 表达目标机范围，`reviewer` 表达审批方式。未绑定沿用单机流程。

| Web 模式 | `control_mode`        | `reviewer` | Hub 直控行为                                          |
| -------- | --------------------- | ---------- | ----------------------------------------------------- |
| 只读     | `read-only`           | `none`     | 仅限工作区读取、搜索、只读 Git 和只读 Review          |
| 我来审批 | `workspace` 或 `full` | `user`     | 范围内读取免审，写入和命令逐次交本人确认              |
| 替我审批 | `workspace` 或 `full` | `server`   | 相同操作先经本机检查，再由 Go 评估或转人工            |
| YOLO     | `yolo`                | `none`     | 继承系统用户的目录、命令和网络权限，跳过全部 Hub 审批 |

两种可写审批模式默认 `workspace`。只有能约束命令及其子进程时，才提供工作区执行能力。仅设置 `cwd` 不足以限制执行范围。无法隔离时保留受限文件工具，停用通用命令、后台进程、外部 Git 辅助程序等同类入口。需要跨目录访问时由本人在高级设置选择 `full`，跨目录读取免审，写入和执行仍需审批。

**YOLO 在本次有效对话中只确认一次**。确认页写明目标设备、实际系统用户、可读写所有可访问目录、可执行任意命令和访问网络。工作区仅作初始目录。后续轮次保持醒目标识，不生成审批材料、不请求 Go。本人可随时解除绑定或停止已启动任务。失效后不可从历史记录自动恢复。

目标机 YOLO 不改变调度机的[严格远程](cross-device-control.md#严格远程)，也不改变第三方 Agent 或操作系统的强制策略。设备不支持所选组合时应直接提示，不静默更换模式。

### 谁可以操作

任一已登录的可信 Web 账号均可查看绑定任务、追加、续聊、停止、改模式、解除绑定和处理人工审批。`owner` 仅用于记录来源、默认通知和展示。Web 按绑定从目标机获取待审列表，包含没有 Job 的文件操作。目标机通过 Web 的 `fleet.status` 单独返回待人工处理的文件操作摘要，详情查询和决定都发往实际执行设备。手机和电脑同时确认时，只接受第一份有效决定。

绑定内 MCP 可在当前有效范围内派单、查询、追加和停止关联任务。遇到人工审批时只返回等待状态。修改授权和人工决定只接受已验证的 Web 请求。现有未绑定任务的审批与 Web Shell 窗口仍按原规则处理。

### 原生 Agent 权限

Web 分别展示调度机 Claude 的工具权限、Hub 的操作模式和目标机 Agent 的实际能力。

- **调度机 Claude**。仅为本次对话的 Hub MCP 工具配置调用许可。若 [Claude 仍会询问](../../packages/agents/claude.ts#L87)，标示「调度机需确认」。允许 Claude 调用工具后，真实操作仍由目标机按绑定处理。
- **只读 Review**。即使从 YOLO 发起也使用独立的 `read-only` 任务。新建与续聊都核对[实际沙箱和审批策略](../../packages/agents/codex.ts#L290)，不支持则拒绝。绑定内省略权限时继承上一轮的实际限制，禁止将空值交给[默认完全访问的连接器](../../packages/agents/codex.ts#L171)。要改代码须新建开发任务。
- **原生开发**。YOLO 仅映射到设备明确支持的原生完全访问。阶段 2 优先接入 Codex 的 `ask` 通道，核验 `workspace-write`、`on-request` 和 `approvalsReviewer=user`。把额外的单次请求交给 Hub，保留 Codex 自带 `auto` 供独立使用，两种代审不串联。申请[整轮权限](../../packages/agents/codex.ts#L218)只交本人，显示范围及结束条件。其他连接器按实际需求接入。
- **原生写入边界**。「我来审批」和「替我审批」下，Codex 新建和续聊默认只读，只有本人在 `control.open` 显式设置 `allow_native_dev: true` 才为该绑定开启原生开发。沙箱内允许的写入和命令可能不触发任何请求。需要每次写入都先审批时，只开放 Hub 直控和只读 Review。未接入审批的连接器不能显示为支持 Go 代审。
- **历史续聊**。自动继承仅限同一中转中能核实工作区、Agent 和原生会话 ID 的记录，覆盖 `parent` 与 `native_session` 入口。跨中转或原权限未知时，只允许可核实的只读续聊，否则另建独立任务。首版不维护跨中转共享索引。

## 一次操作如何审批

Hub 直控和原生请求共用一套审批队列、详情、决定和 Web 面板。命令与子 Agent 使用 Job，短文件操作用 `operation_id` 关联，按[回执规则](cross-device-control.md#重试和断线)查回。

```mermaid
flowchart TD
    A[目标机校验身份、绑定和范围] -->|不符合| X[不执行并报告原因]
    A -->|YOLO 或免审| V[执行前复核]
    A -->|需要审批| B[冻结真实操作]
    B -->|本地材料不完整| X
    B -->|人工、敏感、超限或整轮权限| H[等待本人]
    B -->|可提交代审| G[Go 调用独立审批模型]
    G -->|需人工| H
    G -->|拒绝或失败| X
    G -->|允许| V
    H -->|同意| V
    H -->|拒绝、超时或撤销| X
    V -->|失效或冲突| X
    V -->|仍有效且领取成功| E[执行一次并返回结果]
```

1. **冻结操作**。执行端保存实际命令及参数、目录、文件版本和补丁，或原生申请的权限及持续范围。将操作、绑定、可选 Job 与轮次、审批 ID 和期限计算为 `action_digest`。本地取不到关键参数或完整补丁时拒绝，不能凭路径列表盲批。
2. **展示完整材料**。扩展[现有审批队列](../../apps/runner/approvals.ts)和[审批面板](../../apps/web/ApprovalPanel.tsx)。绑定任务统一使用 `approval.get(id, cursor?)` 与 `approval.decide(id, action_digest, allow)`，旧接口保留兼容。按同一摘要经 E2EE 分页读取完整材料，内容缺失或变化时禁用批准。请求结束释放材料。人工等待沿用十分钟上限，若绑定先失效则提前结束。
3. **只执行一次**。执行前复核绑定、目标、文件版本、期限和停止状态。通过条件更新只允许一方领取。撤销或停止先发生时，迟到的同意无效。已经运行的进程需单独停止。异常中断且结果未知时标记 `interrupted`，不自动重放。

## Go 代审通道

### 独立配置

在 Go 中转服务启动时可选传入 `--review-config /etc/agent-hub/review.json`。无需在 Go 主机安装 Codex。示例地址和模型名仅作占位。

```json
{
  "provider": "responses",
  "endpoint": "https://model.example.com/v1/responses",
  "model": "review-model-id",
  "api_key_env": "AGENT_HUB_REVIEW_API_KEY",
  "timeout_ms": 25000,
  "max_inflight": 8
}
```

Go 从环境变量取密钥，使用固定 HTTPS 端点，禁用重定向。客户端不能指定模型、地址、密钥或系统提示。未配置或配置错误时只关闭代审，普通中转、人工审批和 YOLO 仍可使用。

配置变更通过重启生效。Go 在 `ready` 中公布 `review_v1`、模型显示名、提供方域名和配置指纹，执行端通过 `catalog` 转告 Web。未声明代审能力时隐藏该选项。本人选择代审时确认接收方与共享范围。重连发现提供方、模型或规则变化时，旧代审授权失效，重新确认后再提交。

### 消息与超时

沿用现有 WSS 连接。普通 `a2` Peer 消息保持加密，仅代审请求由 [Worker](../../apps/client/worker.ts#L71) 通过已认证的 `serve=true` 连接直接提交给 Go。独立 Runner 通过[本机 IPC](../../packages/transport/ipc.ts)交给 Worker 异步代发，不复制配对密钥。

| 消息            | 处理                                                                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| `review.submit` | Worker 提交请求 ID、操作摘要、配置指纹、剩余期限和最小材料。Go 核对当前在线执行设备，按连接和请求 ID 去重 |
| `review.result` | Go 只向原连接返回相同 ID、摘要、指纹、结论和原因码。执行端仅接受匹配的待审请求                            |
| `review.cancel` | 取消同一连接上的请求并中止上游 HTTP。断连清理在途评估，迟到结果丢弃                                       |

仅设全局并发上限，超限返回 `busy`。模型 HTTP 默认等待 25 秒，Worker 最多等 30 秒，均不能超过操作剩余期限。中转读循环只登记和投递，不持锁等待模型。Web 可离线，转人工时由本人重新打开页面处理。

### 共享范围与模型判定

**Go、终止 TLS 的代理和模型提供方可能看到明确提交的材料。** 执行端仅发送本人确认的短任务目标、允许范围、动作类型和判断本次操作所需的参数或变更片段。Agent 理由、仓库内容和工具输出不能作为本人授权。令牌、Cookie、环境变量表、整段聊天和无关源码不发送。

本地材料完整但含敏感内容、超过 16 KiB 或删减后无法准确判断时，直接转人工。Go、代理与观测系统不记录正文、模型原文或认证头，仅记录关联 ID、状态、原因和耗时。

Go 使用 [Responses 结构化输出](https://developers.openai.com/api/docs/guides/structured-outputs)，禁用工具与后台执行，设置 `store: false`。部署时另行核对[提供方的数据保留规则](https://developers.openai.com/api/docs/guides/your-data)。模型按严格 Schema 返回四个字段。

```json
{
  "risk_level": "low",
  "user_authorization": "high",
  "outcome": "allow",
  "rationale": "本人已明确要求在指定项目运行测试。"
}
```

`risk_level` 取 `low | medium | high | critical`，`user_authorization` 取 `unknown | low | medium | high`，`outcome` 取 `allow | deny`，理由为非空短文本。**只在 Go 维护风险判定规则**，按下列顺序匹配。

| 条件                                                                           | 结论                  |
| ------------------------------------------------------------------------------ | --------------------- |
| 模型超时、限流、断连、拒答、结构或枚举无效、缺失或重复字段、额外字段、工具调用 | `failed`，不执行      |
| 模型拒绝或风险为 `critical`                                                    | `deny`，不执行        |
| 模型允许且风险低、授权中或高，或风险中、授权高                                 | `allow`，交执行端复核 |
| 其他有效结果，包括风险高或授权不明                                             | `needs_user`，转人工  |

执行端只核对响应格式、来源、关联信息、当前授权和本地操作条件，不重复实现模型风险规则。Go 不返回替代命令或补丁。失败不自动重试、不切换 YOLO，不跨操作复用结论。

### Codex 源码依据

参考 [openai/codex 的固定提交 ac336758](https://github.com/openai/codex/tree/ac336758d7ddad62ccb69406e85f9c839b65c10b/codex-rs/ext/guardian-reviewer/src) 中 Guardian 的职责划分。[routing.rs](https://github.com/openai/codex/blob/ac336758d7ddad62ccb69406e85f9c839b65c10b/codex-rs/ext/guardian-reviewer/src/routing.rs#L64-L114) 将权限范围与审批人分开，[approval_request.rs](https://github.com/openai/codex/blob/ac336758d7ddad62ccb69406e85f9c839b65c10b/codex-rs/ext/guardian-reviewer/src/approval_request.rs#L19-L102) 和 [review_evidence.rs](https://github.com/openai/codex/blob/ac336758d7ddad62ccb69406e85f9c839b65c10b/codex-rs/ext/guardian-reviewer/src/review_evidence.rs#L32-L61) 用于区分真实动作和授权证据。[settings.rs](https://github.com/openai/codex/blob/ac336758d7ddad62ccb69406e85f9c839b65c10b/codex-rs/ext/guardian-reviewer/src/settings.rs#L42-L105)、[assessment.rs](https://github.com/openai/codex/blob/ac336758d7ddad62ccb69406e85f9c839b65c10b/codex-rs/ext/guardian-reviewer/src/assessment.rs#L123-L149)、[completion.rs](https://github.com/openai/codex/blob/ac336758d7ddad62ccb69406e85f9c839b65c10b/codex-rs/ext/guardian-reviewer/src/completion.rs#L112-L179) 分别提供无工具审查、结构化风险判断和失败处理的实现参考。Hub 采用上面的独立判定规则。
