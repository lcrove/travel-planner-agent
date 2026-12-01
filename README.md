# 旅游规划 Multi-Agent

[![CI](https://github.com/lcrove/travel-planner-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/lcrove/travel-planner-agent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> 对话式旅行规划助手：把“下周末去杭州玩三天”变成一份带交通、住宿、逐日时间线和预算的行程。

旅游规划 Multi-Agent 是一个基于 [pi-agent-core](https://github.com/badlogic/pi-mono) 与 [LangGraph](https://github.com/langchain-ai/langgraphjs) 的旅行规划应用。总调度 agent 通过对话理解需求，交通、目的地、行程、预算、评审等专家协作检索真实数据并排出行程；支持 CLI 与 Web 界面，可接入飞猪、12306、高德地图等外部服务。

> 项目状态：v1，仍在持续迭代。

> [!WARNING]
> **当前版本没有账号体系、配额熔断与完整的公网防护。** 默认只监听 `127.0.0.1`，请勿直接暴露到公网。对外部署前请阅读 [SECURITY.md](SECURITY.md)，并完成 [公开发布计划](docs/public-launch-plan.md) 阶段 B 的安全阻断项（账号门禁、并发排队、配额与预算熔断、安全响应头等）。

## 功能特性

- **对话式需求收集**：从自然语言中提取出发地、日期、人数、预算、偏好与活动；信息缺失或属于推测时先向用户确认，日期由代码换算，避免模型擅自补全。
- **两种规划流水线**：
  - `batch`（默认）：先并行检索交通、候选景点和酒店，再由代码确定性排程，3 天行程的关键路径只有 4 次 LLM 调用。
  - `step`：逐站规划，每个景点由专家选点并计算通行，更灵活但更慢。
- **真实数据源**：飞猪 FlyAI（机票 / 火车票 / 酒店 / 景点）、12306 余票、高德地图（POI / 路线 / 距离 / 天气）、Open-Meteo 天气、Bing 搜索。
- **自定义想去景点（可为空）**：规划前可指定想去的景点，系统以其为片区锚点，并对锚点做 3km 周边景点检索；不足时再按原规则补充其他景点。
- **代码兜底的确定性排程**：最近邻选点、开放时间与闭馆日、饭点窗口、真实通行校验、逐笔预算记账；模型只负责挑选与标注。
- **同片区备选替换**：行程完成后按天列出同一片区（≤3km）内未安排的候选景点；用户选定后调用 `replace_attraction` 只重排当天，其他天不变。
- **异步行程评审**：每排完一天或一段后检查时间、动线、节奏和预算，只写告警，不阻塞主流程。
- **Web UI**：SSE 实时展示各 agent 进度，内嵌高德地图实时绘制路线，支持行程版本对比、共享黑板与步骤日志。
- **访客隔离**：Web 端用 HttpOnly Cookie 标识访客，每个访客拥有独立的 orchestrator、事件总线与会话列表；会话快照记录归属，空闲 30 分钟或达到实例上限后回收。
- **并发与排队**：全局最多 2 个规划同时运行，其余按 FIFO 排队；每个访客同时只能有 1 个规划，排队位置通过 SSE 实时显示，单次规划超过 10 分钟自动中止。
- **配额与预算熔断**：每访客 / 每 IP 每日规划次数上限（默认 3 / 5 次），全局每日 token 与费用预算用完后停止接单并打告警日志；每次规划的模型、token 与估算费用写入 `output/usage/usage-<day>.jsonl`，`GET /api/usage` 可查当前用量；写接口按 IP 限流。
- **访问门禁（过渡）**：设置 `WEB_AUTH_USER` / `WEB_AUTH_PASS` 后全站启用 HTTP Basic Auth，仅 `/api/health` 豁免；正式账号体系见公开发布计划阶段 D3。
- **HTTP 安全加固**：统一发送 CSP（放行高德域名）、HSTS（仅 HTTPS）、`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options`；写接口校验 Origin / `Sec-Fetch-Site`；500 响应只返回 `requestId`，详情写日志；外部链接仅允许 `http(s)`。Caddy 示例见 [`deploy/Caddyfile.example`](deploy/Caddyfile.example)。
- **可观测性**：单行 JSON 日志（`requestId` / `visitorId` / `sessionId` / 脱敏 / IP 打码）、可选 Sentry（`SENTRY_DSN`）或错误 webhook（`ERROR_WEBHOOK_URL`）、`/api/health` 供外部探活告警。详见 [docs/deployment.md](docs/deployment.md)。
- **反馈入口**：右上角「反馈」链接由 `FEEDBACK_URL` 配置（默认上游 GitHub Issues，设为空可隐藏），便于内测收集问题。
- **共享缓存与熔断**：外部工具结果按「工具 + 参数」跨访客缓存（高德 10 分钟、12306 1 分钟、飞猪 5 分钟），并发相同查询只请求一次；provider 连续失败自动熔断，前端「外部服务」显示数据源暂不可用，缓存仍可命中。
- **失败兜底**：规划出错时页面展示简化原因与「重试」按钮，保留最近一条需求；重启中断可「继续规划」，也可新建会话重来。
- **会话持久化与重启恢复**：自动保存、恢复与中断续跑；进行中的规划在进程重启后会标记为「已中断」，已完成步骤不丢失，页面可一键继续。
- **离线可跑**：mock 模式无需任何 API Key 即可跑通完整流程；固定随机种子可复现同一次规划。

## 效果

同一 3 天查询（上海 → 杭州）的实测参考：

| 流水线 | 耗时 | 景点数 |
|---|---:|---:|
| `batch`（默认） | 62–69s | 8–10 |
| `step`（balanced） | 约 510s | 9 |

耗时随模型、网络与外部服务状态波动。同一 3 天查询的 token 消耗约 **50–63k（均值约 57k）**，相比初版约 110k 降低约 48%，明细可用 `npm run tokens` 查看；优化过程见 [docs/optimization-log.md](docs/optimization-log.md)。

## 快速开始

### 环境要求

- Node.js >= 20
- 可选：高德 Web 服务 Key（路线、距离、天气）；使用 Web UI 地图时另需「Web端(JS API)」Key 与安全密钥
- 飞猪 FlyAI、12306、Open-Meteo 无需 Key

### 安装

```bash
git clone git@github.com:lcrove/travel-planner-agent.git
cd travel-planner-agent
npm install
cp .env.example .env   # Windows: copy .env.example .env
```

### 配置

编辑 `.env`，至少配置一个模型提供方：

| 变量 | 说明 |
|---|---|
| `LLM_PROVIDER` + `LLM_MODEL` | 使用 pi-ai 内置 provider，默认 `anthropic` / `claude-sonnet-4-6`；需配置对应 Key，如 `ANTHROPIC_API_KEY`、`DEEPSEEK_API_KEY` |
| `LLM_BASE_URL` + `LLM_API_KEY` + `LLM_MODEL` | 使用任意 OpenAI 兼容接口（通义千问、Kimi、DeepSeek、本地 vLLM 等），优先级高于内置 provider |
| `AMAP_MAPS_API_KEY` | 高德 Web 服务 Key，用于 POI、路线与天气 |
| `AMAP_JS_KEY` + `AMAP_SECURITY_KEY` | 高德 JS API Key，仅 Web UI 地图需要 |
| `WEB_PORT` | Web UI 端口，默认 `5180` |

完整配置项（规划档位、随机噪声、思考模式、超时等）见 [`.env.example`](.env.example) 与 [docs/architecture.md](docs/architecture.md)。

### 运行

```bash
npm run mock     # 离线演示：无需 Key，用脚本化假模型跑通全流程
npm start        # CLI，使用真实模型
npm run web      # Web UI: http://127.0.0.1:5180
npm run web:mock # 离线 Web 演示
```

未配置高德 Key 时相关工具会自动跳过，规划仍可运行，但通行时间等数据会降级为估算。

### Docker 一键部署

需要 Docker（Desktop 或 Engine + Compose v2）。镜像基于 `node:22-bookworm-slim`，以非 root 用户运行。

```bash
cp .env.example .env      # Windows: copy .env.example .env, 然后填入模型 Key
npm run docker:up         # 等价于 docker compose up -d --build
# 打开 http://127.0.0.1:5180
```

- **数据持久化**：`sessions/`（会话）与 `output/`（步骤日志）挂载到宿主机，重建/升级镜像不会丢历史。
- **只监听本机**：端口映射为 `127.0.0.1:5180`，服务持有 LLM / 高德 Key，不要直接暴露公网；确需对外访问请在前面加反向代理与鉴权。
- **健康检查**：镜像内置 `HEALTHCHECK`，调用 `GET /api/health`；`docker compose ps` 显示 `healthy` 即就绪。
- **时区**：默认 `TZ=Asia/Shanghai`（影响“下周五”等相对日期），可用环境变量覆盖。
- **备份与清理**：`./deploy/backup.sh` 打包 `sessions/` 与 `output/`；`npm run cleanup` 按保留期清理会话、转录与用量台账。详见 [docs/deployment.md](docs/deployment.md)。
- **发布与回滚**：`./deploy/release.sh` 构建不可变镜像 → 部署 staging 并通过健康检查 → 确认后发布生产；`./deploy/rollback.sh` 回到上一版本。详见 [docs/deployment.md](docs/deployment.md)。
- **镜像加固**：非 root + 只读根文件系统 + `/tmp` tmpfs + `cap_drop: ALL` + `no-new-privileges` + 资源上限；CI 用 Trivy 扫描 `HIGH/CRITICAL` 镜像漏洞。
- **常用命令**：

```bash
npm run docker:logs                    # 查看日志
npm run docker:down                    # 停止
npm run docker:mock                    # 离线演示 (无需 Key): http://127.0.0.1:5181
docker compose run --rm travel-planner src/index.ts --mock   # 容器内跑 CLI
```

首次启动需要连接飞猪 / 12306 / 高德 MCP，通常 10–20 秒后健康检查通过。修改 `.env` 后执行 `docker compose up -d` 重建容器生效（不需要重新 build）。

### 公网部署（当前仅限受控内测）

> [!CAUTION]
> 当前**没有账号体系与配额熔断**。访客隔离（Cookie + 独立事件总线）已完成，但仍需完成公开发布计划阶段 B 的其余阻断项后，才可对公众开放。

若确需在受控环境通过反向代理访问：

- 设置 `WEB_AUTH_USER` / `WEB_AUTH_PASS` 启用访问门禁（`/api/health` 豁免，供探活使用）。
- 设置 `WEB_ALLOWED_ORIGINS=https://你的域名`（否则高德代理与写接口只接受本机来源）。
- 反向代理后设置 `WEB_TRUST_PROXY=1`，并确认代理会覆盖而不是透传客户端传入的 `X-Forwarded-*`。
- 在高德开放平台为「Web端(JS API)」Key 配置域名白名单。
- `/_AMapService` 代理已限制为 GET、地图实际用到的路径、同源来源与每 IP 限流；高德控制台的配额与告警仍需单独配置。

反向代理可直接参考 [`deploy/Caddyfile.example`](deploy/Caddyfile.example)：Caddy 自动申请 HTTPS；SSE 必须关闭缓冲（`flush_interval -1`）；读写超时 ≥ 10 分钟（与 `PLAN_TIMEOUT_MS` 对齐）。应用本身也会发送 CSP、HSTS（仅 HTTPS）、`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options` 等安全头。

## 使用

### CLI

启动后可多轮对话，例如：

```text
你: 下周五从上海去杭州玩三天，两个人，预算 5000，喜欢人文和自然
```

常用命令：

| 命令 | 说明 |
|---|---|
| `/state` | 查看共享黑板 |
| `/tools` | 查看当前可用工具 |
| `/sessions` | 列出历史会话 |
| `/load <序号\|id>` | 加载会话 |
| `/new` | 新建会话 |
| `/exit` | 退出 |

启动参数：`npm start -- --resume` 恢复最近会话，`npm start -- --session <id>` 恢复指定会话。

### Web UI

```bash
npm run web       # 真实模型
npm run web:mock  # 离线演示
```

页面分三栏：

- **对话**：发送需求，总调度的回复流式显示。
- **规划过程**：每个 agent 一张卡片，实时展示运行状态、耗时和每次工具调用。
- **地图与结果**：内嵌高德地图实时绘制路线；按天对比行程版本（新增 / 删除地点、里程与耗时变化）；共享状态与步骤日志分标签展示。

顶栏支持切换会话、新建会话和中止当前规划。

## 架构

```text
            用户 (CLI / Web)
               │
     ┌─────────▼──────────┐   update_trip_request / read_trip_state
     │  TravelOrchestrator │──────────────────────┐
     │   (pi Agent)        │                      ▼
     └─────────┬──────────┘              ┌──────────────┐
               │ plan_step (逐步推进)     │  TripState   │  共享黑板
     ┌─────────▼──────────┐              │  request +   │
     │  RoutePlanner       │ 固定顺序派发 │  plan +      │
     │  (LangGraph 图)      │─────────────→│  sections    │
     └─────────┬──────────┘              └──────▲───────┘
               │ batch: 研究(并行) → 每天一步 → 收尾
     ┌─────────┼───────────┬────────┐           │
     ▼         ▼           ▼        ▼           │
 transport destination  代码排程   budget    review (异步, 每天一次)
 (并行)    (候选池/酒店) (直连高德)              │
 (子 agent 每次新建一个 pi Agent, submit_result 写黑板) ┘
```

- **Orchestrator**：负责对话与需求确认，反复调用 `plan_step` 推进规划，直到完成。
- **RoutePlanner**：用 LangGraph `StateGraph` 固定规划顺序，每个 `plan_step` 只推进一个原子步骤。
- **专家子 agent**：交通、目的地、行程、预算、评审各自拥有 system prompt、工具和结构化输出 schema。
- **TripState**：共享黑板，保存需求、增量路线、各分区结果与评审，随会话落盘。

更详细的节点流程、外部能力接入、运行限制与性能优化见 **[docs/architecture.md](docs/architecture.md)**。

## 外部服务

| 服务 | 接入方式 | Key |
|---|---|---|
| 飞猪 FlyAI | 官方 CLI `@fly-ai/flyai-cli`（机票 / 火车票 / 酒店 / 景点 / 语义搜索） | 无需 |
| 12306 | 社区 MCP `12306-mcp`（余票、中转、站码） | 无需 |
| 高德地图 | 官方托管 MCP 或本地 stdio（POI、路线、距离、天气） | `AMAP_MAPS_API_KEY` |
| Open-Meteo | HTTP（近期预报与历史同期气候） | 无需 |
| Bing | 进程内网页搜索，用于活动日期等 | 无需 |

服务配置集中在 [`mcp.config.json`](mcp.config.json)。某个服务连接失败时只会告警并自动移除对应工具，不影响其他能力。新增 MCP 服务：在配置里加一项，再把工具模式加到对应专家的 `toolPatterns`。

## 第三方数据源与免责声明

- **12306**：通过社区项目 [`12306-mcp`](https://www.npmjs.com/package/12306-mcp) 接入，属于非官方接口。
- **飞猪 FlyAI**：通过 `@fly-ai/flyai-cli` 接入，商用或批量使用的条款请自行向平台确认。
- **高德地图**：使用官方 API，免费配额、并发与商用条款以高德开放平台为准。

上述第三方接口的可用性、准确性、配额与使用条款由对应平台决定，使用者需自行遵守其服务条款。项目维护者不对第三方接口的变更、限流、封禁、费用或数据准确性负责。

机票、火车票、酒店与景点的价格、余票、开放时间、预约和退改政策**均以官方渠道为准**。本工具仅做信息聚合与行程建议，**不构成预订、价格、库存或可用性承诺**。生成式模型也可能产生不准确内容，请在出行前通过官方渠道核实。

## 配置

### 规划档位

`TRAVEL_PLAN_PROFILE=fast|balanced|quality`（默认 `balanced`）：

| 档位 | 目的地查询预算 | 每天站点上限 | 参考耗时 |
|---|---:|---:|---|
| `fast` | 5 | 4 | 约 396s / 4 景点 |
| `balanced` | 7 | 5 | 约 510s / 9 景点 |
| `quality` | 9 | 6 | 更慢 |

> 上表耗时是 `step` 模式数据；`batch` 模式整体快约 80%。

- `TRAVEL_PLAN_MODE=batch|step`：选择流水线，默认 `batch`；已开始的会话沿用创建时的模式。
- `TRAVEL_TRANSPORT_LOOKUP=1`：交通列表模式（默认）。代码先并行查飞猪车次/航班和 12306 余票，LLM 只从列表挑选；设为 `0` 回退到带工具的交通 agent。代码查不到足够选项时也会自动回退。
- `TRAVEL_PLAN_NOISE=0~1`：景点选取噪声，默认 `0.3`，`0` 为完全确定。
- `TRAVEL_PLAN_SEED=<seed>`：固定种子复现某次规划（种子记录在会话 `plan.seed`）。

### 模型思考

部分模型默认开启深度思考，会显著增加延迟。本项目默认关闭，并按 `LLM_BASE_URL` 自动识别参数格式。可用 `LLM_THINKING`（总调度）或 `SUBAGENT_THINKING`（专家）开启，取值为 `off|minimal|low|medium|high`；也可用 `SUBAGENT_THINKING_<ID>` 逐个专家覆盖（如 `SUBAGENT_THINKING_TRANSPORT=low`）。实测开启思考未提升行程评分、延迟增加约 1–2 倍，因此默认保持关闭；格式识别不对时用 `LLM_THINKING_FORMAT` 手动指定。

## 项目结构

```text
src/
  index.ts          CLI 入口
  config.ts         模型与运行参数
  core/             编排、LangGraph 路线图、代码排程、交通列表检索、共享状态、会话
  agents/           专家注册表
  prompts/          提示词模板 (Markdown)
  integrations/     MCP / 飞猪接入、限流与结果裁剪
  tools/            本地确定性工具、天气、搜索
  web/              Web 服务 (SSE + REST + 地图代理)
  scripts/          自检、e2e、评测、耗时统计
web/                前端 (原生 HTML/JS，无构建步骤)
tests/              单元测试
mcp.config.json     外部服务配置
Dockerfile          运行镜像 (tsx 直跑 TypeScript)
docker-compose.yml  一键部署 (端口 / 卷 / 健康检查 / mock profile)
```

## 开发与测试

```bash
npm run typecheck                            # 类型检查
npm test                                     # 单元测试
npm run mock                                 # 离线跑通完整流程
npm run tools -- --call                      # 检查外部服务连通性并冒烟调用
npm run e2e                                  # 真实模型端到端测试
npm run e2e -- --timeout 600 --query "..."   # 自定义时长和请求
npm run eval -- output/e2e-batch-run*.log    # 行程质量评分
npm run stats -- output/e2e-batch-run*.log   # 分环节耗时统计
npm run tokens -- sessions/<id>.json         # 按 agent 统计 token 消耗
npm run audit                                # 官方 registry 依赖审计
npm run cleanup -- --dry-run                 # 预览过期会话/转录/台账清理
```

`npm run e2e` 的报告包含整体结果、各 agent 耗时与工具调用、schema 校验、预算核算和问题清单，写到 `output/e2e-report-*.md`。

## 文档

- [docs/architecture.md](docs/architecture.md) — 架构、外部能力、运行限制与实现细节
- [docs/optimization-log.md](docs/optimization-log.md) — 性能优化记录
- [docs/evaluation.md](docs/evaluation.md) — 行程质量评测方法
- [docs/competitive-analysis.md](docs/competitive-analysis.md) — 同类项目对比
- [docs/dependency-audit.md](docs/dependency-audit.md) — 依赖审计与剩余风险
- [docs/deployment.md](docs/deployment.md) — 数据保留、备份恢复与上线运维
- [docs/public-launch-plan.md](docs/public-launch-plan.md) — 公开发布路线图与验收项
- [CHANGELOG.md](CHANGELOG.md) — 变更记录

## 路线图

- [ ] 按角色分配模型（编排者用强模型，检索类专家用便宜模型）
- [x] Docker 一键部署（`Dockerfile` + `docker-compose.yml`）
- [ ] 更多外部数据源与公网部署（鉴权 / 多租户）

## 参与贡献

欢迎通过 Issue 或 Pull Request 反馈问题与建议；开发环境、测试命令和提交规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要公开提交 Issue。

## 许可证

[MIT](LICENSE)

## 致谢

- [pi-mono / pi-agent-core](https://github.com/badlogic/pi-mono)
- [LangGraph.js](https://github.com/langchain-ai/langgraphjs)
