# Claude Desktop (free) → OpenAI 兼容反代

[![Node.js >=22.19.0](https://img.shields.io/badge/Node.js-%3E%3D22.19.0-43853d?logo=node.js)](package.json) [![Compatible with Magpie](https://img.shields.io/badge/Magpie-Plugin%20Compatible-7c3aed)](https://github.com/yetone/magpie) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

将你有权使用的 Claude Desktop 会话接入本地 HTTP 服务。网关提供 Chat Completions、Responses 和 Messages 接口，支持流式输出、工具调用和多轮对话；同时仓库内附带零运行时依赖的原生 [Magpie](https://github.com/yetone/magpie) 插件（`magpie-plugin/`），支持直接加载进 Magpie 网关使用。WebUI 与 API 共用一个端口，默认地址为 `http://127.0.0.1:8787`。

[快速上手](#快速上手) · [Magpie 插件](#magpie-插件) · [Docker 部署](#docker-部署) · [客户端接入](#客户端接入) · [版本与更新](#版本与更新) · [WebUI 请求日志](#webui-请求日志) · [故障排查](#故障排查) · [数据备份与升级](#数据备份与升级)

## 快速上手

本机部署需要 **Node.js 22.19.0 或更高版本**。在终端中克隆仓库并安装锁文件中的依赖。

```sh
git clone https://github.com/suimi8/claude-free-proxy.git
cd claude-free-proxy
npm ci
```

Windows 在 PowerShell 运行 `./start.cmd`，也可以双击 `start.cmd`。Linux 和 macOS 运行 `npm start`。保留启动窗口，在同一台机器的另一个终端运行就绪检查。

```sh
npm run doctor -- 8787
```

看到 `Gateway ready on 8787` 即可打开 `http://127.0.0.1:8787`。首次启动会在私有 `config.json` 的 `keys` 数组中生成两个 Key。用 `role: "admin"` 对应的 Key 登录 WebUI，在「账号池」中添加你有权使用的会话。给 DSH 等客户端填写 `role: "inference"` 对应的 Key。

**Key 的接口权限。** 每个 Key 可单独设置 `hostedTools`（代理侧托管工具：MCP / skills / `tool_search`）与 `webFetch`（`/v1/tools/fetch` 网页抓取）。缺省时 admin 角色开启、inference 角色关闭；可在 WebUI 的「API Keys」里勾选，或直接在 `config.json` 的 key 条目写 `"hostedTools": true` / `"webFetch": true`。`settings.tools.allowedFetchHosts` 可限定允许抓取的域名（小写 hostname，不填则不限制）。旧的 `LOCAL_API_KEY` 环境变量模式沿用升级前行为，如需按 Key 控制请改用 `config.json` 的 keys。

| 检查 | 所需凭据 | 能确认什么 |
| --- | --- | --- |
| `GET /readyz` | 无 | 当前地址有网关响应。预期为 HTTP 200，并带有 `X-Gateway-Service: claude-desktop-proxy`。账号池为空时也可检查 |
| `GET /healthz` | 管理 Key，默认从回环地址访问 | 查看账号池、模型与调度状态。验证实际生成能力时，再从客户端发送一条短消息 |

需要供局域网客户端访问时，在受信网络中使用 `./start.cmd lan` 或 `npm run start:lan`，并将客户端地址改为网关所在机器的地址。

## Docker 部署

在仓库根目录运行以下命令。Compose 默认将端口发布到宿主机 `127.0.0.1:8787`，将数据保存在挂载到 `/app/data` 的命名卷中。

```sh
docker compose up -d --build
docker compose ps
docker compose exec claude-proxy node src/doctor.mjs
```

从宿主访问 `http://127.0.0.1:8787/readyz` 可验证端口映射。`PROXY_PORT` 可更改宿主端口。同一 Compose 网络中的其他容器通过 `http://claude-proxy:8787` 访问网关。

使用单容器部署时，可在 Bash 中运行以下等价命令。

```bash
docker build -t claude-free-proxy .
docker run -d --name claude-free-proxy --restart unless-stopped \
  -p 127.0.0.1:8787:8787 -v proxy-data:/app/data claude-free-proxy
```

管理接口按进程看到的来源地址判断是否来自回环。桥接网络或远程服务器部署会把客户端请求显示为非回环来源。如果需要从宿主或远程浏览器管理（包括 WebUI 登录、账号管理、**批量导入凭据**及**清空操作日志**），请确认网络受信后设置 `ALLOW_REMOTE_ADMIN=1` 再重启服务或重建容器；管理请求仍需提供管理 Key（建议搭配防火墙白名单或 HTTPS 反向代理，避免明文暴露公网）。仅涉及在宿主弹起桌面浏览器的「过 CF」与「打开网页端」操作保持本机回环限制。

## 版本与更新

当前正式版为 **v0.5.9**。WebUI 顶栏显示当前版本和 GitHub 仓库入口。点击版本号可查看发布说明、作者主页和检查时间。网关在启动后检查正式 Release，此后每六小时检查一次。管理员可以手动检查或点击「立即更新」。热更新切换时旧进程退出后新进程才监听，存在约 1-3 秒不可用窗口，并非零中断；若更新变更了启动器（`serve.mjs`）或运行依赖，需下载完整发布包手动升级，界面会明确提示。

用 `npm start`、`start.cmd` 或 Compose 启动时可安装热更新。网关先核对发布附件的 SHA-256，再等待在途请求结束，随后短暂切换进程。新版通过就绪检查后才记为当前版本，启动失败会回到上一版。数据目录保存生效版本。运行依赖、启动器变化或本地代码与新版发生冲突时，界面会提示使用完整发布包。

管理员可设置 `GATEWAY_UPDATE_CHECK=0` 关闭后台检查，仍可在版本弹窗手动检查。

**发布后续版本。** 在公开源码工作区递增 `package.json` 和锁文件的版本，在本地完成回归验证，暂存要发布的文件，再运行 `npm run release:build -- <输出目录>`。源码和安装包均按公开文件清单发布。把生成的 `release-integrity.json` 一并提交，用对应的标签创建 GitHub 正式 Release，并上传生成的 `.tgz` 安装包和 `.update.json.gz` 热更新包。客户端通过标记为 Latest 的正式 Release 发现更新。

[GitHub Releases](https://github.com/suimi8/claude-free-proxy/releases) · [作者主页](https://github.com/suimi8)

## 客户端接入

下表按网关与客户端在同一台机器上填写。每种模式都使用调用 Key。

| 客户端或模式 | 客户端中填写的 Base URL | 网关实际收到的请求 |
| --- | --- | --- |
| OpenAI Chat 兼容客户端、DSH `openai-completions` | `http://127.0.0.1:8787/v1` | `POST /v1/chat/completions` |
| OpenAI Responses 兼容客户端 | `http://127.0.0.1:8787/v1` | `POST /v1/responses` |
| DSH `anthropic-messages` | `http://127.0.0.1:8787` | `POST /v1/messages`。DSH 会追加 `/v1/messages` |

**接口能力。** `/v1/messages` 与 `/v1/chat/completions`、`/v1/responses` 一样支持托管工具（MCP / skills），是否启用取决于调用 Key 的 `hostedTools` 开关。

**选择模型。** 将调用 Key 放入当前终端的 `PROXY_API_KEY` 环境变量。用下面的命令查询模型，从返回的 `data[].id` 中选取该 Key 获准使用的模型，并填入客户端。

```powershell
$root = 'http://127.0.0.1:8787'
$auth = @{ Authorization = "Bearer $env:PROXY_API_KEY" }
(Invoke-RestMethod "$root/v1/models" -Headers $auth).data | Select-Object -ExpandProperty id
```

**验证一次生成。** 在同一个 PowerShell 窗口运行下例，按提示粘贴选定的模型 ID。

```powershell
$model = Read-Host 'Model ID'
$body = @{ model = $model; messages = @(@{ role = 'user'; content = 'Reply OK' }) } | ConvertTo-Json -Depth 4
$reply = Invoke-RestMethod "$root/v1/chat/completions" -Method Post -Headers $auth -ContentType 'application/json' -Body $body
$reply.choices[0].message.content
```

<details>
<summary>使用 cURL 或 Python SDK 验证流式输出</summary>

在 Bash 中，将示例里的 `MODEL_ID` 替换为 `/v1/models` 返回的模型 ID。`curl -N` 会在收到 SSE 数据时显示它。

```bash
curl -sS -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $PROXY_API_KEY" \
  -d '{"model":"MODEL_ID","messages":[{"role":"user","content":"你好"}],"stream":true}'
```

已安装 OpenAI Python SDK 的客户端也可以逐段读取正文。把选定的模型 ID 放入 `PROXY_MODEL` 环境变量。

```python
import os
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key=os.environ["PROXY_API_KEY"])
response = client.chat.completions.create(
    model=os.environ["PROXY_MODEL"],
    messages=[{"role": "user", "content": "你好"}],
    stream=True,
)
for chunk in response:
    if chunk.choices:
        print(chunk.choices[0].delta.content or "", end="", flush=True)
```

</details>

- **流式响应。** Chat 和 Responses 请求可传 `"stream": true`。Responses 客户端按顺序拼接 `response.output_text.delta` 事件的 `delta` 字段。遇到 `response.incomplete` 时，保留已有内容并检查 `incomplete_details.reason`。
- **Responses 续聊。** 用同一个调用 Key 提交 `previous_response_id`。设置 `store: false`、网关重启或旧记录被淘汰后，下一次请求需传回对话历史。
- **Token 预估。** `POST /v1/messages/count_tokens` 使用同一个调用 Key，返回 `input_tokens`。响应头 `X-Token-Count-Source: local-estimate` 表示计数在本地完成。Chat 流式请求可用 `"stream_options": {"include_usage": true}` 取得结束前的用量统计。
- **网页搜索。** `POST /v1/tools/search` 由网关向 DuckDuckGo 查询。用调用 Key 发送 JSON，例如 `{"query":"Node.js streams","count":3}`，读取响应中的 `results` 数组。客户端若要求填写完整搜索端点，同机默认是 `http://127.0.0.1:8787/v1/tools/search`。

## WebUI 请求日志

打开「用量统计 / Tokens」，选好时间范围和账号，向下找到「请求日志」，按时间和模型定位请求。窄屏可在表格内横向滚动。

| 想了解什么 | 在请求日志中怎么看 |
| --- | --- |
| 为什么等了很久才看到回复？ | 对照「首字」「思考」与「耗时」。首字记录到首个增量的等待时间，耗时覆盖整次请求 |
| 开始输出后到底有多快？ | 将指针停在「速度」上，可查看正文书写时间、收尾空闲和端到端速度。表格中的 tok/s 按可见正文计算 |
| 这一轮为什么失败？ | 将指针停在失败行的「状态」上查看完整错误，再和客户端同一时间的末尾事件对照 |

账号池支持 `least-loaded` 和 `round-robin` 调度。排查额度或并发问题时，在「账号池」查看对应账号的启用状态、配额和冷却时间。

## 故障排查

### `503 connect-refused` 或 `circuit open`

从 **DSH 所在的系统或容器** 访问网关的 `/readyz`。若连接被拒绝，检查启动窗口、监听地址和端口。容器中的 `127.0.0.1` 指向容器自己，同一 Compose 网络内使用服务名 `claude-proxy`。就绪检查通过后，等客户端提示的下一次探测，再用一条短消息验证。

### `pi-ai stream idle timeout` 或 `upstream stopped making progress`

- `重试延迟：500 毫秒` 表示客户端计划多久后再试。`pi-ai stream idle timeout after 300000ms` 表示客户端的五分钟空闲计时器已到期。记录报错时间，对照 WebUI 中该请求的耗时与状态。
- 遇到 `upstream stopped making progress` 时，检查错误中的 `phase` 和 `timeout_ms`。下游 HTTP 服务已关闭 5 分钟整请求硬超时（`requestTimeout = 0`）并开启 65s Keep-Alive；上游响应头超时默认 180 秒（可用 `UPSTREAM_HEADERS_TIMEOUT_MS` 调整）。SSE 阶段默认配置为：普通阶段 `SSE_IDLE_TIMEOUT_MS=180000`、首事件 `SSE_FIRST_EVENT_TIMEOUT_MS=120000`、思考阶段上限 `SSE_THINKING_IDLE_TIMEOUT_MS=300000`、静默断流探测 `SSE_SILENT_TIMEOUT_MS=90000`、工具块收尾宽限 `TOOL_PING_GRACE_MS=30000`（单位均为毫秒）。心跳只表示连接活动，`last_byte_age_ms` 给出距最近收到上游数据的毫秒数。

### `transport interrupted`、工具参数缺失或命令出现在正文

并发代理可以共享一个调用 Key。网关会把同一条上游消息重复发送的起始事件合并为一个。若两个起始事件的消息身份冲突，网关只在尚未交付输出时重新建立一次请求。已交付输出的请求会返回流错误，以免客户端重复执行工具。

默认 `CACHE_MODE=stats` 只统计前缀命中。启用 `CACHE_MODE=reuse` 时，纯文本续写需要显式会话标识和完整匹配的历史，每个父消息只供一个请求续写（续写内容会自动做终端噪点与提示词标记转义，瞬时失败保留句柄，上游会话过期 400/404 自动回退新建对话）。长对话超过 `maxContextTokens`（默认 `140000`）时会自动触发三阶段上下文预算压缩并保持工具参数为合法 JSON；`/v1/messages` 在传入 `thinking: { type: "disabled" }` 时会在流式与非流式路径同步抑制思考块输出。

`transport interrupted` 表示网关在收到完整的上游结束事件前丢失了数据流。流式请求可能已经返回 HTTP 200，仍需读取末尾的 Chat `error`（附带 `[DONE]` 收尾）、Responses `response.failed` 或 Messages `error`（发送前会自动闭合未结束内容块）事件。

遇到 `invalid tool delta` 时，检查客户端发送的工具名、参数声明和返回的错误。网关交付工具调用前会校验工具块、JSON 对象和声明的必填参数。正文里出现 `[TOOL_CALL …]`、`<function_calls>`、`<tool_call>` 等标记时，只有其中工具名已在本请求的 tools 中声明才会被转换为工具调用并按匹配区间剥离（保留调用前后的正常正文）；未声明的沙箱工具会自动别名映射或透明纠偏重试。涉及写文件、运行命令等操作时，先核对实际结果，再决定是否重试。

### `429 no eligible account available`

在「账号池」检查是否有已启用且当前可用的账号。单账号默认并发上限为 `1`（推荐保持为 `1`，避免触发免费账号 `concurrent_limit_reached`）。首字输出前遇到 429 且池内仍有健康备选账号时，网关会自动冷却当前账号并无缝换号，不锁死全池；账号恢复成功后立即清除历史 429 降权标记。限流恢复时间同时支持标准 `Retry-After` 与 `x-ratelimit-reset` 兜底解析。若同一时段有多个请求，检查并发占用或等待返回的恢复时间再试。

## 数据备份与升级

- **数据目录。** 设置 `DATA_DIR` 可集中存放 `config.json`、`accounts.json`、可选的 `upstream.json`、`usage/` 和 `logs/`。未设置时默认使用项目根目录，也兼容已有的 `config/*.json`。备份和迁移时使用服务实际读取的目录。
- **升级。** 先停掉原服务并备份数据。旧安装需要补管理 Key 时，在项目目录运行 `node src/init-admin.mjs`，沿用服务的 `DATA_DIR` 或 `CONFIG_FILE`。该命令保留现有调用 Key，已有管理员时可重复运行。
- **容器迁移。** 旧部署若使用单文件挂载，先备份，再把实际配置文件及需要的日志恢复到 `/app/data` 对应的命名卷或私有绑定目录，并确保容器内 `node` 用户可读写。保留原数据卷直至核对账号和日志完成。
- **程序打包。** `npm run pack:release` 按发布清单生成程序归档。迁移时另行备份私有数据，在新机器解包后运行 `npm ci`。

## Magpie 插件

本项目附带的 [magpie-plugin/](magpie-plugin/README.md)（`magpie-claude-free-web`）完全兼容 [yetone/magpie](https://github.com/yetone/magpie)，可直接作为原生 provider 插件接入 Magpie 网关使用（无需额外启动独立 HTTP 端口）：

```sh
magpie plugin add ./magpie-plugin     # 本地路径加载（零运行时依赖）
magpie plugin login claude-free       # 粘贴 sessionKey/cookie，或浏览器登录自动捕获
magpie provider test claude-free      # 验证可用性

# 从现有独立反代批量导入 accounts.json（按凭据自动去重并在写前备份）
node magpie-plugin/tools/import-accounts.mjs ./accounts.json
```

核心兼容特性：

- **零运行时依赖**：直接运行在 Magpie / Bun 插件宿主内，完整复用反代核心协议与事件校验逻辑。
- **多账号轮询与 429 自动换号**：由 Magpie 调度多账号并发（默认单账号并发 `1`）与跨账号 failover，支持 5h/7d 用量窗口主动探测、HTTP/流内 SSE 429 统一识别与 `Retry-After` / `x-ratelimit-reset` 透传、图片上传 429 换号及 Cloudflare 风暴熔断退避。
- **维护与浏览器验证工具**：内置 `cf-verify`（过 CF 人机验证）、`kyc-check`（只读查组织 KYC 状态）、`open-web` 卡片快捷操作及 CLI 批量工具（`tools/cf-verify.mjs`、`tools/kyc-check.mjs`）。
- **可选扩展能力**：支持 `reuseConversation`（上游纯文本会话复用）及代理侧托管工具（MCP、skills、`tool_search`、内置 `web_search` / `web_fetch`）。
- **Claude Code / Codex 工具调用兼容**：自动转换 Claude Web 沙箱工具别名（`str_replace` → `Edit`、`view` → `Read`、`create_file` → `Write`、`bash_tool` → `Bash` / `exec_command`），内置 Codex `view_image` 误选防护与纯文本 JSON 工具数组 / XML / `[TOOL_CALL]` 兜底提取。

完整选项与命令行说明请参见 [magpie-plugin/README.md](magpie-plugin/README.md)。开发或同步代码后可运行：

```sh
node magpie-plugin/tools/sync-check.mjs   # 校验核心模块同步与零依赖不变量
node magpie-plugin/test/check.mjs         # Node 端到端测试（A–AJ 全场景）
bun magpie-plugin/test/check.mjs          # Bun 端到端测试（A–AJ 全场景）
```

## 项目结构

| 路径 | 用途 |
| --- | --- |
| `src/openai-proxy.mjs` | HTTP 路由、协议转换与 WebUI 托管 |
| `src/accounts.mjs`、`src/config.mjs` | 账号池、服务配置及 Key 权限 |
| `web/webui.html` | 管理控制台 |
| `config/*.example.json` | 配置示例 |
| `magpie-plugin/` | [magpie](https://github.com/yetone/magpie) provider 插件（零运行时依赖） |

提交 Issue 时请提供接口、错误类型和时间，并移除 Key、Cookie、账号标识及对话正文。请使用获准的会话，遵守上游服务条款。本项目采用 [MIT License](LICENSE)。
