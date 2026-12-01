import { Agent, type AgentMessage, type AgentTool } from "@mariozechner/pi-agent-core";
import { Type, type Model } from "@mariozechner/pi-ai";
import { getApiKey, thinking } from "../config.js";
import { renderPrompt } from "../prompts/index.js";
import { bus as globalBus, TravelEventBus } from "./events.js";
import { MemoryPoiCache, type PoiCache } from "./poi-cache.js";
import { checkReadiness, detectUnstated, dropStatedDateAssumptions, extractOrigin, FIELD_LABELS, type RequestField } from "./requirements.js";
import { RoutePlanner, type PlanStepResult } from "./route-planner.js";
import { newSessionId, SESSION_VERSION, type RunState, type SessionSnapshot, type SessionStoreLike } from "./session.js";
import { runSubAgent, type SubAgentSpec } from "./sub-agent.js";
import { defineTool } from "./tool.js";
import { TripState, type SectionKey } from "./trip-state.js";
import { addUsage, emptyUsage, sumMessageUsage, usageDelta, type UsageTotals } from "./usage.js";

/** 单轮对话的硬预算: 防止模型在搜索/确认/重复工具调用里无限循环 */
const MAX_ORCHESTRATOR_TOOL_CALLS = 60;
const MAX_WEB_SEARCHES = 4;
const MAX_SAME_WEB_QUERY = 2;
const MAX_SAME_TOOL_SIGNATURE = 3;
const SOFT_ORCHESTRATOR_TURNS = 40;
const HARD_ORCHESTRATOR_TURNS = 50;

/**
 * 编排者 (Orchestrator / Supervisor):
 *  - 与用户多轮对话, 维护 TripState.request
 *  - 需求确认后反复调用 plan_step, 由 RoutePlanner 按固定顺序逐步派发子 agent
 *  - delegate 仅用于单点委派/用户指定修改, 不能绕过逐步规划
 *  - 汇总黑板结果, 输出最终旅行方案
 */
export class TravelOrchestrator {
	state: TripState;
	sessionId = newSessionId();
	private createdAt = Date.now();
	/** 每个 Web 访客独立的事件总线; CLI 使用进程级默认总线 */
	private readonly eventBus: TravelEventBus;
	/** 会话归属 (Web 访客 id); CLI 不设置 */
	private readonly ownerId?: string;
	readonly agent: Agent;
	private readonly routePlanner: RoutePlanner;
	/** 单轮对话的工具/搜索/turn 预算; 防止模型在搜索或确认环节无限循环 */
	private toolCalls = 0;
	private webSearches = 0;
	private readonly toolSignatures = new Map<string, number>();
	private turns = 0;
	/** 连续失败的 plan_step 次数; 防止子 agent 配置错误时无限重试烧 token */
	private planStepFailures = 0;
	/** 本轮最后一个 plan_step 结果; done 时直接输出它生成的最终方案 */
	private lastPlanResult?: PlanStepResult;
	/** 最近一次 chat 消耗的 token / 费用 (编排者消息 + 子 agent 步骤) */
	lastChatUsage: UsageTotals = emptyUsage();
	/** 最近一次规划状态; 随会话保存, 重启后识别中断 */
	runtime: RunState = { status: "idle" };

	constructor(
		private model: Model<any>,
		private specialists: SubAgentSpec[],
		extraTools: AgentTool<any>[] = [],
		/** 提供后每轮对话结束 (含出错/中断) 自动保存会话 */
		private store?: SessionStoreLike,
		options: {
			/** 景点坐标缓存钩子; 默认进程内缓存, 可替换为持久化实现 (见 src/core/poi-cache.ts) */
			poiCache?: PoiCache;
			/** 事件总线; Web 服务按访客注入, 默认使用进程级总线 */
			bus?: TravelEventBus;
			/** 会话归属 (Web 访客 id), 写入会话快照 */
			ownerId?: string;
		} = {},
	) {
		this.eventBus = options.bus ?? globalBus;
		this.ownerId = options.ownerId;
		this.state = new TripState(this.eventBus);
		this.routePlanner = new RoutePlanner({
			specialists,
			model,
			getState: () => this.state,
			getSessionId: () => this.sessionId,
			poiCache: options.poiCache ?? new MemoryPoiCache(),
		});
		this.agent = new Agent({
			initialState: {
				systemPrompt: this.buildSystemPrompt(),
				model,
				thinkingLevel: thinking.orchestrator,
				tools: [this.updateRequestTool(), this.delegateTool(), this.readStateTool(), this.planStepTool(), this.resetPlanTool(), this.replaceAttractionTool(), ...extraTools],
			},
			getApiKey,
			// 逐步路线必须顺序推进; 评审师在代码里异步并行, 不依赖工具并行
			toolExecution: "sequential",
			beforeToolCall: async ({ toolCall, args }) => this.beforeToolCall(toolCall.name, args),
		});

		this.agent.subscribe((e) => {
			// 每个 turn 结束 (含一批工具调用完成) 即保存, 中途崩溃也不丢失已完成的步骤
			if (e.type === "turn_end") {
				this.turns++;
				if (this.turns === SOFT_ORCHESTRATOR_TURNS) {
					this.agent.steer({
						role: "user",
						content:
							"你已经连续调用工具很多次了。请立即停止调用工具, 基于已有信息给用户一个明确的当前结论; 如果还缺关键信息 (例如活动日期/场馆), 用一条消息向用户询问, 不要继续重复搜索或重复确认。",
						timestamp: Date.now(),
					});
				}
				if (this.turns >= HARD_ORCHESTRATOR_TURNS) this.agent.abort();
				void this.save().catch(() => {});
			}
			if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") {
				this.eventBus.emitEvent({ type: "text_delta", agent: "orchestrator", delta: e.assistantMessageEvent.delta });
			}
			if (e.type === "tool_execution_start") {
				this.eventBus.emitEvent({ type: "tool_call", agent: "orchestrator", tool: e.toolName, args: e.args, id: e.toolCallId });
			}
			if (e.type === "tool_execution_end") {
				const error = e.isError ? (e.result?.content ?? []).map((c: { text?: string }) => c.text ?? "").join("").slice(0, 200) : undefined;
				this.eventBus.emitEvent({ type: "tool_result", agent: "orchestrator", tool: e.toolName, isError: e.isError, error, id: e.toolCallId });
				if (e.toolName === "plan_step") {
					this.planStepFailures = e.isError ? this.planStepFailures + 1 : 0;
					// plan_step 可能跑很久; 每步结束立即落盘, 崩溃后可以从 plan.phase 继续
					if (!e.isError) void this.save().catch(() => {});
				}
			}
		});
	}

	get running() {
		return this.agent.state.isStreaming;
	}

	/** 当前会话累计用量 (编排者消息 + 所有步骤); 用于计算单轮 delta */
	private totalUsage(): UsageTotals {
		let total = sumMessageUsage(this.agent.state.messages as Parameters<typeof sumMessageUsage>[0]);
		for (const step of this.state.steps) {
			if (step.usage) total = addUsage(total, step.usage);
		}
		return total;
	}

	async chat(userInput: string): Promise<void> {
		// 每轮用户消息重置预算, 正常规划不会触发这些上限
		this.toolCalls = 0;
		this.webSearches = 0;
		this.toolSignatures.clear();
		this.turns = 0;
		this.planStepFailures = 0;
		this.lastPlanResult = undefined;
		this.lastChatUsage = emptyUsage();
		const usageBefore = this.totalUsage();
		const startedAt = Date.now();
		this.runtime = { status: "running", startedAt };
		this.eventBus.emitEvent({ type: "run_status", status: "running" });
		let failure: Error | undefined;
		try {
			await this.agent.prompt(userInput);
			this.appendCodeFinalIfDone();
		} catch (err) {
			failure = err instanceof Error ? err : new Error(String(err));
		} finally {
			this.lastChatUsage = usageDelta(this.totalUsage(), usageBefore);
		}

		const err = this.agent.state.errorMessage;
		const aborted = this.agent.state.messages.at(-1)?.role === "assistant" && (this.agent.state.messages.at(-1) as { stopReason?: string }).stopReason === "aborted";
		const message = failure?.message ?? err;
		// 先落盘最终状态, 避免正常结束后快照仍停在 running (重启时会被误判为中断)
		this.runtime = {
			status: aborted ? "aborted" : failure || err ? "error" : "completed",
			startedAt,
			endedAt: Date.now(),
			error: message,
		};
		await this.save().catch(() => {});
		this.eventBus.emitEvent({ type: "run_status", status: aborted ? "aborted" : err || failure ? "error" : "idle", error: message });
		if (failure) throw failure;
		if (err && !aborted) throw new Error(err);
	}

	/** 进程退出前调用: 正在运行的规划标记为 interrupted 并落盘 */
	markInterrupted() {
		if (this.runtime.status !== "running") return;
		this.runtime = { ...this.runtime, status: "interrupted", endedAt: Date.now() };
	}

	// ---------------- 会话持久化 ----------------

	get title(): string {
		const r = this.state.request;
		if (r.destination) return [r.origin && `${r.origin}→`, r.destination, r.startDate && ` ${r.startDate}`].filter(Boolean).join("");
		const first = this.agent.state.messages.find((m) => m.role === "user");
		const text = typeof first?.content === "string" ? first.content : (first?.content as { text?: string }[] | undefined)?.map((c) => c.text ?? "").join("");
		return text?.slice(0, 30) || "新会话";
	}

	snapshot(): SessionSnapshot {
		return {
			version: SESSION_VERSION,
			id: this.sessionId,
			title: this.title,
			createdAt: this.createdAt,
			updatedAt: Date.now(),
			model: { provider: this.model.provider, id: this.model.id },
			ownerId: this.ownerId,
			runtime: this.runtime,
			messages: this.agent.state.messages,
			trip: this.state.toJSON(),
		};
	}

	private saving: Promise<void> = Promise.resolve();

	/** 串行化保存, 避免并发写同一文件 */
	save(): Promise<void> {
		if (!this.store || this.agent.state.messages.length === 0) return this.saving;
		const store = this.store;
		this.saving = this.saving.catch(() => {}).then(() => store.save(this.snapshot()));
		return this.saving;
	}

	/** 恢复会话: 对话记录 + 黑板; system prompt 与工具按当前配置重建 */
	restore(snap: SessionSnapshot) {
		if (this.agent.state.isStreaming) throw new Error("正在运行中, 无法切换会话");
		this.routePlanner.reset();
		this.sessionId = snap.id;
		this.createdAt = snap.createdAt;
		// 快照里仍是 running 说明上次进程在规划中途退出
		this.runtime =
			snap.runtime?.status === "running"
				? { ...snap.runtime, status: "interrupted", endedAt: Date.now() }
				: snap.runtime ?? { status: "idle" };
		this.state = TripState.fromJSON(snap.trip, this.eventBus);
		this.agent.reset();
		this.agent.state.messages = dropDanglingToolCalls(snap.messages);
	}

	/** 开始新会话 */
	reset() {
		if (this.agent.state.isStreaming) throw new Error("正在运行中, 无法新建会话");
		this.routePlanner.reset();
		this.sessionId = newSessionId();
		this.createdAt = Date.now();
		this.runtime = { status: "idle" };
		this.state = new TripState(this.eventBus);
		this.agent.reset();
	}

	abort() {
		this.routePlanner.abort();
		this.agent.abort();
	}

	/**
	 * plan_step 在 done 时会以 terminate 结束本轮。pi 不会再调用模型写最终回复,
	 * 这里直接把代码生成的完整方案追加为 assistant 消息并推给 UI/CLI。
	 * 这样省掉一次长上下文的最终 LLM 生成 (真实会话里约 177s)。
	 */
	private appendCodeFinalIfDone() {
		const result = this.lastPlanResult;
		if (!result?.done || !result.summary) return;
		const last = this.agent.state.messages.at(-1);
		if (last?.role === "assistant") return; // 模型已经自己生成了回复 (例如同批还调了别的工具)
		const message: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: result.summary }],
			api: this.model.api,
			provider: this.model.provider,
			model: this.model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		this.agent.state.messages.push(message);
		this.eventBus.emitEvent({ type: "text_delta", agent: "orchestrator", delta: result.summary });
	}

	/**
	 * 工具调用预算: 阻止模型在同一轮里无限重复搜索/确认。
	 * plan_step 是有意重复调用的, 不参与同参数去重。
	 */
	private beforeToolCall(name: string, args: unknown): { block: true; reason: string } | undefined {
		this.toolCalls++;
		// plan_step 连续失败通常意味着配置/外部服务问题, 继续重试只会重复烧 token
		if (name === "plan_step" && this.planStepFailures >= 3) {
			return {
				block: true,
				reason: `plan_step 已连续失败 ${this.planStepFailures} 次。请停止重试, 用简洁消息告诉用户当前无法完成规划及原因 (不要暴露内部堆栈); 用户确认后再检查配置或调用 reset_plan。`,
			};
		}
		if (this.toolCalls > MAX_ORCHESTRATOR_TOOL_CALLS) {
			return {
				block: true,
				reason: `本轮工具调用已超过 ${MAX_ORCHESTRATOR_TOOL_CALLS} 次。请立即停止调用工具, 用已有信息给用户一个明确回复, 或询问缺少的关键信息。`,
			};
		}

		if (name === "web_search") {
			this.webSearches++;
			if (this.webSearches > MAX_WEB_SEARCHES) {
				return {
					block: true,
					reason: `本轮 web_search 已调用 ${MAX_WEB_SEARCHES} 次。不要继续搜索; 用已有结果向用户说明, 或直接询问活动名称/日期/场馆。`,
				};
			}
			const sig = `web_search:${JSON.stringify(args)}`;
			const n = (this.toolSignatures.get(sig) ?? 0) + 1;
			this.toolSignatures.set(sig, n);
			if (n > MAX_SAME_WEB_QUERY) {
				return {
					block: true,
					reason: "同一个搜索查询已经执行过多次, 结果不会变化。请停止重复搜索, 基于已有结果回复用户或询问活动名称/日期/场馆。",
				};
			}
			return undefined;
		}

		if (name !== "plan_step") {
			const sig = `${name}:${JSON.stringify(args)}`;
			const n = (this.toolSignatures.get(sig) ?? 0) + 1;
			this.toolSignatures.set(sig, n);
			if (n > MAX_SAME_TOOL_SIGNATURE) {
				return {
					block: true,
					reason: `工具 ${name} 用相同参数调用了多次, 不会产生新信息。请停止重复调用, 向用户说明当前结论或继续下一步。`,
				};
			}
		}
		return undefined;
	}

	private buildSystemPrompt(): string {
		const roster = this.specialists
			.map((s) => {
				const tools = s.tools.map((t) => t.name).join(", ") || "无 (仅凭模型知识, 结果需提示用户核实)";
				return `- \`${s.id}\` (${s.name}): ${s.description}\n  可用工具: ${tools}`;
			})
			.join("\n");
		return renderPrompt("orchestrator", { roster });
	}

	private updateRequestTool() {
		return defineTool({
			name: "update_trip_request",
			label: "记录需求",
			description:
				"记录/更新用户的旅行需求 (只传有变化的字段)。只记录用户明确说出的信息; 若填入了推测/默认值, 必须在 assumed 中列出对应字段名, 之后须经用户确认才能开始规划。",
			parameters: Type.Object({
				origin: Type.Optional(Type.String()),
				destination: Type.Optional(Type.String()),
				startDate: Type.Optional(Type.String({ description: "YYYY-MM-DD" })),
				endDate: Type.Optional(Type.String({ description: "YYYY-MM-DD" })),
				travelers: Type.Optional(Type.Number()),
				budget: Type.Optional(Type.Number()),
				currency: Type.Optional(Type.String({ description: "默认 CNY" })),
				preferences: Type.Optional(Type.Array(Type.String(), { description: "仅限用户提到的偏好, 不要自行补充" })),
				customAttractions: Type.Optional(
					Type.Array(Type.String(), {
						description: "用户明确想去的景点名称, 可以为空; 用作分区锚点, 不要自行编造",
					}),
				),
				events: Type.Optional(
					Type.Array(
						Type.Object({
							name: Type.String({ description: "活动名称, 如 杭州第八届梦乡动漫展" }),
							date: Type.Optional(Type.String({ description: "YYYY-MM-DD; 没有日期无法排进路线" })),
							startTime: Type.Optional(Type.String({ description: "HH:mm" })),
							endTime: Type.Optional(Type.String({ description: "HH:mm" })),
							venue: Type.Optional(Type.String({ description: "场馆, 如 杭州国际博览中心" })),
							location: Type.Optional(Type.String({ description: "坐标 '经度,纬度', 可选" })),
							ticketPrice: Type.Optional(Type.Number({ description: "人均票价, 可选" })),
							note: Type.Optional(Type.String()),
						}),
						{ description: "固定活动 (漫展/演唱会/展会); 有 date 时会作为当天固定站点" },
					),
				),
				assumed: Type.Optional(
					Type.Array(Type.String(), { description: "本次填入但用户没有明确说出的字段名 (推测/默认值), 如 [\"origin\",\"budget\"]" }),
				),
				confirmed: Type.Optional(Type.Boolean({ description: "用户在最新回复中已确认此前列出的推测值时设为 true" })),
			}),
			run: ({ assumed = [], confirmed, ...patch }) => {
				const userMsgs = this.agent.state.messages.filter((m) => m.role === "user");
				const turn = userMsgs.length;
				const userText = userMsgs
					.map((m) => (typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("")))
					.join("\n");

				if (confirmed) {
					// 推测必须先展示给用户, 用户回复后才能确认; 同一轮内不能自己确认自己的推测
					if (this.state.assumed.length && this.state.assumedTurn >= turn) {
						throw new Error("不能确认: 用户还没看到这些推测值。请先向用户列出推测并等待回复, 不要在同一轮内确认。");
					}
					this.state.unmarkAssumed();
				}

				// 出发地是交通规划的必填项; 模型偶尔会漏传用户原话里已明确给出的出发地
				if (patch.origin === undefined && !this.state.request.origin) {
					const inferred = extractOrigin(userText);
					if (inferred) patch.origin = inferred;
				}

				// 日期不能直接用过去的年份; 模型经常把 "12月5日" 写成 2025-12-05。
				// 这里强制它先用 resolve_date 解析, 避免 transport 按错误年份查票。
				const nextStart = patch.startDate ?? this.state.request.startDate;
				const nextEnd = patch.endDate ?? this.state.request.endDate;
				const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
				for (const date of [nextStart, nextEnd]) {
					if (date && /^\d{4}-\d{2}-\d{2}$/.test(date) && date < today) {
						throw new Error(
							`日期 ${date} 已经过去, 本次所有字段都没有保存。请先用 resolve_date 解析用户说的日期 (例如 "12月5日" → 当前年份的 12-05), 然后重新调用 update_trip_request 并**一次传全**所有已知字段 (出发地/目的地/日期/人数/预算/偏好)。`,
						);
					}
				}

				// 只对值发生变化的字段做检测 (确认后重发同样的值不会被再次标记)
				const changed = Object.fromEntries(
					Object.entries(patch).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(this.state.request[k as keyof typeof patch])),
				) as typeof patch;
				const fields = Object.keys(changed);
				const declared = dropStatedDateAssumptions(
					assumed.filter((f) => fields.includes(f)),
					{ ...this.state.request, ...patch },
					userText,
				);
				const unstated = new Set<string>([...declared, ...detectUnstated(changed, userText)]);

				this.state.updateRequest(patch);
				this.state.unmarkAssumed(fields.filter((f) => !unstated.has(f))); // 用户明确给出的覆盖旧推测
				this.state.markAssumed([...unstated], turn);

				const readiness = checkReadiness(this.state.request, this.state.assumed, "transport");
				return {
					request: this.state.request,
					assumed: this.state.assumed.map((f) => FIELD_LABELS[f as RequestField] ?? f),
					readyToPlan: readiness.ok,
					next: readiness.ok ? "信息完整且已确认, 可以开始逐步规划: 反复调用 plan_step 直到 done=true" : readiness.message,
				};
			},
		});
	}

	private delegateTool() {
		const ids = this.specialists.map((s) => Type.Literal(s.id));
		return defineTool({
			name: "delegate",
			label: "委派专家",
			description:
				"单点委派/用户指定修改时使用; 不要用它绕过逐步规划。逐步路线进行中请调用 plan_step。",
			parameters: Type.Object({
				agent: Type.Union(ids),
				task: Type.String({ description: "清晰具体的任务说明" }),
			}),
			run: async ({ agent: id, task }, signal) => {
				const spec = this.specialists.find((s) => s.id === id);
				if (!spec) throw new Error(`未知专家: ${id}`);
				// 逐步规划进行中禁止绕过状态机 (review 由代码异步触发, 不经过这里)
				if (this.state.plan && (this.state.plan.phase === "transport" || this.state.plan.phase === "day")) {
					throw new Error("逐步路线规划正在进行中, 请调用 plan_step 推进; 需要重排时先调用 reset_plan。");
				}
				// 需求不完整或含未确认的推测时, 拒绝开始规划
				const readiness = checkReadiness(this.state.request, this.state.assumed, id);
				if (!readiness.ok) throw new Error(readiness.message);
				const logId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
				const startedAt = Date.now();
				try {
					const result = await runSubAgent(spec, task, { model: this.model, state: this.state, signal });
					this.state.logAgentRun({
						id: logId,
						at: Date.now(),
						phase: this.state.plan?.phase ?? "transport",
						action: `单点委派: ${id}`,
						agent: id,
						task,
						summary: result.summary,
						durationMs: Date.now() - startedAt,
						llmTurns: result.metrics.turns,
						toolCalls: result.metrics.toolCalls,
						toolMs: result.metrics.toolMs,
					});
					return result.summary;
				} catch (err) {
					this.state.logAgentRun({
						id: logId,
						at: Date.now(),
						phase: this.state.plan?.phase ?? "transport",
						action: `单点委派: ${id}`,
						agent: id,
						task,
						summary: "",
						error: (err as Error).message,
						durationMs: Date.now() - startedAt,
					});
					throw err;
				}
			},
		});
	}

	private planStepTool() {
		return defineTool({
			name: "plan_step",
			label: "推进一步路线规划",
			description:
				"逐步路线规划图: 每次调用只推进一步。batch 模式 (默认): 交通/候选景点/酒店并行研究 → 每天一步由代码排完整天 → 预算总结; step 模式: 交通→选景点→算两点交通/餐食→日终→下一天→预算总结。返回 done=false 时必须继续调用; done=true 时本轮直接结束, 系统会把 plan_step 生成的最终方案输出给用户, 不要再重写或调用其它工具。",
			parameters: Type.Object({}),
			run: async (_params, signal) => {
				const result = await this.routePlanner.step(signal);
				this.lastPlanResult = result;
				return result;
			},
			terminate: (result: PlanStepResult) => result.done,
		});
	}

	private resetPlanTool() {
		return defineTool({
			name: "reset_plan",
			label: "重置路线规划",
			description:
				"用户修改日期/目的地/行程后, 清空逐步路线与派生结果, 以便重新 plan_step。scope=route 保留交通 (日期不变、只改路线时用); scope=all 连交通一起清空 (日期/目的地变了时用)。目的地/住宿/行程/预算/评审总会重新生成。",
			parameters: Type.Object({
				scope: Type.Optional(Type.Union([Type.Literal("route"), Type.Literal("all")], { description: "默认 route" })),
			}),
			run: ({ scope = "route" }) => {
				this.routePlanner.abort();
				this.routePlanner.reset();
				this.state.plan = undefined;
				this.lastPlanResult = undefined;
				this.planStepFailures = 0;
				const clear: SectionKey[] = ["destination", "itinerary", "budget", "review", "accommodation"];
				if (scope === "all") clear.push("transport");
				for (const k of clear) {
					delete this.state.sections[k];
					this.eventBus.emitEvent({ type: "state_update", key: k });
				}
				return { reset: true, scope, next: "请重新调用 plan_step, 从交通开始逐步规划" };
			},
		});
	}

	private replaceAttractionTool() {
		return defineTool({
			name: "replace_attraction",
			label: "替换景点",
			description:
				"用户从「同片区备选景点」里选择替换时使用: 只重排指定的一天, 其他天保持不变。day 从 1 开始; from/to 使用方案中的景点名; to 必须来自备选。",
			parameters: Type.Object({
				day: Type.Number({ description: "第几天, 从 1 开始" }),
				from: Type.String({ description: "当天要替换掉的景点名" }),
				to: Type.String({ description: "备选中要换上的景点名" }),
			}),
			run: async ({ day, from, to }, signal) => {
				const result = await this.routePlanner.replaceAttraction(day, from, to, signal);
				if (!result.ok) throw new Error(result.message);
				return result;
			},
		});
	}

	private readStateTool() {
		return defineTool({
			name: "read_trip_state",
			label: "读取规划黑板",
			description: "读取当前完整的旅行需求和各专家的结构化结果",
			parameters: Type.Object({}),
			run: () => this.state.toJSON(),
		});
	}
}

/**
 * 若会话在工具执行途中被中断 (崩溃/Ctrl+C), 末尾可能留下没有对应 toolResult 的 toolCall,
 * 多数 provider 会拒绝这样的上下文, 因此恢复时截掉这段不完整的尾巴。
 */
function dropDanglingToolCalls(messages: AgentMessage[]): AgentMessage[] {
	const msgs = [...messages];
	for (let i = msgs.length - 1; i >= 0; i--) {
		const m = msgs[i]!;
		if (m.role !== "assistant") continue;
		const callIds = m.content.filter((c) => c.type === "toolCall").map((c) => c.id);
		if (callIds.length === 0) break;
		const answered = new Set(msgs.slice(i + 1).flatMap((x) => (x.role === "toolResult" ? [x.toolCallId] : [])));
		if (callIds.every((id) => answered.has(id))) break;
		return msgs.slice(0, i);
	}
	return msgs;
}
