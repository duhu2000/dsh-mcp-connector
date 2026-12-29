# 可信子代理 MCP 委派：Host 侧契约

**状态：Draft / Contract Specification**<br>
**证据基线：** Host `9e7a0955`；插件 `0.2.136-picker-lazy.2`（`b15afe2`，工作树 HEAD `b15afe27`）。<br>
**配套：** [主规范](./trusted-subagent-mcp-delegation.md) · [测试矩阵](./trusted-subagent-mcp-delegation-tests.md) · [机器契约](./trusted-subagent-mcp-delegation.contract.json)

本规范定义 Host 向可信插件提供的身份、成员关系、工具注册证明和执行授权语义。插件负责连接记录、模式和治理规则的核验与视图收敛；Host 负责证明调用主体与目标真实存在，并在执行边界拒绝无效许可。**MUST / MUST NOT** 表示实现要求，**SHOULD** 表示默认要求；表中「提议」并非已存在的 API。本文不授权新连接、凭据访问或进程能力，不改变普通的当前会话激活语义。

## 1. Existing Host API vs Proposed Contract

引用为各基线仓库相对路径和行号。Host MCP 文件使用固定提交行号，不以工作树差异为证据。

| 面向 | 基线已证实（Existing） | 需新增或补齐（Proposed） |
| --- | --- | --- |
| 工作区成员 | `ctx.workspaceRegistry`；`get(id)`、`list()`、按规范路径精确查找的 `resolveByPath(path)`（`packages/workspace/workspace/src/index.ts:140–143,380–403,649–662`）。`Workspace` 有 `id`、`path`、`sessionIds`、`attachSession`、`detachSession`（`packages/workspace/workspace/src/types.ts:69–126,142–158`）。新增 attach 校验创建时 header cwd 等于工作区根路径；已有成员在目录丢失时仍可保留（`packages/workspace/workspace/src/entity.ts:110–116,123–163`；`packages/workspace/workspace/src/index.ts:273–276`）。 | 按实际子会话查询唯一权威成员、所属环境和成员版本；原子的派生成员登记与版本化变更通知。`resolveBySession`、`defaultEnvironmentId`、`environments` **当前基线未包含 / 需在目标 DSH 0.4 Host 核验**；基线 `sessionIds` 不是可用目录或环境包含的证明。 |
| 实时 cwd 与生命周期 | 不可变 `SessionHeader.cwd` 为创建目录，`parentSession` 可指子代理、旁支或回退来源（`packages/core/session/src/types.ts:95–134`）。`workingDirectory.get(session)` 读提交投影，无 I/O；`host(session)` 读执行主机；`workspace-root/change` 记录 Host 变更，旧 `working-directory/change` 被读取方忽略（`packages/session/working-directory/src/index.ts:66–98,171–191,243–266`）。本地派生复制父 header cwd 和 lineage（`packages/subagent/subagent/src/child-agent.ts:133–149`）；`subagent/start` / `subagent/end` 和 `SubagentRunInfo` 为观察面，包含 `runId`、直接父会话、子 ID 和 `local`，并不声明工作区授权（`packages/subagent/subagent/src/index.ts:129–146`；`packages/subagent/subagent/src/types.ts:99–125`；`packages/subagent/subagent/src/manager.ts:1090–1149`）。 | 使用经核实的实时 cwd 而非 header 推断，提供与首轮模型调用排序的准入屏障；把 UI 选中的父任务关联至 Host 实际创建的子实例，不把观察事件当作授予接口。 |
| MCP 挂载、注册 | `ctx.mcpClientHost.mount(config)` 返回一个 `McpServerInstance`，提供 `ready`、`dispose()`（`packages/mcp/mcp-client/src/host.ts:25–41,85–105`）。其 `McpConnectionStatusHandle` 有 `current()`、`closure()`、`onChange()`、`registers(definition)`；后者按 `ToolDefinition` 对象识别，状态单元内部可跟踪同定义的多个注册（`packages/mcp/mcp-client/src/status.ts:13–42,55–85`）。 | 对真正选中的注册与执行作用域提供 `connectionKey`、`generation`、`toolName`、`publicName`、注册实例身份及有效性。`registers(definition)` 是可复用的局部身份依据，不是包含插件记录键、代次和调用侧注册槽位的完整证明。 |
| 失效与同步 | MCP client 收到 `tools/list_changed` 回调即排队重同步；基线允许列表获取失败时保留旧注册（`packages/mcp/mcp-client/src/connection.ts:372–379,415–432`；`packages/mcp/mcp-client/src/tools.ts:160–182,268–291`）。`tools/change` 为一般注册变更事件，不带归属或代次，且并不覆盖被包含注册表后来发生的所有变更（`packages/core/tools/src/events.ts:50–64`）。 | 在异步刷新前停止接受旧代次委派；对注册、目录、记录和策略版本发布可校验的失效/提交信号。保留定义、收到通知或看见连接 `connected` 都不能恢复委派。 |
| 可见性与执行 | `agent.ctx.tools.restrict()` 遮罩继承项，不遮罩本作用域自有注册/包含项；`ctx.tools.get(name, scope)` 按作用域读定义；`tools.guard()` 在通用策略/审批之后检查（`packages/core/tools/src/index.ts:262–295,366–375,578–599`）。`ToolExecution` 有可选 `agent`、捕获的 `definition`；流水线在派发时核对定义身份（`packages/core/tools/src/contracts.ts:249–279,311–323`；`packages/core/tools/src/pipeline.ts:125–144,323–330,390–396`）。 | 委派专用的子视图及所有受管 MCP 派发路径上的最终验证；同步/身份不明时保持隐藏并禁止执行。`guard` 未拒绝表示此 guard 未拦截，不构成许可或已消费凭证。 |
| 用户授予、审计 | 已有 `subagent/start` / `subagent/end` 和工具执行的身份载体；以上链路未证实结构化用户委派的签发、原子消费与 owner-only 诊断。插件当前 slash 激活通过参数 `sessionId` 找当前会话 Agent 后执行业务校验（`lib/slash-catalog.js:291–328`），并非跨会话签发。 | 认证 owner 的结构化显式确认、父任务和实际子实例绑定、一次状态提交、去重/撤销及仅 owner 可访问的脱敏诊断。 |

## 2. Workspace Membership & Containment

1. Host **MUST** 用运行时实际 `childSessionId`（以及适用时实际 `childAgentInstanceId`）查询唯一、当前、已提交的成员关系，再验证该子会话的实时 cwd 位于**该成员所绑定**的环境目录中；父会话也须仍属于 `grant.workspaceId`，目标连接必须属于/适用于该工作区。`resolveBySession(childSessionId)` 是候选接口，不是把路径回查包装为成员关系。若目标 Host 使用 `defaultEnvironmentId`，默认环境也须由 Host 证明是当前绑定的环境；多工作区共享目录不改变唯一归属。
2. Host **MUST** 在同一经证明的文件系统/执行主机身份上读取 cwd、验证目录仍存在，并按平台做物理规范化（包括 symlink/junction）和路径分量级包含检查：根目录本身或其真实后代。禁止简单字符串前缀、仅大小写折叠、父 `parentSession`、相同 cwd、最近项目、旧 header、默认 cwd 或缓存足迹作为成员/包含证明。运行位置不可核验、目录缺失或脱离环境、归属多解、源状态已失效时均拒绝。
3. 若产品允许派生时自动绑定，Host **MUST** 在子首轮推理、工具目录或 MCP 执行可用之前完成原子准入：分配实际实例 → 核验父任务及目标环境 → 登记子成员和版本 → 发布已提交的成员变更 → 完成该实例的遮罩/执行屏障。原子性指安全边界看不到部分提交；监听器到达不等于同步已验证。登记或同步失败时，Host 可继续无委派的子任务，但不得暴露或执行委派 MCP，不得由插件按父关系补登记。外部 provider 或主动恢复子任务如不能提供同等屏障，默认拒绝委派。
4. Host **MUST** 在成员迁移/删除、cwd/执行主机变更及子实例终止时失效相关快照，并在派发前用当前版本重验；通知只用于尽快更新视图。目标 Host 需证明提交顺序、重订阅与漏事件恢复；在同步不确定时不能保留旧权限。现有插件环境分支使用候选接口，旧兼容分支允许路径回退（`lib/live-workspace.js:35–66,110–134`）；这两段不能替代本契约的权威成员与实时物理验证。

## 3. Registration Owner Proof

生产接线 `createLazySpawnController` 设置 `allowNameOnlyRegistration: true`，未注入 `getRegistrationOwner`（`lib/index.js:532–554`）。控制器区分 `generation-bound` 与 `name-only-unverified`，后者存在普通激活的兼容分支（`lib/lazy-spawn.js:794–863,1607–1625`）。**可信委派禁止走兼容分支**：唯一名称、前缀、发现缓存、醒来前后名称差值、活跃状态或旧授权都不构成 owner proof。

| `ownerProof` 字段 | Host MUST 保证 |
| --- | --- |
| `proofMode` | 固定 `verified-owner`；缺失、未知模式、`name-only-unverified` 一律拒绝。 |
| `connectionKey`、`generation` | 对应唯一连接记录绑定的 Host 实例及当前注册代次；由受信记录与挂载过程建立关联，不从命名推导。|
| `toolName`、`publicName` | 分别为实际发往该 MCP 实例的原始工具名和该作用域中解析到的公开名；精确匹配，不接受通配。`toolName` 若不单独传输，必须由 Host 依据当前证明的注册实例权威映射，不从公开名前缀推导。 |
| `registrationIdentity` | 作用域内被选中注册的对象身份，或仅由 Host 签发并可失效的不可伪造 token。跨隔离边界时由 Host 在可信端解析/校验。若 `ToolDefinition` 可复用于多个注册，必须额外绑定实际注册槽位或等价身份；不可比较序列化对象的内容来替代实例身份。 |

- `generation` 是委派的安全代次，不等同于连接尝试号、状态时间或插件 lazy epoch。Host **MUST** 在发现连接断开、实例重建/重连、清单变化通知、注册归属或有效配置变更时先废止旧证明，再以不会回用的递增新代次发布重新验证的快照；即使名称相同也不能沿用旧授权。若进程重启不能维持代次单调性，必须先清除旧 grant/proof，并用新的 Host 实例纪元隔离。收到 `tools/list_changed` 后，未验证成功前禁止使用旧注册；失败、超时、丢失事件或撤销不完整均继续 fail closed。
- 同名预注册或断开残留只要导致归属歧义或身份/代次不一致，就 **MUST** 保持不可见和不可执行；不得以卸载已返回、对象仍被查到、同名新注册或匹配 `toolName` 作补救。只有 Host 确认实际被选中的新注册及旧注册失效，才可按独立的新授权流程放行。
- 基线的 MCP 调用遇会话拒绝可经 `sendAgain` 在恢复后发送（固定提交 `packages/mcp/mcp-client/src/tools.ts:257–263,295–325`）；委派请求不得自动改投另一代、同名工具或父实例。恢复期间可以重新取证，但不能重放旧的执行调用。

## 4. Trusted Delegation Grant

### 4.1 签发与绑定

仅经认证的真实 owner 用户在**父会话**调用结构化 Host UI / 受信宿主命令，选择「仅委派给指定子任务」，精确选择连接、公开工具和有效期，方可签发。`issuer: "host-user-ui"` 指 Host 的用户通道来源，也适用于证明同等用户意图的宿主命令；字段值不能由调用者自证。普通自然语言（含用户发在对话中的文字）、父模型/子模型参数、工具输出、提示词、历史重放和普通会话激活不得触发签发。Host 从已认证上下文取 owner、父会话、父任务，从调度器取目标实例，拒绝模型自填的目标 `sessionId`。未创建子实例时可记录用户意图，但不能消费；只能由 Host 把该意图一次地绑定到已选择任务的实际直接子实例，不能延用到替换实例或恢复后新实例。

| 字段 | 约束 |
| --- | --- |
| `grantId`、`issuer`、`ownerPrincipalId` | Host 生成不可复用的许可标识；`issuer: "host-user-ui"`；`ownerPrincipalId` 取认证主体。标识不是 bearer credential，不出现在模型可见参数、提示词或结果。 |
| `workspaceId`、`parentSessionId`、`parentTaskId` | 签发时绑定权威工作区、父会话、父任务。父任务指 Host/调度器认可的任务标识，不是模型提交的任意字符串；目标必须是该父任务选择的直接子任务。可信 Host 内部绑定 **MUST** 同时记录实际的 `parentAgentInstanceId`，不由模型传入，也不暴露给子会话。Host **MUST** 在唤醒前、唤醒后及每次最终派发前按该实例标识复查，即使父会话 ID 未变，父实例已替换或身份不可核验也须拒绝。 |
| `childAgentInstanceId`、`childSessionId` | Host 验证实际实例身份并关联真实子会话；仅 `childSessionId` 不覆盖同一会话的冷恢复或实例更换。 |
| `connectionKey`、`publicNames` | 一个精确连接和一个非空、去重的确切工具名白名单，无通配、无连接范围隐式扩展。 |
| `issuedAt`、`expiresAt`、`maxUses` | Host 时钟；`issuedAt <= hostNow < expiresAt`，且 `issuedAt < expiresAt`。`grantId` 只可 CAS 兑换一次；`maxUses` 为该 lease 的正有限整数调用上限（`1` 为一次调用），不是 grant 的兑换次数。lease 绑定子实例并受同一有效期和撤销约束，每个新调用独立校验。 |
| `generation`、`recordVersion`、`expectedRevision` | `generation` 是 owner proof 安全代次；冷连接可为 `null`（待绑定），绝不能消费。`recordVersion` 固定用户批准的记录版本；`expectedRevision` 绑定激活前的可信目标会话修订以检查并发写入。Host 和插件通过 CAS 验证该前置版本并记录本次提交产生的修订，不得将激活自己的版本推进误判为第三方改写，也不得静默接受外部推进。 |
| `delegatable`、`replayable` | 固定 `false` / `false`。子 → 孙、复制、跨会话/工作区、过期、撤销、实例替换、同一调用重复投递均拒绝，不可变成父会话或全局激活。 |

### 4.2 准入、同步与消费

- Host 和插件先检查父任务/子实例、工作区成员及包含、记录与版本、模式、精确只读工具范围、治理、既有会话 allowlist 和 stdio 限制，取其交集而非覆盖其他限制。缺失或不可核验的输入不触发 wake 或子作用域扩张；已有普通会话权限不升格为委派许可。冷连接仅能为已验证的明确许可触发唤醒，唤醒结束并不代表可调用。
- 提交前重新读取全部动态条件，核验全部选中工具的 `verified-owner` 证明。单一 CAS 事务验证未消费 grant、记录、实例、Host/插件实例纪元和预期修订，并一次性消费 grant、建立作用域内待同步的 lease。冷启动提交 **MUST** 核验可信 `wakeTicketId`、本次唤醒预期代次（`expectedWakeGeneration`）和注册来源归属（registration provenance）均与该次授权唤醒匹配，才可在同一兑换事务中将 `generation` 从 `null` 绑定为经核验的代次并写入 lease，不得修改用户批准的范围或自动重绑。即使授权唤醒尚未超时，也 **MUST** 拒绝由无关重连或其他请求抢先注册的代次，不予绑定。无论冷暖，须确认会话视图和调用守卫对同一提交有效才放行。同步失败或不明时阻断执行、撤销本事务新增激活和 grant/lease、保留或收紧遮罩、返回错误；不得清理并发赢家的独立激活，也不得退回未消费状态。
- 在**每次**实际 MCP 发包前，Host 从可信执行上下文而非参数读主体、工作区/cwd、所选注册与实时版本，重验 lease、有效期、撤销、余量、治理、同步和确切作用域。在与失效操作同一串行化边界内，拒绝重复的 Host 调用身份、原子扣减余量并许可本次派发；已许可次数不因失败或超时回补，同一调用不得自动重投。记录、代次、cwd 或实例等已失效后不得发生新派发。已发包调用尽力取消或丢弃过期结果，不声称能回滚服务器已产生的副作用。

## 5. 执行边界与可选进程层隔离

| 边界 | 能/不能证明 |
| --- | --- |
| 模型不可见、不可调用（最低要求） | 子会话遮罩覆盖直接名、目录/提示、加载器、程序化工具发现与嵌套调用；`tools.guard`（或同等 Host 强制策略）阻止直接、间接、缺主体与陈旧声明的调用。遮罩须正确处理子作用域自有项，不仅依赖现有 `restrict()`；最终检查放到受管 MCP 派发边界，所有路径（包括非模型入口）均不得绕过。插件现有会话注入包含遮罩刷新和按 `execution.agent` 的 guard（`lib/session-injection.js:354–405,426–442`），但不是本契约所要求的注册对象/许可最终复核。此模式仍可共享父 Host 的 transport、进程与凭据持有者。 |
| 父进程层完全隔离（可选、更强） | 由 Host 以子实例为域独立配置、启动、运行与销毁 MCP 执行实例。不得复用父使用的进程、transport、客户端会话、注册槽位或不应共享的凭据/环境；子 teardown 须独立，远程 transport 若无法保证所承诺的隔离范围也不能声称满足。仅有会话遮罩、独立连接名称、独立 Fiber 或按代理 guard 都不足以证明父进程层完全隔离；请求此级别但 Host 不能证明时，拒绝该隔离请求，不能静默降级。 |

## 6. Owner-only 脱敏诊断

细分原因仅可投递到**认证 owner** 的 Host 界面或等效鉴权通道；输出契约固定 `visibleToChild: false`。不得进入子会话日志、系统提示、工具结果、模型可读事件或可通过 IPC/订阅枚举的接口。子侧只保持无条目或返回通用不可用，不区分隐藏目标是否存在。即便是 owner 通道，也只提供必要阶段、稳定原因码和受限关联信息；不得附带完整 cwd、隐藏项目名、连接 key、配置、凭据、原始异常或上游原文。

| 阶段 | Owner-only reason code | 典型条件 |
| --- | --- | --- |
| 成员与环境 | `workspace-unresolved` | 权威成员、实时 cwd、包含或执行主机无法证实。 |
| 记录 | `record-missing` | 记录缺失、不可读或记录版本已非签发时的版本。 |
| 模式 | `mode-incompatible` | 当前注入或生命周期模式不允许该委派。 |
| 注册证明 | `owner-proof-unavailable` | 无验证 owner、同名歧义、注册已失效或代次不符。 |
| 唤醒 | `dormant-not-woken` | 合规唤醒未能达到可取证状态。 |
| 政策 | `governance-denied` | 治理规则或许可/主体校验拒绝。 |
| 同步 | `sync-unverified` | 目标修订变化、遮罩/执行同步未完成，或无法验证提交。 |

## 7. 开放问题与目标运行时核验

1. 核验目标 DSH 0.4 Host 的 `resolveBySession`、`defaultEnvironmentId`、`environments` 真实类型、唯一成员语义、环境选择和提交事件；验证派生首轮前绑定、cwd/执行主机变更、目录丢失/恢复、共享根目录及 Windows junction 行为。如果这些字段不存在，可实现语义等价的 Host 接口，不能回退至路径推断。
2. 核验插件加载路径是否能拿到实际实例的注册证明，尤其是 `ctx.loader`、on-demand、同名替换、断开残留、`tools/list_changed` 及 HMR/重启。验证通知与最终派发共享安全代次，证明旧请求不能通过恢复路径跨代重发。
3. 核验面向 owner 的认证 UI/宿主命令与权限检查、父任务到实际子实例关联，以及撤销、重试、并发消费、冷启动 CAS 和重放隔离。明确远程/外部 provider 和强隔离模式何时不受支持。
4. 以配套测试矩阵分别观察子模型实际视图、对 MCP 实例的实际派发和 owner 诊断通道；不能用 UI 状态、工具注册名称或 `subagent/start` 代替运行时证据。当前是规范与静态基线核查，未执行目标 Host 的验收，也未验证安装环境。
