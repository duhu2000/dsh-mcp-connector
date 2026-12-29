# Host + 插件双侧可信委派：主规范与插件侧契约

状态：**拟议规范，尚未实现**。下文“现有行为”只陈述工作树源码证据；“必须”描述拟议委派路径，不代表现有版本具备该行为。

- [Host 侧契约](./trusted-subagent-mcp-delegation-host-contract.md)
- [验证与验收](./trusted-subagent-mcp-delegation-tests.md)
- [机器可读契约](./trusted-subagent-mcp-delegation.contract.json)
- [现有按会话启用说明](../SESSION-TOOL-INJECTION.md)

## 目标与非目标

用户在可信 Host 界面明确确认：让指定任务中的指定子会话实例，在有限时间内使用某条 `session` 连接下已核实为**只读**的精确 `publicName`。Lead（父会话）自身不挂载、不激活目标连接来获得业务工具，不必持有目标工具 schema；用户也不必逐一打开子会话执行 `/mcp`。按需唤醒仍可能在 Host 的共享注册表中注册工具，但委派只对获准的 child 实例新增可见性、查找和执行权限，不授予 Lead、兄弟会话或后续同名实例。进程级隔离不属于首期承诺。

委派不是身份继承、连接配置变更或业务调用预批准。不放宽 `auto-mcp-activator` 对后台、子会话输入的限制；不从模型、工具结果、网页、文档、父代指令或 `confirmed: true` 认定用户授权；不私调本地 HTTP，不向模型开放裸 `wake`，不修改或绕过 `session-allowlist`、`stdioRestrictions`、治理 `deny` 或 Host 原有审批。连接、分组、前缀和通配符不能代替用户确认的精确工具列表。

## 现有行为：源码已证实

| 观察 | 源码证据与含义 |
| --- | --- |
| 连接未出现在当前会话目录 | [`lib/index.js:3214–3218`](../../lib/index.js#L3214-L3218) 先排除 `enabled === false` 或不满足 `connectionVisibleInWorkspace` 的记录；[`lib/index.js:6676–6682`](../../lib/index.js#L6676-L6682) 再要求 `injectionMode === 'session'` 与 `sessionRecordReady`。后者要求无 `stdioRestrictions` 且无 `pendingAccess`；策略或记录不可读、陈旧或待完成限制等均可触发后者（[`lib/index.js:3084–3094`](../../lib/index.js#L3084-L3094)）。未知工作区只保留全局可见连接（[`lib/connection-scopes.js:133–136`](../../lib/connection-scopes.js#L133-L136)）。因此缺席本身既不是“休眠”，也不是“工具数为零”。 |
| 同目录并不授予同项目权限 | 环境模式用 `resolveBySession` 找到会话所属工作区，校验已提交的成员快照（如存在），再校验实时 cwd 落在该工作区默认环境的目录资源内；快照否认成员时拒绝，新成员仍须等注册表确认。不会用 `parentSession` 或共享路径推定归属（[`lib/live-workspace.js:39–66`](../../lib/live-workspace.js#L39-L66)、[`110–135`](../../lib/live-workspace.js#L110-L135)、[`185–199`](../../lib/live-workspace.js#L185-L199)、[`243–258`](../../lib/live-workspace.js#L243-L258)）。后段代码另有旧版目录回退，不能套用到环境模式，也不能代替拟议委派要求的 Host 可信工作区绑定。 |
| `toolCount` 与 `revision` 都不是授权凭证 | `toolCount` 统计当前 Host 实时已观察、按现有规则映射到该记录且治理允许的工具，不是缓存总数，也不证明真实注册归属。`revision` 是 Agent 实例的激活状态版本，默认 `0`，不是工作区、连接记录或注册代次凭证（[`lib/session-injection.js:116–134`](../../lib/session-injection.js#L116-L134)、[`611–670`](../../lib/session-injection.js#L611-L670)）。 |
| 模型元工具不能打通冷连接 | `search` 浏览最后成功缓存，并单独标明 Host 是否观察、是否能激活；`preview-activate` 和 `activate` 不唤醒，激活计划拒绝 deferred、waking 及未观察到的工具。`mcp_connector_session_tools` 的运行时动作名单也没有 `wake`（[`lib/index.js:6689–6766`](../../lib/index.js#L6689-L6766)、[`6915–6947`](../../lib/index.js#L6915-L6947)、[`lib/session-injection.js:466–508`](../../lib/session-injection.js#L466-L508)、[`lib/tools.js:649–651`](../../lib/tools.js#L649-L651)、[`678–690`](../../lib/tools.js#L678-L690)）。`session` 的默认进程模式是 `on-demand`，但工具注入模式与进程生命周期是两回事（[`lib/process-mode.js:1–12`](../../lib/process-mode.js#L1-L12)、[`27–65`](../../lib/process-mode.js#L27-L65)）。 |
| 父代消息不是用户确认 | 进入输入来源分类时，受识别的 Host 上下文先归类为 `context`；带 `session.header.origin` 的其余候选会归类为 `background`。`auto-mcp-activator` 仅处理被认定为 `interactive` 的输入（[`lib/auto-mcp-intent.js:16–28`](../../lib/auto-mcp-intent.js#L16-L28)、[`lib/auto-mcp-activator.js:202–213`](../../lib/auto-mcp-activator.js#L202-L213)）。 |
| `session-allowlist` 独立生效 | 带名单的记录及异常模式不能作为普通 `session` 记录处理；保护态仅匹配 Host 执行 Agent 的精确 ID，缺失或身份不一致、名单损坏均拒绝，不从父级或工具参数补证（[`lib/session-allowlist.js:1–41`](../../lib/session-allowlist.js#L1-L41)、[`lib/session-injection.js:481–484`](../../lib/session-injection.js#L481-L484)、[`426–439`](../../lib/session-injection.js#L426-L439)）。 |
| 关键冲突：现有接线不提供真实注册归属 | 生产构造 `createLazySpawnController` 时设置 `allowNameOnlyRegistration: true`，传入名称读取但未注入 `getRegistrationOwner`（[`lib/index.js:532–558`](../../lib/index.js#L532-L558)）。有 owner reader 时按 `connectionKey + generation` 比对；无 reader 时特定条件下允许 `name-only-unverified`，不把它标为 owner proof（[`lib/lazy-spawn.js:792–843`](../../lib/lazy-spawn.js#L792-L843)、[`1607–1627`](../../lib/lazy-spawn.js#L1607-L1627)）。工具名唯一、匹配前缀或新出现，都不证明当前代次的注册归属。 |
| 提交后同步失败不会自动回滚 | 现有 `activate` 先写激活项并增加 `revision`，再尝试刷新遮罩和读取状态；同步不明可返回 `partial`，但该分支不会自动撤销提交。模型元工具包装层提示“请勿重复操作”，不是回滚保障（[`lib/session-injection.js:677–723`](../../lib/session-injection.js#L677-L723)、[`lib/index.js:6759–6770`](../../lib/index.js#L6759-L6770)）。 |

### 目标运行时仍需确认

- 部署中实际加载的插件构建、Host 版本与契约能力；是否存在可用于当前注册实例的真实 owner reader，以及能否在推理和执行边界强制失效。不能仅用版本号或源码推定。
- 目标 child 是否已初始化、是否仍是同一实例；父子是否属于同一有效任务，Host 的成员关系、默认环境和实时 cwd 在请求时是否一致；先确认这些，不能用相同路径补证。
- 目标连接在 child 视图中缺席究竟由哪个过滤条件导致；若可见，分别确认缓存候选、运行状态、实时 `toolCount`、精确工具 `hostObserved` 与归属证明，不把其中任一项当作另一项的证据。
- 真实环境中是否出现启动超时、晚到注册、遮罩同步不明、审批拒绝或策略变化；是否能完整阻断后续执行。先采集 owner-only 脱敏诊断，不从既有现象预设原因。

## 插件侧最小改造

从 [`lib/slash-catalog.js:291–335`](../../lib/slash-catalog.js#L291-L335)、[`397–457`](../../lib/slash-catalog.js#L397-L457) 抽出内部“授权检查 → 有条件唤醒 → 复查 → 提交”服务，合并手动 slash 路径的重复检查（[`lib/slash-mcp.js:563–607`](../../lib/slash-mcp.js#L563-L607)）。slash、现有 web 操作和未来可信委派使用同一检查核心，但由各自入口提供授权上下文与策略；不得把现有 web 入口接收的 JSON `sessionId` 当成委派授权（[`lib/web.js:617–652`](../../lib/web.js#L617-L652)）。手动兼容路径与严格委派策略必须隔离；共享核心不意味着共享授权来源，也不得新增模型可调用的启用或唤醒入口。

Host 适配器须验证真实用户确认并向插件传递不可由模型或请求体自行构造的可信上下文，绑定 Host/插件实例、用户确认、父子实例、任务、工作区、连接记录、精确工具集与到期时间。父代可提出请求，不可签发授权；用户确认前不得异步启动连接或启用工具。对不存在、跨工作区与不可见的对象使用同类对外拒绝，不泄露其存在性；仅经认证的 owner 诊断可区分原因。授权不以客户端 `confirmed`、自报 session ID 或直接调用旧路由兑换。

严格委派只接受 `issuer="host-user-ui"`、`delegatable=false`、`replayable=false`。字段值本身不证明来源，须由 Host 信任边界验证。child 不得再委派；Host 在比较并交换（CAS）的激活事务中仅消费一次授权，查询原事务结果不算再次提交。授权的派发预算 `maxUses` 为正安全整数；冷连接的 `generation` 可先为 `null`，通过复查后仅能在提交时原子绑定一次，不得以未绑定的代次启用或执行。

### 唤醒前后检查

对同一组经用户确认的精确工具，唤醒前与唤醒后采用同一检查清单。唤醒前只准登记候选并保留启动所需的预期代次；尚未注册的项没有注册归属证据，不得投放给模型或派发。唤醒后及提交边界必须逐项取得证据；已经就绪、不需要唤醒的连接也必须走相同复查。

| 检查项 | 唤醒前 | 唤醒后及提交前 |
| --- | --- | --- |
| 身份、任务、TTL 与实例 | 验证 Host 上下文、用户确认、任务关联和有效期；记录真实的 parent/child 实例、状态与 Host/插件实例。 | 重解并确认相同实例仍存活；相同 session ID 但实例已替换、任务已结束、授权已撤回/过期，均拒绝。 |
| 工作区绑定与记录 | 校验 Host 工作区成员关系、实时 cwd 及连接工作区绑定；读取启用状态、当前记录版本/引用及绑定版本。 | 重新查询同一作用域和记录版本/引用；更换记录后恢复原值也视为变化，不刷新原许可的基准。 |
| 策略及生命周期 | 仅接受已启用且严格为 `session` 的记录和经可信策略确认的只读工具；拒绝 `session-allowlist`、孤立/损坏名单、`stdioRestrictions`、`pendingAccess`、治理 `deny` 或无法验证的策略。判定是否可由现有 `processMode` 路径唤醒；不得修改设置。 | 重新核对所有限制和允许的进程状态。许可不替换审批；执行时 Host 审批与治理仍可拒绝。 |
| 精确工具、前缀与注册归属 | 逐个验证该连接候选及 `toolPrefixConflicts`，使用完整记录集检查冲突；同名现有注册无可验证归属时拒绝。已观察到的项必须有 Host owner proof；真正休眠的项必须能确定本次唤醒使用的代次，不能把缓存视为证明。 | 重新读 Host 实时注册表及其归属；每个精确 `publicName` 都须无冲突，且 owner 对应同一 `connectionKey + generation`，`registrationIdentity` 与实际选中的唯一注册一致。若冷唤醒产生新代次，只接受归属于本次被授权唤醒的代次，不能接受无关重连或较晚请求的代次。 |
| `revision` 与提交 | 获取 child 当前激活状态和有效 `revision`，捕获包含工作区、记录与注册快照的事务基准；`revision=0` 只在可信状态中可用。 | 在受保护的提交边界比较唤醒前 `revision` 与其他绑定。状态冲突或无法确认即拒绝；不读取新版本后偷偷重试。 |

**真实归属证明为硬门槛。** 委派模式只接受 `proofMode="verified-owner"`，严格禁用 `allowNameOnlyRegistration` 兼容验证：缺失、异常或过时的 `getRegistrationOwner`、代次未知、`name-only-unverified`、仅由前缀/缓存/名称集合推得归属，均不得提交。若用户确认后发现任一工具不满足条件，按已确认精确集合整体拒绝，不擅自扩大或替换目标。相同请求重投只能由 Host 核对同一上下文和事务结果；不能重复启动、续期或把失败许可恢复为可执行。过期/取消的尝试不能被另一尝试的晚到注册补齐。

```mermaid
flowchart LR
    A["等待 Host 用户确认"] --> B["校验上下文与捕获基准"]
    B -->|休眠且可唤醒| C["受控唤醒（仍不可执行）"]
    B -->|已就绪| D["全量复查与注册归属证明"]
    C --> D
    D --> E["暂存提交与遮罩同步（仍不可执行）"]
    E -->|同步验证且绑定仍有效| F["许可生效（下一推理边界可见）"]
    E -->|同步失败或不明| G["阻止执行并撤销本次变更"]
    B -->|拒绝或失效| H["拒绝或终止"]
    C -->|超时或失效| H
    D -->|复查失败| H
    F -->|生命周期失效| G
    G --> H
```

### 同步失败与回滚

1. **`block-execution`：先关执行门。** 暂存提交可能影响内存激活状态和遮罩；执行 guard 必须在整个窗口拒绝依赖本次许可的派发，包括已暴露 schema 或上一轮持有工具描述的调用。只有 Host 确认目标 child 的遮罩已同步到同一提交版本，且当前所有绑定仍有效后，才可放行。若无法证明 guard 可用或能覆盖此路径，不开启委派。
2. **`revoke-added-activation` 与 `revoke-delegation-grant`：只撤销本次变更。** 同步结果缺失、异常或不匹配时，先立即阻止执行，再撤销本次新增的激活项与委派许可；已被本次覆盖的独立激活来源不得被误删或延长。回滚使用事务标识与版本核对，不倒拨 `revision`，不覆盖同时发生的另一笔激活、撤销或更严策略。若也无法确认回滚，以执行拒绝为准，不解除隔离。
3. **`retain-or-tighten-deny-mask`：保留或收紧 deny。** 标记 `partial` / `sync-unverified` 并记录已阻断、回滚确认与否。遮罩或状态重查只用于核对或收紧，不复活失败许可。独立审批与既有执行 guard 仍适用（现有 guard 见 [`lib/session-injection.js:426–441`](../../lib/session-injection.js#L426-L441)）。
4. **`return-error-status`：不得静默成功。** 同步不明确就不能报告已激活，不能靠调用方遵守“不要重试”。在途请求若已过最终派发检查，无法保证撤回；后续推理、查找和派发必须遵循最新状态。成功也只保证下一次模型推理边界的可见性，不改写已构造的 Prompt。

每次实际派发前，Host 与插件从可信执行上下文重验接收实例、任务、工作区、记录、精确工具、当前注册身份与代次、授权有效期、同步、只读和现有策略。Host 须在失效判定的同一串行化边界内核对剩余额度、按可信调用身份去重并扣减；失败或超时不补回已经准许派发的额度。注册变更或恢复不能把已获准请求自动转投另一代；关联状态不能核验则拒绝。发现或可见性刷新不能替代派发检查。

审计只保留核验所需的事务关联、获准目标、有效期、状态/原因和变更结果；关联信息仅供获授权方查看。不记录用户原文、业务参数或结果、凭据、私有路径或工具 schema。owner-only 诊断码包括 `workspace-unresolved`、`record-missing`、`mode-incompatible`、`owner-proof-unavailable`、`dormant-not-woken`、`governance-denied`、`sync-unverified`，均为 `visibleToChild=false`。child 仅看到不泄露连接存在性或策略细节的通用结果。

## 生命周期与失效

下表适用于委派态和处理中事务；失效事件必须立即使后续派发 fail-closed，不能只等计时器、界面刷新或下一轮同步。失效即终止委派，不因切回、重连或重启自动恢复。取消委派不等同于卸载共享连接。

| 事件 | 必须执行 |
| --- | --- |
| TTL 到期 | 从 Host 用户确认发出的期限计算；启动耗时不得顺延。执行边界检查到期，清理临时激活与许可。 |
| 任务结束、失败或取消 | 关闭该任务的全部委派与待唤醒尝试，清理其激活项；相同任务标签不能续用。 |
| 用户显式撤销 | 先阻止后续派发，撤销对应许可及其激活项，再同步遮罩；竞态按拒绝优先处理。 |
| 切工作区、成员关系或环境改变 | 终止旧绑定，不能按相同 cwd 或相同父会话继续使用；切回也须重新确认。 |
| 记录、连接绑定或相关策略变更 | 旧记录/版本失效即终止；恢复原值不复用许可，治理 `deny` 与其他限制立即生效。 |
| 连接重连、注册替换或代次变化 | 旧 owner proof 失效；按新代次重新获得许可与证明，不把重连等同于相同注册。 |
| child 或 parent 停止或实例替换 | 关闭关联许可和待处理请求；新实例即使 session ID 相同也不继承。 |
| 超时后注册晚到 | 丢弃该尝试的成功信号；保持本次委派不可执行。若需使用晚到工具，必须独立确认当前注册归属并走新的授权流程，不能靠现有兼容提升路径续用事务（现有晚到处理见 [`lib/slash-catalog.js:370–392`](../../lib/slash-catalog.js#L370-L392)）。 |
| Host 或插件重启/重载 | 作废旧实例上下文与许可；启动默认拒绝，不从审计、缓存、会话历史或恢复的注册中重建权限。 |

## 分阶段落地与兼容

| 阶段 | 内容 |
| --- | --- |
| Phase 0 | owner-only 只读诊断：核对实例、作用域、过滤原因、观察与归属能力、生命周期、遮罩和版本；不触发唤醒、注册、授权或改配置。 |
| Phase 1 | Host 提供真实的注册归属与 `getRegistrationOwner`；插件抽离内部服务并验证严格拒绝、竞态和回滚，不开放用户委派入口。 |
| Phase 2 | 接入结构化用户委派 UI、Host 可信上下文及生命周期与审计；在能力齐全且双侧验收通过时才开放。 |
| Phase 3 | 可选连接进程层实例隔离。独立评估资源、重连及归属语义，不替代会话派发门禁。 |

`0.2.136-picker-lazy.2` 与旧版 Host 可继续使用现行受支持的手动 `/mcp`。发现缺少任一契约能力（尤其真实归属、可信用户确认、实例绑定、同步确认或执行拒绝）时，**停用委派入口并默认拒绝**，不自动降级为手动模式、不改连接设置。能力判断以运行时合约核验为准，不以版本号代替。回退时先撤销现有委派，再关闭委派入口；不改动独立的手动授权状态。

### 当前过渡方案的边界

仅对于目标 child 中已可见、已就绪且真实注册归属可核实的精确工具，可按既有受支持方式由用户显式确认操作。这不是无人值守委派；模型 `search` 返回缓存、Lead 能看见工具、手动界面能列出连接或名称看起来唯一，都不能替代上述条件。对现场未证实的缺席或休眠连接，不能承诺无人工打通；先由 owner 诊断，缺少证据时保持不可用。

## English Summary

The proposed contract lets an authenticated user delegate exact, verified read-only MCP tools on a `session` connection to one live child instance for a bounded task and TTL. The lead gets no tool activation. Background messages, model input, cached names and name-only registration are not authorization or owner proof.

The plugin shares internal authorization, wake and recheck logic with existing entry points, but trusted delegation requires verified Host context and live `connectionKey + generation` ownership for each target. It rechecks identity, workspace, record, policy, child revision and registration before committing; existing restrictions and Host approval remain authoritative. Pending or failed synchronization must deny dispatch, revoke the transaction's grants and report a partial or unverified outcome. Expiry, revocation, replacement, reconnection, timeout and restart never revive a grant. Missing capabilities disable delegation without changing supported manual `/mcp` behavior.
