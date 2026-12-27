# 配置备份：脱敏导出、快照与恢复

MCP连接器提供“可携带脱敏导出”和“当前 profile 本机快照”两套能力。前者用于迁移或排障共享，后者用于撤销本机连接变更；两者的安全边界不同。

## 脱敏导出

在“已安装”页点击“配置备份”，可复制或下载 JSON；对话中可调用 `mcp_connector_export_config`。对话导出按执行会话过滤受限连接，未提供可信会话身份时省略这些连接。完整脱敏导出请在面板操作。

| 配置内容 | 导出行为 |
|---|---|
| Bearer Token / API Key | 替换为 `<REDACTED:REENTER>` |
| 静态 Header 与 env 值 | 保留字段名，值替换为占位符 |
| stdio 参数 | 每个参数替换为占位符 |
| 绝对命令、本地 `cwd` | 替换为 `<REDACTED:LOCAL_VALUE>` |
| 带用户信息、查询参数或 fragment 的 URL | 整个 URL 替换为占位符 |
| OAuth Grant、Access/Refresh Token、动态客户端密钥 | 永不导出；仅记录需要从市场重新授权的连接引用 |
| 指定会话可用 | 保留 `injectionMode: "session-allowlist"`，不携带会话 ID、标题或名单 |

导出的 `connections` 仍兼容 JSON 导入。只要存在未替换的占位符，导入会在启动任何 Server 前整体拒绝；全部重填后才进入既有的批量预校验和原子连接流程。`oauthConnections` 不会被当作本机凭据导入，并会显示“需从市场重新授权”。

### 迁移指定会话连接

导入“指定会话可用”的连接后，**名单为空，所有会话都不能使用这条连接**。即使文件中手动添加了 ID，也不会授予权限。请在目标设备的“已安装”中重新选择会话，核对增减项后保存。覆盖同一条连接时，导入受限配置也会清空旧名单。仅更新连接参数或凭据时，原有本机名单保留。

未知注入模式会被拒绝。没有模式和名单的旧配置仍可导入。OAuth 引用仅供核对，不会创建连接。在另一台设备上从市场重新授权会建立新连接，请核对注入模式并重新设置会话权限。

## 本机配置快照

连接、配置、JSON 导入、启停和断开前会先保存受影响 key 的状态；也可在页面手动创建全量当前快照，或调用 `mcp_connector_snapshot`：

- `list`：列出公开摘要；
- `create`：手动创建；
- `preview`：查看恢复与移除范围；
- `restore`：执行原子恢复。

每个 profile 最多保留 20 个快照，超过后删除最旧项。完整记录可能含本机凭据，只保存在 `mcp_connector` storage domain 的 `snapshots` 表；公开 API 只返回 id、时间、原因、key 与数量，不返回记录正文或 Grant key。

本机快照保存“指定会话可用”的模式和完整 ID 名单。**恢复快照可能重新授权已移除的会话**。若当前连接或目标快照涉及该模式，请由 Host 所有者在连接器面板中恢复。对话工具会隐藏整份相关快照，包括同时含普通连接和受限连接的快照，也不能预览、恢复或创建涉及受限连接的快照。关闭持久化时不生成本机快照。无法校验的快照留在磁盘，跳过展示、恢复和自动清理。

### Moving or restoring selected sessions

Redacted exports keep the “Selected sessions only” mode and omit session IDs. Importing that mode starts with an empty list, even on overwrite. **No session has access until you select sessions again under Installed.** IDs supplied in JSON cannot grant access. Unknown modes are rejected. OAuth entries are references only. When creating a new connection through the marketplace on another device, check its mode and set the session permissions again.

Local snapshots include the original mode and exact IDs. Restoring one can grant access again to previously removed sessions. If the current connection or the snapshot uses this mode, only the Host owner can restore it in the connector panel. Snapshots require local persistence.

## 原子恢复

恢复只影响快照中列出的目标连接。插件先准备目标客户端，再移除快照要求删除的连接，最后写入连接存储。如果启动、更新、删除或保存失败，插件会尝试回滚。若提示启动超时且正在清理，请等清理完成后再检查连接状态。

如果其他宿主恰好在回滚期间刷新了原 OAuth 授权，原连接可能暂时返回 HTTP 401。请先重启受影响的宿主，让它重新加载本机授权，再检查是否仍需登录。

预览会列出将移除的连接数。若有连接将解除原 OAuth 绑定，预览还会单独提示解绑数量。即使不删除连接，换绑其他授权、改回非 OAuth 认证或退回待授权草稿也会解除原绑定。多条连接可能共用一份授权，所以解绑数量不等于撤销数量。

恢复完成后，连接器只尝试撤销不再被其他连接使用的授权。若仍有其他连接使用原授权，该授权会保留。

## OAuth 边界

快照不复制 OAuth Access/Refresh Token 或动态客户端密钥，只引用当前本机 Grant。预览会检查授权引用是否存在及其重新授权标记。若引用缺失或已标记为需重新授权，请先从市场重新授权。恢复启用的连接时还会检查授权是否覆盖目标资源。若资源范围已经缩小，即使预览显示可恢复，实际恢复也可能被拒绝。此时请核对授权范围。

服务端撤销是外部状态，无法由本机快照逆转。这是明确的非目标，不属于原子恢复承诺。
