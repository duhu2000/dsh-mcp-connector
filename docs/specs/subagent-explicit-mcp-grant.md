# SDD：Subagent 显式 MCP 工具授权（v1 · 范围 1A：仅主会话 `/mcp --sub` 命令）

- **状态**：Draft（已按 `astra-sdd-review.md` 逐条闭环，待实现 + `astra` 复审；本文件只是 SDD，不改业务代码）
- **基线**：`upstream/main` @ `9cf02f4`（worktree `feat/subagent-explicit-mcp-grant` HEAD 同为 `9cf02f4`；已含 `#329`/`#330`/`#401`/`#406`/`#410` 等）
- **v1 范围（已拍板 1A）**：只做两条主会话 slash 命令——`/mcp --sub <sessionId> <server|@领域...>` 与 `/mcp drop --sub <sessionId> [server|@领域...]`。HTTP 批量接口、浏览器 owner 鉴权、已打开面板勾选同步、面板内缺授权提醒、父 `drop` 联动撤销全部放在 §8 Roadmap（v2），v1 不实现、不新增路由、不改 UI。
- **关联**：`#295`（`/mcp`）；`#399`（`turn-idle`，**未合入** 基线，见 §6）；`#364` 相关 route 不在基线（见 §3.1）。

---

## 0. 结论先读（实现者 60 秒版）

1. **来源**：`source = handler.agent`（`lib/slash-mcp.js:346` 既有取值），绝不接受参数传入、绝不取「可操作/可点击」会话。
2. **目标**：只接受**精确 `<sessionId>`**；不按名称、不做候选列表；必须 live、`header.origin === 'subagent'`、`header.parentSession === source.id`、与 source 同工作区且非自身。
3. **授予集合**（严格单调收窄，**无 `∪ 可操作`**）：`source 当前有效激活 ∩ 治理允许 ∩ 归属 ∩ Host 已观测 ∩ 目标可见/启用/治理允许/session 模式`。`status.active` 不等于治理允许，必须再过 `isToolAllowed`。
4. **已有激活不续期**：只把「新增项」传给 `sessionInjection.activate`（现有 `activate()` 会覆盖已有项 TTL，见 §4.5）；已有项不传、不续期、不喊冲突。
5. **事务**：按连接逐次提交，每次一次 `activate()` 调用（单连接 + `publicNames[]` 数组）；以目标 `expectedRevision` 复核；区分**「冲突未写入」**与**「已写入但同步未知（返回提交版、禁止重放）」**（§4.5）。
6. **撤销**：`drop --sub` 必须成对 `(connectionKey, publicName)` 匹配、双方可见、**空集拒绝且绝不调用 `deactivate` 的空参清空分支**；v1 **不做**父 `drop` 联动子会话（无授予者溯源）。
7. **成功 ≠ 目标可调用**：目标 `toolFilter` 不可读、不预判；实际调用由目标自己的 Host `restrict(toolFilter)` 与执行 `guard` 决定（§3.2、§4.3）。
8. **目标级同步证据**：以目标自身的 `status()`/`activate()` 返回值（`active`/`revision`）+ 新增的目标级 `maskSync` 字段判定，禁止依赖 `visibilityPending`/`affectedNames`/`capabilities().restrictedAgents` 这类跨 Agent 汇总（§4.5）。

---

## 1. 目标与范围

### 1.1 问题
1. `session` 模式、`session-allowlist`（`docs/SESSION-TOOL-INJECTION.md`）、`smart-mode` 均明确禁止父会话向 `subagent`/`fork`/`side` 隐式继承已授权或已准备的 MCP 工具。
2. 用户大量使用「按会话启用」连接时，每次派发 `sub` 都要进子会话敲 `/mcp` 或调外部 HTTP；子会话首轮推理前待工具准备也很繁琐。
3. 需要一个**不可伪造来源**、**严格单调收窄**、**命令级**的最小闭环：主会话可以把**自己当前有效持有**的子集显式下发到直属子会话，并能安全收回。

### 1.2 v1 范围（1A，本次实现）
- `/mcp --sub <sessionId> <server|@分组...>`：主会话向直属 live `subagent` 子会话授予自己当前有效持有的 MCP 工具子集。
- `/mcp drop --sub <sessionId> [server|@分组...]`：主会话撤销子会话中**双方可见且仍由主会话持有**的对应激活；不传选择器时撤销该双方交集中的全部。
- 现有 `/mcp` 全部旧语法与语义**不变**（`/mcp`、`/mcp <selector>...`、`/mcp add <...>`、`/mcp drop [<...>]`、引号与逗号分隔、分组/裸名解析）。
- 必要的**可加性**接口：`session-injection.js` 的目标级 `maskSync` 字段、`activate`/`deactivate` 写后异常的「已提交」标记、`registerSlashMcp` 新增依赖注入（§4.6）。不改任何现有调用方的授权行为。

### 1.3 明确不在 v1（全部在 §8 v2）
- HTTP 批量接口（`session-tool-grant` 等）与浏览器 owner 鉴权；
- 面板 UI（打开面板的勾选同步、缺授权提醒条等）；
- 父 `/mcp drop` 联动撤销子会话；
- `#399`（`turn-idle`）相关联动（未合入，只记待补联测）。

### 1.4 非目标
- ❌ 父 → 子隐式自动继承；❌ 孙子代理（multi-hop）透传。
- ❌ 改写 DSH Host（`app.asar`）；不承诺消除派发首轮竞态（授权只从子会话下一次推理边界生效）。
- ❌ 放宽 `session-allowlist`、Workspace 作用域、治理 `deny`、子代理 `toolFilter`、`always` 注入模式语义。
- ❌ 不读/不改消息正文；不改连接配置、授权存储、外部服务进程。

---

## 2. 安全不变量（Invariants）

- **I1 来源不可伪造**：`source` 只取 Host 传给命令 handler 的 `handler.agent`（`lib/slash-mcp.js:346`）；缺失则报错退出。任何参数、URL、面板状态、工具调用参数都不是来源证明。
- **I2 单调收窄**：授予集合**仅**为
  ```text
  grantSet(connection) = sourceEligible(publicName, record, source)
                         ∩ targetEligible(publicName, record, target)
  其中
  sourceEligible = record ∈ enabledVisible(source)
                 ∧ injectionMode(record) === 'session' ∧ ¬requiresSessionAllowlist(record)
                 ∧ isToolAllowed(publicName, record)                  // 治理允许
                 ∧ recordForPublicName(publicName)?.key === record.key // 归属
                 ∧ publicName ∈ observed                              // Host 已观测
                 ∧ (publicName, record.key) ∈ activeNow(source)       // source 当前有效激活（未过期）
  targetEligible = record ∈ enabledVisible(target)
                 ∧ injectionMode(record) === 'session' ∧ ¬requiresSessionAllowlist(record)
                 ∧ isToolAllowed(publicName, record)
                 ∧ recordForPublicName(publicName)?.key === record.key
                 ∧ publicName ∈ observed
  ```
  **不存在 `∪ 可操作` 或任何“面板可点/用户可操作”替代项**（旧稿已删除，禁止实现时加回）。越界项拒绝/跳过并说明原因，严禁放大权限。
- **I3 身份 Fail-Closed**：目标只接受精确 `<sessionId>`；必须满足 §4.2 全部门槛，任一不满足即同一错误退出、不写任何状态。提交前后复核双方 live Agent **实例对象身份**（`===`），防同 ID 重建 TOCTOU。
- **I4 隔离**：授予/撤销不得改 source 自身激活、子会话的其它独立激活、`session-allowlist`、`always` 连接、治理规则、连接配置、工作区绑定、`smart-mode` 状态。
- **I5 事务与乐观锁**：见 §4.5；空集撤销永不触达 `deactivate` 的清空分支；冲突未写入与已写入同步未知必须可区分。
- **I6 只读 Host 元数据**：只使用 `agent.id`、`agent.session.header`（`id/origin/parentSession/cwd` 等）与既有可见性/治理查询；不读消息事件正文，不猜未核实字段。
- **I7 不预判 toolFilter**：目标 `toolFilter` 不可读（§3.2），v1 不假定可预判、不据此过滤或拒绝；成功只代表 session-injection 状态写入与目标级掩码证据，最终可调用性由目标真实 Host `restrict`/`guard` 生效。

---

## 3. 基线与 Host 元数据实测核查（Step 1）

### 3.1 基线事实（P0-1 闭环）

- worktree `feat/subagent-explicit-mcp-grant` HEAD = `9cf02f4` = `upstream/main`；工作区仅本 SDD 为未跟踪新文件。
- `lib/web.js` 仅有 3 条路由：`/mcp-connector/api`（:484）、`/mcp-connector/events`（:518）、`/mcp-connector/ui`（:538）。
- 基线 `lib/` 中 `session-tool-grant`、`grantSessionTool`、`revokeSessionTool`、`resolveSessionAgent`、`slash-catalog` 检索 **0 命中**。旧 SDD 中 `#364` 的单工具 grant/revoke、slash-catalog、HTTP batch API、响应字段与 `409` 语义**都不在基线**；其中 HTTP/UI 部分整体移入 §8（v2，新增接口必须重新走契约与 astra 审阅）。
- v1 依赖的**现有接口**（均已核实，实现只能在这张表上做加性扩展）：

| 位置 | 现有契约/事实 |
| :--- | :--- |
| `lib/index.js:378-404` | `hostSessionInjection = createSessionToolInjectionController(ctx, { getRecords, workspaceIdForAgent, isRecordVisible: (record, agent) => connectionVisibleInWorkspace(connectionScopes.binding(record.key), workspaceIdForAgent(agent)), isToolAllowed: (name) => hostGovernance.inspect(name)?.policy.effect !== 'deny', describeRecord, logger, t })` |
| `lib/index.js:495-506` | `registerSlashMcp(ctx, { getRecords, getDescriptors, sessionInjection: hostSessionInjection, isRecordVisible: (record, agent) => sessionRecordReady(record) && connectionVisibleInWorkspace(connectionScopes.binding(record.key), workspaceIdForAgent(agent)), isToolAllowed, logger, t })` |
| `lib/index.js:406-412` | `ctx.inject?.(['agents'], agentCtx => agentCtx.effect(() => hostSessionInjection.mountAgents(agentCtx), 'mcp-connector.session-injection()'))`（agents 服务已有挂载点） |
| `lib/index.js:577-579` + `lib/live-workspace.js:37-54` | `workspaceIdForAgent(agent) = liveWorkspace.resolveWorkspaceId(agent, { workspaces: workspaceList() })`；读当前目录并与 `header.cwd` 比对，异常返回 `undefined`（调用方须按不可用 fail-closed） |
| `lib/index.js:2844` | `sessionRecordReady(record)` |
| `lib/slash-mcp.js:309-541` | `registerSlashMcp(ctx, {...})`：`ctx.inject(['commands'], scope => scope.commands.register({ name:'mcp', description, input:{hint}, handler: async ({ rawInput, agent }) => ... }))`，命令描述/hint 在 `:344-345` |
| `lib/slash-mcp.js:267-283` | `parseSlashInput(rawInput)` → `{action:'list'|'activate'|'drop', targets}`；首 token 未加引号时 `add`/`drop` 为子命令，否则为选择器 |
| `lib/slash-mcp.js:65-118 / 150-203 / 240-298` | `tokenizeSelectors`（引号/转义/逗号分隔、未闭合引号与空 token 抛错）；`resolveSelectors`（`server:`/`group:`/`@`/裸名、按 record key 去重保序、未命中 record=null）；`buildCategoryGroups`/`restrictGroupsToRecords`/`toolsByConnection`（最长 serverName 前缀归属、visibleKeys、`isToolAllowed`） |
| `lib/session-injection.js:18-20 / 29-35` | `INJECTION_MODES`；`DEFAULT_SESSION_TOOL_TTL_MINUTES = 30`、`MAX = 30`；`normalizeTtlMinutes` 限有限数且 1–30 |
| `lib/session-injection.js:311-383` | `refresh()`：对全部 live agent 同步 `purgeState` + `installRestriction(denied)`；失败记入按 Agent 的 `visibilityFailures`；`syncing` 重入保护；注册突发用临时 `allow` 层 + microtask 重刷 |
| `lib/session-injection.js:385-401` | `disposeGuard = ctx.tools.guard(execution => ...)`：`session` 工具按 `activationValid(execution.agent, name)`、可见、启用、治理拒绝；`session-allowlist` 按 `isSessionAllowed` |
| `lib/session-injection.js:412-462` | `activationPlan`：先 `scope.visibleKeys`/`isRecordVisible`（`连接不存在或不可见`）、停用、`requiresSessionAllowlist`/非 `session`、归属（`工具 "{tool}" 不属于连接 "{name}"`）**之后**才读 observed（`:440`）；再判观测、治理、TTL；返回 `newPublicNames` 等 |
| `lib/session-injection.js:565-598` | `status(agent, scope)`：按该 Agent 的 `visibleKeys` 过滤有效激活，返回 `{agentId, workspaceId, revision, active[], activeCount, hiddenCount, connections, capabilities, persisted:false}`；`active` 条目含 `{publicName, connectionKey, source, activatedAt, expiresAt}`；observed 读取失败抛错 |
| `lib/session-injection.js:604-624` | `activate(agent, input, scope)`：`input.confirmed === true` 必填；`activationPlan`；`expectedRevision === state.revision` 否则抛 `会话工具状态已变化…`；**对 `plan.publicNames` 全部 `activations.set(publicName, {..., activatedAt: now, expiresAt: now + ttl*60_000})`（已有项也被覆盖续期！）**；`revision += 1`；`refresh()`；返回 `{ ...status(agent, scope), activated: plan.publicNames, nextInferenceBoundary: true }` |
| `lib/session-injection.js:626-651` | `deactivate(agent, input, scope)`：校验 `expectedRevision`；`requested = uniqueNames(input.publicNames)`；`visibleKeys = visibleConnectionKeys(agent, scope)`；删除条件 `requested.length > 0 ? requested.includes(publicName) : connectionKey ? activation.connectionKey === connectionKey : true`——**空输入且无 connectionKey 会清空该 Agent 工作区可见的全部激活**；返回 `{ ...status(agent, scope), changed }` |
| `lib/session-injection.js:653-678 / 680-707` | `forgetConnection`；`disposeAgent`；`mountAgents` 监听 `agent/created`→`refresh`、`agent/disposed`→`disposeAgent`、`tools/change`→`scheduleToolsChangeRefresh`；无任何 `turn-idle` 监听 |
| `lib/session-injection.js:735-764` | 对外 API：`{ refresh, visibilityPending, mountAgents, capabilities, assertAvailable, status, activationAvailabilityMany, previewActivation, activate, deactivate, forgetConnection, inspect(name, agent), dispose }` |
| `lib/host-tool-names.js:35-60 / 63-68` | `readHostToolNames(tools, {t})`：definitions()/view()/visible() 三者之一，失败/不支持抛错；`readAgentRestrictableNames(tools, agent)`：**限制前**名字集合（`tools.names(agent)?.restrictable` 或 `view(agent)?.restrictableNames`，去 `run_code`） |
| `lib/session-allowlist.js:2-11 / 14-40` | `validSessionId`：非空、`value === value.trim()`、无控制字符；`requiresSessionAllowlist` 对孤儿配置 fail-closed 返回 true；`isSessionAllowed` 要求 `agent.id` 精确入 `sessionIds` |
| `lib/smart-mode-prepare.js`（`index.js:7207` 导出） | smart-mode 自己的 `prepare/release` 工具机制；**`--sub` 不调用、不继承**（§4.3 第 5 步） |
| `docs/SESSION-TOOL-INJECTION.md` | 现有会话注入契约文档；**实现时必须同步更新**（新命令、集合公式、drop 语义、`maskSync`/已提交错误标记、v2 边界） |

### 3.2 Host 元数据可读性核查（P0-3 闭环）

核查对象：`E:\Temp\ldc\dsh-upstream-devcheck-20261222\packages\`（上游 `core/session/src/types.ts`、`core/agent/src/*`、`api/session-controller/tests/session-fork.host.spec.ts`、`subagent/subagent/src/*`）与 `lib/host-tool-names.js`。

| 元数据 | 可读性与实际字段 | 结论/规则 |
| :--- | :--- | :--- |
| `ctx.agents.list()` / `get(id)` | `AgentRegistry.list(): Agent[]`、`get(id): Agent \| undefined`（`core/agent/src/index.ts:622-630`），返回 **live Agent 实例对象**（`get` 返回 bare Agent，不是 handle） | 用作目标发现与「同对象身份」复核 |
| live Agent 字段 | 公开接口仅 `readonly id: SessionId`；运行时增补 `options, session, model, inbox, status, ctx`（`core/agent/src/types.ts:16-19`、`runtime-types.ts:190-203`） | **没有 `name`/`label`/`displayName`/`title`**，也没有可公开读的限制层字段 |
| `agent.session.header` 字段 | `version, id, createdAt, cwd?, parentSession?, isSeeded, origin?, delegationDepth?, agentPreset?`（`core/session/src/types.ts:100-148`） | 元数据只来自这里；不读事件 |
| `origin` 枚举 | `SessionOrigin = 'subagent' \| 'side' \| 'rewind' \| undefined`（`types.ts:155`，缺省=普通会话） | **`subagent` 可严格区分**：`origin==='subagent'` 即 subagent 子会话；`side`、`rewind`、`undefined`（普通会话）均拒绝 |
| `fork` 的分类 | 普通 fork 结果 header 的 `origin === undefined` 且 `parentSession === undefined`；**fork 一个 subagent/side 也会得到普通子会话**（`session-fork.host.spec.ts:465-469, 609-623`）；`isSeeded` 只表示“含 fork 继承的事件前缀”（同文件及 header 注释） | `origin` 无法把“普通 fork”单列为一种枚举，但 fork 结果**不是** `origin==='subagent'` → 天然被 `origin` 门槛排除；**禁止**用 `isSeeded` 判断 sub 归属 |
| 子代理名称 | `name` 只在 subagent 服务内部类型/投影里（`subagent/subagent/src/types.ts:47`、`names.ts:33`、`catalog.ts:40`、`tools/types.ts` `SubagentDescriptor`），**不在 live Agent 或 SessionHeader** | v1 **不支持按名称解析**，只精确 `<sessionId>`；不存在重名/歧义问题 |
| 目标 `toolFilter` | 来源：`subagent/descriptor` 工具描述的 `toolFilter`（continuable 才有）由派发方传给 subagent 服务，子代理自己 `childCtx.tools.restrict(composition.toolFilter)`（`child-agent.ts:219`）；**无公开接口让外部插件按目标实例读取其 restriction/filter**——`host-tool-names.js:63-68` 只能读**限制前**名字，上游注释称 `names()/view()` 等为 Host 私有运行期方法；`subagent/descriptor` 是模型侧工具参数描述，不是可读注册表。插件不通过 `target.ctx` 内部结构去探测 | **视为不可读**：v1 不预判、不据此过滤/拒绝/承诺；提交后的可调用性交由目标真实 `restrict(toolFilter)` + 执行 `guard`/可见性掩码生效（成功文案必须写明此边界） |

**fail-closed 规则**：任何上述判定的读取缺失/异常（`workspaceIdForAgent` 返回 `undefined`、`agents` 服务未注入、`target.session.header` 缺失、`header.id !== target.id`、`status`/观测读取失败）→ 拒绝执行并提示，不写状态。

---

## 4. 契约设计

### 4.1 命令语法（`lib/slash-mcp.js`）——P1-5

v1 仅新增以下两种形态（其余保持原样）：

```text
/mcp --sub <sessionId> <selector>...        # 授予（selector 与旧 /mcp 相同：server:<名称> | group:<别名> | @<别名> | 裸名，可加引号、逗号/空白分隔）
/mcp drop --sub <sessionId> [<selector>...] # 撤销（不写 selector = 撤销双方交集中的全部；写 selector = 仅限所选连接）
```

解析规则（对 `parseSlashInput` 加性扩展，旧输入返回值形状不变）：

1. 输入尾仍先过现有的 `/mcp` 前缀拒绝与空/未闭合引号校验；`tokenizeSelectors`（`:65-118`）**原样复用**（引号、转义、逗号/全角逗号、空白分隔等与旧行为一致）。
2. 关键词只在「未加引号的 token」上生效（沿用 `add`/`drop` 规则）：
   - 首 token（未引号）`drop` → 撤销；首 token（未引号）`add` → 授予（旧行为）。
   - 首 token 不是 `add`/`drop` 时：若它未加引号且值（忽略大小写）为 `--sub` → 授予模式且**带子会话目标**。
   - 撤销模式时，仅允许紧随 `drop` 后的下一个 token（未加引号、值忽略大小写为 `--sub`）作为子会话标志。
3. **`--sub` 位置与形态（fail-closed）**：
   - 未加引号的 `--sub` 只允许出现在上述两个位置（token 0，或 token 1 紧跟 `drop`）。其他位置出现未加引号 `--sub` → 语法错误（例：`/mcp add --sub x ...`、`/mcp server:a --sub x`、`/mcp drop server:a --sub x` 全部拒绝）。
   - 任何未加引号且以 `--` 开头的 token 仅允许是作为标志的 `--sub` 自身；其余位置（包括 `--sub` 的值位置）出现 → 视为语法错误/缺参（若连接名、分组名或裸选择器确实以 `--` 开头，用引号写）。
   - `--sub` 后必须紧跟**恰好一个** token 作为 `<sessionId>`：缺失、或值为空、或值未加引号且以 `--` 开头（含重复 `--sub` 的情形）→ 语法错误；`<sessionId>` 自身以 `--` 开头时须加引号传递。`<sessionId>` 若加引号，取引号内值；引号仅作转义保护。
   - `<sessionId>` 必须通过 `validSessionId`（`lib/session-allowlist.js:2-5`：非空、无首尾空白、无控制字符）；不通过 → 语法错误、不查任何状态。
   - 重复 `--sub`（在任意位置，未加引号）→ 语法错误。
4. `--sub` 后的 `<sessionId>` 之后的 token 全是选择器（按旧 `resolveSelectors` 解析）；按旧规则，未加引号的 `add`/`drop` 在非首 token 位置就是裸选择器名（例如 `/mcp --sub s drop` 是向子会话授予名为 `drop` 的连接，**绝不**是撤销；撤销必须写 `/mcp drop --sub s ...`）。
5. 授予模式下无 selector → 报错 `未指定目标：请在 --sub <sessionId> 后给出 server:<名称> 或 @分组`，不写。撤销模式允许无 selector（走 §4.4 的交集全集；空集拒绝）。
6. `/mcp --sub` 后无 sessionId、或 `/mcp --sub <sid>` 无 selector → 上述语法错误/未指定目标；**不**退化成列表。
7. `/mcp`（无参数）列表、`/mcp <selector>...`、`/mcp add <selector>...`、`/mcp drop`（清空当前会话可见激活）、`/mcp drop <selector>...` **行为完全不变**；`add`/`drop` 带引号仍为选择器（旧测试 `test/slash-mcp.test.mjs` 必须全绿）。
8. 命令描述与 `input.hint`（`lib/slash-mcp.js:344-345`）补充 `--sub` 两种形态说明（说明含「只能精确 sessionId」「不继承 session-allowlist/always」「从子会话下一次推理边界生效」要点）。
9. 解析结果扩展为（仅新形态带 `subSessionId`，旧形态保持原字段）：`{ action: 'activate'|'drop', targets, subSessionId?: string }`。

### 4.2 目标解析与资格校验（授予与撤销共用，fail-closed）

输入：`source = handler.agent`（缺失 → 既有错误 `缺少当前会话 Agent 上下文，无法执行 /mcp`）；`sessionId` 来自 §4.1。

**来源限定（仅主会话）**：两条 `--sub` 形态只允许由主会话发起；`source.session.header` 必须存在，`source.session.header.id === source.id`、`source.session.header.origin !== 'subagent'` 且无 `parentSession`（顶层主会话）。子代理会话（`origin === 'subagent'`）向自己的子会话（孙会话）多跳转授一律拒绝且不写状态。

按序执行（每一步失败都不读 observed、不写状态）：

- **G0 参数**：`validSessionId(sessionId)` 已由解析保证；否则错误。
- **G1 环境可用**：能取得实时 live agents 服务（`list()`/`get()`）与 `workspaceIdForAgent`；否则错误 `当前 Host 的 Agent 会话服务不可用，无法定位子会话`。
- **G2 live 目标**：`live = agents.list()`；`target = live.find(a => a.id === sessionId)`；不存在 → **E_TARGET**。
- **G3 非自身**：`target !== source && target.id !== source.id`；否则 E_TARGET。
- **G4 身份/归属**（只读 `target.session.header`）：
  - `header` 存在、`header.id === target.id`；
  - `header.origin === 'subagent'`（拒绝 `side` / `rewind` / 普通会话含 fork 产物）；
  - `header.parentSession === source.id`（只允许**直属**子会话；拒绝孙子、兄弟、其它顶层会话）。
- **G5 工作区**：`srcWs = workspaceIdForAgent(source)`、`tgtWs = workspaceIdForAgent(target)`；两者均为非空字符串且相等；否则 E_TARGET（防跨项目授权；子会话 cd 出父工作区或宿主读目录失败均 fail-closed）。
- **G6 提交前复核（TOCTOU）**：在预检时与**每次 `activate`/`deactivate` 调用前**立即重新执行 G2–G5，并核对对象身份：
  - `agents.list()` 中仍存在**同一个 `target` 实例对象**（`===`），且 `agents.get(sessionId) === target`（若 get 可用）；若同 ID 已重建为新对象 → 拒绝（`目标子会话实例已重建，请重新执行`），不得对新实例写入；
  - `source` 仍是 live 实例（`agents.list()` 含 `source` 同一对象）且 `source.session?.header?.id === source.id`；
  - 复核 `header.origin`/`header.parentSession`/`header.id` 与双方 `workspaceIdForAgent` 仍满足 G4–G5。
- **E_TARGET 统一文案**（不存在、非 live、非 subagent、非直属、跨工作区、自身、header 异常**同一句**，不列候选、不区分原因，避免探测隐藏会话）：
  `目标子会话不存在、不可访问或不是当前会话的直属 subagent（仅接受精确 sessionId）：{sessionId}`。

> 说明：不再做任何“按名称匹配/重名列出候选”的分支（Host 无名称字段，§3.2）。`side`/`fork`/`rewind` 由 G4 直接拒绝。

### 4.3 授予（`/mcp --sub <sessionId> <selector...>`）

预检与预筛（**全部完成前不写任何状态**）：

1. **来源可见连接集**：`sourceVisible = records.filter(r => r.enabled !== false && isRecordVisible(r, source))`；分组沿用 `resolveGroups`（`getDomainGroups` 或 `buildCategoryGroups(descriptors)` 后 `restrictGroupsToRecords` 限 source 可见）。
2. **选择器解析**：`plan = resolveSelectors(targets, { records: sourceVisible, groups })`（保序、按 key 去重）。未命中（或源不可见/停用）项记 `{target}(未找到连接)`——**先于 observed 读取**，不区分隐藏与不存在（沿用旧文案 `{target}(未找到连接)`）。
3. 对每个命中 record（按 plan 顺序），先做**归属/可见性类判定**（仍不读 observed）：
   - `requiresSessionAllowlist(record)` 或 `injectionMode !== 'session'`：`session-allowlist` → 跳过 `仅限指定会话使用，/mcp 无法激活：{servers}`；`always` → 跳过 `自动注入跳过：{servers}`（与旧 `/mcp` 相同，不改任何模式语义；`always` 工具本就由 Host 对目标自动注入，不经本命令）。
   - `record.enabled === false` 或 `!isRecordVisible(record, target)` → 跳过 `{server}(目标子会话不可见)`（不写；不读 observed）。
4. **读 observed（仅一次）**：`observed = readHostToolNames(ctx.tools, {t})`；抛错 → 整条命令 error 退出（`读取宿主工具失败：{error}`），不写任何连接。用 `Set` 保存。
5. 对每个目标连接计算候选（全内存、保序）：
   - `ownedObserved(record) = observed.filter(n => recordForPublicName(n)?.key === record.key)`（`recordForPublicName` 的最长前缀+歧义规则见 `session-injection.js:96-111`；歧义/不可归属的名不在其中）。
   - `sourceStatus = sessionInjection.status(source)`（抛错 → 整条命令 error，不写）；`sourceHeldPairs = { (n, k) | (n,k) ∈ sourceStatus.active, k=record.key, n∈ownedObserved, isToolAllowed(n, record) }`。
     （`status.active` 本身只按 source 可见连接过滤、已 purge 过期/非法；**必须在调用方再过 `isToolAllowed` 与归属/可见性**——`status.active` 不代表治理允许，`session-injection.js:565-598` 不查治理。）
   - `grant(record) = ownedObserved(record) ∩ { n | (n, record.key) ∈ sourceHeldPairs }`（`targetEligible` 已在 3 步中按 record 维度检查：target 可见/启用/session 模式/非 allowlist；`isToolAllowed` 与归属在集合构造中逐名检查）。
   - 若 `grant(record)` 为空：按最具体原因记跳过（建议优先级）：`{server}(未观测到可用工具)` → `{server}(治理策略未允许)` → `{server}(当前会话未激活该连接的工具)`。
   - 否则读 `targetStatus = sessionInjection.status(target)`（抛错 → 整条命令 error，不写）；`targetActivePairs` 取 `targetStatus.active` 中 `{connectionKey===record.key}` 的名字集合。
   - `newNames(record) = [n ∈ grant(record) 按 n 升序, (n, record.key) ∉ targetActivePairs]`；`alreadyNames(record) = grant(record) \ newNames`。
   - **不续期**：`alreadyNames` 只用于回报「已存在（未续期）」，**绝不**传给 `activate`；`activate` 只会收到 `newNames`（§4.5 第 2 条）。
   - **输入互斥/保序**：每个 record 在 plan 中唯一（resolveSelectors 去重）；同一 `(connectionKey, publicName)` 只归属一个 record（归属判定先做）；`newNames` 升序、连接按 plan 顺序。跨连接互斥由“名字唯一归属”保证；若某名归属歧义（`recordForPublicName` 返回 inaccessible 或归属非本 record），既不入 `grant` 也不报为已归属其它连接（记入该连接 `治理策略未允许`/`未观测到可用工具` 类的跳过，不泄漏）。
6. **不调用/不继承 smart-mode prepare**：不触碰 `smart-mode-prepare.js` 的 `prepare/release`；不读取、不扩展 `smart-mode-lifecycle.js:152-163` 的父快照继承（那只是只读策略，不是工具授权）；`session-allowlist` 永远不因 `--sub` 放宽（也不修改名单）；`--sub` 写入的只是 `session` 模式激活，目标自身的 Host 限制（`toolFilter`、guard、smart-mode 自己的准备态）继续独立生效。
7. 预筛产出确定的「提交计划」：`[{ record, connectionKey, newNames, alreadyNames }]`；然后进入 §4.5 提交（只对有非空 `newNames` 的连接调用 `activate`；仅 `alreadyNames` 的连接直接记回报）。

### 4.4 撤销（`/mcp drop --sub <sessionId> [<selector>...]`）——P1-6

1. 解析（§4.1）与目标资格（§4.2 G0–G6）**共用**；目标非法直接 E_TARGET，不写。
2. **先取快照（不写）**：
   - `targetBefore = sessionInjection.status(target)`；`sourceBefore = sessionInjection.status(source)`（任一抛错 → error 退出，不写）；
   - `targetBefore.revision` 作为本次撤销的 `expectedRevision`。
3. 选择器范围（先验可见性与归属，再读 observed）：
   - 若给了 selectors：用 `sourceVisible` 与同源分组做 `resolveSelectors`；未命中项记 `{target}(未找到连接)`（同错不区分隐藏/不存在），不写。
   - 对计划中 record：`requiresSessionAllowlist` → 跳过 `仅限指定会话使用，/mcp 无法修改其名单：{servers}`；非 `session` 模式 → 跳过（`always`/非 session 不受影响）；`!isRecordVisible(record, target)` 或 `record.enabled === false` → 跳过 `{server}(目标子会话不可见)`。**注意：`--sub` 的撤销永远不走旧 `/mcp drop` 的无参清空分支。**
4. **候选对**（严格成对，防同名误伤）：
   - 定义 `heldBySource(n, k) = (n,k) ∈ sourceBefore.active ∧ n 归属 record(k)（recordForPublicName(n)?.key === k）∧ isToolAllowed(n, record) ∧ record ∈ enabledVisible(source) ∧ injectionMode(record)==='session' ∧ ¬requiresSessionAllowlist(record)`；
   - `activeOnTarget(n, k) = (n,k) ∈ targetBefore.active ∧ n 归属 record(k) ∧ isToolAllowed(n, record) ∧ record ∈ enabledVisible(target) ∧ injectionMode(record)==='session' ∧ ¬requiresSessionAllowlist(record)`；
   - `dropSet = { (n, k) | activeOnTarget(n,k) ∧ heldBySource(n,k) ∧ (未给 selector ∨ k ∈ plan 命中的 connectionKey 集) }`。
   - 读 observed 仅用于一致性校验/掩码证据：`observed = readHostToolNames(ctx.tools,...)` 失败 → 整条命令 error，不写（不进 `deactivate`）。
   - **空集拒绝（硬规则）**：`dropSet` 为空 → 返回 error `没有可撤销的授权：目标子会话当前没有由当前会话持有、且双方可见可用的匹配激活`；**不得**调用 `sessionInjection.deactivate(target, {})` 或任何等价空集调用（该分支会清空目标在当前工作区可见的全部激活，`session-injection.js:632-646`，这正是旧稿的误伤风险）。逐选择器无匹配时也只用对应失败/跳过文案，绝不以“清空全部”兜底。
   - **只保护交集外的独立激活**：不满足 `heldBySource` 的目标独立激活（例如目标自己激活了父会话未持有的工具、其它连接/子会话的授权）**不在 `dropSet` 中，绝不动**；**v1 无授予者溯源**，父子独立激活同一个 `(connectionKey, publicName)` 对时无法区分授权者，该对仍在 `dropSet` 中并被 `drop --sub` 撤销——不得声称能保护同对独立激活；也不因“同名连接/同名工具”联撤交集外授权（见 §8）。
5. **提交**（§4.5）：调用一次
   `sessionInjection.deactivate(target, { expectedRevision: targetBefore.revision, publicNames: dropSet 的 publicName 升序数组 })`
   ——按 `publicNames` 精确删除（不传 `connectionKey`，避免与 `publicNames` 分支语义混淆；成对性已由 `dropSet` 预验）。
6. **提交后复核**：用返回值与再次 `sessionInjection.status(target)` 核对：`changed === true`；`revision === targetBefore.revision + 1`；`dropSet` 中每个 `publicName` 不再出现在 `active` 中（且未过期）；`maskSync` 为 `synced` 才视为完全确认，`pending` 记“已写入但目标同步待刷新”，`failed` 记“已写入但目标同步未确认（禁止重放）”。任一项不符合 → 不重试，报告异常与 revision（`已写入但状态复核异常…重新执行前请先查看子会话状态`）。
7. **不做父联动**：父会话自己执行 `/mcp drop <server>`（不带 `--sub`）仍只撤销父自身激活，**不影响**任何子会话持有物（v1 没有授予者溯源，见 §8 v2）；`drop --sub` 也只作用于该目标，不改父自身、不改其它子会话。

### 4.5 事务、提交顺序与同步证据（P1-4）

**与现有 `session-injection.js` 契约对齐的 4 个事实**（必须正视，不能假定不存在的原子能力）：
- `activate(agent, { connectionKey, publicNames, ttlMinutes, expectedRevision, confirmed })` 是**单连接 + 数组 `publicNames`** 的原子提交：一次校验全部名字、一次 `revision += 1`、一次同步 `refresh()`；返回 `{...status(agent), activated: plan.publicNames, nextInferenceBoundary: true}`。**没有多连接原子 API**。
- `activate()` 会把传入的 `publicNames` **全部覆盖写入**（含已激活项，重置 `activatedAt/expiresAt` → 续期）。所以「已有项不续期」**只能**由调用方只传 `newNames` 实现（§4.3 第 5 步）；这是本 SDD 的硬要求，不允许把 `grant` 全集传进去。
- `expectedRevision` 不匹配时抛 `会话工具状态已变化（当前 revision={revision}），请重新预览`（写前拒绝，**未写入**）。
- `status.active` 只是「按该 Agent 可见连接过滤后的有效激活」，**不含治理判定**；治理允许必须由调用方逐名 `isToolAllowed` 复核（`activationPlan` 内部也会再判一次，是双保险）。
- `activate()`/`deactivate()` 在 `state` 已写入后仍会调用 `refresh()` 与 `status()`；若这两步抛错，调用方必须知道“已写入但同步未知”。当前两者会直接抛普通 Error——v1 增加**已提交标记**（§4.6-A2）。

**提交协议（授予；逐连接、保序、可分别回报）**：

1. 输入预筛（§4.3 第 1–7 步）全部完成后，令 `baseRevision = targetStatus.revision`（取你读到的目标状态 revision，含 purge 后的值）；`committed = []`（已写入成功的连接）；`pending = 尚未处理连接列表`（仅含 `newNames` 非空的连接）。
2. 对 `pending` 逐项：
   a. **提交前复核 G6**（对象身份/header/工作区）+ 重新 `st = sessionInjection.status(target)`；期望 `st.revision === baseRevision + committed.length`；不等 → `conflict-unwritten`：本连接及所有剩余连接标 `未执行（状态已变化）`，停止（不写）。
   b. 调 `sessionInjection.activate(target, { connectionKey, publicNames: newNames, ttlMinutes: DEFAULT_SESSION_TOOL_TTL_MINUTES, expectedRevision: st.revision, confirmed: true })`。
   c. 若抛错：
      - 若 `error` 带**已提交标记**（§4.6-A2，`mutationCommitted === true`，带 `revision`）→ 记 `committed-sync-unknown`：**返回提交版信息（revision、已写名字列表）、明确禁止重放**；此项及剩余连接全部 `未执行`，停止。
      - 否则 → 记 `conflict-unwritten`（未写入，附原因与期望/当前 revision；如为 expectedRevision 冲突按 `会话工具状态已变化` 文案）；本项标未写入，剩余连接标 `未执行`，停止（避免状态漂移下继续写）。
   d. 成功：`res = activate(...)` 返回 `{...status(target), activated, nextInferenceBoundary: true}`；**目标级同步证据**（只读目标自身、不看跨 Agent 汇总）：
      - `res.activated` 恰为 `newNames`（集合相等、升序一致）；
      - `res.revision === st.revision + 1`；
      - `res.active` 中每个 `n ∈ newNames` 存在且 `connectionKey === record.key`、`expiresAt > Date.now()`；
      - `res.maskSync === 'synced'` → 该项完全确认；`maskSync === 'pending'` → 该项“已写入（revision=R），子会话可见性掩码同步待刷新（下次 refresh/agent 事件后生效）”，不重放；`maskSync === 'failed'` → 该项“已写入但目标同步未确认（revision=R，禁止重放）”。
      - 记入 `committed`；继续下一连接（此时目标 revision 已推进，`st.revision` 重新读取即 `baseRevision + committed.length`）。
3. 跨连接分别回报：每条连接独立给出 `已激活` / `已存在（未续期）` / `冲突未写入` / `已写入但目标同步未知（revision=…，禁止重放）` / `跳过/失败（原因）` / `未执行（前项异常或状态已变）`。**任何“已写入但同步未知”都不得提示“重试/重新执行同一命令可安全重放”**；冲突未写入可提示重新执行（重新读取状态后重新预检）。
4. **提交后目标级复核**（全部连接成功后，可选但推荐）：再读一次 `status(target)` 核对其 `revision`、`active` 包含所有新项、`maskSync`；不依赖 `visibilityPending(record)`/`affectedNames()`/`capabilities().restrictedAgents` 等汇总（跨 Agent）。
5. **禁止续期/禁止空清**：已存在项不进 `activate`；`drop` 只走 `deactivate({ publicNames: 非空数组 })`。

**提交协议（撤销）**：§4.4 第 5–6 步；`deactivate` 抛错同样按 A2 标记区分「冲突/未写入」与「已写入但同步未知（revision=…，禁止重放）」；成功以 `changed===true`、revision 加一、返回 `active` 不含撤销项、`maskSync` 为证据。

**返回结构（命令 handler）**：
- `kind: 'error'` 当且仅当：目标/参数/环境错误；无任何实际生效项且无“已存在/已激活”的正向结果（全被跳过或失败）；出现任一 `冲突未写入`/`已写入但同步未知`/`未执行` 项（文本仍**必须**如实列出已写入项与 revision，并写明禁止重放）；撤销空集/异常。
- 其余生效场景 `kind:'success'`。
- 成功/失败文本模板（i18n key 由实现补充到 `lib/i18n`；语义要素必须齐全，可微调措辞）：
  - 授予成功：`已为子会话 {sessionId} 激活：{server}({count}工具)`；
  - 已存在：`子会话 {sessionId} 已激活（未续期）：{server}({count}工具)`；
  - 跳过类：`仅限指定会话使用，/mcp 无法激活：{servers}`、`自动注入跳过：{servers}`、`{target}(未找到连接)`、`{server}(目标子会话不可见)`、`{server}(未观测到可用工具)`、`{server}(治理策略未允许)`、`{server}(当前会话未激活该连接的工具)`；
  - 事务类：`{server}(状态冲突，未写入)`、`{server}(已写入但目标同步未知，revision={revision}，请勿重放)`、`{server}(未执行：状态已变化或前项异常)`；
  - 撤销类：`已撤销子会话 {sessionId} 的激活：{server}({count}工具)`、`没有可撤销的授权（未写入）`；
  - 结尾提醒（生效授予或撤销时）：`从子会话 {sessionId} 的下一次模型推理边界生效；已有激活不续期；最终可调用性仍受子会话自身 Host 工具限制（含 toolFilter）约束。`

### 4.6 涉及文件与接口改动清单（P0-1 闭环）

| 文件 | 改动（v1） | 说明 |
| :--- | :--- | :--- |
| `lib/slash-mcp.js` | **新增** `--sub` 解析（扩展 `parseSlashInput`）+ `registerSlashMcp` handler 两条分支（授予/撤销）+ 新文案/描述/hint | 核心；旧语法行为必须逐字节保持（回归 `test/slash-mcp.test.mjs`） |
| `lib/index.js` | 向 `registerSlashMcp` 传入新增依赖：`getLiveAgents`（复用 `:406-412` 的 `ctx.inject(['agents'])` 作用域捕获，或由 slash-mcp 自行 `ctx.inject(['agents'])`，二选一并注释；必须实时、销毁后不残留）与 `workspaceIdForAgent`（`:577-579` 已有函数） | 只加参数，不新增路由、不改 `web.js`/UI |
| `lib/session-injection.js` | **加性只读/错误标记**：① `status(agent, scope)` 返回值新增目标级 `maskSync: 'synced'|'pending'|'failed'`（只按该 Agent 的限制层/`visibilityFailures.get(agent)`/`syncing` 计算，与期望 `deniedNames(agent, observed, visibleKeys)` 比对）；② `activate`/`deactivate` 中**状态写入之后**抛出的错误附 `mutationCommitted = true` 与 `revision`（写入前错误不带）；不改任何现有删除/覆盖/校验语义 | 现有 HTTP/API 调用方忽略新增字段/属性即可；`activationPlan`/`activate`/`deactivate` 原有语义与错误文案不变 |
| `docs/SESSION-TOOL-INJECTION.md` | **实现时必须同步更新**：新 `/mcp --sub` 两形态、单调收窄公式（无 `∪ 可操作`）、目标资格与 `parentSession`/`origin`、不续期/空集拒绝/禁止父联动、`maskSync` 与已提交错误标记、v2 边界 | 文档不更新不算完成 |
| `lib/host-tool-names.js`、`lib/live-workspace.js`、`lib/session-allowlist.js`、`lib/web.js`、`ui/*`、`lib/smart-mode-*.js` | **不改**（复用现有函数：`readHostToolNames`、`resolveWorkspaceId`、`validSessionId`） | v2 才改 UI/web |
| `test/slash-mcp.test.mjs`、`test/session-injection.test.mjs`、`test/session-injection-host.test.mjs`、`test/slash-mcp` 宿主集成测试（新建或扩展 `test/subagent-mcp-grant-host.test.mjs`） | 新用例（§7） | 不得修改既有断言语义来“适配”新代码 |

**A2 已提交标记契约**（`session-injection.js`）：`activate`/`deactivate` 中凡在 `state` 变更（`activations.set/delete`、`revision += 1`）之后发生的异常（`refresh()` 内或尾随 `status()` 内），统一 `try/catch` 包裹后 `error.mutationCommitted = true; error.revision = state.revision;` 再抛出；状态变更前的校验/冲突异常保持原样（无该属性）。仅用于本命令区分“未写入”与“已写入但同步未知”。

**A3 `maskSync` 定义**（`status` 返回，目标级、非跨 Agent 汇总）：
- `'failed'`：`visibilityFailures` 中存在**该 agent 自己**的项（其掩码安装/清除失败并保留旧层等待重试）；
- `'pending'`：`syncing === true` 或注册临时层待重刷，或该 agent 当前已安装层的 `denied` 与期望 `deniedNames(agent, observed, visibleKeys)` 不一致（等待 `refresh`/事件/定时刷新）；
- `'synced'`：其余（该 agent 的层与期望一致，或期望为空且无层）。
- 计算必须只用该 agent 的条目与自身状态，**禁止**调用 `visibilityPending`/`affectedNames`/`capabilities().restrictedAgents` 汇总。

---

## 5. 失败模式矩阵（Fail-Closed）

| 场景 | 预期行为 |
| :--- | :--- |
| `handler.agent` 缺失 | 报错，不查不写 |
| `--sub` 位置错/重复/缺参/`--` 前缀未引号/非法 sessionId | 语法错误，不查状态不写 |
| 目标不存在、非 live、side/rewind/普通/fork、孙子、兄弟、自身、跨工作区、header 异常 | 同一 E_TARGET，不写 |
| 目标同 ID 被重建（新实例）或处理中销毁 | G6 复核失败 → 未写入前拒绝；已写前项则前项回报，其余 `未执行` |
| 选择器未命中/仅源可见/停用 | `{target}(未找到连接)`；不读 observed，不写 |
| 连接 allowlist / always 模式 | 跳过（不改名单/不改 always），不写 |
| 连接仅对源可见、目标不可见 | `(目标子会话不可见)`，不写 |
| Host 工具名读取失败 | 整条命令 error，不写 |
| 治理 deny / 归属歧义 / 未观测 / 源未持有 | 跳过并注明原因，不放大权限 |
| 目标已激活同项 | 记已存在（未续期），不调用 `activate`、不改 TTL/revision |
| `expectedRevision` 不匹配 / 预检后状态漂移 | `冲突未写入`，不写；后续 `未执行` |
| `activate`/`deactivate` 写入后 `refresh`/`status` 抛错 | 已提交标记 → `已写入但同步未知（revision=…，请勿重放）`；不重试 |
| `refresh` 中目标掩码安装失败 | `maskSync='failed'` → “已写入但目标同步未确认（禁止重放）”，不自动重试 |
| `drop --sub` 无可撤销的成对激活 | 空集拒绝并说明，**不调用 `deactivate`** |
| 目标 `toolFilter` 禁止某工具 | `--sub` 无权预测/不预判；激活状态写入成功本身不等于可调用；调用时由目标 `restrict/guard` 拒绝（成功文案与文档需明示） |
| 父 `/mcp drop` 或父 `drop --sub` | 不联动其它子会话；`drop --sub` 只影响 `dropSet` 内的目标激活 |

---

## 6. 生命周期与时间语义（P2-7）

- **固定 TTL**：v1 无 TTL 参数，`--sub` 固定传 `DEFAULT_SESSION_TOOL_TTL_MINUTES = 30`（`session-injection.js:19`）；底层 `normalizeTtlMinutes` 约束 1–30 分钟（`:29-35`）；到期由既有 `scheduleExpiry`（`:160-174`）+ `refresh()` 清理。新增项 `expiresAt = now + 30min`；已有项保留原 `activatedAt/expiresAt`（不续期）。
- **既有监听/刷新**：`agent/created`→`refresh`、`agent/disposed`→`disposeAgent`（清该 Agent 状态/层）、`tools/change`→`scheduleToolsChangeRefresh`（非 allowlist 走 50ms 合并窗口 `:43`，仅 `session-allowlist` 时同步 `refresh(true)`）、`live-workspace` 的 `session/event`（`WORKSPACE_ROOT_CHANGE`/`LEGACY_DIRECTORY_CHANGE`）→`hostScopes.refresh()` + `hostSessionInjection.refresh()`、`activate/deactivate` 内同步 `refresh()`、过期定时器。v1 不新增监听。
- **生效边界**：授予/撤销对子会话**下一次模型推理边界**生效（`nextInferenceBoundary: true`，`activate()` 返回；已在进行的推理/已组装的模型输入不受影响）；不承诺首轮竞态消除（无 `pre-grant`）。
- **`#399`（`turn-idle`）**：基线**没有** `turn-idle`/空闲撤销逻辑（`session-injection.js` 仅上述监听，`grep idle` 无相关）；v1 只依赖固定 TTL 与现有监听，不引用、不假定任何 `#399` 行为。**待 `#399` 合入后补联测**（标注为 pending，不计入 v1 完成门槛）：`lead` idle 不误撤 `sub` 激活；`sub` 自身 `in-turn` 期内激活保持；`waiting-for-turn` 计时语义；过期与 `turn-end` 的交互。若 `#399` 改了 `session-injection` 生命周期/撤销时机，先复审本 SDD。
- 子会话销毁：`agent/disposed` → `disposeAgent` 清其全部内存激活；v1 不持久化。

---

## 7. 验收与测试清单

**单元/解析（`test/slash-mcp.test.mjs` 扩展）**
- [ ] 旧语法全部保持：`/mcp`、`/mcp server:a`、`/mcp add ...`、`/mcp drop`（清空当前）、`/mcp drop server:a`、带引号/逗号/分组/裸名。
- [ ] `/mcp --sub s1 server:a`、`/mcp drop --sub s1`、`/mcp drop --sub s1 @grp` 解析为 `{action, subSessionId, targets}`。
- [ ] 拒绝：`--sub` 缺 sessionId、重复 `--sub`、`/mcp add --sub s ...`、`/mcp --sub s --sub x ...`、`/mcp drop s --sub x`、`--` 开头未引号选择器、非法 sessionId（空白/控制字符）、`/mcp --sub s`（授予无 selector）。
- [ ] 引号：`--sub "s1"` 正常；`"--sub"`、`"drop"` 为选择器；`/mcp --sub s1 drop` 是选择器不是撤销。
- [ ] `/mcp --sub`（单独）不落入列表分支。

**流程（fake sessionInjection/agents，`slash-mcp.test.mjs` 或新文件）**
- [ ] 来源取 `handler.agent`；缺 agent 报错；无参数注入来源的通道。
- [ ] 目标资格：非 live / `side` / `rewind` / 普通 / fork（`origin` undefined + 无 parentSession）/ 孙子（`parentSession` 非 source）/ 自身 / 不同 workspace / header.id 不符 → 同一 E_TARGET，不调用 activate。
- [ ] 来源未持有（`status.active` 无此项）、治理 deny、归属不符、未观测、目标不可见、allowlist/always 模式 → 跳过/不写；`status.active` 有但治理 deny → 必须不授予。
- [ ] 已有项不进 `activate`（调用参数只含 newNames；已有 expiresAt 不变）；新项 30 分钟。
- [ ] 一次 `activate` 调用只带单连接与数组 `publicNames`；多连接按 plan 顺序逐次调用；revision 期望逐次 +1。
- [ ] 冲突：activate 预演 revision 不一致 → “冲突未写入”，后续未执行。
- [ ] 已提交错误标记：activate 写入后 refresh/status 抛错 → “已写入但同步未知（revision，禁止重放）”，不重试；`maskSync` 三态分别映射正确。
- [ ] `drop --sub`：仅撤销 `activeOnTarget ∩ heldBySource` 成对激活；目标独立激活（源未持有/不可见）保留；空集拒绝且不调用 `deactivate`；不传空 `publicNames`；`changed`/revision/active 复核。
- [ ] 父 `/mcp drop` 与 `drop --sub` 互不联动其它会话。
- [ ] 输出 kind 与文案要素齐全（含“下一次推理边界”“不续期”“toolFilter 由子会话 Host 约束”）。

**宿主模拟集成（`session-injection-host.test.mjs` 或新文件，按上游 `agent/created`/`tools/change`/`guard` mock）**
- [ ] 子会话未授权：`session` 工具调用被 guard 拒；`--sub` 激活后：仅授予项可调用（fake Host 的 `ctx.tools.guard` 验证）；未授予项仍拒；目标 `toolFilter` 场景：即使已激活，Host restrict 仍拒（验证不绕过/不预判）。
- [ ] 已有激活项不被续期（时间/expiresAt 断言）；过期后自动清理。
- [ ] 目标被销毁后状态清除；`--sub` 对已销毁目标 E_TARGET。
- [ ] 同 ID 目标重建（新 Agent 实例）→ G6 拒绝，不写入新实例。
- [ ] `maskSync` 在正常/未刷新（pending）/限制安装失败（failed）三态的取值（仅该 Agent）。
- [ ] 父 `drop` 不影响子会话；`drop --sub` 不误伤子会话独立激活。
- [ ] 实现完成后跑完整现有测试套件，回归全绿。
- [ ] `docs/SESSION-TOOL-INJECTION.md` 已同步更新。

---

## 8. v2 Roadmap（**明确不在 v1 实现**）

以下均为 v2 提案，需另行评审/实现规格；v1 不新增任何 HTTP 路由、不修改 `web.js`/`ui/`：

1. **HTTP 批量接口**（全部为**新增**：当前 `web.js` 只有 `/api`、`/events`、`/ui` 路由，不存在 `session-tool-grant` 等；响应字段、错误码、`409` 语义均须重新定义并更新契约文档）：批量 `publicNames[]`、来源会话校验、单调收窄、乐观锁、部分写入/同步未知语义；**浏览器 owner 鉴权**（当前普通准入不证明 owner；HTTP 查询/授予/撤销必须校验浏览器 owner，并由 Host 绑定来源）。
2. **已打开面板的勾选同步**：仅在某面板已打开时，列出该工作区的 live 直属子会话；每子会话勾选框默认全不选，不可用项灰显并给原因；成功提示“从子会话下一次推理边界生效”；不承诺聊天推送/首轮生效。
3. **面板内缺授权提醒**：仅限**已打开的面板**内显示（不承诺聊天推送）；由 `agent/created` 等事件触发**重新鉴权后**查询；按子会话实例去重；只提示不自动授权；创建事件只触发重查，不自动授予，也不承诺消除首轮竞态。
4. **父撤销联动**：需要先引入**授予者溯源**（如 `session-injection` 激活记录 `grantedBy`/来源会话与载入校验）；在此之前 v1 不联动、v2 也只能显式“一并撤销”且须避免同名误伤。
5. **`#399`（`turn-idle`）联调**：合入后补 §6 列出的联测，并复核对生命周期表述。
6. 其它：跨连接原子批量提交（如需）、审计/可观测性增强。

---

## 9. `astra` 审阅闭环对照表（P0-1–3、P1-4–6、P2-7）

| 编号 | astra 要点（摘要） | 本文闭环位置 | 处置结论 |
| :--- | :--- | :--- | :--- |
| P0-1 | 基线错置：`9cf02f4` 无 `#364` 三路由与 `resolveSessionAgent/grantSessionTool/revokeSessionTool`、slash-catalog；`web.js` 仅 api/events/ui；旧 SDD 依赖未挂载接口 | §3.1、§4.6 | 已按基线重写：v1 只用现有接口表+可加性字段；HTTP/UI/409 全移入 §8 v2；列明实现须同步更新 `docs/SESSION-TOOL-INJECTION.md` |
| P0-2 | 来源可绕过：`source` 可选、`∪ 可操作` 与未持有即拒绝矛盾；HTTP 准入非 owner；`status.active` 不等于治理允许；仅下发来源有效激活∩双方允许集 | §2 I1/I2、§4.3 第 5 步、§4.5 | 来源 = `handler.agent`；删除 `∪ 可操作`（仅公式内无该词）；公式明确 `sourceEligible` 再过 `isToolAllowed` 与归属/观测/激活；HTTP owner 鉴权归 v2 |
| P0-3 | 对象/名称/过滤器缺证：`origin`/`parentSession` 未证能区分 fork/side、无名称字段、`toolFilter` 无读取证明；候选限同工作区直属、重名/冲突拒绝、提交前复核实例/父链/工作区/版本/资格 | §3.2、§4.2、§4.5、§4.1 第 4/7 项 | 实测表：`origin∈{subagent,side,rewind}`；fork 产物为普通会话（`origin`/`parentSession` 缺省）→ 被 G4 排除；无 name/label → 仅精确 sessionId；toolFilter 不可读 → 不预判、由目标 restrict/guard 生效并文档标注；G2–G6 含同对象身份复核 |
| P1-4 | 事务：对齐单连接数组激活；输入互斥/保序预筛、已有项不续期；按目标 expectedRevision 一次提交新增项、跨连接分别回报；区分冲突未写入/已写入同步未知（返回提交版、禁止重放）；补目标级同步证据 | §4.5、§4.6（A2/A3）、§4.3 第 5 步 | 预筛与提交分离；只传 `newNames`（避免 activate 覆盖续期）；逐连接 `activate` + `expectedRevision`；A2 已提交标记；`maskSync` 目标级证据，不用跨 Agent 汇总；禁止重放语义写入文案与测试 |
| P1-5 | 语法与归属：`--sub` 位置限定、拒绝重复/缺参、兼容引号与旧 add/drop；仅 session 模式；先验可见性与归属再查观测（隐藏与不存在同错）；不放宽 allowlist、不继承 smart-mode `prepare` | §4.1、§4.3 第 1–6 步、§4.2、§5 | 语法小节逐条；预检顺序同 `activationPlan`（可见/归属→observed）；隐藏与不存在同一文案；allowlist/always/smart-mode 边界明示 |
| P1-6 | 撤销误伤：无授予者、名称优先连接键、空集清空可见项；限双方可见、核对 `(connectionKey, publicName)` 对、空集拒绝；保护独立授权、勿凭同名联撤；取撤前集合/状态快照、复核版本再撤 | §4.4、§5、§8 第 4 项 | `dropSet = activeOnTarget ∩ heldBySource` 成对集合；空集拒绝且不调用 `deactivate`；快照→expectedRevision→复核；v1 不做父 `drop` 联动（无溯源） |
| P2-7 | 先交付命令；固定 TTL 1–30 与现有监听；`#399`（turn-idle）待合入再测；提醒限已打开面板、不承诺聊天推送/首轮生效 | §1.2/§1.3、§6、§8 第 2/3/5 项 | v1 固定 TTL 30（1–30 校验）；仅现有监听；`#399` 标 pending 联测；提醒/面板同步全部 v2 且限定已打开面板 |

---

## 10. 变更记录

- **v2（2026-12-24）**：按 lead 裁定把 v1 收窄为 1A（仅两条命令）；依据 `9cf02f4` 基线与 Host 元数据核查重写 §3/§4；移除 HTTP/UI/v2 提醒至 §8；加入 `astra` 7 项闭环对照（§9）；明确 `maskSync`、已提交错误标记、drop 空集拒绝与不联动；`#399` 标 pending。
- **v1（初稿，已被本稿取代）**：包含 HTTP batch API、面板勾选同步与提醒；基线误引 `#364` 接口；来源集合含 `∪ 可操作`——不再有效。
