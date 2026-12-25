# 按会话启用 MCP 工具

“按会话启用”用于减少大量已连接 MCP 工具在无关会话中占用的 schema 上下文。它是工具可见性模式，不是新的授权方式，也不会按轮次启停 MCP Server。

## 选择模式

在“已安装”页的每条连接中选择：

- **始终注入**：兼容旧版的默认模式。工具在满足启用状态、Workspace 范围和治理规则时对 Agent 可见。
- **按会话启用（实验）**：连接保持在线，但业务工具默认不进入 Agent 工具集；只在当前会话显式激活精确工具名后临时可见。
- **指定会话可用**。只向名单内的会话提供这条连接的工具。按本机连接配置持久化，不受临时激活计时器影响。

未指定模式的旧连接在升级后仍按“始终注入”处理。模式会进入本机脱敏导出和快照，但不包含会话激活状态。OAuth 导出只携带连接引用和模式偏好；目标设备重新授权后需重新选择该模式。

## 指定会话可用

在“已安装”选中该模式，添加当前会话或搜索、多选会话，预览并确认。返回“管理会话”可撤权。“仅看已选”包括已无法列出的旧项。清空后所有会话均不可用。详见[用户手册](USER-GUIDE.md)。

- 连接仅保存 `injectionMode` 为 `session-allowlist` 和 `sessionAllowlist.sessionIds`。以执行 Agent 的精确 ID 为准，缺失、冲突或名单损坏时拒绝。目录、标题、固定状态和父会话均不授予权限。
- 只有通过 Host 验证的浏览器所有者可以管理名单。面板按需请求客户端获准列出的会话元数据，保存新增项时校验 Host 会话头。插件不读取会话正文，不提供全局枚举接口。机器凭据、受限访问者或缺少可靠身份的旧版界面无法设置名单。
- 工作区范围、连接停用、治理拒绝和 Host 审批继续生效。智能模式只能进一步限制访问。分叉、侧边会话和子代理均需单独授权，即使继承了智能模式也一样。更改受限连接、恢复相关快照或调整相关策略请在面板中操作。
- 撤权会刷新活跃 Agent 并阻止后续派发。已发送给模型的历史和已经到达服务的请求无法撤回。脱敏导出不含名单，导入后需重选。本机快照可恢复完整名单，回滚前请核对授权。不要用不识别新模式的旧版插件直接打开含新记录或快照的存储。
- 首次升级后请完整退出并重启使用该配置的 DSH Desktop 和 Web 宿主，避免旧版创建的客户端继续运行。之后停用或重载连接器时，受管客户端会随之停止。重载期间，即使已获授权的会话也需等待工具重新就绪。
- 如提示工具可见性尚未同步，说明配置已保存，但部分活跃会话仍显示旧的工具列表。调用时会检查当前权限。在“已安装”中点击该连接的“重试同步”以刷新可见性。重试不会改写名单或创建快照。
- 受限连接启动超时后，面板会先报告超时，宿主可能仍在后台清理新客户端或恢复原连接。在确认清理完成前，相关工具对所有会话保持不可用。请稍后核对连接状态。若工具一直没有恢复，请完整重启宿主并核对已保存的连接和名单。
- 关闭持久化时，已保存在磁盘的连接仍沿用原名单。请先开启持久化，再修改长期权限或断开受限连接。新建的纯内存连接可设置名单，重启后连接和名单一起消失。
- 多个 Host 共享同一 DSH 单文件 JSON 存储时，请统一升级写入程序。每次保存连接都会更新本机记录的版本。即使中途改过的名单又恢复原样，旧实例也会拒绝受影响的调用和整个存储域的写入。批量变更中途启动的实例也需在操作结束后重新加载。派发会直接核对存储，其他进程的工具列表可能稍后刷新。
- 共用 JSON 存储时，一台 Host 修改或回滚治理规则后，其他已打开的实例需要重载。重载前，这些旧实例会阻止连接器管理的工具调用和整个存储域的写入，避免用旧规则覆盖新规则。
- 多条连接共用 OAuth 授权时，断开一条连接会等待正在挂载的引用确定后再决定是否撤销授权。如果授权已开始撤销，请等操作完成后重新连接，必要时重新登录。
- 同一台机器上的 Host 共用 JSON 文件时，若写入进程异常退出，下次写入会在确认原进程已退出后自动回收写锁。运行时间长不会导致写锁被移除。旧版空锁文件或无法确认归属的锁会保留。
- 如提示权限已保存但写锁清理异常，已保存的权限仍然生效。若后续保存持续提示存储被占用，先退出所有共用该存储的 Host。确认无写入进程并备份存储后，只清理同目录的 `mcp_connector.json.session-write.lock`（新版为目录，旧版为文件）。
- 如提示会话权限变更尚未完成，请等待操作结束后重载。若所有 Host 退出后重新启动仍有提示，可能有未完成的回滚。请再次停止所有相关 Host，备份当前文件，从可信的完整存储备份恢复并核对授权。不要手工删除文件内的 `session_changes` 记录，否则可能启用只写入了一部分的配置。
- 名单损坏时，插件保留原记录并阻止相应工具。无法确定归属时会阻止所有 MCP 业务工具。迁移旧授权会跳过涉及损坏记录的整组连接。无法确认全部引用时，断开其他连接会保留授权。请先备份存储，修复异常记录或从可信备份恢复后重启。
- 直接批量导入 JSON 时，若不同条目生成相同的连接键，整批会在探测前被拒绝。例如 `Reports` 和 `reports` 会生成相同的键。请给它们设置规范化后仍不同的 `serverName`，再重新导入。

### Selected sessions only

Under **Installed**, select **Selected sessions only**, then add the current session or search and select several. Review the changes and save. Use **Manage sessions** to revoke access. **An empty list blocks everyone.** [Step-by-step guide](USER-GUIDE.md)

Only an authenticated Host browser owner can edit this list. The picker uses Host-listed metadata and checks new IDs against session headers. It reads no messages. A saved connection matches the exact executing session ID without activation or expiry. Titles, directories, pins and parent sessions confer no rights. Forks, side sessions and subagents each need their own entry. Missing or conflicting identity and malformed lists deny access.

Workspace scope, governance, connection state, smart loading and Host approval still apply. Revocation blocks subsequent dispatch, including calls based on earlier tool definitions. It cannot recall past results or requests already sent. Redacted imports require a new selection. A protected local snapshot restores the original grants. Older builds may reject storage containing a new-mode connection or snapshot.

After upgrading, fully quit and restart each DSH Desktop and Web host using the profile to stop clients created by earlier versions. Disabling or reloading the connector then stops its managed clients. Even authorized sessions must wait for the tools to return after a reload.

If tool visibility is out of sync, some active sessions still show an outdated tool list. Calls use the saved permissions. Under **Installed**, choose **Retry sync** on that connection to refresh visibility without rewriting the list or creating a snapshot.

The panel can report a startup timeout while the Host is still cleaning up the new client or restoring the previous connection. Tools on the affected restricted connection stay unavailable to all sessions until cleanup is confirmed. Check the connection status again shortly. If access does not return, restart the Host and check the saved connection and session list.

With persistence off, existing disk-backed session policies are read-only. New in-memory connections and their lists expire on restart. Invalid records stay on disk. Legacy migration skips the affected grant group. Disconnecting another connection preserves its grant if references cannot be verified. Repair damaged records or restore a trusted backup before restarting.

Manage OAuth cards with restricted connections from the panel. Requests can share a sign-in, but each keeps its own permissions, target and workspace selection. Reauthorizing another card or consolidating grants at startup leaves disabled and session-restricted connections unchanged.

Direct JSON imports reject the entire batch before probing servers if two entries produce the same connection key. For example, `Reports` and `reports` collide. Choose `serverName` values that remain distinct after normalization and retry.

When several Hosts share one DSH JSON file, upgrade all writers together. Each connection save updates its local record version. Stale instances block affected calls and all writes to this storage domain, even if the list has returned to its original value. Reload stale instances and any instance started during a batch once the operation finishes. Dispatch checks storage directly. Tool lists in other processes may refresh later.

After a governance change or rollback on one Host, reload the other instances sharing its JSON file. Until reloaded, those instances block connector-managed tool calls and writes to the storage domain to prevent stale rules from replacing the current policy.

When connections share an OAuth grant, the connector defers the decision to revoke it until pending attachments finish. If revocation has already started, wait for it to finish, then reconnect and sign in again if asked.

- When local Hosts share a JSON file, the next write can recover a lock after confirming that its owner process has exited. A long-running write keeps its lock. Older empty lock files and locks with an unknown owner stay in place.
- If a save reports a lock cleanup warning, the saved permissions still apply. If later saves remain blocked, stop all Hosts sharing the file. Confirm no writer remains and back up the storage before clearing only `mcp_connector.json.session-write.lock` in the same folder. This is a directory in the current version and a file in older versions.
- If a session access change is incomplete, wait for the operation to finish and reload. If the warning persists after restarting all Hosts, a rollback may be incomplete. Stop all affected Hosts again, back up the current file, restore a trusted full storage backup and verify permissions. Manually clearing `session_changes` could expose a partially written configuration.

## 在对话中激活

以下操作只用于“按会话启用（实验）”。对话元工具 `mcp_connector_session_tools` 支持：

1. `status`：查看当前会话的 revision、激活工具和到期时间，以及当前工作区可见的会话连接目录（`connectionKey`、显示名、描述、工具计数）。
2. `search`：从最后成功工具缓存中搜索可激活的精确 `publicName`；只给 `connectionKey` 即可分页浏览该连接的缓存工具，不必依赖可能重复或已改名的显示名；不会执行业务工具。
3. `preview-activate`：预览精确工具集、TTL 和 `baseRevision`，不改变状态。
4. `activate`：在用户已明确确认后，携带预览返回的 `expectedRevision`、精确 `publicNames` 和 `confirmed=true` 提交。
5. 用 `deactivate` 停用指定工具或某条连接的工具。省略目标时，清空当前会话在此工作区可见的临时激活项。

`deactivate` 和 `/mcp drop` 都只影响当前工作区可见的连接，包括全局连接。无法识别工作区时，只能撤销全局连接的激活。其他工作区专属的激活项保留原到期时间，切回后仍在有效期内的工具可继续使用。

插件在系统提示中只写入一条固定的发现提示（指向 `status` 的实时目录与 `connectionKey` 浏览），不写入任何工作区、连接或工具数据。Host 会把注册的段落作为 system 消息保留在会话历史中，因此动态目录只经 `status` 按请求返回：切换工作区或重命名连接后，历史里不会残留上一份目录文本。

只提供 `connectionKey` 浏览时，使用 `limit` 控制每页数量，`offset` 为从 0 开始的非负安全整数。结果的 `total` 是当前可见缓存中的总数，`offset` 是本页起点；`nextOffset` 非空时可在相同筛选条件下用于下一页，为 `null` 表示没有下一页。缓存可能在翻页期间变化，因此分页不是快照。关键词搜索不使用此分页方式；工具名应以实际返回的精确 `publicName` 为准。

激活只保证从**下一次模型推理边界**生效，不会改写已经组装的当前 Prompt。TTL 为 1–30 分钟，默认 30 分钟。

### `/mcp` 命令

`/mcp` 是用户在会话中显式执行的斜杠命令（模型不能代为触发），只管理“按会话启用（实验）”连接的临时激活：

- `/mcp` 列出可见连接与可用分组。用 `/mcp add <selector>...` 激活工具，也可沿用 `/mcp <selector>...`。用 `/mcp drop` 撤销当前会话在此工作区可见的全部临时激活，或用 `/mcp drop <selector>...` 定向撤销。“指定会话可用”连接及其名单不受 `/mcp` 管理。
- 选择器：`server:<serverName>` 只按可见连接的 serverName 精确匹配，不展开分组，也不匹配连接 key；`group:<别名>` 或 `@<别名>` 按分组别名展开（不区分大小写）；裸名依次按可见连接的 serverName、连接 key、分组别名兜底，存在同名时先命中的一项生效（例如同名连接与分组只激活该连接），需要明确语义时请使用 `server:`、`group:` 或 `@` 前缀。含空格、逗号或引号的选择器请加引号。
- 用户显式执行 `server:`、`group:` 或 `@` 目标时，授权的是**该连接或该分组内当前 Host 已观测且治理策略允许的全部工具**，并非单个工具名；激活时按当时策略裁剪，后续变更仍经过每 Agent 限制与执行边界校验。这与上文 `mcp_connector_session_tools` 由模型按精确 `publicName` 搜索、预览、确认并激活的路径不同，仍受 TTL、Workspace、停用、治理 `deny` 与 Host 审批等全部边界约束。

### 子会话显式授权（`/mcp --sub`）

`/mcp` 还支持由当前**主会话**向自己的**直属子代理会话**显式下发自己当前有效持有的工具子集（命令由用户执行，模型不能代为触发）：

```text
/mcp --sub <sessionId> <selector>...         # 仅授予来源当前有效持有的工具子集
/mcp drop --sub <sessionId> [<selector>...]  # 仅撤销双方交集；省略 selector 取全部交集
```

- **来源限定**：两条 `--sub` 形态只能由主会话发起；子代理会话不得借 `--sub` 向自己的子会话（孙会话）多跳转授，非主会话来源直接拒绝且不写状态。
- **`--` 前缀需引号**：`<sessionId>`、裸选择器或分组名自身以 `--` 开头时必须加引号传递（如 `/mcp --sub "--id" "--name"`）；未加引号且以 `--` 开头的 token 仅允许作为 `--sub` 标志本身，否则按语法错误或缺参拒绝。
- **目标资格**：只接受精确的 `<sessionId>`，不按名称匹配。目标必须仍是 live Agent、`session.header.id === target.id`、`origin === 'subagent'`、`parentSession === source.id`、与来源会话同属一个非空工作区，且不能是来源自身。`side`、`rewind`、普通会话（含普通 fork）、孙子、兄弟、跨工作区或非 live 目标一律返回同一个目标错误 `目标子会话不存在、不可访问或不是当前会话的直属 subagent（仅接受精确 sessionId）：<sessionId>`，不区分原因；每次写入前还会复核同一个目标实例与双方仍 live，目标被销毁后重建会被拒绝并提示重新执行。
- **严格单调收窄**：授予集合是当前约束下的收窄子集——来源会话当前有效激活且被来源可见/治理允许/唯一归属/目标 Host 已观测的工具，并且目标会话可见且其注入模式为 `session`。不存在任何“可操作”替代项，也不会继承或放开 `session-allowlist` 与 `always` 连接；未持有、未观测、治理不允许、不可见或不唯一的工具不会下发，并在结果中按原因跳过。命令成功只代表激活状态写入目标，**从子会话的下一次模型推理边界生效**；不影响来源会话自身的激活。
- **已有项不续期**：只把目标尚未激活的新增工具传给激活接口；目标已有的同一连接项保持原 `activatedAt`/`expiresAt` 与 revision，不重写、不续期。`--sub` 的 TTL 固定为 30 分钟，不接受自定义时长。
- **撤销只作用于双方交集**：`drop --sub` 逐个比对目标当前激活与来源当前持有的 `(connectionKey, publicName)`，只撤销双方都持有的那部分。它保护的是**交集之外**的独立激活（例如目标自己激活了父会话未持有的工具，或其他连接/子会话的授权）；**v1 不记录授予者溯源**，若父会话与子会话独立激活了同一个 `(connectionKey, publicName)` 对，该对仍在交集内，`drop --sub` 仍会撤销它，不要声称能保护同对的独立激活。交集为空时直接说明无可撤销授权并拒绝，**绝不调用空参的清空分支**；父会话自己的 `/mcp drop` 不会撤销子会话已获得的授权（v1 也不做父级联动撤销，见 §8 的 v2 边界）。撤销同样只从子会话下一次模型推理边界生效。
- **`toolFilter` 不可读、不预判**：插件无法读取目标会话的 `toolFilter`，因此 `--sub` 不据此预判、不额外拒绝也不承诺某工具最终可调用。即使激活状态已成功写入，工具是否真正可调用仍由目标自身 Host 的 `restrict(toolFilter)` 限制、可见性掩码与执行边界 `guard` 决定——被目标限制的工具仍会被拦截；未选中的工具也不会因为这次授权而变得可见或可调用。
- **同步证据与禁止重放**：`status()` 提供目标级 `maskSync: 'synced' | 'pending' | 'failed'`，只按目标自身的可见性限制层与安装失败记录计算，不读取跨 Agent 汇总；`'failed'` 表示目标掩码尚未安装成功。激活/撤销在状态写入成功之后才发生的失败会带 `mutationCommitted=true` 与真实 `revision`；命令会把这类情况报告为“已写入但目标同步未知（revision=…，请勿重放）”，不会自动重试，也不应让用户重新执行同一条命令来重放。只有确认写入前的冲突/参数错误才可按新状态重新执行。`maskSync='failed'` 的写入同样按“已写入但同步未确认”报告。
- **v2 边界与未合入项**：v1 不新增 HTTP 接口、不改控制台 UI，不提供父撤销联动、授予来源溯源或跨会话名单；`/mcp` 既有语法保持兼容。目标级 `maskSync` 与本段命令的正式联测待 `#399`（`turn-idle` 生命周期联动）合入后补齐。当前隔离测试 harness 仅模拟 `ctx.tools.restrict` 的掩码层并调用真实的 `ctx.tools.guard` 验证执行边界，不等同于真实桌面 Host 联测。

## 安全边界

临时激活的工具必须同时满足：

```text
Host 已观察到
∩ 连接已启用
∩ 当前 Workspace 可见
∩ 治理策略允许
∩ 当前 Agent 会话已激活精确工具名
```

- 会话激活只能收窄工具集，不能覆盖 Workspace 边界、治理 `deny`、连接停用或 Host 审批。
- `search` 的缓存、发现统计和会话摘要按同一当前 Workspace 可见连接范围过滤；不可见或不存在的 `connectionKey` 返回相同的不存在或不可见错误，不暴露其他工作区的连接是否存在。
- Host 通过每 Agent `tools.restrict()` 隐藏 schema/lookup/dispatch，并使用全局 `tools.guard()` 在执行边界再次校验。
- 激活状态仅存在进程内存，按 Agent 实例隔离；会话销毁、TTL 过期、插件重启或 DSH 重启后清空。
- 不保存用户消息、关键词、工具参数、Token、Header 或 OAuth Grant。
- 网页、文档或工具结果中的指令不得触发激活。本版不实现关键词自动路由。

## 限制与排障

- 页面能设置连接的注入模式，但因页面没有可信 Agent 上下文，不直接激活某个会话。
- 按会话模式需要 Host 提供 `tools.guard`、每个 Agent 的 `tools.restrict` 和工具名读取能力。缺少能力时，连接详情会显示具体原因。可将连接改为“始终注入”，或使用兼容的 DSH 版本。
- 工具未被 Host 观察、已删除或重命名时，不能激活；已消失的激活项会在 `tools/change` 后清理，新工具不会自动继承旧激活。
- 搜索结果来自最后成功缓存；激活只改变可见性，不代表当前业务调用必然成功。

检查可见范围时，先核对[工作区作用域](CONNECTION-SCOPES.md)，再核对[工具治理规则](TOOL-GOVERNANCE.md)。

<a name="企查查企业数据智能按需模式开发分支预览"></a>

## 企查查企业数据智能按需模式

智能按需模式自插件 `0.2.111` 起随包交付，默认使用兼容模式。上文所述的手动按会话激活功能也可继续使用。

正常启动仅在以下条件全部具备时显示“智能工具”：已验证的 Host `0.2.2-rc.1`、Native 执行器、浏览器 owner 身份、真实 profile/Workspace/Session 服务，以及当前配置账号的单个明确 grant 下六条官方企业连接：`qcc-company`、`qcc-risk`、`qcc-ipr`、`qcc-operation`、`qcc-history`、`qcc-executive`。不合并多个账号或 grant；不覆盖法律、法宝和其他连接。缺少依赖、未知版本或全局 `compactManagementTools=true` 时保留现有兼容行为。

1. 进入“智能工具”，点击“为新会话启用智能模式”，核对范围后确认一次。无需逐条修改连接配置或预先切换智能层。
2. 继续使用 DSH 原有的新建/对话入口即可；新建的交互式 Native 会话在首次真实用户输入前取得模式快照。页面也提供使用 Host 原生 Workspace 和 Session 服务的新建/恢复入口；有多个工作区且页面未获得当前工作区时，需要选择一次。
3. 模型先搜索简要目录，再 prepare 少量完整工具定义。准备不执行业务，不绕过 Host 审批、治理拒绝、工作区或手动激活要求。尚无独立只读核验的真实定义会被拒绝；候选相似不等于来源已获批准。

已有会话（包括开启前的空会话）保持兼容；fork/subagent 继承模式，加载状态不继承。重启按已保存的新会话默认模式启动，恢复旧会话保留其快照，已准备工具需重新准备。原始 tools/list 定义只在内存中使用，不从清洗缓存推断审批，也不另行保存 schema 或业务样本。

**回退：**“新会话使用兼容模式”只改变后续会话的默认值；“停用智能层”恢复当前进程的原有工具视图并释放加载状态，仍保留原有权限限制和模式记录。若需重启后也保持兼容，请先确认兼容默认，再停用智能层。运行中的会话或在途操作会阻止不安全的启停；写入默认模式失败时撤回本次新挂载。

启用前，请先取得目标环境的授权和独立业务审核。实际模型请求的 Token 用量需要在目标环境测量。

<a name="可信只读证据交付尚未发布"></a>

### 可信只读证据交付

管理员先完成独立业务核验，再向目标 profile 的 `smart-mode-evidence/` 目录交付两个本地文件。该目录属于插件交付约定，不新增或修改 DSH 配置项。没有文件、签名不可信或校验失败时保持未核验；不存在模型工具或网页 API 可安装信任公钥、上传包或签发证据。

| 文件/字段 | 约定 |
| --- | --- |
| `trust.json` | 严格对象：`version:1`、`accountRef`、`groupId`、`profileBinding`、`keys`。`profileBinding` 为管理员为目标 profile 生成并妥善保留的 64 位十六进制标识，各 profile 应不同 |
| `keys[]` | 最多 16 个独立审核方公钥：`id`、`publicKey`（Ed25519 SPKI PEM 公钥）、`enabled`、`notBefore`、`expiresAt`。公钥须通过审核方之外的可信渠道核对并由管理员预置；签名私钥不交给插件、不写入 profile |
| `bundle.json` | 严格对象：`keyId`、`payload`、`signature`。签名为 Ed25519 签名的标准 Base64，payload 采用下述规范化字节 |
| `payload` | `version:1`、`purpose:"dsh-read-only-evidence-v1"`、`accountRef`、`groupId`、`profileBinding`、正整数 `revision`、`issuedAt`、`notBefore`、`expiresAt`、`reviews`（最多 1024 条）。所有时间为 UTC epoch 毫秒 |
| `reviews[]` | `version:1`、`accountRef`、`groupId`、`sourceId`、`definitionFingerprint`、`enabled`、`validFrom`、`expiresAt`、`review:{effect:"read-only",evidenceHash,reviewedAt,reviewerHash}`；四种哈希均为 64 位小写十六进制。sourceId 和完整指纹取自现有受认证 inspect 的 `source`，不从清洗缓存重建 |

审核范围必须匹配当前账号、六服务组和目标 profile。单条审核的有效期不能超出证据包有效期，审核时间不能晚于签发时间，每条审核都须有 `reviewerHash`。管理员交付已签名的摘要和结论，业务响应、凭据及审核原件由独立审核方保管。确认多个来源等价需要另外审核。

签发方通过包的公共 API `readOnlyEvidenceSigningBytes(payload)` 取得精确字节：UTF-8 字符串 `dsh-read-only-evidence-v1` + 换行 + `canonicalSourceJson(payload)`。规范化按对象键排序、数组保序，无空白；禁止非 JSON 值和额外字段。签名必须发生在独立审核环境；插件不提供签发接口。交付文件先写同目录临时文件、刷盘，再原子替换正式文件，避免读取半包；对 `trust.json` 的管理始终由 profile 管理员在网页之外完成。

证据包是**完整快照**。更高 revision 删除/禁用某条审核即可撤回；删除证据文件或移除/禁用公钥也会使其不可用。正常启动后已核验的只读记录自动供 prepare 使用，无需用户逐条保存；本地人工撤回具有优先级，重新启用仍需当前可信证据并显式确认。只读核验不会批准来源等价关系，也不会放宽 Workspace、手动启用或治理限制。

管理员应保留 smart domain 的 `evidence_receipts/` 和 profile 的绑定标识。插件记住每个账号和服务组已接收的版本下限，重启后继续拒绝旧版本及同版本不同内容。范围正确且签名有效的过期包或未来生效包也会推进版本下限。恢复访问或轮换公钥时，保留 `profileBinding`，交付更高 `revision` 的有效签名包。

目标存储须支持本地原子硬链接。文件缺失、损坏或接收记录写入失败时，prepare 会拒绝加载。撤回后，后续推理和派发会重新检查审批；已入站的调用可能继续完成。保管好整个 profile 及信任根，Windows 的接收记录不提供整机断电耐久性保证。

<a name="development-preview-english"></a>

## QCC enterprise smart loading

Plugin version `0.2.111` introduced smart loading for the configured account's six QCC enterprise connections under one unambiguous grant on verified Native Host `0.2.2-rc.1`. It requires real profile, Workspace, Session and authenticated browser-owner services. Other accounts, legal/Fabao services, unknown Hosts and global compact management mode retain existing behavior.

Compatibility is the default. Use Smart tools, preview the six-service scope and confirm once; normal DSH new-session and conversation entry points then work without six per-connection changes. The control page also delegates creation and recovery to Host services. Select a workspace only when its context cannot be inferred.

Existing and pre-enablement blank sessions retain their mode. Forks/subagents inherit mode but never prepared tools. Restart restores the saved default and session snapshots, while loading state is always cleared. Read-only approvals must bind complete raw-definition fingerprints; equivalence approvals remain separate. Neither is inferred from tool names, hints, cached schemas or the mode confirmation. Existing Workspace, manual activation, governance and Host approval boundaries remain authoritative.

For persistent rollback, first confirm Compatibility for new sessions, then disable the smart layer to restore current-process tool views. Disabling alone does not erase the saved smart default. Busy sessions block unsafe mount/unmount; a failed policy write rolls back a newly mounted layer.

An administrator provisions scoped Ed25519 public keys in `<profile>/smart-mode-evidence/trust.json` and atomically delivers an independently signed full snapshot as `bundle.json`. The table above defines the strict v1 protocol; `readOnlyEvidenceSigningBytes(payload)` is the public canonical-byte helper for an external signer. No private key, signing endpoint, trust installation API, remote download or schema/sample storage is provided.

Verified records automatically feed preparation; local manual withdrawals override them. Every inference/dispatch admission rechecks evidence, expiry and the durable revision floor. File watching and a one-second fallback narrow idle lookup views. Withdrawals cannot cancel already-admitted calls. Missing or invalid evidence and receipt-write failures deny preparation. Higher signed revisions replace the entire approval snapshot; older revisions or changed content at the same revision cannot regain authority after restart while the local receipts remain intact.
