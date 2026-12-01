# 架构与实现细节

本文是 [README](../README.md) 的补充，面向希望了解内部设计、调优或参与开发的读者。

## 规划流水线

两种流水线由 `TRAVEL_PLAN_MODE` 选择，已开始的会话沿用创建时的模式：

- **batch（默认）**：借鉴 FloatTrip / ITINERA 的「先检索候选，再确定性排程」。研究阶段用 LangGraph 并行扇出三个分支：交通 ∥ 候选景点池 ∥ 酒店，在 `init_route` 汇合。交通分支默认由代码并行查飞猪车次/航班和 12306 余票，合并去重后交给 LLM 1 轮挑选（`TRAVEL_TRANSPORT_LOOKUP=1`；查不到足够选项时回退到带工具的交通 agent）。候选景点池由代码直接调用**飞猪 `search_poi`**（自带坐标/地址/等级/类别，按偏好类别搜 3~4 次；用户指定了想去景点时，先按名称逐个检索，并对每个锚点做 3km 高德周边景点检索，以它们为片区锚点，剩余景点再按原规则聚类补充），调用模型前，代码先按坐标估算景点间的直线距离并用全链接聚类分片区（片区内任意两点 ≤3km），把片区、相邻片区距离/公交耗时、远郊片区一起写进任务（`src/core/geo-cluster.ts`）；LLM 只从列表里挑选并标注游玩时长/门票/闭馆日（1 轮、不调用工具；列表模式不下发任何外部工具 schema，避免误调酒店/路线工具），并尽量让候选集中在少数相邻片区；坐标解析顺序为 飞猪 → 缓存钩子 → 高德兜底。行程完成后，代码按每天已安排景点所在的片区列出未排入的备选景点；用户选定后调用 `replace_attraction(day, from, to)`，只重排该天，其他天保持不变。之后**每天一个 `plan_step`**：`schedule_day` 节点由代码（`src/core/day-scheduler.ts`）从候选池按坐标最近邻、优先级、闭馆日、开放时间、饭点窗口选点排序，再逐段调用高德算真实通行（下一站选择依赖上一段的到达时间），并行就近找餐厅、生成时间线，**不调用 LLM**。评审每天异步一次；收尾时预算审计与评审清空并行。整个 3 天行程只有 4 次关键路径上的 LLM 调用（交通/候选池/酒店并行 + 预算审计）。
- **step**：旧的逐站模式，每个景点「目的地研究员选站 + 行程规划师算通行」两次 LLM 调用，逐段评审。

### Orchestrator

负责和用户对话、提取需求；需求确认后反复调用 `plan_step`，直到返回 `done: true`。

### RoutePlanner

`src/core/route-planner.ts` 用 [LangGraph](https://github.com/langchain-ai/langgraphjs) `StateGraph` 描述规划控制流，保证顺序：交通 → 从到达站选第一个景点 → 算两点交通（可插餐食）→ 选下一个景点 → …… → 日终酒店/车站 → 下一天 → 预算总结。每个 `plan_step` 只 `invoke` 一次图、推进一个原子步骤，避免 LLM 自由决定顺序。

- 节点：`prepare` → [batch] (`research_transport` ∥ `research_candidates` ∥ `research_hotel`) → `init_route` | [step] `transport` | `select_day` → ([batch] `schedule_day` | [step] `attend_event` | `pick_stop` → `stop_leg` | `day_end`) | `finalize` | `done`；条件边由导出的纯函数 `routeAfter*` 决定（有单元测试）。
- 图状态（`PlanStepGraphState`）只在单步内的节点间传递中间结果（选中景点、日终原因等）；跨步骤进度仍保存在 `TripState.plan`，随会话落盘，所以不依赖 LangGraph checkpointer，重启后可以从 `plan.phase` 继续。

### 专家子 agent

每次委派都会新建一个 pi `Agent`，带专属的 system prompt 和工具。完成后调用 `submit_result`（`terminate: true`），由当前步骤的 finalize 写入黑板。同一个专家在不同 mode 下可以提交不同 schema（例如目的地研究员日终写住宿）。

同一专家在不同 mode 下提交不同 schema：目的地研究员首站提交天气/美食、后续只提交一个景点、日终提交酒店/车站；行程规划师每次只提交一段 leg；预算审计只提交建议；评审师只提交 findings。`runSubAgent` 支持按调用覆盖 schema 和 finalize。

### 行程评审师

batch 每排完一天、step 每完成一段「景点→交通」异步入队一次，检查时间/闭馆/动线/节奏/预算；只写 `review` 分区的告警，不自动重排，不阻塞主循环。

### TripState 黑板

存放需求、增量路线 `plan`、各分区结果和评审。子 agent 启动时会把它渲染进 prompt，后续专家可以直接读到前面专家的结果。

### 事件总线

把各个 agent 的事件汇总成统一的 `TravelEvent`，方便 CLI / Web UI 实时展示。

## 目录

```text
src/
  index.ts              CLI 入口
  config.ts             模型选择 (pi-ai 内置 provider 或 OpenAI 兼容 baseUrl)
  core/
    orchestrator.ts     编排者 + plan_step / reset_plan 工具
    route-planner.ts    逐步路线 LangGraph 图 (节点/条件边/并行研究分支) + 各 mode 的 finalize + 评审队列
    day-scheduler.ts    batch 代码排程 (最近邻选点/饭点/开放时间/回程) + 高德结果解析, 纯函数
    poi-source.ts       飞猪 search_poi 解析/合并/城市范围过滤/名称匹配 + 偏好→检索类别
    geo-cluster.ts      景点距离估算: 两两直线距离 + 全链接聚类分片区 + 相邻片区/远郊概况 (给模型挑候选)
    poi-cache.ts        景点坐标缓存钩子 (PoiCache 接口 + MemoryPoiCache)
    transport-lookup.ts 交通列表: 飞猪/12306 选项解析、合并、时段筛选、任务渲染
    random.ts           可复现随机数 (种子/派生/打乱), 用于景点选取噪声
    sub-agent.ts        子 agent 运行器 + 可覆盖的 submit_result schema/finalize
    trip-state.ts       共享黑板 (增量路线 plan + 分区) + 预算核算 computeBudget
    schemas.ts          各专家 submit_result.data 的严格 TypeBox schema (含各 mode)
    session.ts          会话持久化 (sessions/<id>.json)
    events.ts           事件总线
    tool.ts             defineTool 辅助
  agents/index.ts       专家注册表 (新增专家只需加一项)
  prompts/              所有提示词模板 (Markdown, {{变量}} 占位)
    index.ts            加载器: loadPrompt / renderPrompt / agentPrompt
    orchestrator.md     编排者 system prompt         变量: roster
    sub-agent-system.md 子 agent system prompt 外壳   变量: rolePrompt, agentId
    sub-agent-task.md   子 agent 任务消息             变量: tripState, task
    agents/<id>.md      各专家角色 prompt (transport/destination/itinerary/budget/review)
  integrations/         外部能力接入层
    registry.ts         ToolRegistry: 读 mcp.config.json, 并发连接, 按 glob 给 agent 分配工具
    mcp-provider.ts     通用 MCP 客户端 (stdio / streamable-http) → pi AgentTool
    flyai-provider.ts   飞猪 FlyAI 适配器 (调用官方 @fly-ai/flyai-cli)
    result.ts           结果瘦身/截断, 控制 token
    guard.ts            限流 (并发+间隔) / 限流错误退避重试 / 工具超时
  tools/
    local.ts            本地工具: 当前日期、日期区间、预算计算、实时汇率、导出方案
    weather.ts          get_weather_outlook: 近期预报 / 远期历史同期气候 (Open-Meteo)
    stubs.ts            mock 模式的同名离线桩
  scripts/check-tools.ts  外部服务自检 (npm run tools)
  scripts/e2e.ts        端到端真实测试 + 报告 (npm run e2e)
  scripts/evaluate.ts   行程质量评测 (npm run eval)
  scripts/phase-stats.ts 分环节耗时统计 (npm run stats)
  scripts/tokens.ts     按 agent 统计 token 消耗 (npm run tokens)
  scripts/analyze-session.ts 单会话耗时分析 (npm run analyze)
  web/
    server.ts           Web UI 服务: SSE 事件流 + REST API + 高德安全密钥代理 (仅监听 127.0.0.1)
    itinerary-tracker.ts  行程版本跟踪: 每次行程更新对比每日地点增删
  mock/mock-llm.ts      基于 pi-ai faux provider 的离线模拟
tests/                  单元测试 (npm test)
web/                    前端 (原生 HTML/JS, 无需构建)
  app.js                页面逻辑 (SSE 订阅、规划过程、黑板、路线变化)
  map.js                高德 JS API 2.0 地图: 实时绘制 / 每日路线 / 里程耗时计算
  map-logic.js          工具调用 → 地图动作的映射 (纯函数, 有单元测试)
  markdown.js / style.css / index.html
mcp.config.json         外部服务配置
```

## 外部能力

| Provider | 接入方式 | Key | 工具 (前缀 `<id>__`) | 使用者 |
|---|---|---|---|---|
| `fliggy` 飞猪 FlyAI | 官方 CLI `@fly-ai/flyai-cli` (内部为签名的 streamable-http MCP) | 无需 | search_flight / search_train / search_hotel / search_poi / ai_search | 交通、目的地与住宿 |
| `rail12306` 12306 | stdio MCP, 社区包 `12306-mcp` | 无需 | get-tickets / get-interline-tickets / 站码查询 / 经停站 | 交通 |
| `amap` 高德地图 | 官方托管 streamable-http `mcp.amap.com/mcp` (或 `amap_local` 走本地 stdio) | `AMAP_MAPS_API_KEY` | maps_weather / maps_text_search / maps_geo / maps_direction_* / maps_distance … | 目的地与住宿、行程、评审 |
| 本地 | 进程内 | 无需 | get_current_date / date_range / budget_calculator / convert_currency / export_plan / web_search (Bing) | 编排者、行程、预算、评审 |
| Open-Meteo | HTTP (进程内) | 无需 | get_weather_outlook | 目的地 |

- **景点确认不依赖高德**：batch 模式的候选景点和坐标来自飞猪 `search_poi`（坐标与高德同为 GCJ-02，可混用）；高德只用于飞猪查不到时的地理编码兜底、两点通行和周边餐厅。高德不可用时通行会退回距离估算（按高德实测标定）。
- **大景区多出入口**：西湖、湿地、公园类长时间景点会用高德地理编码的全部结果作为额外出入口（飞猪只给一个点，如西湖在西南角龙井路），排程时从离当前位置最近的入口进、离下一站最近的出口出；跨过整个午饭时段的游览拆成「上半程 → 景区附近午餐 → 继续游览」。
- **酒店按景点分布选址**：酒店分支等共享的飞猪景点检索（约 2.5s）后，以景点价值最高的非远郊片区为锚点调用飞猪 `search_hotel`（带坐标/价格），LLM 只从列表挑；三分支汇合后按「到候选景点的平均通勤」重排，省 5 分钟以上且价格不超过 1.3 倍才换。
- **坐标缓存钩子**（`src/core/poi-cache.ts`）：`PoiCache` 接口（`get / set / listCity?`），默认进程内 `MemoryPoiCache`；可通过 `new TravelOrchestrator(model, specialists, tools, store, { poiCache })` 换成 JSON 文件 / SQLite / Redis / 自建 POI 库。缓存抛错会被吞掉并降级为实时查询。
- **交通列表模式**：代码并行调用飞猪 `search_train` / `search_flight`（去程 6–12 点、返程 15–23 点）和 12306 站码 + 余票，合并去重、丢弃无票/中转，压成按行选项；LLM 只做 1 轮挑选，余票/预订链接由代码补齐。代码选项不足时自动回退到带工具的交通 agent；`TRAVEL_TRANSPORT_LOOKUP=0` 可强制旧模式。
- **交通结果压缩**：飞猪机票/火车票的原始 JSON 字段冗余很多，给 LLM 的文本压成每行一个方案（车次、站点、时刻、时长、价格、预订链接）；12306 余票单次最多 3000 字。transport 的工具结果从约 28k 字符降到约 9k。
- 每个专家在 `src/agents/index.ts` 里用 `toolPatterns` 声明自己需要的工具。
- 某个服务连不上时只会告警并跳过，它对应的工具会自动从 agent 身上去掉。编排者的 prompt 会列出每个专家实际可用的工具。
- 新增一个 MCP 服务的步骤：在 `mcp.config.json` 里加一项，然后把它的工具模式加到相应专家的 `toolPatterns` 里。

## Web UI

页面分三栏：

- **对话**：发送旅行需求；总调度的回复会流式显示。
- **规划过程**：每个 agent 一张卡片，实时显示运行状态、耗时、每次工具调用的参数、成功/失败和用时。
- **地图与结果**：
  - **高德地图**：在页面里直接嵌入高德 JS API 2.0，不会另开窗口。
    - 规划过程中实时同步：子 agent 每调用一次高德路线工具（步行/公交/驾车/骑行），地图上就用相同起终点画出这条路线；关键词或周边搜索会在地图上打点；需求确定后地图定位到目的地。地图忙时只画最新一条，不会积压。
    - 路线变化：行程每更新一次记一个版本。每一天的地点用 `AMap.Driving` 串成一条路线（起点 → 途经点 → 终点），计算里程和耗时，并和上一版本对比：新增地点标绿，删除的地点划线标红，里程和耗时显示增减。点击 Day 标签可以切换到当天的路线。
    - 地图操作日志：每次地图操作的触发来源、内容和结果。
  - **共享状态**：需求、目的地、交通、住宿、行程、预算、评审、步骤各一个标签页，显示摘要和结构化数据。
  - **步骤**标签：逐条列出每次子 agent 运行的任务、摘要、阶段、耗时和完整转录路径，方便回溯「某一步为什么这样安排」。
- 顶栏：会话切换、新建会话、中止当前规划。

**高德 Key 配置**：需要「Web端(JS API)」类型的 key，在 `.env` 中设置 `AMAP_JS_KEY` 和 `AMAP_SECURITY_KEY`。它和 MCP 用的 Web 服务 key 不是同一种。

- 安全密钥按高德推荐的代理方式保存在服务端：前端的 `serviceHost` 指向 `/_AMapService`，服务端转发请求时附加 `jscode`，浏览器拿不到安全密钥。
- 没有配置 key 时，地图区域显示提示信息，其他功能照常使用。

## 模型思考（推理）

部分模型（例如小米 MiMo）在服务端默认开启深度思考。实测每轮会先输出 1–2.7 万字的推理内容，单轮耗时 2–3 分钟，导致子 agent 反复超时。

- 本项目默认**关闭**思考：`thinkingFormat` 会按 `LLM_BASE_URL` 自动识别（MiMo、DeepSeek 用 `thinking.type`，千问、智谱用 `enable_thinking`）。关闭后实测思考内容为 0 字，子 agent 从超时变为几十秒完成。
- 如需开启：设置 `LLM_THINKING`（总调度）或 `SUBAGENT_THINKING`（专家），可选值为 `off|minimal|low|medium|high`。按角色覆盖用 `SUBAGENT_THINKING_DESTINATION`、`_TRANSPORT`、`_ITINERARY`、`_REVIEW`、`_BUDGET`，未设置时继承 `SUBAGENT_THINKING`。参数格式识别不对时，可以用 `LLM_THINKING_FORMAT` 手动指定。
- MiMo/DeepSeek 只接受 `none|low|medium|high`；代码把 `minimal` 映射为 `low`、`xhigh` 映射为 `high`，避免请求返回 400。
- 2026-11-29 逐角色 A/B（同一 3 天查询，思考档位 low）：开启思考没有提升行程评分，端到端延迟变为 1.0~2.3 倍，因此默认保持全部关闭。详见 [optimization-log.md](optimization-log.md) Round 9。

## 运行时限制

| 层级 | 限制 | 配置 |
|---|---|---|
| 单次工具调用 | 超时就中止底层请求，把错误返回给模型（排队和重试的时间都算在内） | `mcp.config.json` 的 `toolTimeoutMs`（全局默认 60s，可以按 provider 覆盖） |
| 外部服务频率 | 每个 provider 的工具共享并发数和最小调用间隔；遇到 429 或 QPS 超限时指数退避重试 | 按 provider 配置 `rateLimit: { maxConcurrency, minIntervalMs, maxRetries }` |
| 总调度 | 单轮最多 60 次工具调用；`web_search` 最多 4 次、同一查询最多 2 次、同参数工具最多 3 次；40 轮时 steer 要求收尾，50 轮强制中止；`plan_step` 连续失败 3 次后禁止继续重试 | `src/core/orchestrator.ts` 顶部常量 |
| 子 agent | 每个角色有独立软/硬轮数上限，超过软上限要求立即提交，超过硬上限中止；总时长超过上限也中止 | 默认 12/16；目的地 6/10、行程 5/8、交通 8/12、评审 3/5、预算 3/5；`SUBAGENT_TIMEOUT_MS`（默认 5 分钟），行程规划师 `ITINERARY_TIMEOUT_MS`（默认 8 分钟） |
| 逐步路线 | 每个 `plan_step` 只推进一步；同一步未完成时重复调用会被拒绝；每天最多 5 个景点/餐食站点；最后一天在返程发车前 120 分钟结束 | `src/core/route-planner.ts` 顶部常量 |
| 评审 | 每段异步串行评审，最多 1 个并发；只读黑板，不调用外部工具；失败只记 info 告警，不阻塞主流程；最终 `finalize` 等待队列清空 | 同 `SUBAGENT_TIMEOUT_MS` |
| 端到端测试 | 总时长超过上限就中止，并照常生成报告 | `npm run e2e -- --timeout 1800` |

各 provider 的默认配置：高德（免费 key 的 QPS 很低）最多 1 个并发、调用间隔 400ms、超时 30s，单条结果最多 3000 字（公交路线原始结果约 8000 字）；飞猪最多 2 个并发、间隔 300ms；12306 最多 2 个并发、超时 45s。

## 需求确认（防止擅自假设）

LLM 容易用「合理默认值」补全缺失的信息，然后直接开始规划。例如用户只说「去杭州玩一趟」，它就自己假设从上海出发、1 个人、预算 3000、偏好西湖。为此在代码层面加了约束：

- **想去景点（可选）**：用户明确提到的景点写入 `customAttractions`；没说就留空，不阻塞规划。模型自行补的名称会被标记为推测，须经用户确认。
- **标记推测值**：每次记录需求时，下面两种情况会把字段标为推测，两者取并集：
  - 总调度自己声明的推测字段（`assumed`）；
  - `src/core/requirements.ts` 拿值和用户原话对比后发现的：出发地或目的地没在原话里出现过、原话里没有任何日期、人数或预算的说法、偏好都不是用户提到的。
- **派任务前检查**：`plan_step` / `delegate` 都会先检查需求。缺目的地或日期时拒绝开始（交通专家还需要出发地）；有推测值还没经用户确认时也拒绝。
- **确认必须在用户回复之后**：只有在推测值产生之后的轮次，才能用 `confirmed: true` 确认，模型不能在同一轮里自己确认自己的推测。
- **日期由代码换算**：`resolve_date` 负责把「后天/下周五/本周末/12月5号/3天后/国庆」换算成具体日期。解析不了的说法（例如笔误「后台」）会要求向用户确认，不会去猜。
- **过去日期拒绝**：`update_trip_request` 会拒绝早于今天的日期，避免模型把「12月5日」写成已经过去的年份；交通提交时还会校验去程/返程发车日期分别等于行程开始/结束日期。
- Web UI 的「需求」标签会把推测值标成「待确认」。

## 活动日期（漫展/演唱会）

当出行日期取决于某个活动时，编排者会：

1. 用 `get_current_date` + `resolve_date` 确定「下周」范围；
2. 用 `web_search`（Bing，无 Key）查活动日期和场馆，查询用核心词加引号（如 `"杭州漫展"`），避免长查询被 Bing 泛化；
3. 找到日期后按「提前一天出发/玩 3 天」推算起止日期，并把活动写入 `update_trip_request` 的 `events`（名称/日期/场馆/时间/票价），先向用户确认；
4. 用户确认后，RoutePlanner 会在活动当天自动插入一个固定活动站点（先算到场通行，提前到则显示等待；活动票计入预算）；
5. 搜索不到可靠日期时，直接请用户提供活动名称/日期/场馆，不会反复说「我先去查」。

## 结构化结果

每个专家通过 `submit_result` 提交结果，其中 `data` 必须符合 `src/core/schemas.ts` 里定义的 schema。pi 会在执行工具前校验参数，不合法时把错误回传给模型，模型修正后重试。模型如果只用文本作答、没有提交，系统最多提醒 2 次。

- 下游专家拿到的是共享状态里的摘要加结构化 JSON；`render()` 会对 review/budget 做压缩，避免 prompt 膨胀。
- 每笔消费由代码立即记账：车票按人数，住宿按房间×晚数，行程中实际发生的门票/餐费/市内交通按人数逐笔计入；不再用目的地候选景点兜底，避免重复。预算合计、人均和剩余预算都由 `computeBudget` 用代码计算。
- 最终预算审计只给 2~3 条建议；费用明细和合计始终由代码生成。

## 天气

`get_weather_outlook` 对任何出行日期都能用：

- 16 天以内：先尝试 Open-Meteo 的预报接口，失败时自动改用气候统计。
- 更远的日期：用过去 5 年同期的逐日历史数据，计算平均最高/最低气温、极值、降雨天数比例，并给出穿衣建议。

## 会话

每轮对话结束后自动保存到 `sessions/<id>.json`，出错或中断时也会保存。保存的内容是编排 agent 的消息记录和共享状态。

- 恢复时，如果末尾有工具调用没有对应的结果（例如中途崩溃），会自动截掉这一段。
- 启动参数：`npm start -- --resume` 恢复最近一次会话，`npm start -- --session <id>` 恢复指定会话。
- 命令：`/sessions` 列出会话，`/load <序号|id>` 切换会话，`/new` 新建会话。

## 步骤日志与转录

每个子 agent 的每次运行都会保留，便于后续修改/开发：

- **会话里的 `steps`**：`TripState.steps` 记录每次运行的时间、阶段、天、动作、agent、任务文本、摘要、错误和转录路径；`reset_plan` 不会清掉历史步骤。Web UI 的「步骤」标签直接展示。
- **完整转录**：写入 `output/steps/<会话id>/<序号>-<agent>-<时间>.json`，包含 system prompt、完整消息（其中有渲染后的黑板上下文）、任务、提交摘要或错误；失败时也会写。
- **行程时间线**：`plan_step` 完成后的 `summary` 里带一份系统生成的「逐日时间线」表格，每段通行单独一行（含耗时/方式），游览/用餐/住宿单独一行，没有安排的时间单列为「自由活动」；总调度被要求直接采用这个表格，避免把通行时间误写成游览时间。
- `itinerary` 数据同样把每段通行拆成独立的 `transit` item；行程规划师的 leg 用 `transitMinutes`（纯通行）和 `minutes`（含用餐）区分，跨餐点时的空档不会被算进通行时间。
- 每一步记录 `durationMs`（总耗时）、`llmTurns`（LLM 轮数）、`toolCalls` / `toolMs`（外部工具次数和耗时）；Web UI 的「步骤」标签直接显示，例如 `12.3s / 3轮 · 5工具 2.1s`，可以快速判断时间花在模型推理还是工具调用。
- `output/` 和 `sessions/` 已在 `.gitignore` 中；需要长期归档时请自行备份。

## 性能与延迟

排查真实会话时发现，单步耗时主要不是工具慢，而是：

1. **总调度搜索死循环**：模型反复用相同查询调用 `web_search`（一次会话出现 300+ 条消息、每次搜索 3~6 秒），没有产出最终回复。
   现在在代码层加了单轮预算：`web_search` 最多 4 次、同一查询最多 2 次、同参数工具最多 3 次、总工具调用 60 次；40 轮时 steer 要求收尾，50 轮强制中止。
2. **子 agent prompt 过大**：以前每个子 agent 都拿到完整黑板（完整逐日行程、全部目的地景点、预算明细表、评审），即使只是算一段 20 分钟的通行。模型推理时间随 prompt 线性增长，工具耗时反而很小。
   现在用 `TripState.renderContextFor(agentId)` 按角色裁剪：目的地只看需求/当前点/已选景点/交通锚点/酒店/预算；行程只看当前段需要的坐标和交通；评审只看时间线+预算+已有告警；预算只看请求和报告。
3. **评审师调用外部工具**：以前评审可以调 `amap__maps_distance`，会和主循环抢高德 1 并发/400ms 的限流，且评审是串行队列，拖慢最终收尾。现在评审只读黑板里已经算好的时间线，不调用任何外部工具。
4. **不必要的工具定义/查询**：预算/行程/评审移除了 `date_range`、汇率、距离等用不到的工具；各角色有更紧的轮数上限（目的地 6/10、行程 5/8、评审 3/5、预算 3/5、交通 8/12），避免小模型反复查。
5. **最终方案不再让模型重写**：`plan_step` 在 `done` 时直接结束本轮，由 `TripState.renderFinalPlan()` 生成交通/住宿/逐日时间线/预算/评审告警；真实会话里这次最终 LLM 生成约 177s。日终的「回已有酒店/去返程车站」也走代码快速路径，不再多调一次目的地研究员。
6. **外部查询预算/上下文继续裁剪**：基线里 destination 单次可达 7 次工具、transport 14 次，工具本身很快但会把上下文撑大、增加 LLM 轮次；现在各角色有 `maxToolCalls`（目的地 7、交通 8、行程 4、评审 0、预算 1），目的地/行程只看当前天，评审不再重复塞完整时间线。leg 的小时间错误（到达早于用餐结束等）由 `normalizeLegData` 直接修正，不再让模型反复重试。
7. **实测效果（step 模式）**：同一 3 天查询从基线 **1152.3s** 降到 Round 2 的 **396.0s（−65.6%）**，但景点从 12 个降到 4 个；放宽目的地预算并加入密度 prompt 后，Round 3 为 **510.5s（−55.7%）、9 个景点**，是 step 模式的默认平衡档。三轮都使用同一模型、同一查询；详细对比和评审质量项见 [optimization-log.md](optimization-log.md)。
8. **batch 流水线（当前默认）**：参考同类项目（FloatTrip、RAG+GA 行程平台、TripPlannerAI 等）把「每个景点两次 LLM」改为「候选池一次检索 + 代码排程 + 代码直连高德」，研究阶段三路并行，预算明细直接写进审计任务（1 轮 LLM）。同一 3 天查询 4 次真实运行 **86.8s / 92.4s / 98.3s / 112.2s（均值 97.4s）**，比 Round 3 的 510.5s **快约 81%**，景点 8~11 个。之后候选池改用飞猪景点（LLM 1 轮、不调用工具），并改为基于真实通行逐个选点，最近两次真实运行 **67.9s / 76.0s**、各 9 个景点。详见 [optimization-log.md](optimization-log.md) Round 5、6。

工具耗时差异本身来自外部服务：高德单并发+400ms 间隔、飞猪/12306 网络和余票查询、以及工具超时/重试；这些在「步骤」指标里单独显示 `toolMs`，不会再和 LLM 推理时间混在一起。

### Token 消耗（Round 9 + Round 10, 2026-11-29）

`npm run tokens` 从会话消息和 `output/steps/*` 转录中按 agent 汇总 input / cacheRead / output / total。

同一 3 天查询（上海→杭州，MiMo v2.6 flash）的两次优化前后：

| 指标 | 初版 run19 | Round 9 均值 (24/25/27) | Round 10 均值 (33/34/35) |
|---|---:|---:|---:|
| 总 token | 110.0k | 88.9k | **56.8k** |
| transport | 49.7k | 33.5k | **5.3k** |
| orchestrator | 36.4k | 31.3k | 27.4k |
| destination | 14.2k | 13.5k | 14.8k |
| review | 8.0k | 8.9k | 7.5k |
| budget | 1.8k | 1.7k | 1.7k |
| 端到端 | 64.5s | 77.0s | 64.4s |
| 质量评分 | 99 (A) | 98.7 (A) | 98.0 (A) |

Round 10 把 transport 从 3~5 轮工具调用改为「代码检索 + 1 轮挑选」，transport 的 token 从 33.5k 降到 5.3k（−84%），总 token 再降 36%，端到端快约 12.6s。研究阶段墙钟仍约 32s，瓶颈已从交通转为候选池 LLM（约 28.5s）和酒店 LLM（约 20s）。

单次运行的 token 波动主要来自 LLM 轮次：Round 10 总量 50.3~63.4k，transport 固定 1 轮约 4.8~6.5k，orchestrator 7~10 轮约 23~32k。

提示词精简：orchestrator 6.2k→4.0k 字符、destination 4.9k→3.1k、itinerary 2.2k→1.7k、review 1.5k→1.4k、budget 0.9k→0.7k，合计 18.3k→14.0k（−23%）。transport 的 prompt 增加 15%，因为新增了并行查询流程和返程时刻约束，换来了更少的 LLM 轮次和更稳定的质量。

逐角色开启思考的对照（同一查询、low 档）：

| 开启思考的角色 | 总 token | 端到端 | 评分 / 景点 |
|---|---:|---:|---|
| 全关（run24 基线） | 87.8k | 74.1s | 99 / 7 |
| transport | 84.9k | 143.5s | 96 / 9 |
| destination | 103.8k | 155.5s | 99 / 9 |
| orchestrator | 94.4k | 75.3s | 99 / 8 |
| review + budget | 92.1k | 173.2s | 99 / 9 |

结论：没有任何角色因开启思考而提升评分；review/budget 的思考输出最多、延迟惩罚最大，transport 和 destination 约 2 倍延迟，orchestrator 延迟不变但多 7% token。因此默认全部关闭；确需开启时优先只开 orchestrator。以上为单次运行、景点噪声 0.3，结论是方向性的。

另一次基线运行（run26）因 transport 选到 07:01 的返程、最后一天无法安排，评分只有 83 (B)；在 transport prompt 中加入「返程优先 14:00 之后」后，run27 恢复到 99 (A)。返程时刻对质量影响很大，已作为固定约束保留。

```bash
npm run analyze -- <会话id>                     # 不传 id 时分析最近一次非 mock 会话
npm run stats -- output/e2e-batch-run*.log      # 分环节耗时 (研究分支/逐天/收尾/编排者), 多次运行汇总
npm run eval -- output/e2e-batch-run*.log       # 行程质量评测打分, 见 docs/evaluation.md
npm run tokens -- sessions/<id>.json            # 按 agent 统计 token 消耗
```

## 速度/质量档位

**景点噪声**：`TRAVEL_PLAN_NOISE=0~1`（默认 0.3，0 为完全确定）。噪声会打乱飞猪检索类别并以一定概率加入一个「探索类别」（古镇/园林/纪念馆等）、打乱给 LLM 的候选顺序并要求混入 2~3 个小众景点、在代码排程打分上加抖动（用户自定义景点有 45 分钟软优先级，默认噪声约 ±9 分钟，不会挤掉自定义景点）。每次规划的种子记录在会话 `plan.seed`，用 `TRAVEL_PLAN_SEED=<seed>` 可复现。

`TRAVEL_PLAN_MODE=batch|step`（默认 `batch`）选择流水线；`batch` 下档位的「每天站点上限」决定代码排程每天最多的景点数（上限 − 1），查询预算只影响研究阶段的子 agent。下表数据是 step 模式下测的：

`TRAVEL_PLAN_PROFILE=fast|balanced|quality`（默认 `balanced`，也可写在 `.env`）：

| 档位 | destination 查询预算 | 每天站点上限 | 评审车道 | 同一 3 天查询实测 |
|---|---:|---:|---:|---|
| `fast` | 5 | 4 | 2 | 约 396s / 4 景点 |
| `balanced` | 7 | 5 | 2 | 约 510s / 9 景点 |
| `quality` | 9 | 6 | 2 | 更慢，未完整基准 |

档位只调整查询预算/站点密度/评审车道；`plan_step` 的顺序、步骤日志、转录和确定性校验不变。同类项目的优化方式与我们的差异见 [competitive-analysis.md](competitive-analysis.md)。

## 部署（Docker）

- `Dockerfile` 基于 `node:22-bookworm-slim`，直接以 tsx 运行 TypeScript（与本地一致，无构建步骤）；以 `node` 非 root 用户启动，ENTRYPOINT 为 `node node_modules/tsx/dist/cli.mjs`，SIGTERM 直达应用进程，触发会话落盘。
- `docker-compose.yml` 把 `sessions/`、`output/` 挂载到宿主机；容器内 `WEB_HOST=0.0.0.0`，宿主机端口只映射到 `127.0.0.1`；`TZ` 默认 `Asia/Shanghai`（相对日期依赖本地时区）。
- 健康检查为 `GET /api/health`（轻量，不含行程快照）；镜像 `HEALTHCHECK` 的 `start-period` 为 60s，覆盖启动时连接飞猪 / 12306 / 高德 MCP 的耗时。
- `/api/config` 里的高德安全密钥代理地址由请求的 `Host` / `X-Forwarded-Proto` 推导，容器、自定义端口和反向代理下都能正确指向 `/_AMapService`。
- `--profile mock` 提供无需 Key 的离线演示服务（宿主机 5181）。

## 相关文档

- [README](../README.md) — 项目介绍与快速开始
- [optimization-log.md](optimization-log.md) — 性能优化记录
- [evaluation.md](evaluation.md) — 行程质量评测方法
- [competitive-analysis.md](competitive-analysis.md) — 同类项目对比
- [CHANGELOG.md](../CHANGELOG.md) — 变更记录
