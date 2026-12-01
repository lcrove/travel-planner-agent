# 变更记录

本文件记录项目的功能添加与优化。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。
`0.1.0` 为首次公开发布（2026-12-02）；此后的功能添加与优化记录在 `[Unreleased]` 下。

## [Unreleased]

### 开源 / 落地拆分（2026-12-02）

- **开源版恢复单用户**：移除访客 Cookie 隔离、并发排队、配额与预算熔断、HTTP Basic Auth、多实例会话管理及其集成测试；Web 端回到单一 orchestrator，保留安全代理/响应头、日志、重启恢复、清理备份、共享缓存与熔断、失败兜底等基础能力。
- **可复用内核**：新增 `tsconfig.core.json`、`src/core/index.ts` 与 `npm run build:core` / `npm run pack:core`，把 core/agents/prompts/tools/integrations/mock 编译为可被私有落地项目引用的包（含提示词复制）。
- **能力迁移**：多用户、登录、配额、分布式队列与 PostgreSQL/Redis 多实例能力后续只在私有落地项目中实现。下方涉及这些能力的条目仅记录历史，不再代表开源版功能。

### 安全

- **高德代理收紧**：`/_AMapService/*` 现在只允许 GET、只放行地图实际用到的路径（样式/矢量底图/POI/路线/地理编码等），校验 Origin/Referer 为本站，并按 IP 限流（默认 300 次/分钟）；新增 `WEB_ALLOWED_ORIGINS`、`WEB_TRUST_PROXY`、`AMAP_PROXY_RATE_LIMIT` 配置。公网部署需在高德控制台为 JS Key 配置域名白名单。
- **多会话隔离**：Web 服务用 HttpOnly + SameSite Cookie 标识访客，每个访客独立的 orchestrator、`TravelEventBus`、行程版本 tracker 与 SSE 客户端；事件总线从全局单例改为注入到 `TripState` / `TravelOrchestrator` / 子 agent。会话快照新增 `ownerId`，`/api/sessions`、`/api/load` 按归属过滤，跨访客加载返回 403；空闲 30 分钟与实例上限（默认 100）自动回收。新增 `WEB_SESSION_IDLE_MS`、`WEB_MAX_SESSIONS`、`WEB_COOKIE_SECURE`。附两个访客并发规划的隔离集成测试。
- **并发与排队**：新增 `PlanScheduler`，全局并发上限默认 2，其余按 FIFO 排队；每个访客同时只能有 1 个规划，重复提交返回 409。排队位置通过 SSE 实时推送，前端显示“排队中，第 N 位”，快照中也包含队列状态。单次规划总超时默认 10 分钟，超时自动中止并释放队列。新增 `MAX_CONCURRENT_PLANS`、`MAX_QUEUED_PLANS`、`PLAN_TIMEOUT_MS`。空闲回收不会误删排队中的会话。
- **配额与预算熔断**：新增 `QuotaManager`，默认每访客 3 次/天、每 IP 5 次/天，可配置全局每日 token / 费用预算；超限分别返回 429 / 503，预算用尽时打 `[ALERT]` 日志。每次规划结束后把 provider/model/tokens/估算费用写入 `output/usage/usage-<day>.jsonl`，新增 `GET /api/usage`。编排者与子 agent 的 usage（含失败步骤）统一由 `src/core/usage.ts` 汇总。所有 `POST /api/*` 增加每 IP 限流。
- **配置**：`DAILY_PLANS_PER_VISITOR`、`DAILY_PLANS_PER_IP`、`DAILY_TOKEN_BUDGET`、`DAILY_COST_BUDGET`、`WEB_WRITE_RATE_LIMIT`、`WEB_WRITE_RATE_WINDOW_MS`、`LLM_PRICE_INPUT_PER_MTOK`、`LLM_PRICE_OUTPUT_PER_MTOK`。
- **访问门禁（内测过渡）**：设置 `WEB_AUTH_USER` / `WEB_AUTH_PASS` 后全站启用 HTTP Basic Auth，使用 SHA-256 + `timingSafeEqual` 校验，仅 `GET /api/health` 豁免；只配置其中一个会拒绝启动。附门禁集成测试。正式账号体系留待阶段 D3。
- **HTTP 安全加固**：统一发送 CSP（放行高德 JS/瓦片域名）、HSTS（仅 HTTPS）、`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options`、`Permissions-Policy`；`POST /api/*` 校验 Origin 与 `Sec-Fetch-Site`（拒绝跨站与 `Origin: null`）；500 响应改为通用提示 + `requestId`，详情只写日志；高德代理 502 不再回传内部错误。新增 `deploy/Caddyfile.example`（自动 HTTPS、SSE `flush_interval -1`、10 分钟超时）。
- **前端 XSS 加固**：tooltip 改用 `textContent`，预算 tooltip 改为纯文本；预订链接统一经 `safeUrl` 只允许 `http(s)`；模型可控的 kind/priority/severity 在文本与 class 位置均转义。提示词新增“不可信输入/不泄露系统提示”安全边界。

### 容量与降级

- **外部工具共享缓存**：新增 `src/integrations/cache.ts`，按「工具名 + 参数」缓存成功结果并在并发相同查询时去重（in-flight），结果深拷贝；`mcp.config.json` 新增 `cacheTtlMs`（高德 10 分钟、12306 1 分钟、飞猪 5 分钟），所有访客共享同一进程缓存。
- **Provider 熔断**：新增 `src/integrations/circuit.ts`，连续 5 次上游类错误（5xx/429/超时/网络）后熔断 60 秒，冷却后单请求探测恢复；参数错误与主动中止不计入。熔断期间仍可返回未过期缓存，前端「外部服务」显示 `degraded`/「暂不可用」及原因。`mcp.config.json` 支持顶层与 provider 级 `circuitBreaker` 配置。
- **容量文档**：`docs/deployment.md` 增加缓存 TTL、全局限流、熔断行为与高德免费配额降级说明；新增缓存/熔断/失败判定单元测试。
- **可插拔 guard 后端**：`ToolRegistry` 支持注入 `ToolResultCacheLike`、限流工厂与异步熔断器；开源版保持进程内实现，私有落地项目可接 Redis 做跨 Worker 共享。新增后端注入单元测试。

### 质量兜底

- **失败兜底与重试**：规划出错时前端展示简化原因与「重试」按钮，自动保留最近一条用户需求；中断会话可继续规划。快照中的 `runtime.error` 也会在重新打开会话时还原失败卡片。
- **低分案例回归**：补充“缺午餐 / 超过 90 分钟空档”评测回归测试；`docs/evaluation.md` 增加低分案例覆盖表与新增案例流程（最小 fixture → 先写失败测试 → 修复）。

### 运维与部署

- **数据保留**：新增 `src/core/retention.ts` 与 `npm run cleanup`，按 `DATA_RETENTION_DAYS`（默认 30 天）清理会话 JSON 与步骤转录，按 `USAGE_RETENTION_DAYS`（默认 90 天）清理用量台账；Web 服务启动后及每 `CLEANUP_INTERVAL_MS`（默认 6 小时）自动清理，排除正在使用/排队的会话。支持 `--dry-run`。
- **备份**：新增 `deploy/backup.sh`，打包 `sessions/` 与 `output/`，默认保留 14 天；新增 [docs/deployment.md](docs/deployment.md) 说明保留期、cron 备份与恢复步骤。
- **结构化日志**：新增 `src/web/logger.ts`，单行 JSON（`requestId` / `visitorId` / `sessionId` / 状态 / 耗时），自动脱敏 authorization/cookie/password/token/api_key 等字段，长文本截断，日志 IP 打码；`LOG_LEVEL` 与 `WEB_ACCESS_LOG` 可配置。错误统一走 `request_failed` / `plan_failed` / `amap_proxy_failed` 等事件。
- **错误上报与告警**：可选 `SENTRY_DSN`（动态加载 `@sentry/node`，未安装自动跳过）或 `ERROR_WEBHOOK_URL`（POST 错误摘要，不含请求体/Cookie）；Docker 日志轮转（10MB × 3）；[docs/deployment.md](docs/deployment.md) 增加 UptimeRobot 探活 `/api/health` 与监控建议。
- **重启恢复**：会话快照新增 `runtime`（idle/running/completed/aborted/error/interrupted）；正常结束先落盘最终状态，进程崩溃遗留的 `running` 在加载时转换为 `interrupted`；优雅退出时主动标记中断。前端显示中断提示与「继续规划」按钮，已完成步骤不丢失。新增 3 个恢复状态单测与集成断言。
- **内测反馈入口**：新增 `FEEDBACK_URL`（默认上游 GitHub Issues，设为空隐藏），`/api/config` 下发，页面右上角显示「反馈」；部署文档补充内测反馈信息清单与 C5 试用验收指标。
- **Staging 与回滚**：新增 `deploy/docker-compose.staging.yml`（独立端口 5182 与 `staging/` 数据目录）、`deploy/release.sh`（不可变镜像 → staging 健康检查 → 确认后生产，保留 `previous`）与 `deploy/rollback.sh`（一键回到 `previous` 或指定 tag）；`docker-compose.yml` 支持 `IMAGE_TAG`。部署文档补充发布/回滚流程与数据兼容性提醒。
- **镜像与容器安全**：CI Docker job 使用 Trivy 扫描 `HIGH/CRITICAL`（`ignore-unfixed`）；生产/staging/mock 容器增加只读根文件系统、`/tmp` tmpfs、`cap_drop: ALL`、`no-new-privileges`、pids/memory/cpu 限制；部署文档补充本地扫描命令与资源调整说明。

## [0.1.0] - 2026-12-02

### 开源发布

- 添加 MIT `LICENSE`；`package.json` 补齐 `license`、`repository`、`bugs`、`homepage` 并更新描述。
- 新增 GitHub Actions CI（`npm ci` / typecheck / 单测 / Docker 构建）与 README 徽章。
- 新增 `SECURITY.md`、`CONTRIBUTING.md`；README 增加公网部署警告、第三方数据源声明与免责声明。
- 依赖审计新增 `npm run audit`：修复 `cross-spawn` critical 与 `basic-ftp` 高危链，剩余 MCP/zod 风险记录在 `docs/dependency-audit.md`。

### 新增

- **Docker 一键部署**：新增 `Dockerfile`（node:22-bookworm-slim，非 root，tsx 直跑 TypeScript）、`docker-compose.yml`（`sessions/`、`output/` 持久化，端口仅映射到宿主机 127.0.0.1，`restart: unless-stopped`，`--profile mock` 离线演示）与 `.dockerignore`；`npm run docker:up|down|logs|mock` 快捷命令。镜像内置 HEALTHCHECK 调用新增的轻量 `GET /api/health`。影响 `src/web/server.ts`：监听地址支持 `WEB_HOST`（默认仍为 127.0.0.1，容器内设为 0.0.0.0）；`/api/config` 的高德安全密钥代理地址改为按请求 `Host` / `X-Forwarded-Proto` 推导，容器、自定义端口与反向代理下均可用。README 增加部署章节，`docs/architecture.md` 增加部署说明。
- **行程质量评测** `npm run eval`（`src/scripts/evaluate.ts`, 方法见 `docs/evaluation.md`）：规则化打分，可行性 35% / 合理性 25% / 个性化 15% / 预算 10% / 数据可信度 15%，输出扣分明细与多次运行对比。
- **分环节耗时统计** `npm run stats`（`src/scripts/phase-stats.ts`）：启动/需求解析/研究阶段三分支/逐天排程/收尾/编排者轮次，多次运行取均值/最小/最大。
- **大景区多出入口**：高德地理编码的多个结果作为出入口，进出各取最近；**酒店按景点分布选址**：按景点最密集片区检索飞猪酒店（带坐标）+ 汇合后按候选景点平均通勤重排。新版 6 次运行全程通行从平均 556 分钟降到 439 分钟（−21%），每个景点分摊的通行 67→45 分钟（−33%）。
- **Token 消耗统计** `npm run tokens`（`src/scripts/token-usage.ts`）：按 agent 汇总 input / cacheRead / output / total、提示词与工具结果长度；`npm run e2e` 报告自动附带 token 表。
- **逐角色思考开关** `SUBAGENT_THINKING_<ID>`（destination / transport / itinerary / review / budget），未设置时继承 `SUBAGENT_THINKING`，便于按角色做成本/质量实验。
- **用户自定义想去景点**：`update_trip_request.customAttractions` 可为空；有值时先按名称检索、对每个锚点做 3km 高德周边景点检索，并以这些景点为片区锚点，不足部分再按原偏好类别补充。排程给自定义景点 45 分钟软优先级（非硬性）。
- **同片区备选景点**：行程完成后按天列出同日景点所在片区（≤3km）内未安排的候选，最终方案里直接展示备选。
- **精确替换工具** `replace_attraction(day, from, to)`：只重排指定的一天，其他天保持不变；目标排不进（开放/截止/回程限制）时回滚并提示。

### 优化

- **提示词精简**：orchestrator / destination / itinerary / review / budget / sub-agent-system / transport 合计 18,281→13,956 字符（−24%），去掉重复规则和过时说明，不改变状态机约束。
- **交通工具结果压缩**：飞猪机票/火车票原始 JSON 压成每行一个方案，12306 余票上限 8000→3000 字，通用截断按行边界；transport 工具结果约 28k→9k 字符。
- **交通列表模式**（`src/core/transport-lookup.ts`, `TRAVEL_TRANSPORT_LOOKUP=1`）：代码并行查飞猪去程/返程车次/航班 + 12306 站码/余票，按出发时段过滤、合并去重后压成列表；transport LLM 从 3~5 轮工具调用降为 1 轮挑选（不发送工具 schema），余票/预订链接由代码补齐。代码选项不足时回退到带工具的 agent。
  - 实测 transport token 33.5k→5.3k（−84%），总 token 88.9k→56.8k（−36%），端到端 77.0s→64.4s，评分 98.7→98.0（A）。相对初版 110.0k 总 token 降低约 48%。见 `docs/optimization-log.md` Round 10。
- **transport 查询流程**：列表模式按时段过滤（去程 6–12 点、返程 15–23 点），丢弃无票/中转；返程优先 15:00 之后，避免最后一天无法安排。
- **思考 A/B 结论**：逐角色开启思考均未提升评分，review/budget 延迟惩罚最大；默认保持全部关闭。见 `docs/optimization-log.md` Round 9。
- **回退 must 硬优先级**：取消“必去景点”硬排程与缺失告警；`must` 仅为旧会话兼容保留，与 recommended 同权，用户偏好改由 `customAttractions` 表达。
- **列表模式不下发工具 schema**：候选/酒店在列表模式下传 `tools: []`，避免模型误调 `fliggy__search_hotel` 后被拦截、白烧一轮；实测 run49 162.3s→run50 73.8s，候选池 LLM 72.2s→30.2s。
- **约束 submit_result**：summary 不超过 300 字，data 必须是符合 schema 的对象；候选/酒店任务显式写出对象结构，减少 `data must be object` 的失败重试。

### 修复

- **离线 mock 演示被需求确认拦截**：mock 脚本固定注入推测的偏好/活动，`plan_step` 拒绝开始后 mock 误报「无法解析」，导致 `npm run mock` / `npm run web:mock` 用 README 里的示例查询跑不完。现在 mock 遇到确认提示会向用户复述推测值，用户回复「确认」后带 `confirmed: true` 重发需求并继续规划；影响 `src/mock/mock-llm.ts`。已在容器内验证「两轮确认」与「一次说全」两种流程都走到 `phase=done`、17 步、6 个分区。
- **出发地漏记**：模型偶尔漏传用户原话里的出发地，导致 `plan_step` 报「缺少出发地」；`update_trip_request` 现在从「从X去/到/飞」兜底提取，并在日期校验失败时提示一次传全所有字段。
- **plan_step 失败熔断**：子 agent 配置错误（如不支持的思考档位返回 400）时，编排者曾连续重试 40+ 次、消耗 90 万 token；连续失败 3 次后禁止继续调用并要求向用户说明。
- **思考档位兼容**：MiMo/DeepSeek 只接受 `none|low|medium|high`，`minimal`/`xhigh` 会返回 400；现在自动映射为 `low`/`high`。
- 景点必须在闭园前游完（评测发现灵隐寺被排到 16:07-18:07，17:30 已闭园）；逐个选点的真实通行校验也检查闭园时间。
- 跨过整个午饭时段的大景区游览拆成上半程/午餐/继续游览，不再缺午餐。
- 最后一天排完直接进入收尾，`plan_step` 6 → 5 次。
- 候选池 LLM 不再等天气（最多 1.5s），天气数据到达后由代码写入。
- 用户写明月日的日期（如“12月5日到7日”）不再因模型换算年份后自报“推测”而要求确认（run16 因此停在确认环节）。
- 酒店分支 LLM 只从飞猪列表挑选（1 轮、不调用工具），分支耗时 20~34s → 16~20s。

- **景点距离估算交给模型** (`src/core/geo-cluster.ts`)：调用模型挑候选前，代码按飞猪坐标计算两两直线距离，用全链接聚类分片区（片区内任意两点 ≤3km，不会像单链接那样连成一串），生成“片区成员/直径/距市中心、每区最近两个邻区的距离与公交耗时、远郊片区（>12km）”概况；景点列表带片区标签。36 个景点聚类约 5ms，不调用外部服务。实测候选从 6~8 个片区收敛到 5~6 个，总耗时不变（69.1s / 79.0s）。
- **景点确认改用飞猪 POI**：候选景点池由代码直接调用飞猪 `search_poi`（按偏好映射类别搜 3~4 次，自带坐标/地址/等级/类别/榜单），过滤城市范围外景点（如“杭州”搜出的千岛湖）后交给 LLM 挑选标注（1 轮、不调用工具）。坐标解析顺序为 飞猪 → 缓存 → 高德兜底；实测 15/15 候选坐标来自飞猪，候选池分支从约 48s（3 轮 + 工具）降到 23~36s。飞猪工具的 `details.items` 给代码完整列表（给 LLM 的文本仍截断为 8 条）。
- **坐标缓存钩子** `src/core/poi-cache.ts`：`PoiCache`（`get/set/listCity?`）+ 默认 `MemoryPoiCache`，经 `TravelOrchestrator` 的 `options.poiCache` 注入；缓存故障自动降级。
- **景点选取噪声** `TRAVEL_PLAN_NOISE`（默认 0.3）/ `TRAVEL_PLAN_SEED`：检索类别打乱 + 探索类别、候选顺序打乱 + 要求混入小众景点、排程打分抖动；种子记录在 `plan.seed`，同种子可复现。

### 修复

- **排程不再提前结束当天**：改为“估算选出下一站 → 查高德真实通行 → 放得下才确定，否则只排除这一个再选”；以前按估算一次选完再截断，一个远景点（如西湖风景名胜区 102 分钟公交）会砍掉当天剩余安排，实测出现 14:24 就回酒店。
- **通行估算按高德实测标定**（1.5km≈30 分、4.8km≈57 分、16km≈67 分），原估算乐观约一半；推荐景点/用户自定义景点的软优先级相应调整。
- 不再为了午饭在原地等待（09:00 出发游 4 小时的大景区不会先等到 11:00 吃饭）；游览结束后的回程也纳入当天截止；坐标几乎相同的候选去重（“灵隐飞来峰”/“飞来峰造像”）。

### 优化（单次任务总时长）

- **batch 流水线（默认，`TRAVEL_PLAN_MODE=batch`）**：参考 FloatTrip / RAG+GA 行程平台 / TripPlannerAI 等同类项目，把“每个景点一次选站 LLM + 一次算通行 LLM”改为：研究阶段 LangGraph 并行扇出（交通 ∥ 候选景点池 ∥ 酒店）→ 候选坐标代码批量地理编码 → 每天一个 `schedule_day` 节点由代码（`src/core/day-scheduler.ts`）选点排序、直接调用高德查通行与周边餐厅。同一 3 天查询 4 次真实运行均值 **97.4s**（最快 86.8s），Round 3 为 510.5s（**−81%**），景点数持平。旧逐站模式保留为 `TRAVEL_PLAN_MODE=step`。
- **收尾并行**：预算审计与评审队列清空并行；费用明细直接写入审计任务，审计从 2~3 轮 LLM 降到 1 轮。
- **评审改为每天一次**（batch）；地理编码失败时用 `text_search → search_detail` 兜底；走去餐厅的短途按步行显示。

### 变更

- **路线状态机改用 LangGraph**：`RoutePlanner` 内部的 `switch(phase)` + 方法互调改为 `@langchain/langgraph` 的 `StateGraph`（节点 `prepare / transport / select_day / attend_event / pick_stop / stop_leg / day_end / finalize / done`，条件边为导出的纯函数 `routeAfter*`）。原先 `pickAndLeg` 拆成 `pick_stop` 和 `stop_leg` 两个节点，“研究员结束当天 / 到达过晚”通过条件边转到 `day_end`。对外接口（`step / abort / reset`、`plan_step` 一次推进一步、`PlanStepResult`）不变；跨步骤进度仍在 `TripState.plan`，不引入 checkpointer。新增依赖 `@langchain/langgraph`、`@langchain/core`。

### 优化

- **最终方案改为代码生成**：`plan_step` 在 `done` 时通过 `terminate` 结束本轮；`TripState.renderFinalPlan()` 直接生成完整 Markdown 方案（交通/住宿/逐日时间线/预算/评审告警），主调度不再用长上下文重写最终回复。真实会话里最终 LLM 生成约 177s，这一轮预计省掉。
- **日终快速路径**：非最后一天已有酒店 → 回酒店；最后一天有返程 → 去车站；这两种确定性情况不再调用目的地研究员，写一条 `agent: planner` 的零耗时步骤日志留痕。
- **评审 2 车道**：评审不调外部工具，改为 2 条并行车道，最终 `finalize` 等所有车道结束，缩短评审等待。
- **外部查询预算**：`SubAgentSpec.maxToolCalls`（目的地 7、交通 8、行程 4、评审 0、预算 1）；达到上限时 `beforeToolCall` 阻止继续查询并提示立即 `submit_result`，减少基线里 destination 85 次 / transport 14 次的过度查询。目的地初始预算 5 时复测总耗时 396s（−65.6%），但景点密度偏低；Round 3 放宽到 7 并要求每天保持 2-3 个主要景点。
- **评审时间口径**：`segmentText` 把 leg 耗时拆成“纯通行 / 总时长（含用餐/等待）”，避免评审把总时长误读为纯通勤。
- **上下文继续裁剪**：目的地/行程只看当前天；评审不再重复塞完整时间线（计划进度已含逐日站点）。
- **leg 时间线自动修正**：`normalizeLegData` 直接修正“到达早于用餐结束/用餐开始早于当前+通行/transitMinutes>minutes”等小错误，避免模型反复重试（基线中出现 3 次、单次 44.9s）。
- **新增 `npm run analyze -- <会话id>`**：输出总墙钟、plan_step 耗时、总调度 LLM 间隙、各 agent 耗时/轮次/工具耗时、每步 prompt 大小和评审重叠窗口；配套记录见 `docs/optimization-log.md`。

### 修复

- **日期年份校验**：`update_trip_request` 拒绝早于今天的日期，强制模型先用 `resolve_date`（真实基线里模型把“12月5日”写成了过去的 2025-12-05）。
- **交通日期一致性**：transport 提交时校验去程发车日 = 行程开始日、返程发车日 = 行程结束日；不符则拒绝提交并让交通专家按行程日期重查（基线出现过 2026-11-30 / 2026-12-02 与行程不一致）。

### 新增

- **速度/质量档位**：`TRAVEL_PLAN_PROFILE=fast|balanced|quality`（默认 balanced），调整 destination/transport/itinerary 的查询预算、每天站点上限、评审车道和密度提示；`plan_step` 顺序、步骤日志、转录和确定性校验不变。实测：fast 约 396s/4 景点，balanced 约 510s/9 景点。
- **`docs/competitive-analysis.md`**：HiMAP-Travel、TriFlow、DAG/MCP、LangGraph/CrewAI、TravelAgent、ITINERA、TripTailor、DeepTravel 以及缓存/路由/状态机优化的对比，以及我们的差异化定位。

### 测试

- 新增 `renderFinalPlan` 和 `normalizeLegData` 测试；测试总数 28，`npm run typecheck` / `npm test` / `npm run mock` 通过。
- 同一 3 天查询实测：基线 1152.3s/12 个景点 → Round 2 396.0s/4 个景点（−65.6%）→ Round 3 510.5s/9 个景点（−55.7%，当前默认）；日期、最终方案、6 个分区 schema 均通过，e2e 退出码 0。

## [0.1.0-rc.1] - 2026-11-28

### 新增

- **逐步路线状态机**：新增 `src/core/route-planner.ts` 和 `plan_step` 工具，按“交通 → 从到达站选第一站 → 算两点交通 → 继续选站 → 日终酒店/车站 → 下一天 → 预算总结”的固定顺序逐步推进；主调度不再一次性批量委派。
- **按活动定日期**：`TripRequest.events` 支持漫展/演唱会等固定活动；活动当天由规划器插入固定站点（先算到场通行，提前到显示等待，活动票计入预算）；新增无 Key 的 `web_search`（Bing）帮助查询活动日期/场馆。
- **目的地与住宿合并**：删除独立住宿顾问，目的地研究员在日终选择酒店或车站；`accommodation` 分区保留，入住/退房日期、晚数、房间数由代码计算。
- **逐笔预算台账**：交通、门票、餐费、市内交通、住宿由代码从行程/交通/住宿确定性计算并实时刷新；最终预算审计只给建议，不再让模型心算或重复计费。
- **行程评审师**：每完成一段“景点→交通”异步评审时间/闭馆/动线/节奏/预算，只写 `review` 告警，不自动重排；评审与主循环并行。
- **自动餐食与明确时间线**：行程规划师跨午/晚餐时插入餐厅；`transitMinutes` 区分纯通行和总时间；未安排的时间单列为“自由活动”，提前到场馆显示“等待活动开始”；最终生成确定性「逐日时间线」表格。
- **步骤留痕与指标**：`TripState.steps` 记录每次子 agent 运行的任务、摘要、错误、转录路径和 `durationMs / llmTurns / toolCalls / toolMs`；完整对话写入 `output/steps/<会话id>/`；Web UI 新增「步骤」标签。
- **会话恢复**：`plan.phase`、路线、步骤日志随会话持久化；`reset_plan` 支持只重置路线（保留交通）或全部重置。
- **端到端测试适配**：e2e 支持“等待用户补充信息”场景（未进入 `plan_step` 时不把缺失分区误判为失败），默认超时提高到 1800s。

### 优化

- **按角色裁剪 prompt**：新增 `TripState.renderContextFor(agentId)`，目的地/行程/评审/预算只拿当前任务需要的上下文，不再把完整逐日行程、全部景点、预算明细表塞进每个子 agent。
- **工具与轮次预算**：总调度单轮最多 60 次工具调用，`web_search` 最多 4 次、同一查询最多 2 次、同参数工具最多 3 次；40 轮 steer 收尾、50 轮强制中止。子 agent 增加按角色软/硬轮数上限（目的地 6/10、行程 5/8、交通 8/12、评审 3/5、预算 3/5）。
- **减少外部调用**：评审师不再调用高德等外部工具，只读黑板里已算好的时间线；预算师只调用 `collect_cost_items`；移除 `date_range`、汇率、距离等用不到的工具。
- **Web UI 地图**：逐步规划会频繁更新行程版本，地图重算加了 500ms debounce，只处理最新版本。
- **e2e 耗时**：同一条漫展查询从修复前的 334 条消息/约 7 分钟循环，降到 27.7 秒、4 次搜索后停止并请用户补充活动信息；旧报告中 destination 单次 131 秒、13 次工具调用平均约 1 秒，说明主要耗时在 LLM 推理而非工具。

### 修复

- 修复总调度在“日期由活动决定”场景反复说“我先去查”却不调用工具、或重复相同 `web_search` 的死循环；搜索不到可靠日期时直接询问用户，不编造活动名/日期/场馆。
- 修复逐日行程把“通行时间”和“游览时间”混在一起的歧义（例如把 3 小时写成一段通勤）；时间线现在逐段列出通行、游览、用餐、等待。
- 修复目的地候选景点与逐笔行程重复计门票的问题；预算只按实际行程计费。
- 修复目的地研究员与住宿顾问职责重叠的问题。
- 修复子 agent 失败后 Web UI 卡片一直停在 running 的问题（失败也发 `agent_end`）。
- 修复评审队列在切换/重置会话后仍操作旧状态的问题（按 controller/代际隔离）。

### 测试与文档

- 新增 `tests/route-planner.test.ts`：活动时间线、等待时间、预算不重复、评审去重、步骤日志持久化等。
- 新增 `npm run analyze -- <会话id>`：从会话/步骤日志统计总墙钟、plan_step 耗时、总调度 LLM 间隙、各 agent 耗时/轮次/工具耗时和每步 prompt 大小。
- 新增 `docs/optimization-log.md`：单次规划耗时的多轮分析与优化记录。
- 测试总数 26，`npm run typecheck`、`npm test`、`npm run mock` 均通过；`npm run web:mock` 验证 34 步、活动站点、步骤指标。
- 更新 `README.md`：逐步路线、活动日期、Web UI「步骤」标签、运行时限制、性能与延迟说明。
- 新增本 `CHANGELOG.md`。

## 维护约定

- 每次添加功能或做性能/行为优化，在 `[Unreleased]` 下新增条目，写清楚：
  - 做了什么（功能/优化）；
  - 影响范围（主要文件/模块）；
  - 为什么要做（如果是一次排查/修复）。
- 同时用 git 提交留痕，按功能拆提交，例如：
  ```bash
  git commit -m "feat: 逐步路线状态机与活动固定站点"
  ```
  （本文件只记录功能变化，不替代 git 的逐行历史。）
- 发布版本时把 `[Unreleased]` 的内容移到新的版本号下，并写日期。
