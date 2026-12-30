# MCP连接器用户手册

本手册面向安装和使用 `dsh-mcp-connector` 的 DeepSeek Harness（DSH）用户。服务商或 MCP 原作者如需提交市场卡片，请改看独立 Registry 的[第三方连接器上架指南](https://github.com/duhu2000/dsh-mcp-connector-registry/blob/main/docs/ONBOARDING.md)。

## 按任务开始

第一次使用请从[统一首次成功入口](tutorials/README.md)开始：安装并重启正确 profile，只选一种连接方式，确认工具来源，再回到正常 DSH 会话完成服务商许可的首次只读调用。

- 已有其他客户端配置：从[迁移 `mcpServers` JSON](tutorials/JSON-MIGRATION.md)开始，逐项验证配置保存、工具发现/注册和只读调用。
- OAuth 卡在注册、授权或刷新：看[OAuth 连接诊断](tutorials/OAUTH-DIAGNOSTICS.md)，先按阶段与稳定代码排查，不反复提交未获授权的账号。
- 已连接多个服务却找不到工具：看[跨连接找工具与发现失败恢复](tutorials/TOOL-SEARCH-RECOVERY.md)。缓存可查不等于当前可调用。
- 需要一条可复核任务：从[三个首次成功场景包](tutorials/FIRST-SUCCESS-SCENARIOS.md)选择企业信息、本地文档或授权办公数据的只读场景，并按[可信状态文案](tutorials/TRUSTED-STATUS-COPY.md)记录未知项和证据。

这些操作教程和场景包不代表对所有服务商完成了真实业务调用验收；正式调用仍受服务商权限、费用与 DSH Host 审批约束。

## 1. 安装、升级与重启

要求：DSH Desktop 或 `web` profile，Node.js 20 或更高版本。

Desktop：启动应用完成初始化，通过应用菜单“管理 dsh 命令…”注册或修复配套 CLI，再完全退出应用，在新终端执行：

```bash
dsh plugin --profile desktop add dsh-mcp-connector
```

默认 Web：

```bash
dsh plugin --profile web add dsh-mcp-connector
```

自定义部署以宿主实际加载的 profile 为准；设置了 `DSH_HOME` 时，终端须沿用相同值。npm 安装的 CLI 可能拒绝管理 `desktop`，此时请使用 Desktop 配套 CLI，不要改用 `web`。

默认 Web 也可以运行一键安装脚本（其他 profile 需设置 `DSH_PROFILE`）：

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/duhu2000/dsh-mcp-connector/main/install.sh)
```

重复执行同一安装命令即可升级。安装或升级后必须让 DSH **完全退出并重新启动**，仅刷新浏览器页面不足以替换已经加载的插件代码。

- DSH Desktop：退出应用后重新打开。
- `dsh web`：停止原进程，再运行 `dsh web`。
- 浏览器访问：默认打开 `http://127.0.0.1:3080`。

如果重新运行 `dsh web` 出现 `EADDRINUSE 127.0.0.1:3080`，说明已有 DSH 进程正在监听 3080 端口，并不表示插件安装失败。可以直接打开现有页面；若确实要重启，先在原终端停止进程，或用下面的只读命令确认监听者，再正常结束对应 PID：

```bash
lsof -nP -iTCP:3080 -sTCP:LISTEN
kill <PID>
dsh web
```

不要同时启动两个 `dsh web` 实例。

## 2. 打开 MCP连接器

重启后，可以用以下任一方式打开：

- 在 DSH 左侧主导航点击“MCP连接器”。DSH `>=0.2.0-rc.2` 使用宿主原生面板行，展开、折叠、选中态和键盘操作均与其他主导航一致；DSH `0.1.x` 自动使用左侧底部兼容入口。
- 打开“设置 → MCP连接器”，展开卡片并点击“打开 MCP连接器”。支持旧插件配置页的宿主也可从“设置 → 插件 → 插件配置 → MCP连接器”进入；部分 DSH 版本没有“插件”菜单，不应以该菜单是否存在判断插件安装状态。按钮复用同一个连接器弹框，不要求侧边栏入口可见；关闭弹框后仍回到设置页。

如需腾出侧边栏空间，可在同一配置卡片关闭“在侧边栏显示 MCP连接器”。该偏好作用于当前 DSH profile，并在重启后保留；它只隐藏快捷入口，不停用插件、已连接 MCP Server 或工具。如果隐藏时正在原生连接器面板，页面会先返回当前会话；之后仍可从该配置卡片直接打开弹框，或重新开启入口。旧版 DSH 没有 Settings 能力时，插件保持入口可见，不会因设置功能进入 Safe Mode。

页面顶部提供：

- **市场**：浏览内置目录与远程 Registry 合并后的公开连接器，页签徽标显示当前卡片数。
- **已安装**：查看已经保存到本机的连接，页签徽标显示连接数。
- **工具**：查看已启用连接中发现的工具、来源和参数。
- **搜索**：在市场按名称、服务商、简介和标签查找。支持使用场景的卡片还可按问题关键词查找。
- **添加连接**：导入 JSON、手动配置 HTTP/stdio，或从市场描述 URL 安装。
- **更新插件**。标题旁显示当前运行的版本。Windows 和 macOS 桌面版在打开面板时自动检查，发现新版后点击“去插件页更新”，在宿主的插件详情页点击“更新到…”。如果未能跳转，从侧栏打开“插件” → “已安装” → `dsh-mcp-connector`。Web 版有兼容更新服务时，可在连接器面板内更新并查看进度。[插件更新说明](PLUGIN-UPDATE.md)
- **刷新连接器目录**：重新拉取 Registry 卡片，并更新连接健康状态；该操作不会升级 MCP连接器插件本身。

## 3. 浏览市场与分类

默认选择“全部”，页面按以下顺序分章节展示：推荐、企业数据、金融投资、法律合规、开发工具、办公协作、调研分析、设计创意、效率工具、其他。

- 卡片显示「查看 N 个使用场景」时，点击可筛选该连接器的问题。其他卡片仍可直接查看详情或按需连接。
- 推荐区展示精选连接器。各业务分类先展示最多 4 张卡片，数量更多时可点击“查看全部”，再点击“收起”。
- 点击某个分类标签后，只展示该分类的全部卡片。
- 分类栏固定在页面 Header 内，滚动卡片时不会遮挡内容；切换到“已安装”后自动隐藏。
- 远程目录不可用时，插件会继续使用上次缓存或随包内置目录，不影响已有连接。

## 4. 连接市场卡片

新连接提交前会显示目标范围。已在 DSH 中选择 Workspace 时默认为“当前项目”；选择“所有项目（全局）”后，当前 profile 的每个 Workspace 都会继承该连接。OAuth、免密、Bearer/API Key、JSON 导入和 URL 安装使用相同规则。

卡片右侧按钮会根据鉴权方式和当前状态变化：

| 按钮/状态 | 含义 | 操作 |
|---|---|---|
| `连接` | OAuth 或免密连接器尚未连接 | 点击后按页面提示完成授权或连通性检查 |
| `配置` | 需要 Bearer Token 或 API Key | 录入服务商签发的凭据并验证 |
| `需重新授权` | OAuth 授权过期、被撤销或不可用 | 点击后重新完成 OAuth 授权 |
| `自动重试中` | OAuth Token 刷新遇到网络或服务端暂时故障 | 无需重新授权；保持 DSH 运行，插件会按退避策略自动恢复 |
| `状态未知` | 本机已有配置，但本进程尚未观察到可用性检查结果；不代表健康或异常 | 点击“刷新连接器目录”，或在该连接上点“重新连接” |
| `已连接` | 最近一次健康检查通过 | 可直接在会话中使用对应 MCP 工具 |
| `部分异常` / `连接异常` | 一个或多个 Server 未通过检查 | 打开详情查看提示，核对网络、权限和服务状态 |

Bearer/API Key 连接器会先执行 MCP `initialize` 验证。所有 Server 通过后，凭据才会保存并出现在“已安装”中；验证失败不会写入新凭据。

stdio 市场卡片也可能显示一个或多个凭据字段，例如 API Token、区域或租户标识。卡片目录只声明字段名称及其环境变量映射；提交后，真实值仅保存到 DSH 本机连接记录，并由插件注入该 stdio 进程的 `env`。市场、状态页和日志不会返回这些值。插件会等待 Host 完成首次 MCP 初始化与工具同步后再保存连接；失败或超时不会增加已安装数量，卡片也不会提前显示“已连接”。

“企查查·智能文档解析”会通过一次 OAuth 一键授权配置两个互不冲突的入口：

- `qcc-document`：远程 Agent，解析公网可访问的在线文档或图片 URL。
- `qcc-document-mcp`：本地 Agent，通过 `npx -y qcc-document-mcp` 读取对话中上传、粘贴或指定路径的本机文件，自动上传并提交解析；要求 Node.js 20+。

点击“连接”后只需完成一次企查查 OAuth 授权，插件会同时注册上述两个 Server。OAuth Access Token 仅在运行时注入本地子进程的 `QCC_DOCUMENT_AUTHORIZATION`，不会写入市场目录、连接记录、页面状态或日志；Token 刷新后本地 Agent 会自动更新。从旧版手工 API Key 配置升级时，点击“升级一键授权”，只有在新授权与两个 Server 都启动成功后才会原子替换旧连接；失败会保留原配置。

旧版本只配置过远程入口时，卡片会显示“升级一键授权”，不会把单入口误报为完整连接。完成 OAuth 后，插件先验证两个 Server，再原子保存；任一入口失败都不会留下半套配置。

OAuth 一键连接要求服务商支持标准 OAuth 2.1/PKCE 和公开元数据发现。动态客户端注册既支持无需客户端密钥的 `none`，也支持服务商签发密钥的 `client_secret_post` 与 `client_secret_basic`。客户端密钥仅与 OAuth Grant 一同保存在 DSH 本机，用于换取、刷新和撤销 Token；插件不会要求用户把 OAuth Token 或客户端密钥复制到聊天中。如服务商在动态客户端注册阶段返回 HTTP 403，页面会明确提示“客户端注册被拒绝、尚未进入浏览器授权”；这通常需要服务商审核或登记客户端，重试用户授权无法绕过。

当市场描述声明 `grantSharing: "issuer"` 时，同一账号下 issuer、scope 和客户端鉴权方式相同的卡片可复用覆盖目标资源的 OAuth 授权。首次授权只启用所选卡片。同组请求并发时，每个请求单独核对操作权限、连接目标和项目范围。若一张卡片包含“指定会话可用”的连接，请从面板管理该卡片的授权。重新授权其他卡片或启动时归并历史授权，都不会自动更改停用或限定会话的连接。

Desktop 与 `dsh web` 并发时，插件使用跨进程锁串行轮换，并从每个 Grant 的独立原子日志读取最新 Token，避免 DSH 整文件 storage 的旧进程快照覆盖新凭据。网络、OAuth 元数据发现或服务端 5xx 等暂时故障只进入“自动重试中”。确认 journal 中也没有更新 Token，且明确收到 Refresh Token 或客户端失效错误时，才进入“需重新授权”。

## 5. 查看详情、Prompt 与工具

**从使用场景继续原问题**

1. 在「市场」搜索问题关键词，例如「工商变更」「认缴出资」或「拟建项目」。点击匹配卡片上的「查看 N 个使用场景」，也可从「已安装」中对应连接器的使用场景入口进入。
2. 市场卡片列出该连接器的全部场景。「已安装」按当前工作区和具体服务显示场景。例如企业工商的历史服务只列出历史查询。输入关键词筛选，选题进入详情，也可在详情中切换使用场景。查看所需输入、工具来源和核验要点，确认权限及费用。需要连接时，完成连接后再回到所选场景。
3. 填写企业名称或其他参数。要接着原问题查询，请手动附上允许共享的原问题和必要材料。插件不会自动读取之前的对话。
4. 核对预览中的主体、时间范围和待查字段，再带入会话草稿。预览和带入草稿都不会自动发送或调用工具。自行发送后按宿主提示审批，对照[案例与核验要点](tutorials/QCC-SCENARIOS.md)检查真实返回。

「本机连接统计」分别累计「从市场卡片进入」「从已安装进入」「选择场景」「预览」「工具说明点击」五项操作的次数。这些计数保存在本机，不包含企业名、搜索词或原问题，不能据此推算用户人数或成功查询次数。企查查工具说明链接只用固定来源和场景编号等参数标记入口。

点击卡片或“详情”可打开连接器详情：

1. 阅读服务说明、鉴权方式、数据范围与可能产生的费用或副作用。
2. 在“试试这样用”中选择示例 Prompt；带变量的模板会先要求补齐查询主体等信息。
3. 展开“工具详情”查看工具总数和服务入口数。同一连接器内，名称完全相同的工具在总数、默认列表及搜索结果中只算一次。选择服务入口可查看它提供的工具。一个工具有多个入口时，选择所需入口后再查看参数或调整该入口的工具策略。
4. 点击“去试试”或 Prompt 的发送按钮，在当前工作区创建或复用空白会话并写入草稿。如果已有未发送文字或附件，会保留原草稿并另建会话。插件只带入草稿，核对后再自行发送。

连接成功后，工具按 `mcp__<serverName>__*` 前缀提供给模型。工具清单来自服务端，实际数量会随服务商权限和版本变化。成功发现后，插件会在当前 profile 保存一份安全裁剪的工具元数据；实时发现失败时仍显示这份“最后成功缓存”，但保持连接失败/未知状态并标注缓存时间，超过 24 小时还会显示陈旧提示。详情与“已安装”列表会展示最近一次诊断的阶段、稳定错误码、说明、建议动作和最近成功时间。

对话中可用 `mcp_connector_tool_search` 按名称、标题或描述搜索缓存，再用 `mcp_connector_tool_detail` 精确读取某个工具的参数 schema。两者只用于发现，不代理或执行 MCP 调用。

### 5.1 工具工作台：统一查找工具

1. 先连接所需 MCP 服务，打开顶部“工具”页；工具发现会在后台进行，无需先打开每个连接的详情。
2. 输入工具名或描述中的关键词。精确工具名优先；同名工具仍可能来自不同连接，请核对来源。
3. 使用“连接”“服务”“发现状态”筛选缩小范围，点击“清除筛选”恢复。结果按页展示。
4. 工具页搜索的是已启用且当前范围可见连接的成功缓存，不是市场中所有未安装连接器的工具。未选择 Workspace 时仅显示全局连接。
5. 没有结果时先清除筛选，并确认连接已启用、范围正确且至少成功发现过一次；首次发现可能仍在等待。

### 5.2 查看参数与来源

每条结果展示连接器、连接、服务、最近发现状态和最后成功缓存时间。点击“参数详情”查看类型、必填、说明、枚举和嵌套结构。

复杂引用、组合规则或过大结构会提示摘要限制；可展开“原始 Schema（安全缓存）”继续查看。这里的原始 Schema 仍是安全裁剪后的缓存，不含被移除的默认值或示例，也不保证保留超限字段。此页不执行工具。

### 5.3 发现状态和最后成功缓存

“尚未发现”表示还没有当前发现状态；“Host 状态未知”表示宿主状态无法确认；“最近发现成功/失败”仅代表最近一次发现，不保证随后调用的结果。

失败时已有的最后成功工具缓存仍可查看；超过 24 小时会提示陈旧。没有成功记录则无法提供缓存，成功空列表也不代表故障。连接改配、停用或断开可能使原结果不再可见。

### 5.4 检查连接与重新发现

展开“连接状态与故障处理”，先阅读阶段与建议。“检查连接”执行该连接的健康检查；“重新发现工具”重新获取该连接的工具元数据。两者不是目标工具试运行，也不保证自动修复。

同连接进行中的操作会合并，频繁操作有冷却；工具页操作不能绕过有效限流等待。鉴权失败请到“已安装”页更新凭据或重新授权。

健康后台发现五分钟后到期；页面保持 SSE 连接时按调度检查到期项，普通故障指数退避，限流结合 `Retry-After` 等待，鉴权失败暂停自动重试。不要把“刷新工具视图”误认为强制访问所有服务，它只刷新缓存视图。

## 6. 添加自定义连接

点击“＋ 添加连接”后有三种方式。

**工具前缀与显示名可以不同。** DSH 要求 `serverName` 由 1 至 32 个英文字母、数字、下划线或连字符组成。手动配置与 JSON 导入会先归一化名称，再检查长度。若名称过长，可以保留原显示名，另填较短且唯一的 `serverName`，例如 `sales-reports`。连接器不会截断标识。旧配置中不兼容的连接会保留在原存储中，启动时跳过加载。请备份后核对原连接的范围、治理规则和会话名单，再使用合规的标识重新配置。

**Tool prefix and display name.** DSH accepts a `serverName` of 1 to 32 ASCII letters, digits, underscores or hyphens. Manual setup and JSON import check the length after normalization. You can keep a long display name and specify a short, unique `serverName` such as `sales-reports`. The connector never truncates it. Older incompatible records stay in storage and are skipped at startup. Back up the original configuration and review its workspace scope, governance rules and session list before configuring a new identity.

### 6.1 导入 `mcpServers` JSON

支持 Streamable HTTP、历史 `sse` 配置和 stdio。历史 `sse` 连接通过随包适配器接入，也遵循相同的 `serverName` 限制。

```json
{
  "mcpServers": {
    "my-http-server": {
      "type": "streamable-http",
      "url": "https://example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_ACCESS_TOKEN"
      }
    },
    "my-local-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@vendor/example-mcp-server"],
      "env": {
        "EXAMPLE_MODE": "readonly"
      }
    }
  }
}
```

导入前请把示例占位符替换为自己的值。凭据只应在本机导入，不要把含真实 Token、API Key、密码或 Cookie 的 JSON 提交到 Git、Issue 或聊天。导入私有 IP 或 CGNAT 共享地址的明文 HTTP 端点时，请先核实网络路径，再在对应 Server 条目中显式增加 `"allowInsecurePrivateNetwork": true`。脱敏导出会保留该标记。

### 6.2 手动配置

- **HTTP/SSE**：填写名称、HTTPS MCP URL、可选 Header 和传输方式。旧版服务请选择 `SSE (HTTP + SSE)`，不要将其当作 Streamable HTTP。回环 HTTP 可直接使用。私有 IP 或 CGNAT 共享地址使用明文 HTTP 需勾选风险确认。
- **stdio**：填写本机命令、参数、环境变量和可选工作目录。

**使用 Tailscale 时**，请先确认目标设备和实际路由。运营商也可能使用 `100.64.0.0/10`，仅凭 IP 无法判断流量是否经过 Tailscale。确认可信后，直接填写设备 IP、端口和 MCP 路径。若通过「编辑配置」修改已有连接，请在该条连接的 `url` 同级添加 `"allowInsecurePrivateNetwork": true`。使用 MagicDNS 域名时仍需 HTTPS。

stdio 进程由 `@deepseek-ai/dsh-mcp-client` 管理，插件透传 `command`、`args`、`env`、`cwd`，并等待 Host 完成首次 MCP 初始化和工具同步。stdio 会以当前用户权限启动本机进程，只运行你信任的软件包和命令。手动 HTTP 配置也会在保存前执行 `initialize` 校验；验证失败时表单内容仍保留，且不会生成无效连接记录。

### 6.3 市场卡片 URL

填写一个公开的 HTTPS Connector Descriptor URL。描述文件只能携带公开元数据，不应包含任何凭据；安装后仍由用户在本机完成 OAuth 或录入 Key。

## 7. 管理已安装连接

在“已安装”中可以：

- 查看连接状态和 Server 数量；
- 编辑自定义或 JSON 导入连接的标准化 JSON，并保存后重新连接；
- 修改自定义或 JSON 导入连接的显示名，无需先停用连接；
- 选择“始终注入”、“按会话启用（实验）”或“指定会话可用”；
- 启用或停用连接；
- 重新授权 OAuth，或重新录入 Token/API Key；
- 执行健康检查；
- 重新连接：重建 Host 侧条目并复检，用于“状态未知”或 Host 已放弃重连的连接；它不修改配置、凭据、范围或启停状态；
- **检测企查查旧授权**可扫描并复制旧工商、法律插件的本机授权。已经迁移后遇到红色**连接异常**，直接点击市场卡片，或在“已安装”的对应连接点**查看处理步骤**。
- 断开连接并删除该连接的本机配置。

断开 OAuth 连接时，其他连接仍在使用的授权会保留。若有连接记录损坏，插件会保留无法确认引用情况的授权，迁移旧授权时也会跳过涉及损坏记录的整组连接。请先备份并修复存储，再重启检查。确认最后一个引用已移除后，插件会尽力撤销授权并删除本机副本。旧插件仍管理的授权由旧插件负责撤销。

“重命名”只修改用户看到的连接显示名，不会改变 connection key、`serverName`、`mcp__<serverName>__*` 工具前缀、连接范围、凭据或启停状态，也不会重新挂载 MCP Server。市场连接器的名称继续由公共目录维护。

“编辑配置”会展示一条标准化的 `connections` JSON，不保证恢复最初导入文本的排版、注释或字段别名。`serverName` 与 connection key 共同标识现有连接，因此不能在此修改；如需新的工具前缀，请另建连接。Token/API Key、Header/env 值、stdio 参数、本地目录以及可能含凭据的 URL 不会返回页面，而是显示 `<KEEP_EXISTING>`：保留标记表示继续使用本机原值，替换标记可录入新值，删除对应字段可清除该项。

启用中的连接点击“保存并重连”后会先验证新配置、创建快照，再原子更新 Host 与本机记录；任何校验、启动或持久化失败都会保留原连接。停用连接可以保存配置但仍保持停用。连接范围和启停状态均不会被 JSON 静默改变。市场/OAuth 连接继续使用卡片的“配置”或“重新授权”流程。

### 企查查旧插件迁移后显示连接异常

1. 点击异常卡片，查看这条连接实际命中的插件或旧服务条目。工商插件的安装包名为 `qcc-dsh-mcp-oauth`，条目 ID 为 `qcc-mcp-oauth`。法律插件的安装包名为 `qcc-dsh-mcp-legal-oauth`，条目 ID 为 `qcc-legal-mcp-oauth`。
2. 如果提示插件仍启用，进入 **DSH 主界面 → 插件 → 已安装**，按安装包名找到提示的插件，关闭插件开关。旧版 DSH 可从**设置 → 插件市场**进入。请保留旧授权，旧插件的“断开授权”会尝试撤销凭据。
3. 如果提示旧插件已经停用、仍有旧服务条目启用，请在宿主插件配置中按弹框列出的完整条目 ID 核对并停用对应旧条目。如果界面没有条目开关，请把列出的 ID 交给管理员处理。法律连接的新旧条目可能使用相同的短 ID，请一并核对服务名称。
4. 完全退出 DSH 并重新启动；回到 **MCP连接器 → 已安装** 确认状态。若提示**需重新授权**，从对应卡片重新授权。若使用仅内存模式，重启后需在“检测企查查旧授权”中重新复制，或重新授权。

### 7.1 配置备份与恢复

“已安装”页的“配置备份”提供两种互补能力：

- **脱敏导出**：复制或下载可携带 JSON。Token/API Key、静态 Header/env 值、stdio 参数、本地目录以及可能含凭据的 URL 会变成明确占位符；目标设备导入前必须重填。OAuth 只导出连接引用，必须从市场重新授权。
- **本机快照**：连接、配置、导入、重命名、启停或断开前自动保存变更范围，也可手动创建；最多保留 20 个。恢复前可查看将恢复和移除的 key，恢复过程中任一 Server 或持久化步骤失败会整体回到恢复前状态。

快照可能包含用于原样恢复的本机凭据，因此只保存在当前 profile 的 storage domain，不会通过 Web API、对话工具或日志原样返回。断开并撤销 OAuth 后，快照不能重建服务端 Grant，会明确要求重新授权。完整边界见[配置备份说明](CONFIG-BACKUP.md)。

### 7.2 Connection、Server 与 Tool 治理

连接器详情的“工具详情”支持三层 allow/deny：Tool 规则优先于 Server，Server 优先于 Connection，没有显式规则时默认允许。“已安装”页的连接停用是物理下线状态，不能被下级 allow 覆盖。

每次修改先显示 Host 已观察工具的影响预览，确认后按 revision 提交；策略并发变化时会要求重新预览。最近 20 个 revision 可回滚。拒绝规则同时通过 DSH Host 的逐 Agent restriction 和最终执行 Guard 生效，不是只隐藏页面。

工具尚未被 Host 观察时显示“未观察”，不会报告为“已禁用”或“健康”。工具删除或重命名后，旧规则标记为失效但不会误伤新工具；新注册工具自动继承 Server/Connection 规则。完整语义见[治理说明](TOOL-GOVERNANCE.md)。

### 7.3 按会话启用工具

“始终注入”是旧连接的兼容默认值。当某条连接工具较多、但只在少数会话使用时，可在“已安装”将它改为“按会话启用（实验）”。连接和 OAuth/API Key 生命周期保持不变，Host 只是在每个 Agent 中默认隐藏该连接的业务工具。

在对话中，`mcp_connector_session_tools` 先用 `status` 读取当前工作区的会话连接目录（`connectionKey`），再用 `search`（可只给 `connectionKey`）定位精确 `publicName`，然后使用 `preview-activate` 获取 revision；只有用户明确指定后才可 `activate`。默认 TTL 为 30 分钟，可设为 1–30 分钟；激活从下一次模型推理边界生效。会话结束、过期、插件重启或 DSH 重启后均回到休眠状态。

只给 `connectionKey` 浏览时，可用 `limit` 和从 0 开始的 `offset` 分页；结果提供 `total` 和 `nextOffset`，后者为 `null` 时没有下一页。缓存可能变化，翻页不是快照。关键词搜索不使用此分页方式。系统提示只含固定发现引导，不含动态连接目录；`status` 按请求返回当前工作区目录，`search` 的结果、统计和会话摘要也受同一工作区范围限制。不可见和不存在的连接 key 返回相同错误。

会话激活不能覆盖 project/global 范围、Connection/Server/Tool `deny`、连接停用或 Host 审批。插件不会保存会话正文、触发词或工具参数，当前版本也不根据关键词自动激活。完整流程与排障见[按会话启用说明](SESSION-TOOL-INJECTION.md)。

#### 让固定会话长期使用一条连接

1. 在 DSH 主界面打开目标会话，进入 **MCP连接器 → 已安装**，将这条连接的工具注入模式改为 **指定会话可用**。
2. 点击 **添加当前会话**，或搜索会话标题、短标识后勾选多条。同名时查看更新时间和短标识。Host 无法确定当前会话时，按钮不可用。
3. 点击 **预览授权变化**，核对新增、移除项，再 **确认保存**。若提示配置已变更，请重新打开并核对。保存到本机的连接在重启后继续生效，无需激活。
4. 再次进入 **管理会话**，用 **仅看已选** 查找已授权会话。取消勾选并保存即可撤权。**清空名单会阻止所有会话使用这条连接**。改为“始终注入”或“按会话启用”会清除名单，并按新模式开放使用或临时激活。

只有精确的会话 ID 能匹配。改名不影响授权，同一工作区、同名会话、分叉、侧边会话和子代理均不自动获得权限。工作区、治理、停用和 Host 审批继续生效。若找不到某条会话，请在已登录的 Host 所有者界面重新打开选择器。无法核实会话清单时可以移除旧项，不能据此新增权限。

保存配置、导入 JSON 或恢复快照后，若提示部分会话的工具可见性尚未同步，已撤权的会话可能暂时仍能看到工具，但调用会被拒绝。在 **已安装** 找到提示所指的连接，点击 **重试同步**。重试只刷新可见性，无需再次保存、导入或恢复。

从脱敏配置导入后要重新选择会话。本机快照会恢复原名单，可能重新授予已撤销的权限。[了解备份和恢复](CONFIG-BACKUP.md)

#### Keep a connection available in selected sessions

1. Open the target conversation in DSH. Under **MCP Connector → Installed**, change the connection to **Selected sessions only**.
2. Use **Add current session** or search by title or short ID and select multiple sessions. For identical titles, check the update time and short ID. If DSH cannot identify a single current session, select one from the list.
3. Choose **Review access changes**, check the additions and removals, then **Save changes**. If the configuration changed, reopen and review the selection. A locally persisted connection keeps this list across restarts without a timer or activation.
4. Open **Manage sessions** and use **Selected only** to review grants. Uncheck a session and save to revoke access. **An empty list blocks all sessions.** Switching to another mode clears the list and allows default access or temporary activation according to that mode.

The Host matches exact session IDs. Renaming a session preserves access. Other sessions in the same workspace, forks, side sessions and subagents require their own selection. Workspace restrictions, governance, disabled connections and Host approval still apply. Use an authenticated Host owner account to manage access. If the session list is unavailable, remove existing entries or reopen the picker after the Host recovers.

After saving, importing JSON or restoring a snapshot, you may see a warning that tool visibility is out of sync. A session that lost access may still see the tool. Calls from that session are blocked. Under **Installed**, choose **Retry sync** on the affected connection. This refreshes visibility without repeating the save, import or restore.

Select sessions again after importing a redacted configuration. A local snapshot restores the original list and can grant access again. [Backup and restore](CONFIG-BACKUP.md)

### 7.4 project/global 连接范围

“已安装”会在每条连接上显示范围。点击“范围”可选择：

- “复制”增加当前项目或全局绑定，保留原范围；
- “移动”用所选范围替换原绑定。

提交前页面会列出受影响的 Server 和已知工具。确认后才按 revision 写入，可使用“回滚上次范围变更”恢复。范围变更不复制 Token、API Key 或 OAuth Grant；不同连接管理同一 `serverName` 时会拒绝静默覆盖。完整执行和失败边界见 [project/global 作用域](CONNECTION-SCOPES.md)。

### 7.5 如何理解连接诊断

诊断结果只陈述插件实际观察到的事实，不把“配置已保存”当作“连接健康”：

- `unknown` / `状态未知`：没有本进程内的主动检查结果，或 Host 暂时无法提供 stdio 工具注册状态。它既不是成功，也不是失败。
- `stage` / `stageLabel`：失败或未知发生在哪一层，例如鉴权、网络与传输、MCP 初始化、Host 启动、Host 状态观测或工具发现。
- `code`：便于 Issue、自动化和排障引用的稳定代码，例如 `auth`、`dns`、`protocol`、`host-tools-pending`。
- `message` / `action`：当前观察结果与下一步建议；不会包含 Token、API Key 或 OAuth 客户端密钥。
- `checkedAt`：最近一次观察时间；`lastSuccessfulAt`：当前插件进程内最近一次确认可用的时间。插件重启后，如果还没有重新检查，时间为空并回到“状态未知”，不会沿用未经本进程验证的健康状态。

多 Server 连接器只要部分 Server 可用、部分异常，就显示“部分异常”；每条已安装连接仍保留自己的诊断。OAuth Access Token 暂时刷新失败显示“自动重试中”，只有明确的永久授权失败才显示“需重新授权”。

### 旧版 SSE 直接导入（v0.2.114 起）

厂商给出的 `mcpServers` JSON 若含 `"type": "sse"`，可原样粘贴到“添加连接 → 导入 JSON”，只在本机填写真实 Key。`headers` 中的自定义鉴权头会用于 SSE 建连和后续消息请求。也可在“手动配置”中选择 SSE，填写厂商 URL 与鉴权。

插件会自动使用随包适配器，无需用户编写 `mcp-remote` 模板或安装额外软件包。连接成功后查看工具清单，再按实际额度授权执行查询。此功能不授予服务商账号权限，也不保证查询免费。

旧版 SSE 使用 GET 建立事件流，再向服务给出的同源端点 POST 消息；Streamable HTTP 使用原 URL 发起 POST，两者不可互换。未声明传输方式时仍默认 Streamable HTTP，不根据 URL 后缀猜测，也不在鉴权失败时切换协议。若以前导入时已经被旧版保存成 HTTP，可编辑该连接，将 `transport` 改成 `sse` 后重新验证。现有 stdio 兼容模板仍可用，不自动迁移或建立重复连接。

适配器拒绝重定向及跨源消息端点；协议不兼容时需服务商提供同源配置。断开后不自动重放业务请求，避免重复扣费。当前真实摩熵业务验收来自既有兼容模板；内置适配器已通过本机隔离 Mock 回归，真实账号可在更新后继续验证，不会自动执行付费查询。

## 8. 兼容性、架构与责任边界

### 8.1 兼容矩阵

| 能力 | 当前支持 | 说明 |
|---|---|---|
| DSH 宿主 | Desktop / `web` profile | Node.js 20+；连接保存于当前 profile |
| 官方 MCP 客户端 | `@deepseek-ai/dsh-mcp-client`，版本范围见 [package.json](../package.json) | 负责连接生命周期、stdio 进程和工具注册。0.3 系列支持 `0.3.0-alpha.1` 和从 `0.3.0-rc.1` 起的版本。0.4 系列的版本预检范围为 `>=0.4.0-alpha.1 <0.5.0-0`。已实测 `0.4.0-alpha.1`、`0.4.0-alpha.2`、`0.4.0-alpha.3`、`0.4.0-rc.1`、`0.4.0-rc.2` 和 `0.4.1-alpha.1`。范围内的其他版本仍需验证。 |
| 传输 | Streamable HTTP、旧版 HTTP + SSE、stdio | 厂商 `type: "sse"` 配置直接导入，由插件自动适配宿主 |
| 鉴权 | 无鉴权、Bearer、API Key、OAuth 2.0 PKCE | OAuth 支持动态客户端注册和 Grant 共享 |
| 配置交换 | JSON 导入、脱敏导出、本机快照 | 占位符需重填；恢复原子执行；OAuth 撤销后需重新授权 |
| 作用域 | Workspace project / profile global | 全局由所有 Workspace 继承；project-only 工具由 Host restriction + guard 强制隔离 |
| 治理 | 连接生命周期启停；Connection / Server / Tool allow/deny | 规则作用于当前 profile，支持预览、revision 提交与回滚 |
| 工具能力 | 工具清单与描述发现 | 暂无工具试运行按钮；不会绕过 Host 权限/审批链调用工具 |

### 8.2 谁负责什么

- **MCP连接器插件**：市场目录、配置录入、OAuth/Key 生命周期、连接记录、治理规则、向官方 MCP 客户端创建条目、只读健康检查、工具发现和诊断展示。
- **DSH Host 与 `@deepseek-ai/dsh-mcp-client`**：HTTP/stdio 传输、stdio 子进程环境清理和启动、MCP 生命周期、工具注册、正式工具执行，以及宿主提供的权限与审批流程。
- **MCP Server / 服务商**：工具定义、账户权限、配额、费用、数据新鲜度和实际副作用。
- **用户与模型**：确认调用目的、参数与影响；涉及写入、付费、发布、删除等副作用时，遵循 Host 的确认/审批流程。

在连接器详情页可以查看工具及其参数。要实际试用，可点击「去试试」，核对草稿后自行发送，由 DSH Host 按当前工作区的策略处理调用和审批。详见[在 DSH 会话中试用 MCP 工具](TOOL-TRIAL-DESIGN.md)。

### 8.3 当前限制

- 健康摘要和最近成功时间目前只保留在插件进程内；重启后先显示“状态未知”，直至重新检查。
- HTTP 工具清单使用只读 MCP `tools/list` 发现；stdio 工具清单读取 Host 已注册工具。Host 不提供可观测状态时只能报告未知。
- 最后成功工具缓存只保存名称、标题、描述和安全裁剪后的输入 schema，不保存调用参数、调用结果、原始错误或凭据；断开、修改连接配置或恢复快照会清理相关缓存。
- 页面实时状态使用同源 SSE，事件只发送变化类别、序号和时间；断线时浏览器按 EventSource 规则自动重连，页面重新可见时主动刷新一次。
- 连接凭据、快照、治理规则和作用域历史都存储在当前 profile；project/global 不跨 profile 同步。
- Workspace 被删除后，原 project-only 绑定保持 fail closed，需手动移动到当前项目或全局。
- 连接级停用可逆；断开会删除本机连接，并在授权不再共享时尽力撤销 OAuth。非 OAuth 配置可用断开前快照恢复；已撤销的 OAuth 必须重新授权。

## 9. 安全边界

- 凭据仅保存在 DSH storage domain，不进入市场目录、Git 仓库或对话历史。
- stdio 目录只能声明凭据字段与 env 映射，不能给出真实值；Registry 探针不会执行目录中的本地命令。
- OAuth 动态注册返回的 `client_secret` 不出现在目录、连接状态或日志中；断开连接时与 Refresh Token 一起尽力撤销并删除本机记录。
- 外部地址默认必须使用 HTTPS，本机回环地址允许 HTTP。自建连接只有在显式确认风险后，才允许 RFC1918 IPv4（`10/8`、`172.16/12`、`192.168/16`）、IPv6 ULA 或 CGNAT（`100.64.0.0/10`）的 IP 字面量使用明文 HTTP。域名、公网 IP、链路本地、云元数据和 [Tailscale 保留服务地址](https://tailscale.com/docs/reference/reserved-ip-addresses)不适用此选项。明文传输的凭据和工具数据可能被监听或篡改。
- Registry 健康探针不持有用户凭据，也绝不会执行目录里的 stdio 命令。
- 连接器能看到的数据和能执行的操作取决于你授予的账户权限；优先使用最小权限 Token/API Key。
- 生成、付费、写入、发布、删除、停止任务等有副作用的工具，应在执行前再次确认参数和影响。

## 10. 常见问题

### 安装后没有入口，或界面仍是旧版

确认安装目标是 `web` profile，然后完全退出并重启 DSH。浏览器强制刷新只能刷新静态页面，不能替换仍在运行的旧插件进程。

### 市场里没有最新卡片

点击“刷新连接器目录”。如果远程 Registry 暂时不可用，页面会继续显示缓存或内置目录；稍后恢复网络再刷新即可。

### Token/API Key 一直验证失败

核对凭据是否过期、是否具备目标 MCP Server 权限、Header 类型是否正确，以及服务商是否要求单独开通或付费。失败的候选凭据不会覆盖本机原有可用配置。

### 工具调用报 `APPROVAL_REJECTED`，但没有看到审批卡片

先检查当前 DSH 会话的审批策略。在 DSH `0.2.2-rc.5` 中，`never` 会自动拒绝需要审批的调用。此时没有审批卡片，工具也没有执行，但宿主仍会提示 `the user rejected tool`。在 `ask` 下点击「拒绝」也会得到同一错误。

需要逐次审批时，请在有人值守的 DSH 会话中使用 `ask`，重新发起调用，在卡片上核对操作和参数后选择「允许一次」或「拒绝」。如果看到的是 `APPROVAL_UNAVAILABLE`，请检查当前会话是否有可接收审批请求的客户端或通道。

### stdio 启动失败

页面会在有限时间内结束等待，并区分命令不存在、进程退出、初始化失败或启动超时。先在终端确认命令本身可执行、软件包可信、Node/运行时版本满足要求，并检查 `cwd`、参数和环境变量；随后查看 Host 日志，并在该连接上点击“重新连接”（Host 放弃重连后不会自发恢复）。不要把本机凭据写入公开 Registry descriptor。

#### 1. 确认命令与运行环境

stdio 会以当前用户权限在 DSH 所在机器上启动进程，只运行你信任的软件包和命令。先从连接配置记录 `command`、每个 `args` 元素、`cwd` 和所需环境变量名称；不要复制或公开凭据值。以下使用 Node 演示，其他运行时请替换为实际命令。

macOS / Linux（终端）：

```sh
command -v node
node --version
pwd
```

Windows（PowerShell）：

```powershell
Get-Command node -All | Select-Object CommandType, Source
node --version
Get-Location
```

若找不到命令，先按可信软件的官方安装说明配置运行时，再重新打开终端和 DSH。核对服务要求的运行时版本。终端能找到命令，不代表桌面启动的 DSH 具有相同的 `PATH`；版本管理器、别名或 shell 函数也不一定对 DSH 可见。此时可将 `command` 改为本机实际可执行文件的绝对路径，不要填终端别名。

#### 2. 在相同目录复现同一 command + args

以下路径是占位符，必须替换为本机已安装、可信服务的实际路径；示例不下载软件、不需要账号或凭据。假设配置的 `command` 是 Node 的绝对路径，`args` 仅包含服务入口文件的绝对路径：

macOS / Linux：

```sh
(
  cd '/absolute/path/to/trusted-server' || exit 1
  '/absolute/path/to/node' '/absolute/path/to/trusted-server/server.js'
  result=$?
  printf 'exit code: %s\n' "$result"
)
```

Windows PowerShell：

```powershell
Push-Location -LiteralPath 'C:\path\to\trusted-server' -ErrorAction Stop
try {
    & 'C:\path\to\node.exe' 'C:\path\to\trusted-server\server.js'
    Write-Output "exit code: $LASTEXITCODE"
} finally {
    Pop-Location
}
```

按自己的配置逐项替换参数，不要把整条终端命令塞进 `command`，也不要把所有参数合并成一个字符串。带空格的路径在终端中需要引用；在配置的 `command` 或 `args` 字符串值中保留路径本身，不额外添加 shell 引号。只有服务依赖相对路径时，才需特别核对配置中的 `cwd` 是否存在、可访问且符合服务要求。所需环境变量应在本机安全配置，不要在反馈中粘贴完整 `env` 或包含密钥的命令行。

Windows 下 `.cmd` / `.bat` 是脚本包装器，不等同于可直接启动的 `.exe`；PowerShell 中能运行包装器，不代表无 shell 的进程启动也能运行它。若诊断指向包装器，按该服务文档选择原生可执行文件，或用 Node 运行其可信 JavaScript 入口。不要通过设置 `shell: true`、关闭安全检查或执行策略绕过来解决。

#### 3. 根据结果定位，再回到页面复查

| 观察结果 | 排查方法 |
|---|---|
| 命令不存在 / 路径不存在 | 核对运行时安装、绝对路径及 DSH 进程的 `PATH`；同时确认 `cwd` 存在 |
| 进程立即非零退出 | 查看本地标准错误输出和退出码，核对参数、依赖、运行时版本、文件权限及所需环境变量 |
| 进程退出码为 0，但没有工具 | 确认启动的是 MCP stdio 服务，不是版本查询、安装器或一次性命令；退出成功不代表 MCP 初始化成功 |
| 进程一直等待、没有输出 | stdio 服务可能正在等待客户端输入，这是正常可能性；终端启动只能验证进程，不证明 MCP 握手成功。可按 Ctrl+C 结束，再由 DSH 发起检查 |
| 终端能启动，页面初始化失败 / 超时 | 对比 DSH 的 command/args/env/cwd，查看 Host 日志；确认服务支持 MCP stdio，且普通日志未污染用于协议通信的 stdout（日志应写 stderr） |

修正后重新启动 DSH（如变更了进程环境），在连接详情点击“重新检查”，确认工具发现结果。反馈时只提交版本、脱敏后的诊断代码、退出码和必要日志；不要上传 Token、API Key、完整环境变量或个人路径。

### NAS / 反向代理下版本检查 API 不可用

顶部版本检查失败不等于全部连接器失效，也不等于 npm 故障。先检查浏览器开发者工具中同源 `POST /mcp-connector/api`（`method: versionStatus`）的 HTTP 状态：

- **401**：确认 DSH 登录会话有效，重新登录后重试。
- **403**：核对宿主声明的可信访问地址（含端口）及代理转发的 Host/Origin；不要关闭校验、信任任意来源或自动放行整个局域网。
- **404**：检查插件路由是否挂载，反向代理是否正确转发 `/mcp-connector/api`。
- **5xx**：查看 DSH 和代理服务日志。
- **200 但不是正确 JSON**：可能返回了登录页或代理兜底页面，检查路由和登录状态。

上述状态只能缩小排查范围，不能单独证明根因。反馈时提供 DSH/插件版本、Docker 或原生部署、IP/域名/反向代理访问方式、HTTP 状态和响应内容类型；保持脱敏后 Host/Origin 的协议与端口关系。不要公开 Token、Cookie、完整 HAR、完整响应正文或个人网络地址。

### 为什么显示“状态未知”

这表示插件没有足够证据确认健康或失败，常见于 DSH 刚重启、尚未执行健康检查，或当前 Host 无法读取 stdio 工具注册状态。先点击“刷新连接器目录”；若仍为未知，在该连接（或详情页）点“重新连接”重建 Host 侧条目——Host 的 mcp-client 在连续重连失败后会注销工具且不再自发重试，只有重建条目才能恢复。若重建后依旧未知，再根据诊断的 `code` 和建议查看 Host 日志或升级 Host。不要把“状态未知”理解为“已连接”。

### 如何按诊断代码排查

| 代码示例 | 先检查什么 |
|---|---|
| `auth` | Token/API Key 是否过期、账号是否有目标 Server 权限；OAuth 是否需要重新授权 |
| `refresh` | 网络、OAuth 服务状态和自动重试时间；不要立即重复授权 |
| `dns` / `tls` / `timeout` / `http` | DNS、代理、VPN/专线、证书、IP 白名单、URL 和服务状态 |
| `protocol` | URL 与传输方式是否符合厂商配置；旧版 SSE 应选择 SSE |
| `process-not-found` / `process-exit` / `startup` | 本地运行时、command/args/env/cwd、退出码和 Host 日志 |
| `host-tools-pending` / `host-status-unavailable` | Host 是否完成工具注册、Host 版本是否支持状态读取 |

### 如何反馈问题

提交 [GitHub Issue](https://github.com/duhu2000/dsh-mcp-connector/issues) 时，请提供 DSH 版本、插件版本、连接器名称、复现步骤和已脱敏的错误信息。不要附带 Token、API Key、Cookie、授权码或包含真实凭据的配置文件。


## 自定义 MCP：粘贴 JSON 或填写 URL 后授权

在「添加连接」中粘贴标准 `mcpServers` JSON，或手动填写 MCP URL 并保留「自动检测认证（含 OAuth）」。无需创建市场卡片或提供 Registry JSON 地址。

```json
{"mcpServers":{"qcc-company":{"url":"https://agent.qcc.com/mcp/company/stream"},"tradesparq-trade-data":{"type":"streamable-http","url":"https://mcp.tradesparq.com/mcp/data-search"}}}
```

服务返回 HTTP 401 且提供可用的 OAuth 元数据时，配置保存为「待身份验证」。进入「已安装」逐项点击「进行身份验证」，在服务商页面确认授权。授权、MCP 初始化及首次工具同步成功后才启用连接；取消、超时或失败不会把待授权配置显示为已连接。可以取消后重试，重启后也可以继续授权。

自动授权适用于支持 Authorization Code、PKCE S256 和公共客户端动态注册的服务。需要预登记客户端、API Key 或自定义认证 Header 的服务仍需按服务商说明配置；403、网络故障不会被当作 OAuth 授权提示。已有凭据不会被自动替换。自定义授权只绑定所填写的资源，不自动开通同一服务商的其他 MCP Server。

授权在运行 DSH 的主机上发起，回调使用该主机的本地地址。远程访问 DSH 时，浏览器必须能访问该回调主机；本功能不会自动建立隧道。凭据沿用插件的本机存储与刷新机制，待授权配置不会注册可调用工具。

### HTTP 多凭据卡片（v0.2.116 起）

亿欧等服务需要 Client ID 和 Client Secret 两项凭据。市场卡片会分别显示两个密码输入框，填写后点击连接即可，不需要编辑 JSON 或手工设置 Header。凭据只保存在本机连接中，目录与脱敏备份不包含真实值。若仅看到一个 API Key 输入框，请升级插件再连接；已有 JSON 导入连接仍可继续使用。

描述符维护者使用 `auth.headerCredentialFields` 声明字段、`servers[].headerCredentialBindings` 声明 Header 名到字段 key 的映射。仅用于 HTTP/SSE API Key 连接；Header 值原样注入，不自动添加 Bearer。未知引用、重复 Header、协议控制头和缺失必填值会被拒绝。旧版客户端可继续加载目录，但不能配置这种双凭据卡片。
