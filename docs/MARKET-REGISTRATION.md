# MCP 连接器市场注册指南

## 1. 先区分两种 JSON

| 类型 | 用途 | 是否含凭据 | 显示位置 |
|---|---|---|---|
| `mcpServers` 配置 | 为当前用户直接创建 MCP 连接 | 可以包含 Bearer/API Key | 「已安装」 |
| `ConnectorDescriptor` | 定义可浏览、可授权的市场卡片 | **不得包含任何凭据** | 「市场」 |

`mcpServers` 只有运行连接所需的 URL/Header，不包含厂商、Logo、产品说明、鉴权流程和示例 Prompt，因此导入后不会自动上架市场。

## 2. 先安装到本机市场

1. 按 `registry/schema/connector.schema.json` 编写无密钥的 ConnectorDescriptor。
2. 将 JSON 托管在 HTTPS URL（本机调试可使用 loopback HTTP）。
3. 在插件中选择「添加连接 → 市场卡片」，粘贴 URL。
4. Schema/密钥审计通过后，卡片会持久化到本机市场。

Bearer/API Key 型连接器可在卡片上点「配置」，一次填写凭据后批量连接该卡片的所有 Server。stdio 卡片可通过 `auth.credentialFields` 声明多个输入，并用 `servers[].credentialBindings` 映射到本地进程环境变量；描述文件仍不得包含真实值。

## 3. 提交公共市场

1. Fork 公开仓库 [`duhu2000/dsh-mcp-connector-registry`](https://github.com/duhu2000/dsh-mcp-connector-registry)，在 `connectors/<id>.json` 新增一个描述文件，一个连接器一个文件。
2. 运行 `npm install --legacy-peer-deps` 和 `npm run check`。
3. 提交 PR。CI 会检查 Schema、重复 id/serverName、密钥、URL、MCP initialize、OAuth 元数据和图标。
4. 合并后 CI 重建根目录 `catalog.json`；客户端点击“刷新”后可见，无需重新发布 `dsh-mcp-connector` npm 包。

插件默认通过 `https://cdn.jsdelivr.net/gh/duhu2000/dsh-mcp-connector-registry@main/catalog.json` 读取目录；主源失败时依次尝试 GitHub raw 备用源、上次缓存和随包内置目录。jsDelivr 的分支 URL 存在缓存延迟，合并后的新卡片可能不会秒级出现。

## 4. DSH 外部插件市场验收

`dsh-mcp-connector` 在 `awesome-dsh-plugin` 的注册 PR 为 [#2633](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/2633)。仓库计划每小时执行一次 `.github/workflows/market-registration.yml`，检查以下状态。

1. PR 未合并时记录为 `awaiting-merge`，不误报构建失败；
2. PR 合并后检查上游 `data/plugins/duhu2000__dsh-mcp-connector.yml` 已进入 `main`；
3. 继续检查 DSH Market 实际使用的 `https://awesome-dsh-plugin.com/plugins.json`；
4. YAML 与线上目录均生效后状态为 `accepted`，否则在合并后明确报告目录同步未完成。

本地运行 `npm run market:check` 可核对注册状态。目录中存在条目时，宿主兼容性筛选仍可能隐藏它。原有关键词排名检查单独衡量相关度。

### 宿主监测和提醒

[DSH host and market monitoring](https://github.com/duhu2000/dsh-mcp-connector/actions/workflows/dsh-monitor.yml) 计划在每小时第 37 分钟执行。相关代码进入 main、Release 结束或在 main 上手动运行也会检查。GitHub 可能延迟或漏发定时事件。在 Actions 页面按 `schedule` 过滤才能核对实际定时触发记录。

主分支 CI 和指定的目录、排名、注册及统计工作流结束后，分别判断宿主和市场是否需要补查。所有入口共用串行队列。

- 每次原生定时运行读取 npm 官方的 `@deepseek-ai/dsh` 全量版本和 `latest`、`next`、`alpha`。按既有支持范围分配双平台测试，含已离开标签的版本和旧线补发。常规补跑在最近一次有效宿主检查满 1 小时后执行。渠道变化与上次观测比较，已覆盖版本之间的切换只提醒一次。
- 距离上次完整市场观测满 6 小时，或这次首次发现通道或待测版本有变化时，在测试矩阵中的每版宿主上检查全球及中国区的默认搜索。新增宿主时保留原有检查时间和待核对项，并补查市场。相同的待核对版本不会反复触发额外搜索。
- 相关代码推送、Release 结束和手动运行会重新发现宿主并全量检查市场。功能回归按变化补测。市场收录验收与 Registry 统计同步仍按原计划运行。
- 工作流使用本仓库 main 上同一工作流的运行产物 `dsh-monitor-state-v2` 保存两个有效时间和待核对项。没有可信记录时执行完整检查。跳过、超时、取数失败或排名无法确认时不刷新对应时间，检查未完成的项目等下次唤醒重试。确认隐藏、排名下降或目录版本落后属于有效观测，仍会报告异常。

机器人分别维护宿主和市场提醒。原生定时超过 3 小时没有记录只写入运行诊断。补查前会检查上一有效结果的时间，宿主满 12 小时提醒，任一项满 24 小时标为重要提醒。若本次补查已恢复，间隔记在运行警告中。持续异常按状态变化更新对应 Issue，恢复后分别关闭。只有两个通知作业拥有 Issue 写权限，均不安装依赖或下载运行产物。通知接收取决于 GitHub 订阅设置。

所有时限均在工作流被唤醒时判断。GitHub 完全没有事件时无法主动通知。需要立即检查时可在 main 上手动运行。

### 宿主回归与故障处理

- 监测对连接器 npm `latest`、`next` 运行真实包的基础组。两个标签指向同一包时共跑一次，结果分开记录。新宿主上的主线源码按能力运行基础、工作区、JSON 会话授权和 Web 认证。PR 使用该次构建的测试包。完整 CI 还保留旧版专项。运行摘要列出版本、对象、平台、执行组和缺项。
- 宿主切换、连接器换包、测试要求变化或缺报告时补测对应组合。取数失败、测试中换包或结果不全时保留未决故障。修复一个渠道不会清除另一个渠道的问题。必要时在 main 手动运行监测。市场观测使用 dshmarket 1.88.2，实际目录和候选模拟分列。
- `npm run host:check` 用于比较本地及两个正式包的兼容声明。支持的 0.4 范围为 `>=0.4.0-alpha.1 <0.5.0-0`，正常新增版本无需手填清单。范围外预发布单独提醒。默认宿主进入未支持系列、清单不完整、已知必测版本消失或同版内容异常时需核对官方源。

### 发布前核对

1. 在干净的最终主线提交上安装依赖（`npm install --legacy-peer-deps --ignore-scripts --no-audit --no-fund`），使用 Node 24 和 Python 3。确保当前 GitHub 身份可读仓库、运行记录和工件，并有按需运行 CI 的权限。命令优先使用进程内的 `GH_TOKEN` 或 `GITHUB_TOKEN`，本机也可使用已配置的非交互 Git 凭据助手。
2. 运行 `npm run release:preflight`。核对输出的提交、宿主、平台和报告链接。`requested` 表示是否请求了按需 CI。相同提交、受审文件、依赖和测试计划可复用同一次尝试的完整报告。仅移动到已测宿主的标签不触发重测。PR 包、定时监测和零散报告不能用于发布。
3. 无可用报告或计划变化会触发主线 CI 的完整双平台宿主回归，包含旧版专项。等待上限为 1 小时。主线变化、取消、超时、明确失败或无法取得可信计划时停止。根据输出核对具体失败项或恢复数据源，修复后再准备。成功仅表示满足宿主检查要求，命令不会打标签、推送或发布。
4. 按原授权流程首次推送标签后，Release 的只读作业复核标签和计划，必要时完整重测。上传前的 `npm run host:check -- --candidate` 与本地 `prepublishOnly` 共用最终在线核验。此时新增未测宿主、报告不匹配或无法核验会停发，不在发布作业重测。旧包和市场异常不会否决独立通过的修复候选。
5. 停发后先核对 npm 实际状态和失败步骤。重跑和手动恢复仅按原流程核验已发布的包，不能补发。若需回退，整体恢复原 CI、监测和发布检查，保留监测历史及兼容历史格式的 `scripts/dsh-monitor.mjs`。只保留一个监测写入入口。原声明检查无法确认运行故障已修复，须保留未决告警，直到对应宿主、渠道和平台的真实回归通过。

### 默认搜索和排名

`npm run market:visibility` 使用工作流中的 Node.js 24、隔离宿主和同版本的 dsh-market 后端与客户端。分别从全球和中国区加载目录，按 npm 包名和仓库地址确定唯一条目。以中文空白偏好搜索完整包名及排名脚本的核心关键词。保留原有目录排名检查，两份结果分别展示。

1. 使用市场默认排序，截取第一页后应用宿主筛选。同时报告显示全部时的位置、默认筛选后的名次以及仅替换连接器版本的模拟结果。页面外的条目不会自动递补。
2. 对前面的卡片按目录版本读取 npm 声明。已取到声明且市场判断为兼容性未知的卡片仍占位置。缺少前序卡片的精确元数据时，名次标记为未确认。连接器自身必须明确兼容。
3. 插件条目缺失或身份冲突、收录版本与 npm 不一致、默认筛选异常、搜索不可见或排名不达标都会使检查失败。可在“筛选 → 宿主版本 → 显示全部”中对照查看。更新自有 Discover 索引不会刷新第三方目录。
4. 检查始终使用固定的 dsh-market 版本。上游版本变化或无法读取上游最新版本时，仅在运行摘要和 JSON 报告中提示。候选版本的模拟结果也仅供参考。这些信息不触发市场故障告警。实际搜索所需的目录、连接器发布版本或排名数据不可用时，仍报告检查不完整并等待补查。

## 5. OAuth 一键授权要求

`auth.mode: "oauth2-pkce"` 不是将现有 Bearer Token 改个名称。厂商服务端必须支持：

- OAuth Authorization Code + PKCE S256；
- MCP Protected Resource Metadata（RFC 9728）；
- Authorization Server Metadata（RFC 8414）；
- `authorization_endpoint`、`token_endpoint`、`registration_endpoint`；`revocation_endpoint` 建议提供，但按标准属于可选能力；
- Dynamic Client Registration，且支持 loopback callback URI；
- DCR 的 `token_endpoint_auth_method` 可为 `none`、`client_secret_post` 或 `client_secret_basic`；后两者的注册响应必须返回 `client_secret`；
- Refresh Token；如提供撤销端点，插件会在断开/清理授权时撤销 Refresh Token，否则只删除 DSH 本机授权记录。

DCR 返回的 `client_secret` 由插件与 Access/Refresh Token 一同保存在 DSH 本机 Grant 中，只用于 Token 交换、刷新和撤销，不会出现在目录、状态输出或日志。描述文件只填写服务端支持的 `tokenEndpointAuthMethod`，不得预置客户端密钥。

插件优先读取 RFC 8414 Authorization Server Metadata；若动态注册或撤销端点缺失，会再读取 OIDC Discovery 并仅补齐缺失字段。OAuth 元数据中的授权、Token 等标准端点始终优先。

### 5.1 MCP URL 带查询参数时的 OAuth 资源标识

MCP URL 需要携带查询参数（`?tools=`、`?tenant=` 等）时，OAuth 的 `resource` 参数**不能**跟着带上查询串：RFC 8707 允许授权服务器以 `invalid_target` 拒绝与原始授权不一致的 `resource`，一旦查询串被写进 `authorizedResources`，刷新就会失败，用户会被反复要求重新授权。

因此 OAuth 卡片用 `servers[].oauthResource` 显式声明规范资源标识，`url` 保留查询参数：

```json
{
  "servers": [{
    "serverKey": "search",
    "url": "https://mcp.example.com/mcp?tools=web_search_exa,agent_run",
    "oauthResource": "https://mcp.example.com/mcp",
    "serverName": "vendor-search",
    "transport": "streamable-http"
  }]
}
```

约束：

- 只有 `auth.mode: "oauth2-pkce"` 的卡片可以声明，其他鉴权模式声明会被目录审计拒绝；
- `oauthResource` 必须与 `url` **同源**，且通过 HTTPS / 回环 HTTP 检查，防止描述文件把 Token 引到其他域；
- 实际请求仍使用 `url`（含查询参数），`resource` 授权参数、Token 校验、`grant.authorizedResources` 与刷新参数使用 `oauthResource`；
- 不声明时行为与旧版完全一致（直接用 `url` 匹配）。

为什么这个字段是必需的（2026-10-10 实测）：部分授权服务器签发的 access token **不带 `resource` claim**（Exa 只有 `aud: ["https://mcp.exa.ai", "https://api.exa.ai", "https://mcp.exa.ai/mcp"]`，无 `resource`），此时插件不按 token claim 过滤，而是直接采用 `servers[].oauthResource ?? url`。因此对这类厂商，**是否声明 `oauthResource` 就决定了 `authorizedResources` 是规范值还是带查询串的 URL**；带查询串的值会在每次刷新时作为 `resource` 发给授权服务器。

> 复现提示：卡片一旦被旧版插件安装过，本机 `catalog.dynamic` 里存的就是**已削掉 `oauthResource` 的副本**，仅升级插件不会修复它（连接仍可用，只是 `authorizedResources` 继续走 `url`）。升级后需要**重新安装该卡片**（重新走一次描述 URL 安装）才会带上新字段。

已知边界：`grantSharing: "issuer"` 的卡片在启动时归并历史共享授权（`consolidatePersistedSharedGrants`）按连接记录的 `url` 比较资源。查询参数场景下 `url` 与规范 `authorizedResources` 不再相等，该归并优化会被跳过——不影响连接、刷新与撤销，只是历史多 Grant 不会被自动合并。

符合上述条件的最小描述：

```json
{
  "schemaVersion": 1,
  "id": "vendor-legal",
  "name": "厂商·法律数据",
  "vendor": "厂商名称",
  "category": "法律合规",
  "summary": "法规与案例检索",
  "published": true,
  "auth": {
    "mode": "oauth2-pkce",
    "issuer": "https://auth.vendor.example",
    "scope": "mcp:tools",
    "clientName": "DeepSeek Harness - MCP 连接器",
    "tokenEndpointAuthMethod": "none"
  },
  "servers": [
    {
      "serverKey": "law",
      "url": "https://mcp.vendor.example/law",
      "serverName": "vendor-law",
      "transport": "streamable-http"
    }
  ]
}
```

### 5.2 需要本机环境变量的 stdio 卡片

目录只声明字段和映射，示例见 `registry/connectors/stdio-credential.sample.json`：

```json
{
  "auth": {
    "mode": "api-key",
    "credentialFields": [
      { "key": "apiToken", "label": "API Token", "required": true, "secret": true },
      { "key": "region", "label": "区域", "required": true, "secret": false }
    ]
  },
  "servers": [{
    "serverKey": "main",
    "serverName": "vendor-local-service",
    "transport": "stdio",
    "command": "npx",
    "args": ["-y", "@vendor/example-mcp-server"],
    "env": { "LOG_LEVEL": "info" },
    "credentialBindings": {
      "VENDOR_API_TOKEN": "apiToken",
      "VENDOR_REGION": "region"
    }
  }]
}
```

`credentialBindings` 的 key 必须是合法环境变量名，value 必须引用已声明的字段。不要在 `env`、`credentialFields` 或其他目录字段中填写 Token、Secret、API Key、密码或 Cookie。

## 6. 北大法宝当前适配结论

北大法宝当前公开文档的主路径是在控制台生成 Access Token，然后通过 `Authorization: Bearer ...` 访问多个 MCP Server。因此：

- JSON 导入：可直接使用，显示在「已安装」；
- 公共市场：**技术评估为“有条件通过（Tier 1 / 第三方）”**。可用 `auth.mode: "bearer"` 注册，用户一次填写 Token 后批量连接所有 Server；
- 真正 OAuth 一键授权：需北大法宝提供第 4 节所列的标准端点，或与 DSH 进行预注册客户端集成；仅凭当前 `mcpServers` JSON 无法自动获得此能力。

正式发布公共卡片前还需完成以下门槛：

- 由北大法宝确认可公开使用的产品名称、Logo、描述和支持地址；未确认前必须标识为“第三方/非官方收录”；
- 描述文件不得内置 Token，并明确提示用户需自行注册、购买或开通相应服务；
- 对官网列出的全部 Server 执行 Schema、HTTPS、MCP initialize 和共享 Token 批量连接验证；
- 如要宣称“OAuth 一键授权”，必须补齐并验证标准发现元数据、Authorization Code + PKCE、动态客户端注册、刷新与撤销流程。

因此当前建议是：**可以准备并提交 Bearer 型公共市场卡片；暂不作为“官方精选”或“OAuth 一键授权”卡片发布。**

参考：

- https://mcp.pkulaw.com/docs?doc=authentication
- https://mcp.pkulaw.com/docs?doc=mcp-integration

## 7. Wind 股票数据当前适配结论

万得 AIFin Market 的“万得股票数据服务”详情页公开了标准 MCP 手工配置：

- MCP URL：`https://mcp.wind.com.cn/vserver_stock_data/mcp/`；
- 鉴权：`Authorization: Bearer YOUR_WIND_KEY`；
- 响应协商：`Accept: application/json, text/event-stream`；
- 当前公开能力范围：公司档案、股本与股东、行情报价、技术指标、基本面财务、公司事件、风险与波动性，共 10 个工具。

因此该服务可按 **Tier 1 / 第三方 Bearer 连接器**上架市场：用户填写一次 Wind Key 后建立一条股票数据连接。卡片只描述官网当前公开的股票 MCP 能力，不扩展宣称基金、债券、新闻或宏观数据；实际数据权限以用户的万得账户开通范围为准。

当前公开页面没有展示可由通用客户端自动发现的 OAuth Authorization Code + PKCE 流程，因此本卡片不标注“OAuth 一键授权”。如万得后续开放标准 OAuth 元数据，可再升级为 OAuth 连接器。

参考：

- https://aifinmarket.wind.com.cn/#/market?tab=mcps&detailType=mcp&detailId=wind_stock_data-0

## 8. QVerisMCP 适配结论

QVeris Hosted MCP 提供单一 Streamable HTTP 端点 `https://mcp.qveris.ai/mcp`，
通过 `Authorization: Bearer <QVERIS_API_KEY>` 鉴权，与本插件现有的 Bearer
凭据表单、持久化前 `initialize` 校验和 Streamable HTTP 传输完全兼容。

2026-08-22 使用真实 API Key 完成只读 `tools/list` 验收，QVeris 托管端实际返回
8 个 MCP 工具：`discover`、`inspect`、`call`、`usage_history`、
`credits_ledger`，以及 3 个兼容旧客户端的弃用别名 `search_tools`、
`get_tools_by_ids`、`execute_tool`。当前运行时没有官网文档所列的 `probe`；
市场快照以实际端点为准。官方宣传的上万项能力是经 `discover` 找到的下游能力，
不写成上万个 MCP 工具。

由于 `call` 可能消耗 Credits，且查询内容可能由第三方服务商处理，
该卡片保持 `featured: false`，并执行以下产品约束：

- Prompt 默认只执行 `discover`/`inspect` 和用量审计工具；
- 未经用户明确确认，不执行可能消耗 Credits 的 `call` 或弃用别名 `execute_tool`；
- 卡片明确提醒用户不要提交未获授权的个人信息、商业秘密或敏感业务数据；
- 市场使用用户指定的 QVeris 官方 Logo；由于官网原图返回
  `Cross-Origin-Resource-Policy: same-origin`，在 DSH Desktop 中直链会被浏览器拦截，
  Registry 因此保留官方原图像素并自托管于
  `assets/qveris-logo.png`，对外提供可跨域嵌入的 Raw GitHub URL。

公共无凭据探针已确认端点可达并正确返回 HTTP 401；使用 DSH 本机自有 API Key
执行完整 `initialize → notifications/initialized → tools/list` 后，服务返回
`Mcp-Session-Id`、协议版本 `2025-03-26` 和 8 个工具。验收未执行 `call` 或
`execute_tool`，没有产生付费能力调用。

参考：

- https://qveris.ai/hosted-mcp
- https://qveris.ai/docs/mcp-server
- https://qveris.ai/pricing
- https://qveris.ai/privacy
- https://qveris.ai/terms

## 9. 八爪鱼云采集 OAuth 适配结论

八爪鱼公开 MCP 服务 `https://mcp.bazhuayu.com/` 已验证支持标准远程 MCP OAuth 发现链路：

- Protected Resource Metadata 指向 `https://identity.bazhuayu.com`；
- Authorization Code + PKCE S256；
- Dynamic Client Registration，公共客户端使用 `token_endpoint_auth_method: none`；
- Scope：`openid profile offline_access`；
- OAuth Metadata 发布授权与 Token 端点，OIDC Discovery 补充动态注册和撤销端点。

因此可以作为本市场首个完整的第三方 OAuth 一键授权示例。连接器不复用 WorkBuddy 的 `client_id` 或私有回调协议，而是由 DSH 插件为本机 loopback callback 动态注册独立公共客户端；授权结果只保存在 DSH storage domain。

市场卡片使用八爪鱼官网 favicon 的像素副本并由 Registry 自托管。官方文档基线列出 10 个工具；2026-08-23 Desktop 真实授权后服务端实际返回 12 个工具，新增 `get_task_status` 与 `describe_ecommerce_dataset`，Registry 快照已按运行时结果校正。`list_platforms` 只读调用成功并返回 902 个平台。涉及启动/停止云任务的 Prompt 必须先征求用户确认，实际云采集配额、费用、平台范围与数据使用责任以用户账户和八爪鱼官方规则为准。

参考：

- https://www.bazhuayu.com/ai-open-platform
- https://www.bazhuayu.com/docs/zh/mcp
- https://mcp.bazhuayu.com/.well-known/oauth-protected-resource
- https://identity.bazhuayu.com/.well-known/oauth-authorization-server
- https://identity.bazhuayu.com/.well-known/openid-configuration

## 10. Exa 网络搜索适配结论

Exa 官方远程 MCP 为 `https://mcp.exa.ai/mcp`（Streamable HTTP；`initialize` 返回 serverInfo `exa-search-server`，版本 3.4.2），同时支持无凭据（默认工具）、API Key（`x-api-key` 或 `Authorization: Bearer`）与 OAuth 2.0。

2026-10-09 无凭据实测：

- Protected Resource Metadata：`resource=https://mcp.exa.ai/mcp`，授权服务器 `https://auth.exa.ai`，scope `mcp:tools`，`bearer_methods_supported: ["header"]`；
- Authorization Server Metadata（RFC 8414）：issuer 与声明值精确相等，`code_challenge_methods_supported: ["S256"]`，`token_endpoint_auth_methods_supported: ["none"]`，并发布**动态客户端注册**与**撤销**端点；
- 用本机 loopback 回调按插件同款报文发起 DCR，返回 `201` 与 `client_id`，满足第 5 节"OAuth 一键授权"的全部门槛；
- `tools/list` 在未鉴权时可用；`tools/call` 无凭据走 IP 级免费额度（官方公布 3 QPS / 150 次每日），额度用尽返回 429。

工具面与本卡片的 `?tools=` 参数（2026-10-10 用真实密钥只读 `tools/list` 复测）：

- 无凭据：默认 2 个工具（`web_search_exa`、`web_fetch_exa`）；
- **有凭据**：纯 URL 自动变成 3 个工具——`agent_run` 是"鉴权即白送"，并不需要写进 `tools=`；写成 `?tools=` 精确列表后，**凭据不会向列表追加工具**（只列 2 个就恰好 2 个）；
- 卡片 URL `?tools=web_search_exa,web_fetch_exa,web_search_advanced_exa,agent_run` 鉴权后列出 4 个工具，相对纯 URL 的**净增益只有 `web_search_advanced_exa`**（带筛选/域名/日期/摘要/子页抓取）；
- `tools=` 是**精确替换**语义（不是追加），未知名称会被丢弃；若整份列表都不可识别会静默回落到默认 2 个，因此该列表是硬编码白名单——Exa 新增默认工具不会自动出现在卡片里，工具改名需要按第 3 节更新 Registry（不需要重新发布 npm）；
- 列表含 `agent_run` 时，`initialize` 阶段就要求凭据，因此该 URL 的匿名 `initialize` 返回 401——这是预期行为，公开探针仍判可达且 `oauth: pass`；若只想暴露高级检索而完全不暴露计费工具，可改用 `?tools=web_search_exa,web_fetch_exa,web_search_advanced_exa`（3 个工具，且匿名 `initialize` 可 200）；
- 因为 MCP URL 带查询参数，卡片必须用 `servers[].oauthResource` 声明规范资源标识（见第 5.1 节），否则带查询串的 URL 会被写进 `authorizedResources`，刷新时 `resource` 参数不一致，可能被授权服务器按 `invalid_target` 拒绝。

计费与配额：搜索按请求计费（instant $4/1k、fast/auto $7/1k），`agent_run` 每次 $0.012–$1.00 或按量计费（默认上限 $5 auto / $20 ultra），余额耗尽返回 402。卡片保持 `featured: false`：保留 `agent_run`（多步研究是该分类的差异化能力），并以示例 Prompt 强制"先确认研究范围、effort 档位与金额上限"而不是把它从工具面移除。工具 schema 不随插件版本固定，`web_search_exa` 当前要求同时提供 `query` 与 `objective`。

参考：

- https://exa.ai/docs/get-started/exa-mcp
- https://github.com/exa-labs/exa-mcp-server
- https://mcp.exa.ai/.well-known/oauth-protected-resource
- https://auth.exa.ai/.well-known/oauth-authorization-server
- https://exa.ai/docs/admin/pricing
- https://dashboard.exa.ai/api-keys
