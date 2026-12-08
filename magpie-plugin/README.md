# magpie-claude-free-web

把 **Claude Desktop 免费网页会话（claude.ai）** 变成 [magpie](https://github.com/yetone/magpie) 的一个 provider。本插件完整移植了 [claude-free-proxy](https://github.com/suimi8/claude-free-proxy) 的反代核心，作为 magpie 插件运行在 Bun 插件宿主里，零运行时依赖。

```sh
magpie plugin add ./magpie-plugin     # 路径加载，无需 npm 发布
magpie plugin login claude-free       # 粘贴 sessionKey/cookie，或选浏览器登录自动捕获完整 Cookie
magpie provider test claude-free      # 自检
```

然后在 **Agents** 页给任意 agent 选 `claude-free/claude-sonnet-5-5` 或 `claude-free/claude-haiku-5-5`。多个 Claude 账号重复执行 `magpie plugin login claude-free` 即可，magpie 自动做跨账号 failover、并发与用量管理。

### 批量导入账号

支持通过 `auth.import` 在 magpie UI 中批量导入多段 cookie / `sessionKey` / `accounts.json` 片段，或使用命令行工具从独立反代的 `accounts.json` 导入并合并进 magpie 的 `plugin-auth.json`（按凭据去重、保留其它 provider 登录，并在写入前自动备份）：

```sh
# 先预览（不写文件）
node magpie-plugin/tools/import-accounts.mjs /path/to/accounts.json --dry-run

# 正式导入（默认只导 enabled 的账号，使用完整 cookie 以保留 cf_clearance）
node magpie-plugin/tools/import-accounts.mjs /path/to/accounts.json
```

可选参数：`--session`（只存 sessionKey）、`--disabled`（连同停用账号）、`--config-dir DIR`（测试或便携配置目录）。导入后关闭再开启一次插件（或重启 magpie）加载新账号；`magpie accounts --json` 可核对账号列表。

### 账号卡片快捷操作与命令行维护工具

在 magpie UI 的账号卡片（需宿主支持 `cardActions`）或命令行中，可直接对已登录账号执行维护操作：

- `cf-verify`（**过 CF 验证**）：弹出系统无痕 Chrome/Edge 并种入当前 `sessionKey`，完成 Cloudflare 真人验证后自动捕获新 `cf_clearance` 与配套 `User-Agent`，通过 `client.auth.set` 实时写回并重置 `cf_storm` / 用量缓存。
- `kyc-check`（**检查 KYC**）：只读查询 `/api/organizations` 与 `/api/organizations/{uuid}/kyc_status`，返回组织方案标签与 KYC 状态（自动区分 Persona 订阅验证与 `portal.anthropic.com` 风险提示）。
- `open-web`（**打开网页端**）：使用当前账号的 `sessionKey` / `cf_clearance` / `org` 拉起系统浏览器直达 `claude.ai/new`。

命令行触发单账号卡片操作：

```sh
magpie quota action claude-free cf-verify
magpie quota action claude-free kyc-check
magpie quota action claude-free open-web
```

批量维护工具（直接读写 `plugin-auth.json`，默认自动发现 magpie 配置目录）：

```sh
# 批量过 Cloudflare 验证（默认 --missing-cf 仅处理缺少 cf_clearance 的账号，写前自动备份）
node magpie-plugin/tools/cf-verify.mjs --dry-run
node magpie-plugin/tools/cf-verify.mjs --missing-cf --proxy auto
# 或使用 npm script：npm run cf-verify -- --all

# 批量只读查询账号 KYC 状态（支持 --concurrency N、--account SUBSTR、--json）
node magpie-plugin/tools/kyc-check.mjs
node magpie-plugin/tools/kyc-check.mjs --json --concurrency 4
# 或使用 npm script：npm run kyc-check -- --json
```

## 提供的模型

| 模型 | 说明 |
| --- | --- |
| `claude-sonnet-5-5` | 默认模型。agent 请求的其它模型名（非 haiku）都会映射到这里；支持 `text` / `image` 输入、`text` 输出及 `variants` |
| `claude-haiku-5-5` | 请求名含 `haiku` 时使用；支持 `text` / `image` 输入、`text` 输出及 `variants` |

免费档没有 Opus / Fable 权限，统一走 Sonnet / Haiku。两款模型均在 `config` 中声明 `variants`（`low` / `medium` / `high` / `xhigh` / `max`），也可通过请求头 `x-magpie-effort`（最高优先级，`none`/`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`）覆盖当次思考档位。

## 功能

- **完整工具调用链路**：magpie 网关把任意 agent（Claude Code / Codex / Gemini CLI…）的请求翻译成 Anthropic Messages，插件把工具声明注入上游、流式回传原生 `tool_use` 块、多轮 `tool_result` 历史转写进 prompt。
- **Claude Web 沙箱别名兼容与 Codex 防护**：经由 Schema 严格校验后，自动把上游误发的 `str_replace` → `Edit`、`view` → `Read`、`create_file` → `Write`、`bash_tool` → `Bash` / `exec_command`；并在 Codex 工具集下禁止误将文本读操作提示为 `view_image`。
- **伪工具兜底**：模型在正文里输出 XML（`<function_calls>` / `<invoke>`）、`[TOOL_CALL …]` 或原始 JSON 工具调用数组/对象（如 `[{"name":"...","arguments":{...}}]`）时，按严格白名单自动解析成原生工具调用并升级 `stop_reason`；仅转换已声明的工具且忽略代码围栏示例与普通 JSON 文本。
- **代理侧托管工具（可选）**：`hostedTools` 打开后，插件代执行 MCP（Streamable HTTP 与 stdio 子进程均支持）、`load_skill`（读取技能目录 SKILL.md）与 `tool_search`（本地检索已声明工具）；若同时开启 `webTools`，还会注入内置 `web_search`（DuckDuckGo 搜索）与 `web_fetch`（公开网页纯文本抓取），执行结果自动回灌续写。
- **Magpie 原生 `tool:` 工具导出**：插件同时在顶层导出 `web_search` 与 `web_fetch`（带 SSRF 防护、DNS 重绑定防护、HTTPS 防降级重定向、`allowedFetchHosts` 域名白名单与 LRU+TTL 缓存），可直接作为 magpie 工具提供给任意 agent 调用。
- **上游会话复用（可选）**：开启 `reuseConversation` 后，按 `(accountKey, model, sessionId, system, 历史消息前缀)` 构造单调递增哈希缓存；同一会话（来自 `x-magpie-conversation` / `x-magpie-session` / `x-opencode-session` / `x-conversation-id` / `x-session-id`）的连续纯文本多轮对话命中时，仅向 `/completion` 发送经净化的最新 user 消息与 `parent_message_uuid`（瞬时 429/断连自动回滚保留句柄，上下文触发压缩时自动弃用避免哈希错配，上游返回 400/404 自动回退新建对话）。
- **图片**：Anthropic base64 图片块与 URL 图片自动上传上游并注入 `files`（单账号 SHA-256 去重缓存 1 小时；传图遇到 429 / `session_invalid` / CF 挑战自动上抛触发换号，单张失败精确标明 1-based 图片序号）。
- **Token 估算接口**：支持 `/v1/messages/count_tokens`，与实际请求保持一致（含 `optimizeContext` 预算压缩），本地估算 `input_tokens` 并返回 `x-token-count-source: local-estimate`。
- **用量窗口**：`magpie quota` / 账号卡片显示 5h / 7d 利用率与重置时间（来自上游 `message_limit`，探测走请求节流并缓存 10 分钟；仅明确 `account_session_invalid` 才标记登录失效）。
- **上下文瘦身与协议完整度**：历史旧工具大输出折叠、三阶段上下文预算压缩（`maxContextTokens`）、历史图片数量修剪（`pruneMaxImages`）；支持 `thinking: { type: 'disabled' }` 流式/非流式双路径抑制，以及 `tool_choice`（`none`/`tool`/`any`）与 `output_config.format` 结构化输出。
- **代理隧道、连接保活与 CF 风控退避**：内置 HTTP / SOCKS 代理隧道支持（`proxy: 'auto'` 跟随环境变量），响应体阶段持续绑定 `AbortSignal` 并在 4s 空闲后回收连接池 socket 避开 Cloudflare 空闲断连；识别 `cf-mitigated: challenge` 响应头，连续触发 Cloudflare challenge 达到 `cfStormThreshold` 时进入全池退避期，快速返回 `503`。
- **失败转移与恢复提示**：预输出阶段任何上游失败（HTTP 与流内 SSE 429 并发/配额、503 CF challenge / `cf_storm`、401 鉴权失效、502 瞬时抖动）返回标准 Anthropic error，透传 `Retry-After`（兼容 `x-ratelimit-reset`）；流中报错发送 `event: error` 前自动闭合所有未结束内容块，消费者取消流立即释放上游连接；除 `session_invalid` 外均附带 `X-Magpie-Sign-In: kept` 避免误清登录态。

## 插件选项

常用开关已通过 `auth.options` 暴露在 magpie UI 中（`hostedTools`、`pruneContext`、`skillsIndex`、`commitOnThinking`、`reuseConversation`、`webTools`），也可在 **Plugins → Installed → Options** 编辑完整 JSON（或 `magpie plugin options claude-free '<json>'`）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `base` | `https://claude.ai` | 上游地址，可指向镜像站 |
| `effort` | `max` | 思考档位 `low/medium/high/xhigh/max`；优先级：`x-magpie-effort` 请求头（`none`/`off` 将禁用思考） > 请求体 `thinking.type === 'disabled'` > `output_config.effort` / `reasoning_effort` / `thinking` > 此默认项 |
| `timezone` | 进程 TZ | 上游 completion 的 timezone |
| `proxy` | `auto` | 上游代理：`auto`（跟随 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`）、`direct`（直连）或代理 URL（支持 http/https/socks5） |
| `hostedTools` | `false` | 代理侧托管工具总开关（暴露于 `auth.options`） |
| `mcpServers` | `[]` | 同 claude-free-proxy：`{label, url}` 或 `{label, command, args, env}` |
| `skillsDirs` | `[]` | 技能目录列表（`<dir>/<skill>/SKILL.md`） |
| `skillsEnabled` / `toolSearch` | `true` | `load_skill` / `tool_search` 开关 |
| `skillsIndex` | `false` | 是否把技能索引注入系统提示（暴露于 `auth.options`，默认只靠 `load_skill` 描述里的名单） |
| `maxSteps` | `8` | 单次请求托管工具最多续写轮数 |
| `pruneContext` / `pruneMaxToolChars` / `pruneKeepRecentTools` / `pruneMaxImages` | `true` / `8000` / `4` / `3` | 上下文瘦身：折叠旧工具输出并仅保留最近若干轮历史图片（`pruneContext` 暴露于 `auth.options`） |
| `maxContextTokens` | `140000` | 自动上下文预算上限（估算总输入 tokens 超过此值时触发三阶段自动压缩，`0` 表示关闭） |
| `commitOnThinking` | `false` | 默认关闭，使思考阶段断流/卡死返回 502 供跨账号重试；开启后则在首个 thinking 增量到达时即提交 SSE 流（暴露于 `auth.options`） |
| `commitWaitMs` | `15000` | 关闭 `commitOnThinking` 时收到 `message_start` / `thinking` 进度后的最长预输出等待时间（毫秒），超时自动提交并发 `event: ping` 保活 |
| `cfStormThreshold` | `5` | 连续触发 Cloudflare challenge 多少次后激活全池 CF 风暴退避 |
| `maxConcurrency` | `1` | 每账号并发上限（写入 `auth.maxConcurrency`，默认 `1` 以避免免费账号并发 429，用户在 magpie 里设置优先） |
| `reuseConversation` | `false` | 同一会话连续纯文本多轮对话复用上游对话，仅发最新消息与 `parent_message_uuid`（暴露于 `auth.options`） |
| `reuseTtlMs` | `300000` | 上游会话复用缓存 TTL（毫秒，默认 5 分钟） |
| `webTools` | `false` | 开启 `hostedTools` 时一并暴露托管侧 `web_search` 与 `web_fetch`（暴露于 `auth.options`） |
| `allowedFetchHosts` | `[]` | `web_fetch` 允许抓取的域名白名单（支持子域匹配；空数组表示允许所有公开域名，仍受 SSRF 拦截约束） |

托管工具配置示例：

```json
{
  "hostedTools": true,
  "mcpServers": [
    { "label": "windows", "command": "uvx", "args": ["windows-mcp", "serve", "--transport", "stdio"] },
    { "label": "my", "url": "http://127.0.0.1:17320/mcp" }
  ],
  "skillsDirs": ["C:/Users/me/.codex/skills"]
}
```

## 登录凭据

`magpie plugin login claude-free` 支持两种登录方式（对应 `auth.methods[0]` 与 `auth.methods[1]`）：

1. **手动粘贴凭据（`api`）**：粘贴以下任意一种：
   - 裸 sessionKey：`sk-ant-sid01-…`
   - 整段浏览器 cookie：`sessionKey=sk-ant-sid01-…; cf_clearance=…; intercom-id-…=…`
2. **浏览器登录 / 过 CF 抓取完整 Cookie（`oauth`）**：自动弹出可见无痕 Chrome/Edge 打开 `claude.ai/login`，用户完成登录与 Cloudflare 验证后自动捕获完整 cookie（含 `sessionKey` 与 `cf_clearance`）、`User-Agent`、`org` 与账号邮箱并保存。

Organization ID 自动发现（`GET /api/organizations`，按凭据指纹缓存 1 小时）。凭据保存在 magpie 的 `plugin-auth.json`（mode 600）。

## 与 claude-free-proxy 独立反代的关系

本插件移植并保留了独立反代的全部关键机制（prompt 渲染与标记转义、上游事件校验、伪工具提取、托管工具循环、MCP 客户端、技能库、图片上传、错误分类），区别在于：

- 账号池、冷却、并发调度交给 magpie 自己的账号体系（一个登录 = 一个账号）；
- WebUI / 请求日志 / 热更新由 magpie 提供；
- 无独立 HTTP 端口，数据面走 magpie 网关 `127.0.0.1:3425`。

## 目录结构

```
magpie-plugin/
├── index.mjs              # 插件入口（config / auth.loader / auth.options / auth.methods / auth.import / usage / action / tool / dispose）
├── src/
│   ├── upstream.mjs       # 上游驱动：org 发现、会话创建、completion、图片上传、CF 风暴退避、错误分类
│   ├── protocol.mjs       # Anthropic Messages → 内部消息 → 上游 prompt（工具归一化、effort 映射、token 估算）
│   ├── stream.mjs         # SSE 后处理（信封规范化、thinking 转换、伪工具兜底、预输出提交、会话复用续接）
│   ├── usage.mjs          # 5h/7d 用量探测与缓存
│   ├── import-accounts.mjs# 账号批量导入解析与 magpie auth 合并
│   ├── cf-verify.mjs      # CDP 无痕过 CF、浏览器交互式登录与一键打开网页端
│   ├── kyc.mjs            # 只读 KYC 状态查询与摘要格式化
│   ├── conversation-reuse.mjs # 纯文本多轮会话前缀哈希与上游会话复用存储
│   ├── external-tools.mjs # DuckDuckGo 搜索与 SSRF 安全网页抓取（供 hostedTools 与 Magpie tool: 复用）
│   ├── node-fetch.mjs     # 基于 node:http/https 与代理隧道的 TLS 指纹安全请求层
│   ├── events.mjs         # 上游 SSE 事件校验（移植自 upstream-events.mjs）
│   ├── pseudo-tools.mjs   # 伪工具/XML 提取（移植）
│   └── hosted/            # 托管工具：MCP 宿主、技能库、tool-loop、上下文优化
├── tools/
│   ├── import-accounts.mjs# accounts.json 批量导入 CLI
│   ├── cf-verify.mjs      # plugin-auth.json 批量过 CF CLI
│   ├── kyc-check.mjs      # plugin-auth.json 批量 KYC 检查 CLI
│   └── sync-check.mjs     # 与主仓核心协议/事件逻辑的一致性检查
└── test/check.mjs         # 端到端测试（mock 上游 + mock MCP，node 与 bun 双运行时）
```

## 本地验证

```sh
node test/check.mjs   # 或 bun test/check.mjs
npm run sync-check    # 检查与主仓移植模块的一致性
```

测试覆盖 A–AJ 全部端到端场景：原生工具透传、伪工具兜底、HTTP/stdio MCP 托管循环、`tool_search`、`load_skill`、非流式、图片上传（含 429 换号与序号提示）与修剪、用量窗口、多轮历史转写、`/v1/messages/count_tokens`、`variants`/`x-magpie-effort`/`thinking.disabled`、HTTP 与流内 SSE 429 重分类、`Retry-After` / `x-ratelimit-reset` / `X-Magpie-Sign-In`、`cf_storm` 退避、代理隧道与响应体中止取消、流截断 502 恢复与 SSE 块闭合、会话复用回滚/净化、三阶段上下文预算压缩、`tool_choice`/`output_config`、客户端同名工具防覆盖及协议/SSRF 安全校验。

## 注意

- **传输层**：插件访问 claude.ai 强制走 `node:http/https`（[src/node-fetch.mjs](src/node-fetch.mjs)）。实测 Bun 原生 fetch 和外部 undici 的 TLS 指纹会被 Cloudflare 拦截（403 `Just a moment...`），而 Node HTTP 栈在 Bun 下可正常通过。不要把上游请求改回全局 `fetch`。
- 请使用你有权使用的 Claude 会话，遵守上游服务条款。
- 上游风控（Cloudflare challenge）表现为 503（连续触发达阈值进入 `cf_storm` 退避），鉴权失效为 401，限流/并发为 429；magpie 据此换号或提示重新登录。批量出现 challenge 时可到浏览器过一次验证再导入新 cookie。
