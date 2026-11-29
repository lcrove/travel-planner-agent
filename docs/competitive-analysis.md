# 同类项目的优化方式与我们的差异

> 调研时间：2026-11-29。范围：多 agent 旅行规划、通用 agent 编排/推理延迟优化。
> 结论：同类的“快”主要靠并行化、缓存/压缩、模型路由和验证-修复循环；我们的差异不应该是再做一个并行 DAG，而是把“确定性、可审计、可按速度/质量调节”做成产品能力。

## 1. 同类项目怎么做

### 1.1 旅行规划多 agent

| 项目 | 核心优化 | 结果/特点 |
|---|---|---|
| **HiMAP-Travel** (ICML 2026) | 分层 Coordinator + **按天并行的 Day Executors**；事务 monitor 保证预算/唯一性；bargaining 协议；GRPO 训练的角色策略 | 并行带来 **2.5× 延迟下降**；TravelPlanner 52.65% Final Pass |
| **TriFlow** (arXiv 2512.11271) | 三阶段渐进流水线：retrieval → planning → governance；把检索、规划、约束治理拆开 | **22.6s/task**，比 FormalVerify 快 **10.9×**；TravelPlanner 91.1%、TripTailor 97.7% |
| **Protocol-Aware DAG** (IEEE 2026) | 把请求建模成依赖 DAG，**有界并行**；MCP/A2A 协议级路由 | 关注 p95 尾延迟（MCP 11.3s vs A2A 18.7s） |
| **LangGraph 多模态/RAG** (2026) | LangGraph DAG；persona-aware RAG；任务专用 agent | 平均 1.12s、94.7% factual accuracy |
| **ITINERA** (EMNLP 2024) | 不是多 agent：用户 POI 库 + 请求分解 + 偏好检索 + **空间聚类优化** + 行程生成 | 空间连贯性；真实“途途”服务落地 |
| **TravelAgent** (Fudan) | Tool-usage + Recommendation + Planning + **Memory**；硬/软/常识约束 | 强调个性化与长期记忆 |
| **TripTailor / ChinaTravel** | 真实中国 POI/交通/酒店 benchmark（TripTailor 50 万+ POI、40 城市） | 揭示 SOTA LLM 真实行程质量 <10% 人类水平；路线距离是重要指标 |
| **DeepTravel** | SFT + agentic RL + turn/trajectory verifier + experience replay | 8B/32B 在 TravelPlanner/TripTailor 超过部分前沿模型 |

### 1.1b 补充调研 (2026-11-29, 针对单次任务总时长)

| 项目 | 做法 | 对我们的启发 |
|---|---|---|
| **FloatTrip** (LangGraph + 高德 POI + OR-Tools CP-SAT) | 高德 POI/天气 → LLM 只给候选补语义 → **确定性优化器选择、排序、排时间** → 质量检查, 失败时有限次修复候选 | 每个景点不再需要 "LLM 选站 + LLM 算通行" 两次调用; 选点排序交给代码 |
| **AI-Powered Multi-Agent Trip Planning** (RAG + 遗传算法 CSP) | 候选检索后用 GA 排日程, **<30s** 出完整行程; 数据拉取并行化把 12s 降到 2.8s (−77%); 瓶颈是 LLM 推理 (~8.2s/次) | 外部查询并行 + 减少 LLM 次数, 比优化单次 LLM 更有效 |
| **ROAM** (arXiv 2611.09407) | Retrieval-Augmented Optimization: 检索候选 + OSRM 路网 + 模拟退火排多日行程 | 多日可行性靠优化器保证, 而不是 LLM 逐步推理 |
| **TripPlannerAI / lm041520 LangGraph-trip-planner** | 天气、景点、交通、酒店研究任务 **DAG 并行** (后者同样接高德 MCP) | 交通/候选景点/酒店互不依赖, 可以并行 |
| **TravelAI-Agent-v2** | 只对同一天相邻、已解析坐标的活动成对查路线 | 通行只查真正相邻的两点, 由代码发起 |
| **HiMAP-Travel** | 指出 verify-and-refine 循环会带来超线性延迟 | 评审保持异步, 不进关键路径 |

**我们的 batch 流水线 (TRAVEL_PLAN_MODE=batch, 默认)** 就是把上面几条组合起来:
研究阶段 LangGraph 并行扇出 (交通 ∥ 候选景点池 ∥ 酒店) → 候选坐标由代码批量地理编码 → 每天一次代码排程 (最近邻 + 优先级 + 闭馆/开放时间 + 餐点窗口) → 代码直接调用高德查各段通行/就近餐厅 → 每天一次异步评审 → 预算审计与评审清空并行。
LLM 调用从 "每个景点 2 次" 变为 "整个行程 3 次 (+ 预算 1 次 + 每天 1 次异步评审)"。

### 1.2 通用 agent 编排/延迟

- **代码编排 vs LLM 编排**：InfoQ 的生产案例把“上帝 Prompt + ReAct”换成**确定性代码 Orchestrator + 异步多 agent**，把串行 API 调用的 O(N) 延迟变成 O(max(T))。
- **并行 fan-out**：Cole Medin 的 LangGraph 旅行助手用信息收集 gatekeeper + 并行 flight/hotel/activity 专家 + 无工具 synthesizer；Anthropic 的 orchestrator-workers 模式。
- **In-Context Prompting vs Orchestration** (arXiv 2604.27891)：把完整流程塞进 system prompt 在旅行场景质量更高；但**外部状态、工具、多模型、小模型**仍需要编排——这给“确定性状态机 + 小模型”留了空间。
- **扁平化子 agent**：Egnyte 的实践把子 agent 架构压回扁平 ReAct，认为每次委派都是 dispatch + 状态往返 + 不可见层；并行工具调用不额外增加延迟。
- **缓存/压缩/路由**：动态 tool schema、LLMLingua-2 上下文压缩、prefix caching、模型路由（fast/balanced/deep）、语义缓存；NeurIPS 实践研究提醒这些优化**不是线性叠加**，组合会产生缓存不一致/路由退化。
- **推理侧**：stateful inference/radix prefix caching、tool-aware prompt splitting、streaming tool execution；Sutradhara 指出工具调用可占首 token 延迟的 30–85%。
- **编译进模型**：把 agent workflow 蒸馏进 8B 模型，成本降 128–462×、质量保留 87–98%，但失去可修改性和跨模型能力。

### 1.3 开源旅行 agent 的工程手段

- **VoyageAI**：LangGraph Planner + Verifier **重试循环**、LangSmith tracing、Postgres 持久记忆、place-ID whitelist、Python 计算预算、营业时间检查、12 条真实行程的 eval。
- **TripStar**：异步任务（POST → task_id → WebSocket/轮询）绕过网关超时；supervisor fan-out 小红书/天气/酒店 agent；5 步 JSON repair；双地图 fallback；偏好记忆衰减。
- **HuangLianjin/ai-travel-agent**：LangGraph 主 agent + 5 个子 agent、7 家搜索 provider fallback + 24h 缓存、trace metrics、40 城市离线 eval（平均 39.6s、P95 47.2s）。
- **CrewAI trip planner**：5 层混合 LLM fallback（Groq/Gemini/Ollama）。
- **A2A travel planner**：每个 agent 暴露 A2A 兼容 HTTP endpoint。

## 2. 共同模式与我们的位置

| 优化手段 | 同类代表 | 我们目前 |
|---|---|---|
| 并行/ DAG 调度 | HiMAP、TripStar、Cole Medin、Protocol-DAG | **顺序状态机**（刻意保留同日动线连贯） |
| 确定性代码编排 | InfoQ、部分 VoyageAI | ✅ `plan_step` 状态机 |
| 上下文压缩/按角色裁剪 | 动态 tool schema、LLMLingua、Role-Scoped | ✅ `renderContextFor` + 当前天裁剪 |
| 工具预算/缓存 | 24h 搜索缓存、provider fallback、stateful cache | ✅ per-agent `maxToolCalls`（无缓存） |
| 结构化输出/验证 | VoyageAI verifier、TripTailor 三维评估 | ✅ schema + 日期/交通/餐食/预算确定性校验 |
| 验证-修复循环 | VoyageAI Planner+Verifier、HiMAP monitor | ❌ 改为**异步评审只告警**，不阻塞 |
| 模型路由/小模型 | 5-tier fallback、fast/balanced/deep、DeepTravel RL | ❌ 单一模型（可后续加） |
| 长期用户记忆 | TravelAgent、TripStar、VoyageAI Postgres | ❌ 目前只有会话状态 |
| 评测 | TravelPlanner/TripTailor、LangSmith eval | ⚠️ e2e + `npm run analyze`，还没有多城市质量集 |
| 最终产物生成 | 多数用 synthesizer/LLM 汇总 | ✅ **代码生成最终方案**，最终 LLM=0 |

## 3. 我们的差异化（不重复造轮子）

### 3.1 确定性 + 可审计，而不是自由 agent 社会

- `plan_step` 固定顺序：交通锚点 → 从到达站选首站 → 两点交通 → 下一天 → 日终 → 预算；每个子 agent 都有 `steps` 记录（任务/摘要/完整转录/LLM 轮/工具耗时）。
- 同类多数是 LangGraph/CrewAI 的自由编排或并行 DAG；出问题时只能翻外部 tracing。我们把“步骤级 provenance”做进产品，适合需要复核、改一步重跑、或给团队看的场景。
- 这也是与 **In-Context Prompting** 论文的差异：我们不赌单一 prompt，而是用确定性状态机承载外部状态和校验；同时 avoid 自由编排的 24% 旅行对话失败率。

### 3.2 实测的“速度/质量档位”是产品能力

新增 `TRAVEL_PLAN_PROFILE=fast|balanced|quality`（默认 balanced）：

| 档位 | destination 查询预算 | 每天站点上限 | 评审车道 | 同一 3 天查询实测 |
|---|---:|---:|---:|---|
| `fast` | 5 | 4 | 1 | **396s / 4 景点** |
| `balanced` | 7 | 5 | 2 | **510s / 9 景点** |
| `quality` | 9 | 6 | 2 | 更慢，未完整基准 |

- 同类项目通常只给一个固定架构或一个 benchmark 点；我们把**速度/质量权衡**做成可切换档位，并附真实模型、真实服务上的测量。
- 档位只动预算/密度/评审车道，**不动状态机顺序和审计**；不会因为换档位丢步骤留痕。

### 3.3 旅行正确的“构造时保证”，而不是 LLM verifier 重试

- 代码校验：过去日期、去程/返程发车日、`meal.end > arriveAt`、`transitMinutes > minutes`、闭馆日、预算逐笔台账。
- 同类常用 LLM verifier/repair（VoyageAI）或 benchmark 沙盒；我们尽量在进入下一步前直接修正/拒绝，减少重试长尾（基线里 itinerary 3 次重试验证耗时 44.9s，修正后消失）。

### 3.4 非阻塞评审 sidecar，而不是 critic 阻塞循环

- 评审跑 2 条异步车道，只写 `review` 告警，不自动重排；主流程继续。
- 同类的 verifier/monitor 往往在关键路径上等待；我们的设计把“质量检查”从 wall-clock 关键路径挪到旁边，代价是最终方案带告警而不是自动修复。

### 3.5 本地优先 + 中国真实旅行栈

- 12306/飞猪/高德真实接口，而 TravelPlanner/TripTailor 是沙盒；ITINERA/TravelAgent 是研究/服务。
- 本地 CLI/Web、会话和转录都在本机；对隐私和自部署友好。

### 3.6 观测性是内建能力

- `steps` 的 `durationMs / llmTurns / toolCalls / toolMs` + `npm run analyze` + e2e 报告；直接回答“是模型慢还是工具慢”，而不是只给一个总耗时。
- 同类多数用 LangSmith/Langfuse 外部 tracing；我们把 LLM/工具拆分和每步 prompt 大小做进项目本身。

## 4. 哪些不做/不照搬

- **不做按天全并行**：HiMAP 的 2.5× 很诱人，但会牺牲同日动线连贯和逐步审计；我们保留顺序，最多做“候选预取”而不是“整天并行”。
- **不做 RL/蒸馏进模型**：DeepTravel/编译进权重质量高，但绑定模型、失去可修改性；我们保持模型无关。
- **不做自由 verifier-repair 循环**：会引入不可控长尾；我们用确定性校验 + 异步告警。
- **不做单一大 prompt**：对外部状态/工具/小模型不稳；状态机更可控。

## 5. 下一步可做的差异化（按优先级）

1. **auto 档位**：用 `steps` 的 LLM/tool 拆分在第一段后自动选择 fast/balanced；这是同类没有的“按实测自己调速”。
2. **步骤级 replay/反事实**：从 `sessions + output/steps` 只重跑某一步（换酒店/换景点），保留其余步骤；比 LangSmith trace 更接近“改一步开发”。
3. **候选预取缓存**：在 LLM 生成时后台预取下一站的 POI/路线（不是整天并行），把外部 1–5s 藏到推理后面。
4. **真实中国行程质量集**：类似 TripTailor 的三维评估（可行/合理/个性化），加上我们的步骤成本；避免只看 TravelPlanner 沙盒。
5. **eval-gated 模型路由**：review/destination 用快模型、编排/行程用强模型；带质量回归门槛，避免 NeurIPS 指出的“路由退化”。

## 6. 来源

- FloatTrip: https://github.com/shouzhuoshouzhuo/FloatTrip
- ROAM: https://arxiv.org/pdf/2611.09407
- AI-Powered Multi-Agent Personalized Trip Planning Platform: https://www.researchgate.net/publication/410853037_AI-Powered_Multi-Agent_Personalized_Trip_Planning_Platform_Using_LLMs_RAG_and_Cloud_Services
- TripPlannerAI: https://github.com/nalledareddy/TripPlannerAI
- lm041520/LangGraph-trip-planner: https://deepwiki.com/lm041520/LangGraph-trip-planner
- TravelAI-Agent-v2-LangGraph: https://github.com/NaimurRahmannn/TravelAI-Agent-v2-LangGraph
- Agentic AI for Trip Planning Optimization (TOP benchmark): https://arxiv.org/pdf/2605.00276

- HiMAP-Travel: https://ar5iv.labs.arxiv.org/html/2603.04750
- TriFlow: https://ar5iv.labs.arxiv.org/html/2512.11271
- Protocol-Aware DAG: https://ieeexplore.ieee.org/document/11613632
- LangGraph multimodal/RAG: https://zenodo.org/records/19819490
- InfoQ 生产案例: https://www.infoq.cn/article/w6m9EaDRFLWd4YdCmIM4
- In-Context Prompting Obsoletes Agent Orchestration: https://arxiv.org/html/2604.27891v1
- Compiling Agentic Workflows into LLM Weights: https://ar5iv.labs.arxiv.org/html/2605.22502
- Cole Medin LangGraph travel planner: https://github.com/coleam00/cole-medin-knowledge-base/blob/main/sources/10x-your-ai-agents-with-this-one-agent-architecture.md
- Architecting for Efficiency: https://blog.devops.dev/architecting-for-efficiency-a-deep-dive-framework-for-minimizing-llm-token-overhead-in-production-dda52afcfc4e
- Egnyte latency lessons: https://www.egnyte.com/blog/post/latency-lessons-from-building-a-react-ai-agent-for-agentic-search
- Stateful inference: https://ar5iv.labs.arxiv.org/html/2605.26289
- Sutradhara: https://sinoxiv.napstic.cn/article/25508345
- TravelPlanner: https://arxiv.org/abs/2402.01622
- TripTailor: https://arxiv.org/abs/2508.01432
- DeepTravel: https://arxiv.org/html/2509.21842v2
- TravelAgent: https://ar5iv.labs.arxiv.org/html/2409.08069
- ITINERA: https://arxiv.org/abs/2402.07204
- VoyageAI: https://github.com/shk0224/VoyageAI-MultiAgent-Travel-Planner
- TripStar: https://github.com/1sdv/TripStar
- HuangLianjin ai-travel-agent: https://github.com/HuangLianjin/ai-travel-agent
- CrewAI trip planner: https://github.com/Ratnesh-181998/Agentic-AI-Trip-Planner-CrewAI
- A2A travel planner: https://github.com/codemaker2015/travel-planner
