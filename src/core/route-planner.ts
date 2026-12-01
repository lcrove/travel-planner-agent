/**
 * 逐步路线规划图 (plan_step), 基于 LangGraph StateGraph.
 *
 * 顺序由图的节点/条件边保证, 编排者每次调用 plan_step 只推进一步 (invoke 一次图):
 *   交通 -> (选景点 -> 算两点交通 -> 记账 -> 异步评审) ... -> 日终酒店/车站 -> 下一天 -> 预算总结
 *
 * 所有子 agent 的结构化结果都通过 SubmissionSpec 的 finalize 捕获, 由本文件决定如何写入黑板;
 * 这样同一个专家可以在不同 mode 下提交不同 schema (例如目的地研究员日终写 accommodation)。
 */
import { resolve } from "node:path";
import { Annotation, END, START, StateGraph, type LangGraphRunnableConfig } from "@langchain/langgraph";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { Model, TSchema } from "@mariozechner/pi-ai";
import { planMode, planNoise, planProfile, transportLookup, type PlanMode } from "../config.js";
import { computeDateRange } from "../tools/local.js";
import type { UsageTotals } from "./usage.js";
import {
	addMinutes,
	DINNER,
	estimateLeg,
	haversineKm,
	LUNCH,
	MEAL_MINUTES,
	minutesOf,
	needsMeal,
	parseAmapFirstPoi,
	parseAmapFirstPoiId,
	parseAmapGeo,
	parseAmapPoiDetail,
	parseAmapRoute,
	parseOpenHours,
	pickDayStops,
	accessPoints,
	closestPair,
	parseAmapGeoAll,
	parseAmapPois,
	exceedsReturn,
	sameSpot,
	transitFare,
	type LegEstimate,
} from "./day-scheduler.js";
import { pickHotelAnchor, renderGeoSummary, summarizeGeo, type GeoSummary, type HotelAnchor } from "./geo-cluster.js";
import { noopPoiCache, safeCacheGet, safeCacheSet, type PoiCache } from "./poi-cache.js";
import {
	filterNearCity,
	matchPoi,
	mergePois,
	parseFliggyHotels,
	parseFliggyPois,
	poiSearchPlan,
	renderPoiList,
	type SourceHotel,
	type SourcePoi,
} from "./poi-source.js";
import { createRng, deriveSeed, newSeed, shuffle } from "./random.js";
import { checkReadiness } from "./requirements.js";
import {
	BudgetAuditData,
	CandidatesData,
	DayEndData,
	HotelChoice,
	LegData,
	ReviewData,
	StopFirstData,
	StopPickData,
	TransportData,
	type AccommodationData,
	type Attraction,
	type BudgetAuditData as BudgetAuditDataT,
	type BudgetAllocation as BudgetAllocationT,
	type CandidatesData as CandidatesDataT,
	type HotelChoice as HotelChoiceT,
	type DayEndData as DayEndDataT,
	type DestinationData,
	type LegData as LegDataT,
	type ReviewData as ReviewDataT,
	type ReviewFinding,
	type StopFirstData as StopFirstDataT,
	type StopPickData as StopPickDataT,
	type TransportData as TransportDataT,
} from "./schemas.js";
import type { SubmissionSpec, SubAgentSpec } from "./sub-agent.js";
import { runSubAgent } from "./sub-agent.js";
import {
	fromFliggyItems,
	mergeTransportOptions,
	parseRailTickets,
	parseStationCodes,
	renderTransportLookupTask,
	selectOptionsForPrompt,
	type TransportOption,
} from "./transport-lookup.js";
import {
	budgetBrief,
	renderBudgetTable,
	type RouteDay,
	type RoutePlan,
	type RouteStop,
	type SectionKey,
	type TripEvent,
	type TripState,
} from "./trip-state.js";

const DAY_START = "09:00";
const DAY_END = "19:00";
/** 最后一天提前多久到站 (分钟) */
const STATION_BUFFER_MIN = 120;
/** leg 到达时间超过 cutoff 这么多分钟时, 丢弃这一段并结束当天 */
const LATE_GRACE_MIN = 45;
/** 同一天两餐间隔小于这个分钟数时视为重复 */
const MEAL_DEDUPE_MIN = 120;

export interface PlanStepResult {
	done: boolean;
	phase: RoutePlan["phase"];
	day?: number;
	lastAction?: string;
	progress?: {
		currentPlace: string;
		currentTime: string;
		stops: number;
		budgetTotal: number;
		reviewWarnings: number;
	};
	next: string;
	warning?: string;
	/** 仅 done 时返回: 给编排者的最终汇总素材 */
	summary?: string;
	/** 仅 done 时返回: 累计评审告警 */
	reviews?: ReviewFinding[];
}

interface LegTarget {
	name: string;
	location?: string;
	kind: "sight" | "hotel" | "station" | "event";
	suggestedHours?: number;
	ticketPrice?: number;
	openHours?: string;
	startTime?: string;
	endTime?: string;
	/** 覆盖默认活动文字 (例如大景区午饭后的 "继续游览") */
	activity?: string;
}

/** batch: 走到餐厅的步行时间 (分钟) */
const MEAL_WALK_MIN = 5;

interface Point {
	place: string;
	location?: string;
	time: string;
	/** 刚游完大景区时可从任一出口离开 */
	options?: string[];
}

/** batch 研究阶段共享的飞猪景点检索结果 (候选池分支和酒店分支共用一次) */
interface ResearchPois {
	pois: SourcePoi[];
	geo: GeoSummary;
}

type RoutedLeg = LegEstimate & { detail?: string };

/** batch: 代码时间线中的一段 (当前 → 目标, 可附带出发前的就近用餐) */
interface TimelineEntry {
	target: LegTarget;
	leg: RoutedLeg;
	from: Point;
	depart: string;
	arriveAt: string;
	end: string;
	meal?: { place: string; location?: string; start: string; end: string; costPerPerson: number };
	mealWindow?: "lunch" | "dinner";
}

// ---------------------------------------------------------------- LangGraph 定义

/**
 * 单个 plan_step 内部的图状态 (每次 invoke 都是新的, 只在节点之间传递中间结果)。
 * 跨 plan_step 的持久状态仍在 TripState.plan 中, 随会话落盘; 图每次从 TripState 路由到当前节点。
 */
export const PlanStepGraphState = Annotation.Root({
	/** 本步最终返回给编排者的结果; 节点写入后图走向 END */
	result: Annotation<PlanStepResult | undefined>(),
	/** 当前处理的天 (RouteDay.day) */
	day: Annotation<number | undefined>(),
	cutoff: Annotation<string | undefined>(),
	/** 当天待参加的固定活动 */
	event: Annotation<TripEvent | undefined>(),
	/** 有值时进入日终节点, 值为日终原因 */
	endNote: Annotation<string | undefined>(),
	/** pick_stop → stop_leg: 选中的景点 */
	attraction: Annotation<Attraction | undefined>(),
	/** pick_stop → stop_leg: 整个行程首站的附带信息 (天气/美食) */
	firstPick: Annotation<StopFirstDataT | undefined>(),
});
export type PlanStepGraphStateT = typeof PlanStepGraphState.State;

export const PLAN_NODES = {
	prepare: "prepare",
	transport: "transport",
	selectDay: "select_day",
	attendEvent: "attend_event",
	pickStop: "pick_stop",
	stopLeg: "stop_leg",
	dayEnd: "day_end",
	finalize: "finalize",
	done: "done",
	// batch 模式
	researchTransport: "research_transport",
	researchCandidates: "research_candidates",
	researchHotel: "research_hotel",
	initRoute: "init_route",
	scheduleDay: "schedule_day",
} as const;

/** batch 研究阶段并行扇出的三个分支 (LangGraph fan-out, 在 init_route 汇合) */
export const RESEARCH_BRANCHES = [PLAN_NODES.researchTransport, PLAN_NODES.researchCandidates, PLAN_NODES.researchHotel];

/** prepare 之后: 按 TripState.plan.phase 分派; batch 的交通阶段并行扇出到三个研究分支 */
export function routeAfterPrepare(s: PlanStepGraphStateT, phase: RoutePlan["phase"] | undefined, mode: PlanMode = "step"): string | string[] {
	if (s.result) return END;
	switch (phase) {
		case "transport":
		case undefined:
			return mode === "batch" ? [...RESEARCH_BRANCHES] : PLAN_NODES.transport;
		case "day":
			return PLAN_NODES.selectDay;
		case "finalize":
			return PLAN_NODES.finalize;
		case "done":
			return PLAN_NODES.done;
	}
}

/** select_day 之后: 固定活动优先, 其次是否需要结束当天, 否则选下一站 */
export function routeAfterSelectDay(s: PlanStepGraphStateT, mode: PlanMode = "step"): string {
	if (s.result) return END;
	if (mode === "batch") return PLAN_NODES.scheduleDay;
	if (s.event) return PLAN_NODES.attendEvent;
	if (s.endNote) return PLAN_NODES.dayEnd;
	return PLAN_NODES.pickStop;
}

/** pick_stop 之后: 研究员判断今天结束 → 日终, 否则算这一段通行 */
export function routeAfterPickStop(s: PlanStepGraphStateT): string {
	return s.endNote ? PLAN_NODES.dayEnd : PLAN_NODES.stopLeg;
}

/** stop_leg 之后: 正常提交则本步结束; 到达过晚 → 日终 */
export function routeAfterStopLeg(s: PlanStepGraphStateT): string {
	return s.result ? END : PLAN_NODES.dayEnd;
}

type NodeUpdate = Partial<PlanStepGraphStateT>;

/**
 * 逐步路线规划器: 用 LangGraph StateGraph 描述一个 plan_step 内部的控制流:
 *
 *   START → prepare ─┬→ transport ────────────────────────────→ END
 *                    ├→ select_day ─┬→ attend_event ──────────→ END
 *                    │              ├→ pick_stop ─┬→ stop_leg ─┬→ END
 *                    │              │             │            └→ day_end → END
 *                    │              │             └→ day_end ─────────────→ END
 *                    │              └→ day_end ───────────────────────────→ END
 *                    ├→ finalize ─────────────────────────────────────────→ END
 *                    └→ done ─────────────────────────────────────────────→ END
 *
 * 每次 plan_step 调用 invoke 一次图 (只推进一个原子步骤); 跨步骤的进度保存在 TripState.plan,
 * 因此会话恢复/重启进程后仍能从 plan.phase 继续, 不依赖 LangGraph checkpointer。
 */
export class RoutePlanner {
	private stepping = false;
	private reviewLanes: Promise<void>[] = Array.from({ length: planProfile.reviewLanes }, () => Promise.resolve());
	private nextReviewLane = 0;
	private reviewAbort = new AbortController();
	private readonly graph;
	/** 本次研究阶段的景点检索 (Promise 共享给候选池/酒店两个并行分支) */
	private researchShared?: Promise<ResearchPois>;
	/** replace_attraction 重排某天时, 强制优先选中的景点 */
	private forcedForDay?: ReadonlySet<string>;

	constructor(
		private opts: {
			specialists: SubAgentSpec[];
			model: Model<any>;
			getState: () => TripState;
			getSessionId: () => string;
			/** 景点坐标缓存钩子 (默认不缓存); 见 src/core/poi-cache.ts */
			poiCache?: PoiCache;
		},
	) {
		this.graph = this.buildGraph();
	}

	private get poiCache(): PoiCache {
		return this.opts.poiCache ?? noopPoiCache;
	}

	private buildGraph() {
		const sig = (config: LangGraphRunnableConfig): AbortSignal | undefined => config.configurable?.planSignal as AbortSignal | undefined;
		return new StateGraph(PlanStepGraphState)
			.addNode(PLAN_NODES.prepare, () => this.prepareNode())
			.addNode(PLAN_NODES.transport, (_s, c) => this.transportNode(sig(c)))
			.addNode(PLAN_NODES.selectDay, () => this.selectDayNode())
			.addNode(PLAN_NODES.attendEvent, (s, c) => this.attendEventNode(s, sig(c)))
			.addNode(PLAN_NODES.pickStop, (s, c) => this.pickStopNode(s, sig(c)))
			.addNode(PLAN_NODES.stopLeg, (s, c) => this.stopLegNode(s, sig(c)))
			.addNode(PLAN_NODES.dayEnd, (s, c) => this.dayEndNode(s, sig(c)))
			.addNode(PLAN_NODES.finalize, (_s, c) => this.finalizeNode(sig(c)))
			.addNode(PLAN_NODES.done, () => ({ result: this.doneResult(this.state) }))
			// batch: 研究阶段三个分支并行, init_route 等全部完成后汇合
			.addNode(PLAN_NODES.researchTransport, (_s, c) => this.researchTransportNode(sig(c)))
			.addNode(PLAN_NODES.researchCandidates, (_s, c) => this.researchCandidatesNode(sig(c)))
			.addNode(PLAN_NODES.researchHotel, (_s, c) => this.researchHotelNode(sig(c)))
			.addNode(PLAN_NODES.initRoute, () => this.initRouteNode())
			.addNode(PLAN_NODES.scheduleDay, (s, c) => this.scheduleDayNode(s, sig(c)))
			.addEdge(START, PLAN_NODES.prepare)
			.addConditionalEdges(PLAN_NODES.prepare, (s) => routeAfterPrepare(s, this.state.plan?.phase, this.mode), [
				...RESEARCH_BRANCHES,
				PLAN_NODES.transport,
				PLAN_NODES.selectDay,
				PLAN_NODES.finalize,
				PLAN_NODES.done,
				END,
			])
			.addConditionalEdges(PLAN_NODES.selectDay, (s) => routeAfterSelectDay(s, this.mode), [
				PLAN_NODES.scheduleDay,
				PLAN_NODES.attendEvent,
				PLAN_NODES.dayEnd,
				PLAN_NODES.pickStop,
				END,
			])
			.addEdge([...RESEARCH_BRANCHES], PLAN_NODES.initRoute)
			.addEdge(PLAN_NODES.initRoute, END)
			.addEdge(PLAN_NODES.scheduleDay, END)
			.addConditionalEdges(PLAN_NODES.pickStop, routeAfterPickStop, [PLAN_NODES.dayEnd, PLAN_NODES.stopLeg])
			.addConditionalEdges(PLAN_NODES.stopLeg, routeAfterStopLeg, [PLAN_NODES.dayEnd, END])
			.addEdge(PLAN_NODES.transport, END)
			.addEdge(PLAN_NODES.attendEvent, END)
			.addEdge(PLAN_NODES.dayEnd, END)
			.addEdge(PLAN_NODES.finalize, END)
			.addEdge(PLAN_NODES.done, END)
			.compile({ name: "route-planner" });
	}

	private get state(): TripState {
		return this.opts.getState();
	}

	/** 当前会话的流水线: 已有 plan 沿用其模式 (旧会话缺省 step), 新规划用配置 */
	private get mode(): PlanMode {
		const plan = this.state.plan;
		return plan ? (plan.mode ?? "step") : planMode;
	}

	/** 中止后台评审队列 (用户中止/切换会话时调用) */
	abort() {
		this.reviewAbort.abort();
	}

	/** 会话切换后重置评审队列; 状态通过 getState 动态读取 */
	reset() {
		this.reviewAbort.abort();
		this.reviewAbort = new AbortController();
		this.reviewLanes = Array.from({ length: planProfile.reviewLanes }, () => Promise.resolve());
		this.nextReviewLane = 0;
		this.stepping = false;
		this.researchShared = undefined;
	}

	async step(signal?: AbortSignal): Promise<PlanStepResult> {
		if (this.stepping) throw new Error("上一步尚未完成, 请顺序调用 plan_step (不要并行调用)");
		// 上一次运行被中止后, 新的一轮继续规划时需要新的评审 controller
		if (this.reviewAbort.signal.aborted) this.reviewAbort = new AbortController();
		this.stepping = true;
		try {
			const out = await this.graph.invoke({}, { configurable: { planSignal: signal }, signal });
			if (!out.result) throw new Error("路线图未产生结果 (内部错误)");
			return out.result;
		} finally {
			this.stepping = false;
		}
	}

	/**
	 * 精确替换: 只重排指定的一天, 把 from 换成 to, 其他天保持不变。
	 * 复用 batch 的 scheduleDayNode, 但强制优先选中 to; 若 to 因开放/截止/回程排不进去则回滚并报错。
	 */
	async replaceAttraction(dayNumber: number, from: string, to: string, signal?: AbortSignal): Promise<{ ok: boolean; message: string }> {
		const state = this.state;
		const plan = state.plan;
		if (!plan || plan.phase !== "done") return { ok: false, message: "行程尚未完成, 不能替换景点" };
		const day = plan.days.find((d) => d.day === dayNumber);
		if (!day) return { ok: false, message: `不存在第 ${dayNumber} 天` };
		const fromStop = day.stops.find(
			(s) => s.kind === "sight" && (s.place === from || s.place.includes(from) || from.includes(s.place)),
		);
		if (!fromStop) return { ok: false, message: `第 ${dayNumber} 天没有找到景点「${from}」` };
		const candidate = (plan.candidates ?? []).find((a) => a.name === to || a.name.includes(to) || to.includes(a.name));
		if (!candidate) return { ok: false, message: `候选池里没有「${to}」` };
		if (plan.scheduled.some((n) => n.includes(candidate.name) || candidate.name.includes(n))) {
			return { ok: false, message: `「${candidate.name}」已经安排在行程中, 不能重复替换` };
		}

		const snapshot = {
			stops: JSON.parse(JSON.stringify(day.stops)) as typeof day.stops,
			scheduled: [...plan.scheduled],
			closed: day.closed,
			endPlace: day.endPlace,
			endTime: day.endTime,
			startPlace: day.startPlace,
			startTime: day.startTime,
			current: plan.current,
			phase: plan.phase,
			eventKeys: plan.eventKeys ? [...plan.eventKeys] : undefined,
			forced: this.forcedForDay,
		};
		const restore = () => {
			day.stops = snapshot.stops;
			day.closed = snapshot.closed;
			day.endPlace = snapshot.endPlace;
			day.endTime = snapshot.endTime;
			day.startPlace = snapshot.startPlace;
			day.startTime = snapshot.startTime;
			plan.scheduled = snapshot.scheduled;
			plan.current = snapshot.current;
			plan.phase = snapshot.phase;
			plan.eventKeys = snapshot.eventKeys;
			this.forcedForDay = snapshot.forced;
			state.syncItinerary();
			state.refreshBudget();
		};

		// 保留当天起点 (车站/酒店/free), 清掉其余站点后按新候选重排
		const first = day.stops[0];
		const startStop = first && ["station", "hotel", "free"].includes(first.kind) ? first : undefined;
		const startPlace = startStop?.place ?? day.startPlace;
		const startTime = startStop?.start ?? day.startTime;
		if (!startPlace || !startTime) return { ok: false, message: `第 ${dayNumber} 天缺少起点信息, 无法重排` };
		const oldSights = day.stops.filter((s) => s.kind === "sight").map((s) => s.place);
		plan.scheduled = plan.scheduled.filter((n) => !oldSights.some((o) => o.includes(n) || n.includes(o)));
		day.stops = startStop ? [startStop] : [];
		day.closed = false;
		delete day.endPlace;
		delete day.endTime;
		day.startPlace = startPlace;
		day.startTime = startTime;
		plan.current = { day: dayNumber, place: startPlace, time: startTime };
		const event = (state.request.events ?? []).find((e) => e.date === day.date);
		if (event) plan.eventKeys = (plan.eventKeys ?? []).filter((k) => !k.startsWith(`${day.date}:`));

		this.forcedForDay = new Set([candidate.name]);
		try {
			await this.scheduleDayNode({ day: dayNumber, cutoff: this.dayCutoff(state, day), event } as unknown as PlanStepGraphStateT, signal);
			plan.phase = "done";
			state.syncItinerary();
			state.refreshBudget();
			const ok = plan.scheduled.some((n) => n.includes(candidate.name) || candidate.name.includes(n));
			if (!ok) {
				restore();
				return { ok: false, message: `「${candidate.name}」无法排进第 ${dayNumber} 天 (开放时间/截止/回程限制), 已恢复原行程` };
			}
			const sights = day.stops.filter((s) => s.kind === "sight").map((s) => s.place);
			return { ok: true, message: `第${dayNumber}天已把「${fromStop.place}」替换为「${candidate.name}」; 当天行程: ${sights.join(" → ")}` };
		} catch (err) {
			restore();
			return { ok: false, message: `重排第 ${dayNumber} 天失败: ${(err as Error).message}` };
		} finally {
			this.forcedForDay = snapshot.forced;
		}
	}

	// ---------------------------------------------------------------- 节点: 准备

	/** 需求校验 + 初始化 plan; 有现成去程时直接沿用 (本步到此结束) */
	private prepareNode(): NodeUpdate {
		const state = this.state;
		const readiness = checkReadiness(state.request, state.assumed, "transport");
		if (!readiness.ok) throw new Error(readiness.message ?? "需求尚未确认, 不能开始规划");
		if (state.plan) return {};
		if (planMode === "batch") {
			// 研究分支会并行写入 destination/accommodation; 先清掉旧派生分区 (交通保留, 由交通分支决定是否复用)
			this.clearDerivedSections(state);
			state.plan = { phase: "transport", days: [], scheduled: [], mode: "batch", seed: newSeed() };
			this.researchShared = undefined;
			return {};
		}
		// reset_plan(scope=route) 会保留交通; 有现成去程时直接沿用, 不重复查票
		const existing = state.get("transport")?.data;
		if (existing?.outbound) {
			this.initPlanFromTransport(state, existing);
			return { result: this.progress(state, "沿用已有交通, 从第 1 天开始逐步规划") };
		}
		state.plan = { phase: "transport", days: [], scheduled: [] };
		return {};
	}

	// ---------------------------------------------------------------- 节点: 交通

	private async transportNode(signal?: AbortSignal): Promise<NodeUpdate> {
		const state = this.state;
		const t = await this.runTransport(signal);
		this.initPlanFromTransport(state, t);
		return { result: this.progress(state, `交通已确定: 去程 ${t.outbound.number} ${t.outbound.from}→${t.outbound.to} ${hhmm(t.outbound.arriveAt)}`) };
	}

	/** 交通规划师查往返大交通并写入 transport 分区; 默认代码先检索、LLM 只从列表挑选 */
	private async runTransport(signal?: AbortSignal): Promise<TransportDataT> {
		const state = this.state;
		const spec = this.spec("transport");
		// 代码检索两端车次/航班 + 12306 余票; 失败或选项不足时回退到带工具的 agent
		const lookup = transportLookup ? await this.lookupTransport(state, signal) : undefined;
		const allOptions = lookup ? [...lookup.outbound, ...lookup.ret] : [];
		let transport: TransportDataT | undefined;
		const submission = this.submission<TransportDataT>("transport", TransportData, (st, summary, data) => {
			const dateOf = (dt: string) => dt.slice(0, 10);
			const start = st.request.startDate;
			const end = st.request.endDate;
			if (start && dateOf(data.outbound.departAt) !== start) {
				throw new Error(`去程发车日期 ${dateOf(data.outbound.departAt)} 与行程开始日期 ${start} 不符; 请按行程日期重新查询, 不要使用其他年份/相近日期。`);
			}
			if (end && data.return && dateOf(data.return.departAt) !== end) {
				throw new Error(`返程发车日期 ${dateOf(data.return.departAt)} 与行程结束日期 ${end} 不符; 请按行程日期重新查询。`);
			}
			// 列表模式: 代码补齐模型省略的余票/预订链接/座席 (价格已在 schema 中要求必填)
			if (lookup) {
				const enrich = (seg: TransportDataT["outbound"] | undefined) => {
					if (!seg) return;
					const number = seg.number.toUpperCase();
					const date = seg.departAt.slice(0, 10);
					const m =
						allOptions.find((o) => o.number.toUpperCase() === number && o.departAt.slice(0, 10) === date) ??
						allOptions.find((o) => o.number.toUpperCase() === number);
					if (!m) return;
					if (!seg.availability) seg.availability = m.availability;
					if (!seg.seatClass) seg.seatClass = m.seatClass;
					if (!seg.bookingUrl) seg.bookingUrl = m.bookingUrl ?? (m.source === "12306" ? "https://www.12306.cn/index/" : undefined);
				};
				enrich(data.outbound);
				enrich(data.return);
				for (const alt of data.alternatives ?? []) enrich(alt);
			}
			transport = data;
			st.write("transport", "transport", summary, data);
			return summary;
		});
		const task = lookup
			? renderTransportLookupTask(state.request, selectOptionsForPrompt(lookup.outbound, "out"), selectOptionsForPrompt(lookup.ret, "ret"))
			: this.transportTask(state);
		// 列表模式不需要任何外部工具: 去掉工具 schema, 既省 token, 也避免模型误调用
		const runSpec = lookup ? { ...spec, tools: [] } : spec;
		await this.runLogged(state, runSpec, task, { action: lookup ? "交通选择 (代码检索)" : "交通规划" }, submission, signal, lookup ? { maxToolCalls: 0 } : undefined);
		const t = transport;
		if (!t) throw new Error("交通规划师没有提交有效方案");
		return t;
	}

	/**
	 * 列表模式的代码检索:
	 *   飞猪去程/返程 (火车 + 航班) + 12306 站码并行 → 12306 两端余票并行 → 合并去重。
	 * 只接受单段直达; 任一端少于 2 个选项时返回 undefined, 回退到带工具的交通 agent。
	 */
	private async lookupTransport(state: TripState, signal?: AbortSignal): Promise<{ outbound: TransportOption[]; ret: TransportOption[] } | undefined> {
		const r = state.request;
		if (!r.origin || !r.destination || !r.startDate || !r.endDate) return undefined;
		const t0 = Date.now();
		const counter = { n: 0 };
		// 两端各自限定出发时段, 避免默认排序 (以及 12306 的 3000 字截断) 只剩下清晨车次
		const OUT_HOURS = { start: 6, end: 12 };
		const RET_HOURS = { start: 15, end: 23 };
		const train = (origin: string, destination: string, depDate: string, hours: { start: number; end: number }) =>
			this.callToolResult(
				"fliggy__search_train",
				{ origin, destination, depDate, journeyType: 1, sortType: 6, depHourStart: hours.start, depHourEnd: hours.end },
				signal,
				counter,
			);
		const flight = (origin: string, destination: string, depDate: string, hours: { start: number; end: number }) =>
			this.callToolResult("fliggy__search_flight", { origin, destination, depDate, journeyType: 1, depHourStart: hours.start, depHourEnd: hours.end }, signal, counter);

		const [trainOut, trainRet, flightOut, flightRet, codeText] = await Promise.all([
			train(r.origin, r.destination, r.startDate, OUT_HOURS),
			train(r.destination, r.origin, r.endDate, RET_HOURS),
			flight(r.origin, r.destination, r.startDate, OUT_HOURS),
			flight(r.destination, r.origin, r.endDate, RET_HOURS),
			this.callTool("rail12306__get-station-code-of-citys", { citys: `${r.origin}|${r.destination}` }, signal, counter),
		]);
		const items = (res: { details?: unknown } | undefined) => fromFliggyItems((res?.details as { items?: unknown[] } | undefined)?.items);

		// 12306 余票: 有站码时并行查两端, 用 G 字头; 失败则只用飞猪结果
		let railOut: TransportOption[] = [];
		let railRet: TransportOption[] = [];
		const codes = parseStationCodes(codeText, r.origin, r.destination);
		if (codes.from && codes.to && codes.from !== codes.to) {
			const tickets = (date: string, fromStation: string, toStation: string, hours: { start: number; end: number }) =>
				this.callTool(
					"rail12306__get-tickets",
					{ date, fromStation, toStation, trainFilterFlags: "G", sortFlag: "startTime", earliestStartTime: hours.start, latestStartTime: hours.end },
					signal,
					counter,
				);
			const [outText, retText] = await Promise.all([
				tickets(r.startDate, codes.from, codes.to, OUT_HOURS),
				tickets(r.endDate, codes.to, codes.from, RET_HOURS),
			]);
			railOut = parseRailTickets(outText, r.startDate);
			railRet = parseRailTickets(retText, r.endDate);
		}

		const outbound = mergeTransportOptions(items(trainOut), items(flightOut), railOut);
		const ret = mergeTransportOptions(items(trainRet), items(flightRet), railRet);
		this.logPlannerRun(
			"交通检索 (代码)",
			`去程 ${outbound.length} 个选项, 返程 ${ret.length} 个${codes.from && codes.to ? ` (12306 ${railOut.length}/${railRet.length})` : " (无 12306 站码)"}`,
			counter.n,
			Date.now() - t0,
		);
		if (outbound.length < 2 || ret.length < 2) return undefined;
		return { outbound, ret };
	}

	private clearDerivedSections(state: TripState) {
		for (const k of ["destination", "accommodation", "itinerary", "budget", "review"] as const) {
			delete (state.sections as Record<string, unknown>)[k];
		}
	}

	/** 用交通结果初始化逐日路线; 第 1 天从到达站开始 */
	private initPlanFromTransport(state: TripState, t: TransportDataT, opts: { clear?: boolean } = {}) {
		// 重新开始路线时清掉派生分区, 避免旧路线/旧预算混入 (交通保留); batch 研究分支刚写的分区要保留
		if (opts.clear !== false) this.clearDerivedSections(state);
		const prev = state.plan;
		const range = computeDateRange(state.request.startDate!, state.request.endDate);
		state.initRoute(
			range.dates.map((d) => ({
				day: d.day,
				date: d.date,
				weekday: d.weekday,
				startPlace: "",
				startTime: "",
				stops: [],
				closed: false,
			})),
		);
		// initRoute 会新建 plan; 保留研究阶段已经确定的模式/候选池/酒店
		if (prev?.mode) state.plan!.mode = prev.mode;
		if (prev?.candidates) state.plan!.candidates = prev.candidates;
		if (prev?.hotelName) state.plan!.hotelName = prev.hotelName;
		if (prev?.seed !== undefined) state.plan!.seed = prev.seed;
		const out = t.outbound;
		const day1 = state.plan!.days[0]!;
		const arrive = hhmm(out.arriveAt);
		day1.startPlace = out.to;
		day1.startTime = arrive;
		state.appendStop({
			day: day1.day,
			date: day1.date,
			kind: "station",
			place: out.to,
			activity: "到达",
			start: arrive,
			end: arrive,
		});
		state.refreshBudget();
		this.queueReview(this.transportSegment(t));
		state.plan!.phase = "day";
	}

	// ---------------------------------------------------------------- 节点: 逐天

	/** 选出当前未结束的天, 确保起点; 决定本步走 活动 / 日终 / 选下一站 */
	private selectDayNode(): NodeUpdate {
		const state = this.state;
		const plan = state.plan!;
		const day = plan.days.every((d) => d.closed) ? undefined : (state.currentDay() ?? plan.days.find((d) => !d.closed));
		if (!day) {
			plan.phase = "finalize";
			return { result: this.progress(state, "所有天的路线已完成", "继续调用 plan_step 做最终预算总结") };
		}
		this.ensureDayStart(state, day);
		const cutoff = this.dayCutoff(state, day);
		// 固定活动 (漫展等) 优先排进当天的固定时段, 再安排其它景点
		const event = this.pendingEvent(state, day);
		const endNote = !event && this.shouldEndDay(state, day, cutoff) ? "当天时间/站点数已到上限" : undefined;
		return { day: day.day, cutoff, event, endNote };
	}

	private routeDay(s: PlanStepGraphStateT): RouteDay {
		const day = this.state.plan?.days.find((d) => d.day === s.day);
		if (!day || !s.cutoff) throw new Error("路线图状态缺少当天信息 (内部错误)");
		return day;
	}

	private pendingEvent(state: TripState, day: RouteDay): TripEvent | undefined {
		const done = new Set(state.plan?.eventKeys ?? []);
		return (state.request.events ?? []).find((e) => e.date === day.date && !done.has(`${e.date}:${e.name}`));
	}

	/** 固定活动日: 先派行程规划师算到场馆的通行, 再把活动作为固定时段写入路线 */
	private async attendEventNode(s: PlanStepGraphStateT, signal: AbortSignal | undefined): Promise<NodeUpdate> {
		const day = this.routeDay(s);
		const cutoff = s.cutoff!;
		const event = s.event!;
		const state = this.state;
		const plan = state.plan!;
		const current = plan.current!;
		const key = `${event.date}:${event.name}`;
		plan.eventKeys = plan.eventKeys ?? [];

		if (event.endTime && minutesOf(current.time) >= minutesOf(event.endTime)) {
			plan.eventKeys.push(key);
			state.addReview(
				[
					{
						severity: "critical",
						day: day.day,
						place: event.name,
						issue: `当前时间 ${current.time} 已过活动结束时间 ${event.endTime}`,
						suggestion: "需要改签/调整日期, 否则会错过活动",
					},
				],
				"固定活动",
			);
			return { result: this.progress(state, `第${day.day}天 已错过活动 ${event.name}`, "继续调用 plan_step") };
		}

		const target: LegTarget = {
			name: event.venue ?? event.name,
			location: event.location,
			kind: "event",
			startTime: event.startTime,
			endTime: event.endTime,
			ticketPrice: event.ticketPrice,
		};
		let leg: LegDataT | undefined;
		const submission = this.submission<LegDataT>("itinerary", LegData, (st, summary, data) => {
			this.normalizeLeg(current.time, data);
			leg = data;
			return summary;
		});
		await this.runLogged(
			state,
			this.spec("itinerary"),
			this.legTask(state, day, current.place, target, cutoff),
			{ action: `第${day.day}天 前往活动 ${event.name}`, day: day.day },
			submission,
			signal,
		);
		const l = leg;
		if (!l) throw new Error("行程规划师没有提交活动通勤方案");
		if (event.endTime && minutesOf(l.arriveAt) >= minutesOf(event.endTime)) {
			plan.eventKeys.push(key);
			state.addReview(
				[
					{
						severity: "critical",
						day: day.day,
						place: event.name,
						issue: `预计 ${l.arriveAt} 到达场馆, 已晚于活动结束时间 ${event.endTime}`,
						suggestion: "需要改签/调整活动日或交通",
					},
				],
				"固定活动",
			);
			return { result: this.progress(state, `第${day.day}天 到达活动 ${event.name} 时已结束`, "继续调用 plan_step") };
		}

		this.commitLeg(state, day, target, l);
		plan.eventKeys.push(key);
		state.syncItinerary();
		state.refreshBudget();
		this.queueReview(this.segmentText(state, day, current.place, target.name, l, `固定活动: ${event.name}`));
		return { result: this.progress(state, `第${day.day}天 前往并参加活动 ${event.name} (${l.arriveAt} 到达)`) };
	}

	/** 确保当天有起点站点和 current (第一天从到达站; 其它天从酒店/上一晚终点 09:00 出发) */
	private ensureDayStart(state: TripState, day: RouteDay) {
		const plan = state.plan!;
		if (day.stops.length === 0) {
			if (day.day === 1) {
				const out = state.get("transport")?.data.outbound;
				if (!out) throw new Error("缺少去程交通, 无法开始第一天");
				const at = hhmm(out.arriveAt);
				day.startPlace = out.to;
				day.startTime = at;
				state.appendStop({ day: day.day, date: day.date, kind: "station", place: out.to, activity: "到达", start: at, end: at });
				return;
			}
			const prev = plan.days[day.day - 2];
			const place = plan.hotelName ?? prev?.endPlace ?? "酒店";
			const kind: RouteStop["kind"] = plan.hotelName ? "hotel" : prev?.endPlace ? "station" : "hotel";
			day.startPlace = place;
			day.startTime = DAY_START;
			state.appendStop({ day: day.day, date: day.date, kind, place, activity: "出发", start: DAY_START, end: DAY_START });
			return;
		}
		if (!plan.current) {
			const last = day.stops.at(-1)!;
			plan.current = { day: day.day, place: last.place, time: last.end ?? last.start };
		}
	}

	/** 目的地研究员选下一站 (整个行程首站额外提交天气/美食); 也可以判断今天结束 */
	private async pickStopNode(s: PlanStepGraphStateT, signal: AbortSignal | undefined): Promise<NodeUpdate> {
		const day = this.routeDay(s);
		const cutoff = s.cutoff!;
		const state = this.state;
		const plan = state.plan!;
		const first = plan.scheduled.length === 0;
		const spec = this.spec("destination");

		let firstPick: StopFirstDataT | undefined;
		let pick: StopPickDataT | undefined;
		const submission = first
			? this.submission<StopFirstDataT>("destination", StopFirstData, (st, summary, data) => {
					this.validateAttraction(st, day, data.attraction);
					firstPick = data;
					return summary;
				})
			: this.submission<StopPickDataT>("destination", StopPickData, (st, summary, data) => {
					if (data.attraction) this.validateAttraction(st, day, data.attraction);
					else if (!data.endDay) throw new Error("必须返回 attraction, 或者用 endDay: true 表示今天结束");
					pick = data;
					return summary;
				});

		await this.runLogged(
			state,
			spec,
			this.destinationTask(state, day, cutoff, first),
			{ action: first ? `第${day.day}天 选择第一站` : `第${day.day}天 选择下一站`, day: day.day },
			submission,
			signal,
		);

		if (!first && pick?.endDay) return { endNote: "目的地研究员判断今天不再安排景点" };
		const attraction: Attraction | undefined = first ? firstPick?.attraction : pick?.attraction;
		if (!attraction) throw new Error("目的地研究员既没有返回景点, 也没有结束当天");
		return { attraction, firstPick };
	}

	/** 行程规划师算 当前位置 → 选中景点 的通行 (可插餐食); 到达过晚则转日终 */
	private async stopLegNode(s: PlanStepGraphStateT, signal: AbortSignal | undefined): Promise<NodeUpdate> {
		const day = this.routeDay(s);
		const cutoff = s.cutoff!;
		const attraction = s.attraction;
		if (!attraction) throw new Error("路线图状态缺少选中的景点 (内部错误)");
		const state = this.state;
		const current = { ...state.plan!.current! };

		let leg: LegDataT | undefined;
		const legSubmission = this.submission<LegDataT>("itinerary", LegData, (st, summary, data) => {
			this.normalizeLeg(current.time, data);
			leg = data;
			return summary;
		});
		await this.runLogged(
			state,
			this.spec("itinerary"),
			this.legTask(state, day, current.place, attraction, cutoff),
			{ action: `第${day.day}天 ${current.place}→${attraction.name}`, day: day.day },
			legSubmission,
			signal,
		);
		const l = leg;
		if (!l) throw new Error("行程规划师没有提交这一段通行方案");

		if (minutesOf(l.arriveAt) > minutesOf(cutoff) + LATE_GRACE_MIN) {
			state.addReview(
				[
					{
						severity: "warning",
						day: day.day,
						place: attraction.name,
						issue: `按当前路线到达 ${attraction.name} 的时间是 ${l.arriveAt}, 已超过当天结束时间 ${cutoff}`,
						suggestion: "已提前结束当天; 如需游览可调整前面景点或顺序",
					},
				],
				"路线调整",
			);
			return { endNote: `到达 ${attraction.name} 过晚, 提前结束当天` };
		}

		const target: LegTarget = {
			name: attraction.name,
			location: attraction.location,
			kind: "sight",
			suggestedHours: attraction.suggestedHours,
			ticketPrice: attraction.ticketPrice,
		};
		this.commitLeg(state, day, target, l);
		this.commitDestination(state, s.firstPick, attraction);

		state.syncItinerary();
		state.refreshBudget();
		this.queueReview(this.segmentText(state, day, current.place, attraction.name, l));
		return { result: this.progress(state, `第${day.day}天: ${current.place} → ${attraction.name} (${l.arriveAt} 到达)`) };
	}

	/** 日终: 回酒店 (首次需选酒店) 或去车站; 算最后一段通行并关闭当天 */
	private async dayEndNode(s: PlanStepGraphStateT, signal: AbortSignal | undefined): Promise<NodeUpdate> {
		const day = this.routeDay(s);
		const cutoff = s.cutoff!;
		const note = s.endNote ?? "结束当天";
		const state = this.state;
		const plan = state.plan!;
		const current = plan.current!;

		const existingHotel = state.get("accommodation")?.data;
		const ret = state.get("transport")?.data.return;
		const last = day.day === plan.days.length;

		// 日终的常见情况是确定的: 最后一天有返程 → 车站; 非最后一天已有酒店 → 回酒店。
		// 这两种情况不再额外调用一次目的地研究员, 省掉一次 LLM + 酒店搜索; 其余情况 (首日选酒店/无返程/夜间交通) 仍交给专家。
		const codeChoice: DayEndDataT | undefined =
			last && ret
				? { endAt: "station", reason: "最后一天赶返程" }
				: !last && existingHotel
					? { endAt: "hotel", reason: "回已选酒店" }
					: undefined;

		let c: DayEndDataT | undefined = codeChoice;
		if (codeChoice) {
			state.logAgentRun({
				id: `${Date.now()}-planner`,
				at: Date.now(),
				phase: plan.phase,
				day: day.day,
				action: `第${day.day}天 日终(代码)`,
				agent: "planner",
				task: "日终快速路径: 不调用子 agent",
				summary: codeChoice.endAt === "hotel" ? `回 ${existingHotel?.recommended.name ?? "酒店"}` : `前往 ${ret?.from ?? "车站"}`,
				durationMs: 0,
				llmTurns: 0,
				toolCalls: 0,
				toolMs: 0,
			});
		} else {
			let choice: DayEndDataT | undefined;
			const submission = this.submission<DayEndDataT>("accommodation", DayEndData, (st, summary, data) => {
				const existing = st.get("accommodation");
				if (data.endAt === "hotel") {
					if (!existing && !data.hotel) throw new Error("选酒店时必须给出 hotel 信息 (area/recommended)");
					if (!existing && state.request.startDate === state.request.endDate) throw new Error("当日往返不需要住宿, 请选择 station");
				}
				choice = data;
				return summary;
			});
			await this.runLogged(
				state,
				this.spec("destination"),
				this.dayEndTask(state, day, cutoff, note),
				{ action: `第${day.day}天 日终选择`, day: day.day },
				submission,
				signal,
			);
			c = choice;
		}
		if (!c) throw new Error("目的地研究员没有提交日终选择");

		let target: LegTarget;
		if (c.endAt === "hotel") {
			if (existingHotel) {
				target = { name: existingHotel.recommended.name, location: existingHotel.recommended.location, kind: "hotel" };
			} else {
				this.commitHotel(state, c.hotel!);
				target = { name: c.hotel!.recommended.name, location: c.hotel!.recommended.location, kind: "hotel" };
			}
		} else {
			target = { name: ret?.from ?? `${state.request.destination ?? ""}站`, kind: "station" };
		}

		let leg: LegDataT | undefined;
		const legSubmission = this.submission<LegDataT>("itinerary", LegData, (st, summary, data) => {
			this.normalizeLeg(current.time, data);
			leg = data;
			return summary;
		});
		await this.runLogged(
			state,
			this.spec("itinerary"),
			this.legTask(state, day, current.place, target, cutoff),
			{ action: `第${day.day}天 ${current.place}→${target.name}`, day: day.day },
			legSubmission,
			signal,
		);
		const l = leg;
		if (!l) throw new Error("行程规划师没有提交日终通行方案");

		this.commitLeg(state, day, target, l);
		state.syncItinerary();
		state.refreshBudget();
		this.queueReview(this.segmentText(state, day, current.place, target.name, l, `日终: ${c.reason}`));
		state.finishDay(day.day, target.name, l.arriveAt);

		const allDone = plan.days.every((d) => d.closed);
		return {
			result: this.progress(
				state,
				`第${day.day}天结束: 前往${target.name} (${c.endAt})`,
				allDone ? "所有天已完成, 继续调用 plan_step 做最终预算总结" : "继续调用 plan_step 进入下一天",
			),
		};
	}

	// ---------------------------------------------------------------- batch: 研究阶段 (LangGraph 并行分支)

	/** 分支 1: 交通。reset_plan(scope=route) 保留的去程直接复用 */
	private async researchTransportNode(signal?: AbortSignal): Promise<NodeUpdate> {
		if (this.state.get("transport")?.data.outbound) return {};
		await this.runTransport(signal);
		return {};
	}

	/**
	 * 分支 2: 候选景点池。
	 *  1) 代码并行调用飞猪 search_poi (按偏好类别, 带噪声) 和天气 —— 飞猪景点自带坐标/等级/类别;
	 *  2) LLM 只从列表里挑选并标注游玩时长/门票/闭馆日 (不调用工具, 1 轮);
	 *  3) 坐标解析: 飞猪结果 → 缓存钩子 → 高德兜底。
	 */
	private async researchCandidatesNode(signal?: AbortSignal): Promise<NodeUpdate> {
		const state = this.state;
		const plan = state.plan!;
		const r = state.request;
		const city = r.destination ?? "";
		const range = computeDateRange(r.startDate!, r.endDate);

		// 1) 飞猪景点 (与酒店分支共享同一次检索) + 天气并行。
		//    天气 (Open-Meteo) 常要 8~11s, 而景点检索约 2.5s: 模型最多再等 1.5s, 没到就先开始, 天气到达后由代码补写
		const weatherPromise = this.callTool("get_weather_outlook", { city, startDate: range.startDate, endDate: range.endDate }, signal);
		const { pois, geo } = await this.getResearchPois(signal);
		const weatherText = await Promise.race([weatherPromise, new Promise<undefined>((res) => setTimeout(() => res(undefined), 1500))]);

		// 2) LLM 挑选 + 标注; 有足够飞猪景点时不允许它再查工具
		let picked: CandidatesDataT | undefined;
		let pickedSummary = "";
		const submission = this.submission<CandidatesDataT>("destination", CandidatesData, (_st, summary, data) => {
			picked = data;
			pickedSummary = summary;
			return summary;
		});
		const enough = pois.length >= 5;
		// 列表模式不再下发任何外部工具 schema, 避免模型误调 search_hotel 等 (只会在被拦截时多烧一轮)
		const candidateSpec = this.spec("destination");
		await this.runLogged(
			state,
			enough ? { ...candidateSpec, tools: [] } : candidateSpec,
			this.candidatesTask(state, enough ? pois : [], weatherText, enough ? geo : undefined),
			{ action: "候选景点池" },
			submission,
			signal,
			{ maxToolCalls: enough ? 0 : undefined },
		);
		const data = picked as CandidatesDataT | undefined;
		if (!data) throw new Error("目的地研究员没有提交候选景点池");
		// 用户自定义景点必须进入候选池: 模型漏选时由代码补上 (后续统一做坐标解析)
		for (const name of r.customAttractions ?? []) {
			const key = name.trim();
			if (!key || data.attractions.some((a) => a.name.includes(key) || key.includes(a.name))) continue;
			const poi = pois.find((p) => p.name.includes(key) || key.includes(p.name));
			data.attractions.push({
				name: poi?.name ?? key,
				suggestedHours: 2,
				ticketPrice: 0,
				priority: "recommended",
				...(poi?.location ? { location: poi.location } : {}),
				...(poi?.category ? { category: poi.category } : {}),
			});
		}
		if (!weatherText) {
			// 模型是按常识估的天气; 实时/气候数据此时一般已经返回, 以数据为准
			const info = weatherInfoFromTool(await weatherPromise);
			if (info) data.weather = info;
		}

		// 3) 坐标: 飞猪 → 缓存 → 高德
		const t1 = Date.now();
		const geoCalls = { n: 0 };
		const seen = new Set<string>();
		const unique = data.attractions.filter((a) => {
			const k = a.name.trim();
			if (seen.has(k)) return false;
			seen.add(k);
			return true;
		});
		const sources = { fliggy: 0, other: 0 };
		const attractions = await Promise.all(
			unique.map(async (a) => {
				const m = matchPoi(a.name, pois);
				if (m?.location) {
					sources.fliggy++;
					return { ...a, location: m.location };
				}
				if (a.location) return a;
				sources.other++;
				return { ...a, location: await this.geocode(a.name, city, signal, geoCalls) };
			}),
		);
		this.logPlannerRun(
			"候选景点坐标解析",
			`${attractions.filter((a) => a.location).length}/${attractions.length} 个有坐标 (飞猪 ${sources.fliggy}, 缓存/高德 ${sources.other})`,
			geoCalls.n,
			Date.now() - t1,
		);
		// 大景区补出入口: 飞猪对 "西湖风景名胜区" 只给一个西南角坐标 (龙井路 1 号, 酒店公交约 100 分钟);
		// 高德地理编码常返回多个点 (湖滨/北山路), 一起作为出入口, 排程时取离当前位置/下一站最近的
		const large = attractions.filter((a) => isLargeArea(a)).sort((x, y) => y.suggestedHours - x.suggestedHours).slice(0, 4);
		const t2 = Date.now();
		const entranceCalls = { n: 0 };
		const withEntrances = await Promise.all(attractions.map((a) => (large.includes(a) ? this.addEntrances(a, city, signal, entranceCalls) : a)));
		if (large.length) {
			this.logPlannerRun(
				"大景区出入口",
				withEntrances
					.filter((a) => a.entrances?.length)
					.map((a) => `${a.name} +${a.entrances!.length}`)
					.join("、") || "无新增出入口",
				entranceCalls.n,
				Date.now() - t2,
			);
		}
		// 坐标几乎相同的候选只保留第一个 (例如 "灵隐飞来峰" 与 "飞来峰造像")
		const distinct = withEntrances.filter((a, i) => !withEntrances.slice(0, i).some((b) => sameSpot(a.location, b.location)));
		plan.candidates = distinct;
		state.write("destination", "destination", `候选景点池 ${distinct.length} 个。${pickedSummary}`, {
			attractions: distinct,
			weather: data.weather,
			foods: data.foods,
			tips: data.tips,
		});
		return {};
	}

	/** 飞猪景点检索 (按偏好类别, 带噪声) + 城市范围过滤 + 片区估算; 同一研究阶段只做一次 */
	private getResearchPois(signal?: AbortSignal): Promise<ResearchPois> {
		this.researchShared ??= (async () => {
			const state = this.state;
			const plan = state.plan!;
			const r = state.request;
			const city = r.destination ?? "";
			const random = { rng: createRng(deriveSeed(plan.seed ?? 0, "candidates")), noise: planNoise };
			const t0 = Date.now();
			const counter = { n: 0 };
			const custom = [...new Set((r.customAttractions ?? []).map((s) => s.trim()).filter(Boolean))].slice(0, 6);
			const cats = poiSearchPlan(r.preferences, 4, random);
			// 用户自定义景点与常规类别并行检索; 自定义景点作为片区锚点, 常规检索负责补充候选
			const [customLists, lists] = await Promise.all([
				Promise.all(custom.map((name) => this.searchPois(city, undefined, signal, counter, name))),
				Promise.all(cats.map((category) => this.searchPois(city, category, signal, counter))),
			]);
			for (let i = 0; i < custom.length; i++) {
				if (customLists[i]!.length) continue;
				const location = await this.geocode(custom[i]!, city, signal, counter);
				if (location) customLists[i] = [{ name: custom[i]!, location }];
			}
			let merged = filterNearCity(mergePois([...customLists, ...lists]));
			// 自定义锚点周边 3km 再搜一轮景点, 让片区不只依赖同类别检索
			let nearbyCount = 0;
			if (custom.length) {
				const anchors = custom
					.map((name) => merged.find((p) => p.location && (p.name === name || p.name.includes(name) || name.includes(p.name))))
					.filter((p): p is SourcePoi & { location: string } => !!p?.location)
					.slice(0, 6);
				const around = await Promise.all(
					anchors.map(async (p) => {
						const text = await this.callTool(
							"amap__maps_around_search",
							{ keywords: "景点", location: p.location, radius: "3000" },
							signal,
							counter,
						);
						return parseAmapPois(text ?? "");
					}),
				);
				// 周边搜索默认不带坐标; 取每锚点前 2 个非子景点/非重复的 POI, 用 search_detail 补坐标
				const seenNear = new Set(merged.map((p) => p.name));
				const nearby: SourcePoi[] = [];
				for (let i = 0; i < anchors.length && nearby.length < 6; i++) {
					const anchorName = anchors[i]!.name;
					let taken = 0;
					for (const p of around[i] ?? []) {
						if (!p.id || !p.name || p.name.includes("-")) continue;
						if (p.name.includes(anchorName) || anchorName.includes(p.name) || seenNear.has(p.name)) continue;
						const detail = await this.callTool("amap__maps_search_detail", { id: p.id }, signal, counter);
						const info = detail ? parseAmapPoiDetail(detail) : undefined;
						if (!info?.location) continue;
						seenNear.add(info.name);
						nearby.push({ name: info.name, location: info.location, address: p.address, category: "周边景点" });
						taken++;
						if (taken >= 2 || nearby.length >= 6) break;
					}
				}
				nearbyCount = nearby.length;
				if (nearby.length) merged = filterNearCity(mergePois([merged, nearby]));
			}
			// 噪声: 打乱给 LLM 的顺序, 避免它总是挑列表前几个
			const pois = random.noise > 0 ? shuffle(merged, random.rng) : merged;
			await Promise.all(
				pois
					.filter((x) => x.location)
					.map((x) =>
						safeCacheSet(this.poiCache, {
							city,
							name: x.name,
							location: x.location!,
							address: x.address,
							category: x.category,
							poiLevel: x.poiLevel,
							poiId: x.poiId,
							source: "fliggy",
							updatedAt: Date.now(),
						}),
					),
			);
			// 代码估算景点之间的物理距离并分片区 (不调用外部服务), 给候选挑选和酒店选址用
			const geo = summarizeGeo(pois, { anchors: custom });
			this.logPlannerRun(
				"飞猪景点检索",
				`${pois.length} 个景点, ${geo.areas.length} 个片区${custom.length ? `, 自定义锚点 ${custom.length}${nearbyCount ? ` + 周边 ${nearbyCount}` : ""}` : ""}${geo.outliers.length ? `, 远郊 ${geo.outliers.join("、")}` : ""} (类别: ${cats.map((c) => c ?? "综合").join("/")}; 种子 ${plan.seed}; 噪声 ${random.noise})`,
				counter.n,
				Date.now() - t0,
			);
			return { pois, geo };
		})();
		// 失败时允许下次重试
		this.researchShared.catch(() => {
			this.researchShared = undefined;
		});
		return this.researchShared;
	}

	/** 大景区: 用高德地理编码的全部结果 (8km 内) 作为额外出入口 */
	private async addEntrances(a: Attraction, city: string, signal?: AbortSignal, counter?: { n: number }): Promise<Attraction> {
		const text = await this.callTool("amap__maps_geo", { address: a.name, ...(city ? { city } : {}) }, signal, counter);
		if (!text) return a;
		const main = a.location;
		const pts = parseAmapGeoAll(text).filter((x) => x !== main && (!main || (haversineKm(main, x) ?? 99) <= 8));
		const distinct = pts.filter((x, i) => !pts.slice(0, i).some((y) => (haversineKm(x, y) ?? 0) < 0.5) && !(main && (haversineKm(main, x) ?? 0) < 0.5));
		return distinct.length ? { ...a, location: main ?? distinct[0], entrances: distinct.slice(0, 3) } : a;
	}

	/** 代码调用飞猪 search_poi; 从 details.items 读完整列表 (给 LLM 的文本只有 8 条) */
	private async searchPois(city: string, category: string | undefined, signal?: AbortSignal, counter?: { n: number }, keyword?: string): Promise<SourcePoi[]> {
		const r = await this.callToolResult(
			"fliggy__search_poi",
			{ cityName: city, ...(category ? { category } : {}), ...(keyword ? { keyword } : {}) },
			signal,
			counter,
		);
		if (!r) return [];
		const items = (r.details as { items?: unknown[] } | undefined)?.items;
		return items ? parseFliggyPois({ itemList: items }) : parseFliggyPois(r.text);
	}

	/** 分支 3: 多日行程先选好酒店, 日终直接回酒店; 失败不阻断 (当天日终再选) */
	private async researchHotelNode(signal?: AbortSignal): Promise<NodeUpdate> {
		const r = this.state.request;
		if (!r.endDate || r.endDate === r.startDate) return {};
		try {
			await this.pickHotel(signal, { byAreas: true });
		} catch (err) {
			if (signal?.aborted) throw err;
			this.state.addReview(
				[{ severity: "info", issue: `酒店预选未完成: ${(err as Error).message}`, suggestion: "第 1 天日终会重新选择酒店" }],
				"酒店预选",
			);
		}
		return {};
	}

	/**
	 * 选酒店。byAreas 时: 等共享景点检索 (约 3s) → 选景点最密集的片区为锚点 → 代码调用飞猪 search_hotel (带坐标/价格)
	 * → LLM 只从列表里挑 (不调用工具)。检索失败或结果太少时退回让 LLM 自己搜。
	 */
	private async pickHotel(signal?: AbortSignal, opts: { byAreas?: boolean } = {}): Promise<AccommodationData | undefined> {
		const state = this.state;
		let hotels: SourceHotel[] = [];
		let anchor: HotelAnchor | undefined;
		if (opts.byAreas) {
			const t0 = Date.now();
			const counter = { n: 0 };
			try {
				const { geo, pois } = await this.getResearchPois(signal);
				const byName = new Map(pois.map((x) => [x.name, x]));
				const customSet = new Set(this.state.request.customAttractions ?? []);
				const isCustom = (n: string) => [...customSet].some((p) => n.includes(p) || p.includes(n));
				anchor = pickHotelAnchor(
					geo,
					(n) => (({ 5: 3, 4: 2 })[byName.get(n)?.poiLevel ?? 0] ?? 1) + (isCustom(n) ? 2 : 0),
					(n) => byName.get(n)?.location,
				);
				if (anchor) hotels = await this.searchHotels(anchor.poiName, signal, counter);
			} catch (err) {
				if (signal?.aborted) throw err;
			}
			this.logPlannerRun(
				"酒店检索 (按景点片区)",
				anchor ? `锚点 片区${anchor.area.id} ${anchor.poiName}; ${hotels.length} 家酒店` : "无可用片区, 退回 LLM 搜索",
				counter.n,
				Date.now() - t0,
			);
		}
		const fromList = hotels.filter((h) => h.location).length >= 3;
		let choice: HotelChoiceT | undefined;
		const submission = this.submission<HotelChoiceT>("accommodation", HotelChoice, (_st, summary, data) => {
			choice = data;
			return summary;
		});
		const hotelSpec = this.spec("destination");
		await this.runLogged(
			state,
			fromList ? { ...hotelSpec, tools: [] } : hotelSpec,
			fromList ? this.hotelPickTask(state, hotels, anchor!) : this.hotelTask(state),
			{ action: "选择酒店" },
			submission,
			signal,
			{ maxToolCalls: fromList ? 0 : undefined },
		);
		const c = choice as HotelChoiceT | undefined;
		if (!c) throw new Error("目的地研究员没有提交酒店");
		// 按名称补坐标 (列表里有)
		const attach = <H extends { name: string; location?: string }>(h: H): H => {
			if (h.location) return h;
			const m = hotels.find((x) => x.name === h.name) ?? hotels.find((x) => x.name.includes(h.name) || h.name.includes(x.name));
			return m?.location ? { ...h, location: m.location } : h;
		};
		this.commitHotel(state, { ...c, recommended: attach(c.recommended), alternatives: c.alternatives?.map(attach) });
		return state.get("accommodation")?.data;
	}

	private async searchHotels(poiName: string, signal?: AbortSignal, counter?: { n: number }): Promise<SourceHotel[]> {
		const r = this.state.request;
		const range = computeDateRange(r.startDate!, r.endDate);
		const res = await this.callToolResult(
			"fliggy__search_hotel",
			{ destName: r.destination ?? "", poiName, checkInDate: range.startDate, checkOutDate: range.endDate },
			signal,
			counter,
		);
		if (!res) return [];
		const items = (res.details as { items?: unknown[] } | undefined)?.items;
		return items ? parseFliggyHotels({ itemList: items }) : parseFliggyHotels(res.text);
	}

	/**
	 * 汇合后按候选景点分布重排酒店: 在推荐/备选中选 "到各候选景点的平均估算通勤" 最短的,
	 * 价格不超过原推荐 1.3 倍且至少省 5 分钟才换。返回说明文字 (未换时 undefined)。
	 */
	private rerankHotel(state: TripState): string | undefined {
		const acc = state.get("accommodation")?.data;
		const cands = state.plan?.candidates ?? [];
		if (!acc || cands.length < 3) return undefined;
		const options = [acc.recommended, ...(acc.alternatives ?? [])].filter((h) => h.location);
		if (options.length < 2 || !acc.recommended.location) return undefined;
		const weight = { must: 1, recommended: 1, optional: 0.5 } as const;
		const cost = (loc: string) => {
			let sum = 0;
			let w = 0;
			for (const c of cands) {
				const km = closestPair([loc], accessPoints(c)).km;
				if (km === undefined) continue;
				sum += estimateLeg(km).minutes * weight[c.priority];
				w += weight[c.priority];
			}
			return w ? sum / w : Infinity;
		};
		const base = cost(acc.recommended.location);
		const best = options
			.filter((h) => h.pricePerNight <= acc.recommended.pricePerNight * 1.3)
			.map((h) => ({ h, c: cost(h.location!) }))
			.sort((x, y) => x.c - y.c)[0];
		if (!best || best.h.name === acc.recommended.name || base - best.c < 5) return undefined;
		this.commitHotel(state, {
			area: acc.area,
			recommended: best.h,
			alternatives: [acc.recommended, ...(acc.alternatives ?? []).filter((h) => h.name !== best.h.name)],
		});
		return `按候选景点分布改选酒店 ${best.h.name} (到景点平均通勤 ${Math.round(base)}→${Math.round(best.c)} 分钟, ¥${best.h.pricePerNight}/晚)`;
	}

	/** 汇合: 三个研究分支都完成后初始化逐日路线 */
	private initRouteNode(): NodeUpdate {
		const state = this.state;
		const t = state.get("transport")?.data;
		if (!t?.outbound) throw new Error("交通规划师没有提交有效方案");
		this.initPlanFromTransport(state, t, { clear: false });
		const t0 = Date.now();
		const reranked = this.rerankHotel(state);
		if (reranked) {
			this.logPlannerRun("酒店重排 (按候选景点)", reranked, 0, Date.now() - t0);
			state.addReview([{ severity: "info", issue: reranked, suggestion: "原推荐酒店保留为备选" }], "酒店选址");
		}
		const n = state.plan!.candidates?.length ?? 0;
		const hotel = state.get("accommodation")?.data.recommended.name;
		return {
			result: this.progress(
				state,
				`研究完成 (并行): 去程 ${t.outbound.number} ${t.outbound.from}→${t.outbound.to} ${hhmm(t.outbound.arriveAt)}; 候选景点 ${n} 个; 酒店 ${hotel ?? "未定"}`,
				"继续调用 plan_step, 每次排完一整天",
			),
		};
	}

	// ---------------------------------------------------------------- batch: 逐天排程 (代码)

	/**
	 * 一次排完一整天: 代码从候选池按坐标/优先级/闭馆/开放时间选点排序,
	 * 再直接调用高德并行算各段通行、就近找餐厅, 生成时间线。不调用 LLM。
	 */
	private async scheduleDayNode(s: PlanStepGraphStateT, signal: AbortSignal | undefined): Promise<NodeUpdate> {
		const day = this.routeDay(s);
		const cutoff = s.cutoff!;
		const state = this.state;
		const plan = state.plan!;
		const city = state.request.destination;
		const t0 = Date.now();
		const counter = { n: 0 };
		const transport = state.get("transport")?.data;
		const lastDay = day.day === plan.days.length;
		const startPlace = plan.current?.place ?? day.startPlace;
		const start: Point = {
			place: startPlace,
			location: day.stops.at(-1)?.location ?? this.knownLocation(state, startPlace) ?? (await this.geocode(startPlace, city, signal, counter)),
			time: plan.current?.time ?? day.startTime,
		};
		let hadLunch = day.stops.some((x) => x.kind === "meal" && minutesOf(x.start) < minutesOf("15:00"));
		let hadDinner = day.stops.some((x) => x.kind === "meal" && minutesOf(x.start) >= minutesOf("16:00"));

		// 1) 日终目标 (先确定, 选点时要考虑回程): 最后一天 (或当日往返) → 车站; 其它天 → 酒店 (研究阶段没选成时现在补选)
		let end: LegTarget;
		if (lastDay || state.request.startDate === state.request.endDate) {
			const name = transport?.return?.from ?? transport?.outbound.to ?? `${city ?? ""}站`;
			end = { name, kind: "station", location: this.knownLocation(state, name) ?? (await this.geocode(name, city, signal, counter)) };
		} else {
			const hotel = state.get("accommodation")?.data ?? (await this.pickHotel(signal));
			if (!hotel) throw new Error("没有可用的酒店");
			end = {
				name: hotel.recommended.name,
				kind: "hotel",
				location: hotel.recommended.location ?? (await this.geocode(hotel.recommended.name, city, signal, counter)),
			};
		}

		const entries: TimelineEntry[] = [];
		let now = start.time;
		let from: Point = start;
		/** origin: 实际出发的出口 (大景区可从离目标最近的出口离开); options: 目标的出入口集合 */
		const push = (target: LegTarget, leg: RoutedLeg, origin?: string, options?: string[]) => {
			const timing = this.timeStop(now, leg, target, { hadLunch, hadDinner, cutoff });
			entries.push({ target, leg, from: { ...from, location: origin ?? from.location }, ...timing });
			hadLunch ||= timing.mealWindow === "lunch";
			hadDinner ||= timing.mealWindow === "dinner";
			now = timing.end;
			from = { place: target.name, location: target.location, time: now, options };
		};
		const exits = () => from.options ?? (from.location ? [from.location] : []);

		// 2) 固定活动 (若有): 作为当天第一个目标; 之后从场馆继续排
		const event = s.event;
		if (event) {
			plan.eventKeys = [...(plan.eventKeys ?? []), `${event.date}:${event.name}`];
			if (event.endTime && minutesOf(start.time) >= minutesOf(event.endTime)) {
				state.addReview(
					[
						{
							severity: "critical",
							day: day.day,
							place: event.name,
							issue: `当前时间 ${start.time} 已过活动结束时间 ${event.endTime}`,
							suggestion: "需要改签/调整日期, 否则会错过活动",
						},
					],
					"固定活动",
				);
			} else {
				const venue = event.venue ?? event.name;
				const location = event.location ?? (await this.geocode(venue, city, signal, counter));
				const target: LegTarget = { name: venue, location, kind: "event", startTime: event.startTime, endTime: event.endTime, ticketPrice: event.ticketPrice };
				push(target, await this.routeLeg(start.location, location, city, signal, counter));
			}
		}

		// 3) 逐个选点 + 真实通行校验: 估算选出下一站 → 查高德 → 放得下就确定, 放不下只排除这一个再选
		//    (一次性按估算选完再截断时, 实测一个远景点会把当天剩下的安排全部砍掉)
		const rng = createRng(deriveSeed(plan.seed ?? 0, `day${day.day}`));
		const maxStops = Math.max(1, planProfile.maxStopsPerDay - 1 - (event ? 1 : 0));
		const excluded: string[] = [];
		const preferred = new Set(state.request.customAttractions ?? []);
		let sightCount = 0;
		for (let attempt = 0; sightCount < maxStops && attempt < maxStops + 4; attempt++) {
			const taken = [...plan.scheduled, ...entries.map((e) => e.target.name), ...excluded];
			const [pick] = pickDayStops(
				plan.candidates ?? [],
				{ place: from.place, location: from.location, locations: from.options, time: now, cutoff, weekday: day.weekday, maxStops: 1, hadLunch, hadDinner, endLocation: end.location },
				taken,
				{ rng, noise: planNoise },
				preferred,
				this.forcedForDay,
			);
			if (!pick) break;
			const a = pick.attraction;
			// 大景区: 从当前出口集合到目标出入口集合中最近的一对
			const pair = closestPair(exits(), accessPoints(a));
			const target: LegTarget = { name: a.name, location: pair.to ?? a.location, kind: "sight", suggestedHours: a.suggestedHours, ticketPrice: a.ticketPrice, openHours: a.openHours };
			const leg = await this.routeLeg(pair.from ?? from.location, target.location, city, signal, counter);
			const timing = this.timeStop(now, leg, target, { hadLunch, hadDinner, cutoff });
			const visitMin = Math.round(a.suggestedHours * 60);
			// 跨过整个午饭时段的长时间游览 (如西湖 10:40-15:40): 拆成 上半程 → 景区附近午餐 → 继续游览 (门票只计一次)
			const splitLunch = !hadLunch && !timing.mealWindow && minutesOf(timing.arriveAt) < minutesOf("11:30") && minutesOf(timing.arriveAt) + visitMin > minutesOf("13:30");
			const firstHalf = splitLunch ? Math.max(60, minutesOf("12:00") - minutesOf(timing.arriveAt)) : visitMin;
			const projected = splitLunch ? addMinutes(timing.arriveAt, visitMin + MEAL_MINUTES + MEAL_WALK_MIN) : timing.end;
			const hours = parseOpenHours(a.openHours);
			const exit = end.location ? closestPair(accessPoints(a), [end.location]).from : target.location;
			if (
				minutesOf(projected) > minutesOf(cutoff) ||
				exceedsReturn(projected, exit, end.location, cutoff) ||
				// 闭园前游完 (真实通行可能比估算慢)
				(hours && minutesOf(projected) > minutesOf(hours[1]))
			) {
				excluded.push(a.name);
				continue;
			}
			if (splitLunch && firstHalf < visitMin) {
				push({ ...target, suggestedHours: firstHalf / 60 }, leg, pair.from, accessPoints(a));
				const stay: RoutedLeg = { mode: "walk", minutes: 0, distanceKm: 0, costPerPerson: 0, detail: "景区内" };
				push({ ...target, suggestedHours: (visitMin - firstHalf) / 60, ticketPrice: 0, openHours: undefined, activity: "继续游览" }, stay, target.location, accessPoints(a));
			} else {
				push(target, leg, pair.from, accessPoints(a));
			}
			sightCount++;
		}
		if (excluded.length) {
			state.addReview(
				[{ severity: "info", day: day.day, place: excluded.join("、"), issue: `实际通行较慢, 当天改选其他景点 (未安排: ${excluded.join("、")})`, suggestion: "如需游览可安排到其他天" }],
				"路线调整",
			);
		}

		// 4) 日终: 回酒店 / 去车站
		const endPair = closestPair(exits(), end.location ? [end.location] : []);
		push(end, await this.routeLeg(endPair.from ?? from.location, end.location, city, signal, counter), endPair.from);

		// 6) 并行就近找餐厅
		const foods = state.get("destination")?.data.foods ?? [];
		const costs = foods.map((f) => f.avgCostPerPerson).filter((n): n is number => typeof n === "number" && n > 0);
		const mealCost = costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) / costs.length) : 60;
		await Promise.all(
			entries
				.filter((e) => e.meal)
				.map(async (e) => {
					const text = e.from.location
						? await this.callTool("amap__maps_around_search", { keywords: "餐厅", location: e.from.location, radius: "800" }, signal, counter)
						: undefined;
					const poi = text ? parseAmapFirstPoi(text) : undefined;
					e.meal!.place = poi?.name ?? `${e.from.place}附近餐厅`;
					e.meal!.location = poi?.location ?? e.from.location;
					e.meal!.costPerPerson = mealCost;
				}),
		);

		// 7) 写入路线 (复用 commitLeg: 餐食/通行/站点拆分与逐步模式一致)
		for (const e of entries) {
			const legData: LegDataT = {
				mode: e.leg.mode,
				minutes: Math.max(0, minutesOf(e.arriveAt) - minutesOf(e.depart)) + (e.meal ? minutesOf(e.meal.end) - minutesOf(e.meal.start) + MEAL_WALK_MIN : 0),
				transitMinutes: e.meal ? MEAL_WALK_MIN : e.leg.minutes,
				distanceKm: e.leg.distanceKm,
				costPerPerson: e.leg.costPerPerson,
				detail: e.leg.detail,
				arriveAt: e.arriveAt,
				meal: e.meal ? { ...e.meal } : undefined,
			};
			this.commitLeg(state, day, e.target, legData);
		}
		const last = entries.at(-1)!;
		state.finishDay(day.day, last.target.name, last.arriveAt);
		this.syncBatchDestination(state);
		state.syncItinerary();
		state.refreshBudget();
		this.logPlannerRun(`第${day.day}天 代码排程`, entries.map((e) => e.target.name).join(" → "), counter.n, Date.now() - t0, day.day);
		this.queueReview(this.dayText(state, day));

		const allDone = plan.days.every((d) => d.closed);
		// 最后一天排完直接进入收尾阶段, 省掉一次只做 "切换阶段" 的 plan_step (含一轮编排者 LLM)
		if (allDone) plan.phase = "finalize";
		const sights = entries.filter((e) => e.target.kind === "sight" || e.target.kind === "event").map((e) => e.target.name);
		return {
			result: this.progress(
				state,
				`第${day.day}天排程完成: ${sights.join(" → ") || "无景点"} → ${last.target.name} (${last.arriveAt})`,
				allDone ? "所有天已完成, 继续调用 plan_step 做最终预算总结" : "继续调用 plan_step 排下一天",
			),
		};
	}

	/**
	 * 计算一段 "当前 → 目标" 的时间: 饭点先就近用餐, 景点等开门, 活动按固定时段。
	 * 去车站时不插入会导致赶不上车的餐 (cutoff = 发车 - 120)。
	 */
	private timeStop(
		now: string,
		leg: RoutedLeg,
		target: LegTarget,
		ctx: { hadLunch: boolean; hadDinner: boolean; cutoff: string },
	): Pick<TimelineEntry, "depart" | "arriveAt" | "end" | "meal" | "mealWindow"> {
		const visit = target.kind === "sight" ? Math.round((target.suggestedHours ?? 0) * 60) : 0;
		let depart = now;
		let meal: TimelineEntry["meal"];
		let mealWindow: TimelineEntry["mealWindow"];
		if (target.kind !== "event") {
			const span = leg.minutes + visit;
			// 回酒店若在傍晚之后到达, 先吃晚饭再回 (否则当晚没有晚餐)
			const dinnerBeforeHotel =
				target.kind === "hotel" && minutesOf(addMinutes(now, leg.minutes)) >= minutesOf("17:00") && minutesOf(now) <= minutesOf(DINNER.latest);
			const window =
				!ctx.hadLunch && needsMeal(now, span, LUNCH)
					? "lunch"
					: !ctx.hadDinner && (needsMeal(now, span, DINNER) || dinnerBeforeHotel)
						? "dinner"
						: undefined;
			if (window) {
				const w = window === "lunch" ? LUNCH : DINNER;
				const mealStart = maxTime(addMinutes(now, MEAL_WALK_MIN), addMinutes(w.from, -30));
				const mealEnd = addMinutes(mealStart, MEAL_MINUTES);
				const tooLate = target.kind === "station" && minutesOf(mealEnd) + leg.minutes > minutesOf(ctx.cutoff) + STATION_BUFFER_MIN - 30;
				if (!tooLate) {
					meal = { place: "", start: mealStart, end: mealEnd, costPerPerson: 0 };
					mealWindow = window;
					depart = mealEnd;
				}
			}
		}
		let arriveAt = addMinutes(depart, leg.minutes);
		// 景点未开门: 晚点出发, 到达即开门 (空档由时间线显示为自由活动)
		const hours = target.kind === "sight" ? parseOpenHours(target.openHours) : undefined;
		if (hours && minutesOf(arriveAt) < minutesOf(hours[0])) {
			depart = addMinutes(hours[0], -leg.minutes);
			arriveAt = hours[0];
		}
		let end = target.kind === "sight" ? addMinutes(arriveAt, visit) : arriveAt;
		if (target.kind === "event") {
			const begin = target.startTime && minutesOf(target.startTime) > minutesOf(arriveAt) ? target.startTime : arriveAt;
			end = target.endTime ?? addMinutes(begin, 6 * 60);
		}
		return { depart, arriveAt, end, meal, mealWindow };
	}

	/** batch 模式下 destination 分区: 景点 = 已排入路线的候选 (完整候选池在 plan.candidates) */
	private syncBatchDestination(state: TripState) {
		const d = state.get("destination")?.data;
		const plan = state.plan!;
		if (!d || !plan.candidates) return;
		const scheduled = plan.candidates.filter((a) => plan.scheduled.includes(a.name));
		if (!scheduled.length) return;
		state.write("destination", "destination", `已安排景点: ${scheduled.map((a) => a.name).join("、")}`, { ...d, attractions: scheduled });
	}

	private dayText(state: TripState, day: RouteDay): string {
		const report = state.get("budget")?.data.report;
		const reported = state.reviewFindings().slice(-5).map((f) => f.issue);
		const stops = day.stops.map((x) => {
			const tr = x.transit ? ` (自 ${x.transit.from} ${x.transit.mode} ${x.transit.minutes} 分钟${x.transit.detail ? `, ${x.transit.detail}` : ""})` : "";
			return `- ${x.start}${x.end && x.end !== x.start ? `-${x.end}` : ""} ${x.activity} ${x.place}${tr}`;
		});
		return [
			`第${day.day}天 ${day.date} (${day.weekday}) 全天路线 (代码排程; 通行为高德查询或距离估算)`,
			...stops,
			report ? `当前预算: ${budgetBrief(report)}` : "",
			reported.length ? `已报告问题 (不要重复): ${reported.join("; ")}` : "",
		]
			.filter(Boolean)
			.join("\n");
	}

	// ---------------------------------------------------------------- batch: 直接调用工具

	/** 已知坐标 (酒店/之前的站点), 避免重复地理编码 */
	private knownLocation(state: TripState, place: string): string | undefined {
		const hotel = state.get("accommodation")?.data.recommended;
		if (hotel?.location && hotel.name === place) return hotel.location;
		for (const d of state.plan?.days ?? []) {
			const hit = d.stops.find((x) => x.place === place && x.location);
			if (hit) return hit.location;
		}
		return undefined;
	}

	private toolByName(name: string): AgentTool<any> | undefined {
		for (const s of this.opts.specialists) {
			const t = s.tools.find((x) => x.name === name);
			if (t) return t;
		}
		return undefined;
	}

	/** 代码直接调用外部工具 (经过 registry 的限流/重试/超时); 失败返回 undefined, 由调用方降级为估算 */
	private async callTool(name: string, params: Record<string, unknown>, signal?: AbortSignal, counter?: { n: number }): Promise<string | undefined> {
		return (await this.callToolResult(name, params, signal, counter))?.text;
	}

	private async callToolResult(
		name: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
		counter?: { n: number },
	): Promise<{ text: string; details?: unknown } | undefined> {
		const tool = this.toolByName(name);
		if (!tool) return undefined;
		if (counter) counter.n++;
		try {
			const r = await tool.execute(`planner-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, params, signal);
			const text = (r.content ?? []).map((c: { type: string; text?: string }) => (c.type === "text" ? (c.text ?? "") : "")).join("");
			return { text, details: r.details };
		} catch (err) {
			if (signal?.aborted) throw err;
			return undefined;
		}
	}

	/** 地点 → 坐标: 缓存钩子 → 高德地理编码 → 高德关键词搜索+详情; 解析成功写回缓存 */
	private async geocode(address: string, city: string | undefined, signal?: AbortSignal, counter?: { n: number }): Promise<string | undefined> {
		const cacheCity = city ?? "";
		const cached = await safeCacheGet(this.poiCache, cacheCity, address);
		if (cached?.location) return cached.location;
		const location = await this.geocodeAmap(address, city, signal, counter);
		if (location) await safeCacheSet(this.poiCache, { city: cacheCity, name: address, location, source: "amap", updatedAt: Date.now() });
		return location;
	}

	private async geocodeAmap(address: string, city: string | undefined, signal?: AbortSignal, counter?: { n: number }): Promise<string | undefined> {
		const text = await this.callTool("amap__maps_geo", { address, ...(city ? { city } : {}) }, signal, counter);
		const hit = text ? parseAmapGeo(text) : undefined;
		if (hit) return hit;
		// 地理编码对部分景点名会报 ENGINE_RESPONSE_DATA_ERROR: 退到 POI 关键词搜索 → 详情取坐标
		const search = await this.callTool("amap__maps_text_search", { keywords: address, ...(city ? { city } : {}) }, signal, counter);
		const poi = search ? parseAmapFirstPoi(search) : undefined;
		if (poi?.location) return poi.location;
		const id = search ? parseAmapFirstPoiId(search) : undefined;
		if (!id) return undefined;
		const detail = await this.callTool("amap__maps_search_detail", { id }, signal, counter);
		return detail ? parseAmapGeo(detail) : undefined;
	}

	/** 两点通行: 近距离步行, 否则公交/地铁; 查询失败用距离估算 */
	private async routeLeg(from: string | undefined, to: string | undefined, city: string | undefined, signal?: AbortSignal, counter?: { n: number }): Promise<RoutedLeg> {
		const est = estimateLeg(haversineKm(from, to));
		if (!from || !to) return { ...est, detail: "距离估算" };
		if (from === to) return { mode: "walk", minutes: 0, distanceKm: 0, costPerPerson: 0 };
		if (est.mode === "walk") {
			const text = await this.callTool("amap__maps_direction_walking", { origin: from, destination: to }, signal, counter);
			const r = text ? parseAmapRoute(text, "walk") : undefined;
			return r ? { mode: "walk", minutes: r.minutes, distanceKm: r.distanceKm ?? est.distanceKm, costPerPerson: 0, detail: "步行" } : { ...est, detail: "距离估算" };
		}
		const text = await this.callTool(
			"amap__maps_direction_transit_integrated",
			{ origin: from, destination: to, ...(city ? { city, cityd: city } : {}) },
			signal,
			counter,
		);
		const r = text ? parseAmapRoute(text, "transit") : undefined;
		if (!r) return { ...est, detail: "距离估算" };
		const km = r.distanceKm ?? est.distanceKm;
		return { mode: "transit", minutes: r.minutes, distanceKm: km, costPerPerson: transitFare(km), detail: r.detail ?? "公共交通" };
	}

	/** 代码步骤也写一条运行日志, 便于 analyze 统计 (agent: planner) */
	private logPlannerRun(action: string, summary: string, toolCalls: number, durationMs: number, day?: number) {
		const state = this.state;
		state.logAgentRun({
			id: `${Date.now()}-planner-${Math.random().toString(36).slice(2, 6)}`,
			at: Date.now(),
			phase: state.plan?.phase ?? "transport",
			day,
			action,
			agent: "planner",
			task: "代码步骤: 不调用 LLM",
			summary,
			durationMs,
			llmTurns: 0,
			toolCalls,
			toolMs: durationMs,
		});
	}

	private candidatesTask(state: TripState, pois: SourcePoi[], weatherText: string | undefined, geo?: GeoSummary): string {
		const r = state.request;
		const range = computeDateRange(r.startDate!, r.endDate);
		const days = range.dates.length;
		const count = Math.min(18, days * (planProfile.maxStopsPerDay - 1) + 3);
		const fromList = pois.length > 0;
		return [
			"[mode:candidates]",
			`[days:${days}] [dates:${range.dates.map((d) => `${d.date}(${d.weekday})`).join(",")}] [count:${count}] [density:${planProfile.density}] [source:${fromList ? "list" : "search"}]`,
			`为整个行程选出约 ${count} 个候选景点 (按推荐度从高到低), 系统会根据坐标/开放时间/闭馆日自动排进每一天。`,
			`- 目的地: ${r.destination ?? "(未提供)"}; 人数 ${r.travelers ?? 1}; 预算 ${r.budget ?? "未设置"} ${r.currency ?? "CNY"}`,
			`- 偏好: ${(r.preferences ?? []).join("、") || "未指定"}`,
			r.events?.length ? `- 固定活动 (系统会单独排入, 不要放进候选): ${r.events.map((e) => `${e.date ?? "?"} ${e.name}`).join("; ")}` : "",
			"- 候选要覆盖几个不同片区, 便于每天围绕一片区域游览; 没有“必去”概念, priority 只用 recommended / optional 表达推荐度。",
			r.customAttractions?.length
				? `- 用户想去景点: ${r.customAttractions.join("、")}; **必须包含在候选中**, 并优先围绕它们所在片区选择其他景点。`
				: "",
			"- 每个候选必须给 suggestedHours、ticketPrice、priority; 知道的话给 openHours 和 closedOn (例如博物馆常见周一闭馆)。",
			planNoise > 0
				? "- 不要只挑最热门的: 在推荐景点之外, 混入 2~3 个有特色、评价好但相对小众的景点, 让每次行程有些新意。"
				: "",
			fromList
				? [
						"- **只从下面的飞猪景点列表里挑选**, name 原样照抄 (系统按名称匹配坐标); 列表顺序是随机的, 与推荐度无关。",
						"- 数据已经给全, **不要调用任何工具**, 直接 submit_result。location 不用填。",
						"",
						"## 飞猪景点列表 ([X] 为片区)",
						renderPoiList(pois, geo?.areaOf),
						...(geo
							? [
									"",
									"## 景点距离估算 (代码按坐标计算的直线距离; 公交耗时为估算, 仅供挑选参考)",
									renderGeoSummary(geo),
									"",
									"挑选时利用距离信息:",
									`- 候选尽量来自 ${Math.min(days + 1, geo.areas.length)} 个左右的片区, 让每天能落在 1~2 个相邻片区里; 同一片区内的景点可以多选几个 (步行可达, 省通勤)。`,
									"- 远郊片区往返成本高, 只有非常符合偏好时才选, 整个行程最多 1 个远郊片区。",
									"- 不要只挑互相很远的零散景点; 也不要全部集中在同一个片区 (多天行程会单调)。",
								]
							: []),
					].join("\n")
				: "- 名称用高德可检索的正式名称; location 可以不填, 系统会批量地理编码, 不要逐个调用 amap__maps_geo。外部查询控制在 3~4 次。",
			"",
			"## 天气 (提交 weather 时据此填写; 没有数据时 source 填 knowledge)",
			weatherText ? weatherText.slice(0, 800) : "(数据稍后由系统补充; weather 先按常识简要估计, source 填 knowledge)",
			"- foods 用你对当地美食的了解填写 2~4 个即可。",
			"- submit_result: summary 不超过 300 字; data 必须是对象 { attractions, weather, foods, tips? }, 不能只传景点数组。",
		]
			.filter((x) => x !== "")
			.join("\n");
	}

	private hotelPickTask(state: TripState, hotels: SourceHotel[], anchor: HotelAnchor): string {
		const r = state.request;
		const range = computeDateRange(r.startDate!, r.endDate);
		const lines = hotels
			.filter((h) => h.location)
			.map((h) => {
				const km = haversineKm(h.location, anchor.center);
				return `- ${h.name} | ¥${h.price ?? "?"}/晚 | ${h.star ?? ""} | 距景点集中区 ${km !== undefined ? km.toFixed(1) : "?"}km${h.near ? ` | ${h.near}` : ""}${h.address ? ` @ ${h.address}` : ""}`;
			});
		return [
			"[mode:hotel] [source:list]",
			`为整个行程选择一家酒店: ${r.destination ?? ""}, 入住 ${range.startDate} 退房 ${range.endDate} (${range.nights} 晚), ${r.travelers ?? 1} 人。`,
			`- 景点最集中的片区: 片区 ${anchor.area.id}${anchor.area.district ? ` (${anchor.area.district})` : ""} — ${anchor.area.members.slice(0, 6).join("、")}。住在附近每天出门/回程最短。`,
			`- 总预算 ${r.budget ?? "未设置"} ${r.currency ?? "CNY"} (含交通/门票/餐饮), 住宿价格要与之匹配; 偏好: ${(r.preferences ?? []).join("、") || "未指定"}`,
			"- **只从下面的飞猪酒店列表里挑选**, name 和 pricePerNight 原样照抄; 数据已给全, **不要调用任何工具**, 直接 submit_result。",
			"- 提交 area、recommended、alternatives (2 个, 也从列表里选); 距景点集中区近、价格合适、档次匹配者优先。",
			"- submit_result: summary 不超过 200 字; data 必须是对象 { area, recommended, alternatives }。",
			"",
			"## 飞猪酒店 (按景点集中区检索)",
			...lines,
		].join("\n");
	}

	private hotelTask(state: TripState): string {
		const r = state.request;
		const range = computeDateRange(r.startDate!, r.endDate);
		return [
			"[mode:hotel]",
			`为整个行程选择一家酒店: ${r.destination ?? ""}, 入住 ${range.startDate} 退房 ${range.endDate} (${range.nights} 晚), ${r.travelers ?? 1} 人。`,
			`- 总预算 ${r.budget ?? "未设置"} ${r.currency ?? "CNY"} (含交通/门票/餐饮), 住宿价格要与之匹配。`,
			`- 偏好: ${(r.preferences ?? []).join("、") || "未指定"}`,
			"- 选在市中心/主要景点集中、地铁方便的区域; 用 fliggy__search_hotel 搜索 1~2 次即可。",
			"- 提交 area、recommended (name、pricePerNight, 有的话给 address/location)、alternatives (1~2 个)。入住/晚数/房间数由系统计算。",
			"- submit_result: summary 不超过 200 字; data 必须是对象 { area, recommended, alternatives }。",
		].join("\n");
	}

	// ---------------------------------------------------------------- 节点: 收尾

	private async finalizeNode(signal?: AbortSignal): Promise<NodeUpdate> {
		const state = this.state;
		const plan = state.plan!;
		state.syncItinerary("逐日路线 (已完成)");
		state.refreshBudget();

		// 预算审计与评审队列清空并行 (原来是先审计、再等评审), 收尾只等两者中较慢的一个
		const reviewsDrained = Promise.all(this.reviewLanes).catch(() => {});
		let audit: { allocation: BudgetAllocationT[]; suggestions: string[] } = { allocation: [], suggestions: [] };
		try {
			audit = await this.budgetAudit(signal);
		} catch (err) {
			state.addReview(
				[
					{
						severity: "info",
						issue: `预算分配未完成: ${(err as Error).message}`,
						suggestion: "固定支出以系统核算为准, 门票/餐饮/市内交通请在可支配预算内自行安排",
					},
				],
				"预算异常",
			);
		}

		const report = state.budgetReport(audit.allocation);
		const summary = `${renderBudgetTable(report)}${audit.suggestions.length ? `\n\n#### 预算建议\n${audit.suggestions.map((s) => `- ${s}`).join("\n")}` : ""}`;
		state.write("budget", "budget", summary, { lines: state.draftCostLines(), report, allocation: report.allocation, suggestions: audit.suggestions });

		// 等待所有评审车道清空 (评审失败已在队列内记录; 兜底不让队列异常阻断 done)
		await reviewsDrained;
		await Promise.all(this.reviewLanes).catch(() => {});
		plan.phase = "done";
		return { result: this.doneResult(state) };
	}

	private async budgetAudit(signal?: AbortSignal): Promise<{ allocation: BudgetAllocationT[]; suggestions: string[] }> {
		const state = this.state;
		let out = { allocation: [] as BudgetAllocationT[], suggestions: [] as string[] };
		const submission = this.submission<BudgetAuditDataT>("budget", BudgetAuditData, (_st, summary, data) => {
			out = { allocation: data.allocation ?? [], suggestions: data.suggestions ?? [] };
			return summary;
		});
		await this.runLogged(state, this.spec("budget"), this.budgetTask(state), { action: "最终预算分配" }, submission, signal);
		return out;
	}

	private doneResult(state: TripState): PlanStepResult {
		return {
			done: true,
			phase: "done",
			lastAction: "规划完成",
			next: "规划已完成。系统会直接输出代码生成的最终方案; 不要再调用工具或重写。",
			summary: state.renderFinalPlan(),
			reviews: state.reviewFindings(),
		};
	}

	// ---------------------------------------------------------------- 评审队列

	/** 每完成一段就异步入队; 与主循环并行, 最终 finalize 等待队列清空 */
	private queueReview(segment: string) {
		// 捕获当前的 controller: reset() 会 abort 旧 controller 并换新, 旧队列据此直接退出
		const controller = this.reviewAbort;
		if (controller.signal.aborted) return;
		const spec = this.opts.specialists.find((s) => s.id === "review");
		if (!spec) return;
		const task = [
			"[mode:review]",
			"只评审下面这一段刚完成的行程, 不要重排路线, 不要修改任何分区。",
			"检查: 时间是否冲突/倒序、是否撞上闭馆日或开放时间、动线是否明显绕路、节奏是否过赶、当前预算是否超支或接近上限。",
			"只输出 findings (最多 3 条); 已经报告过的问题不要重复; 没有问题就提交空数组。",
			"",
			segment,
		].join("\n");
		const lane = this.nextReviewLane++ % this.reviewLanes.length;
		this.reviewLanes[lane] = this.reviewLanes[lane]!.then(async () => {
			if (controller.signal.aborted) return;
			const submission = this.submission<ReviewDataT>("review", ReviewData, (st, summary, data) => {
				st.addReview(data.findings, summary);
				return summary;
			});
			const day = Number(segment.match(/第(\d+)天/)?.[1] ?? "") || undefined;
			const action = `评审: ${segment.split("\n")[0]?.slice(0, 40) || "路段"}`;
			try {
				await this.runLogged(this.state, spec, task, { action, day }, submission, controller.signal);
			} catch (err) {
				if (!controller.signal.aborted) this.recordReviewFailure(err);
			}
		}).catch((err) => {
			// 兜底: 车道不能被意外异常卡死, 否则后续评审不再执行
			if (!controller.signal.aborted) this.recordReviewFailure(err);
		});
	}

	private recordReviewFailure(err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		this.state.addReview(
			[
				{
					severity: "info",
					issue: `本段评审未完成: ${message}`,
					suggestion: "最终方案仍可使用; 这一段可人工复核",
				},
			],
			"评审异常",
		);
	}

	// ---------------------------------------------------------------- 写入黑板

	private commitDestination(state: TripState, firstPick: StopFirstDataT | undefined, attraction: Attraction) {
		if (firstPick) {
			const data: DestinationData = {
				attractions: [attraction],
				weather: firstPick.weather,
				foods: firstPick.foods,
				tips: firstPick.tips,
			};
			state.write("destination", "destination", `首站: ${attraction.name}。${firstPick.reason}`, data);
			return;
		}
		const existing = state.get("destination")?.data;
		if (!existing) throw new Error("缺少目的地背景信息, 不能追加景点");
		state.write("destination", "destination", `新增景点: ${attraction.name}`, {
			...existing,
			attractions: [...existing.attractions, attraction],
		});
	}

	private commitHotel(state: TripState, choice: NonNullable<DayEndDataT["hotel"]>) {
		const range = computeDateRange(state.request.startDate!, state.request.endDate);
		const rooms = Math.max(1, Math.ceil((state.request.travelers ?? 1) / 2));
		const data: AccommodationData = {
			area: choice.area,
			checkIn: range.startDate,
			checkOut: range.endDate,
			nights: range.nights,
			rooms,
			recommended: choice.recommended,
			alternatives: choice.alternatives,
		};
		state.write("accommodation", "destination", `住宿: ${choice.area} · ${choice.recommended.name}`, data);
		state.setHotel(choice.recommended.name);
	}

	/** 追加餐食 (若未重复) 和目标站点; 通行时间拆成 "到餐厅" 和 "餐厅到目标", 时间线才准确 */
	private commitLeg(state: TripState, day: RouteDay, target: LegTarget, leg: LegDataT) {
		const plan = state.plan!;
		const from = plan.current?.place ?? day.startPlace;
		const fromTime = plan.current?.time ?? day.startTime;
		const mealAdded = Boolean(leg.meal && !this.hasMealNear(day, leg.meal.start));
		const mealDuration = leg.meal ? Math.max(0, minutesOf(leg.meal.end) - minutesOf(leg.meal.start)) : 0;
		const pureTravel = leg.transitMinutes ?? Math.max(0, leg.minutes - mealDuration);
		let targetFrom = from;
		let targetMinutes = leg.transitMinutes ?? leg.minutes;
		let targetDistance = leg.distanceKm;

		if (leg.meal && mealAdded) {
			// 只把纯通行时间记到 "到餐厅" 这一段; 用餐前的空档由时间线单列为自由活动
			state.appendStop({
				day: day.day,
				date: day.date,
				kind: "meal",
				place: leg.meal.place,
				activity: "途中用餐",
				start: leg.meal.start,
				end: leg.meal.end,
				location: leg.meal.location,
				costPerPerson: leg.meal.costPerPerson,
				// 餐厅就在附近 (≤10 分钟) 时按步行显示, 不沿用整段的公交描述
				transit:
					pureTravel <= 10
						? { from, mode: "walk", minutes: pureTravel, costPerPerson: 0, detail: "步行至餐厅" }
						: { from, mode: leg.mode, minutes: pureTravel, distanceKm: leg.distanceKm, costPerPerson: 0, detail: leg.detail },
			});
			targetFrom = leg.meal.place;
			targetMinutes = Math.max(0, minutesOf(leg.arriveAt) - minutesOf(leg.meal.end));
			targetDistance = undefined;
		}

		let start = leg.arriveAt;
		let end = target.kind === "sight" ? addMinutes(leg.arriveAt, Math.round((target.suggestedHours ?? 0) * 60)) : leg.arriveAt;
		if (target.kind === "event") {
			start = target.startTime && minutesOf(target.startTime) > minutesOf(leg.arriveAt) ? target.startTime : leg.arriveAt;
			end = target.endTime ?? addMinutes(start, 6 * 60);
			if (minutesOf(end) <= minutesOf(start)) throw new Error(`活动 ${target.name} 的结束时间 ${end} 早于开始时间 ${start}`);
		}
		const activity =
			target.activity ?? (target.kind === "sight" ? "游览" : target.kind === "hotel" ? "入住酒店" : target.kind === "event" ? "参加活动" : "前往车站");
		state.appendStop({
			day: day.day,
			date: day.date,
			kind: target.kind,
			place: target.name,
			activity,
			start,
			end,
			arriveAt: leg.arriveAt,
			location: target.location,
			costPerPerson: target.kind === "sight" || target.kind === "event" ? target.ticketPrice : undefined,
			transit: {
				from: targetFrom,
				mode: leg.mode,
				minutes: targetMinutes,
				distanceKm: targetDistance,
				costPerPerson: leg.costPerPerson,
				detail: leg.detail,
			},
		});
	}

	private hasMealNear(day: RouteDay, start: string): boolean {
		return day.stops.some((s) => s.kind === "meal" && Math.abs(minutesOf(s.start) - minutesOf(start)) < MEAL_DEDUPE_MIN);
	}

	// ---------------------------------------------------------------- 校验

	private validateAttraction(state: TripState, day: RouteDay, attr: Attraction) {
		const name = attr.name.trim();
		const existing = state.get("destination")?.data.attractions ?? [];
		if (existing.some((a) => a.name.includes(name) || name.includes(a.name))) {
			throw new Error(`景点 "${name}" 已经安排过, 请选择另一个景点`);
		}
		if (attr.closedOn?.some((c) => c.replace("星期", "周") === day.weekday)) {
			throw new Error(`景点 "${name}" 在 ${day.weekday} 闭馆, 请选择另一个景点`);
		}
	}

	/**
	 * 校验并修正 leg 的时间线。模型偶尔会把 arriveAt 写得早于用餐结束，
	 * 之前会抛错让模型重试（基线里出现 3 次、单次 44.9s）；这里能确定修正的直接修正。
	 */
	private normalizeLeg(now: string, data: LegDataT) {
		normalizeLegData(now, data);
	}

	// ---------------------------------------------------------------- 任务文本

	private transportTask(state: TripState): string {
		const r = state.request;
		return [
			"[mode:transport]",
			"为下面的行程规划往返大交通。去程是本次路线的锚点, 请优先确定去程车次/航班的到达站和准确到达时间; 返程给出推荐 (最后一天会用来计算当天结束时间)。",
			`- 出发地: ${r.origin ?? "(未提供)"}`,
			`- 目的地: ${r.destination ?? "(未提供)"}`,
			`- 日期: ${r.startDate ?? "?"} 至 ${r.endDate ?? "?"}`,
			`- 人数: ${r.travelers ?? 1}`,
			`- 预算: ${r.budget ?? "未设置"} ${r.currency ?? "CNY"}`,
			`- 偏好: ${(r.preferences ?? []).join("、") || "未指定"}`,
		].join("\n");
	}

	private destinationTask(state: TripState, day: RouteDay, cutoff: string, first: boolean): string {
		const plan = state.plan!;
		const current = plan.current!;
		const report = state.get("budget")?.data.report;
		const stopsToday = day.stops.filter((s) => s.kind === "sight" || s.kind === "meal").length;
		return [
			first ? "[mode:stop-first]" : "[mode:stop]",
			`[day:${day.day}] [date:${day.date}] [weekday:${day.weekday}] [now:${current.time}] [from:${current.place}] [cutoff:${cutoff}] [stopsToday:${stopsToday}] [density:${planProfile.density}]`,
			`[scheduled:${plan.scheduled.join(",")}]`,
			first
				? `这是整个行程的第一站。请从到达站 ${current.place} (${current.time}) 出发, 选择第一个景点; 同时提交 weather (天气/气候) 和 foods (美食)。`
				: `请从 ${current.place} (${current.time}) 出发选择下一个景点。优先地理连贯、不重复、避开闭馆; 如果剩余时间不够再安排一个景点, 返回 endDay: true。`,
			`- 当天最晚结束时间: ${cutoff}`,
			`- 已安排景点: ${plan.scheduled.join("、") || "无"}`,
			`- 预算: ${budgetBrief(report)}`,
			`- 偏好: ${(state.request.preferences ?? []).join("、") || "未指定"}`,
			"- 景点坐标用 amap__maps_geo 获取; 可以查询周边/距离来判断动线连贯性。",
			"- 有闭馆日 (closedOn) 必须避开当天星期; 如果时间不够, 不要强行安排。",
		].join("\n");
	}

	private legTask(state: TripState, day: RouteDay, from: string, target: LegTarget | Attraction, cutoff: string): string {
		const plan = state.plan!;
		const current = plan.current!;
		const lastLocation = day.stops.at(-1)?.location;
		const t: LegTarget =
			"kind" in target
				? (target as LegTarget)
				: { name: target.name, location: target.location, kind: "sight", suggestedHours: target.suggestedHours, ticketPrice: target.ticketPrice };
		const targetLabel =
			t.kind === "sight"
				? `景点 ${t.name} (建议游玩 ${t.suggestedHours ?? 0} 小时)`
				: t.kind === "hotel"
					? `酒店 ${t.name}`
					: t.kind === "event"
						? `活动/展会场馆 ${t.name}`
						: `车站/机场 ${t.name}`;
		const mealsToday = day.stops.filter((s) => s.kind === "meal").map((s) => `${s.start} ${s.place}`);
		return [
			"[mode:leg]",
			`[day:${day.day}] [date:${day.date}] [now:${current.time}] [from:${from}] [to:${t.name}] [cutoff:${cutoff}] [mealsToday:${mealsToday.join(";")}]`,
			`请只规划这一段: ${from} → ${targetLabel}。`,
			t.kind === "event"
				? `- 这是固定活动: 活动时间 ${t.startTime ?? "未知"}-${t.endTime ?? "未知"}; 必须在活动结束前到达, 不要安排得太晚。`
				: "",
			`- 当前时间: ${current.time}; 到达时间必须在当天结束时间 ${cutoff} 前。`,
			`- 当前地点坐标: ${lastLocation ?? "未知, 可用 amap__maps_geo 查"}; 目标坐标: ${t.location ?? "未知, 可用 amap__maps_geo 查"}`,
			"- 用高德路线工具查询 (公交/步行/驾车); 查询总数不超过 3 次, 可并行发起。",
			"- 如果这段跨过午餐 (11:30-13:30) 或晚餐 (17:30-19:30), 用 amap__maps_around_search 在附近选一家餐厅, 在 meal 中返回; 当天已经用过同类型餐时不要再插入。",
			"- 返回实际到达时间 arriveAt (HH:mm) 和通行方式; 如果赶不上, 仍返回预计到达时间, 不要谎报。",
		].join("\n");
	}

	private dayEndTask(state: TripState, day: RouteDay, cutoff: string, note: string): string {
		const plan = state.plan!;
		const current = plan.current!;
		const ret = state.get("transport")?.data.return;
		const last = day.day === plan.days.length;
		const report = state.get("budget")?.data.report;
		const existing = state.get("accommodation")?.data;
		return [
			"[mode:day-end]",
			`[day:${day.day}] [date:${day.date}] [weekday:${day.weekday}] [now:${current.time}] [from:${current.place}] [lastDay:${last}] [cutoff:${cutoff}]`,
			"[return:" + (ret ? `${ret.number} ${ret.from} ${ret.departAt}` : "无") + "]",
			note,
			"请选择今天的结束地点: hotel (回酒店) 或 station (去车站/机场)。",
			last
				? `- 今天是最后一天, 优先 station 赶返程${ret ? ` (${ret.number} ${ret.departAt} 从 ${ret.from} 出发)` : ""}; 如果返程很晚且需要休息, 才选 hotel。`
				: "- 今天不是最后一天, 优先 hotel; 只有需要赶夜间交通时才选 station。",
			existing ? `- 已有住宿: ${existing.recommended.name} (${existing.area})，直接复用。` : "- 尚未选住宿; 若选 hotel, 必须给出 area、recommended (name/pricePerNight/address/location) 和 alternatives。",
			"- 酒店用 fliggy__search_hotel 搜索, 参考当天路线和预算。",
			`- 当前预算: ${budgetBrief(report)}`,
			`- 今天已安排: ${day.stops.filter((s) => s.kind === "sight").map((s) => s.place).join(" → ") || "无"}`,
		].join("\n");
	}

	private budgetTask(state: TripState): string {
		// 固定支出 (大交通+住宿) 由代码核算; 门票/餐饮/市内交通不逐笔核算, 交给模型在可支配预算内分配
		const report = state.budgetReport();
		const ctx = state.spendingContext();
		const travelers = state.request.travelers ?? 1;
		const disc = report.discretionary;
		return [
			"[mode:final-audit]",
			"全部路线已完成。固定支出由系统核算, **不要调用任何工具**, 直接 submit_result。",
			"",
			renderBudgetTable(report),
			"",
			"## 行程概况 (供分配参考)",
			`- ${travelers} 人, ${ctx.days} 天; 正餐约 ${ctx.meals} 顿; 需乘车的市内通行约 ${ctx.transitLegs} 段`,
			ctx.tickets.length
				? `- 已安排的收费景点 (研究员给出的参考票价, 每人): ${ctx.tickets.map((t) => `${t.name} ${t.price}`).join("、")}; 合计约 ${ctx.ticketTotal}`
				: "- 已安排景点均免费或未给出票价",
			"",
			"## 你的任务",
			disc === undefined
				? "- 用户未设置总预算: allocation 给出门票/餐饮/市内交通的合理花费估计 (全部人数合计)。"
				: disc <= 0
					? `- 可支配预算为 ${disc}, 已没有余量: allocation 各项给 0, suggestions 说明需要追加多少预算或如何压缩住宿/交通。`
					: `- 把可支配预算 ${disc} 分配到 门票 / 餐饮 / 市内交通 (可选 购物 / 其他), **合计不得超过 ${disc}**; 金额为全部 ${travelers} 人合计。`,
			"- 门票优先按上面的参考票价留足; 餐饮结合当地消费水平和正餐顿数; 市内交通结合通行段数和城市特点 (如轮渡、景区观光车)。",
			"- note 写清怎么花, 例如 '正餐人均 60~80, 共 6 顿; 小吃另留 100'。",
			"- suggestions 给 2~3 条: 预算是否宽裕、哪里容易超支、省钱或升级建议。不要编造具体餐厅价格。",
		].join("\n");
	}

	// ---------------------------------------------------------------- 工具

	private progress(state: TripState, lastAction: string, next = "继续调用 plan_step"): PlanStepResult {
		const plan = state.plan!;
		const day = state.currentDay();
		const report = state.get("budget")?.data.report;
		return {
			done: false,
			phase: plan.phase,
			day: plan.current?.day ?? day?.day,
			lastAction,
			progress: {
				currentPlace: plan.current?.place ?? "",
				currentTime: plan.current?.time ?? "",
				stops: day?.stops.length ?? 0,
				budgetTotal: report?.total ?? 0,
				reviewWarnings: state.reviewFindings().filter((f) => f.severity !== "info").length,
			},
			next,
		};
	}

	private segmentText(state: TripState, day: RouteDay, from: string, to: string, leg: LegDataT, extra = ""): string {
		const report = state.get("budget")?.data.report;
		const reported = state.reviewFindings().slice(-5).map((f) => f.issue);
		const pure = leg.transitMinutes ?? leg.minutes;
		const mealMinutes = leg.meal ? Math.max(0, minutesOf(leg.meal.end) - minutesOf(leg.meal.start)) : 0;
		const wait = Math.max(0, leg.minutes - pure - mealMinutes);
		const timeText =
			`纯通行 ${pure} 分钟` +
			(leg.minutes !== pure ? `, 总 ${leg.minutes} 分钟` : "") +
			(mealMinutes ? ` (其中用餐 ${mealMinutes} 分钟)` : "") +
			(wait ? `, 等待/自由 ${wait} 分钟` : "");
		return [
			`第${day.day}天 ${day.date} (${day.weekday})`,
			`刚完成: ${from} → ${to}`,
			`通行: ${leg.mode}, ${timeText}${leg.detail ? `, ${leg.detail}` : ""}`,
			leg.meal ? `途中用餐: ${leg.meal.place} ${leg.meal.start}-${leg.meal.end}, 人均 ${leg.meal.costPerPerson}` : "",
			`到达: ${leg.arriveAt}`,
			extra,
			report ? `当前预算: ${budgetBrief(report)}` : "",
			reported.length ? `已报告问题 (不要重复): ${reported.join("; ")}` : "",
		]
			.filter(Boolean)
			.join("\n");
	}

	private transportSegment(t: TransportDataT): string {
		const seg = (name: string, s: TransportDataT["outbound"] | undefined) =>
			s ? `${name}: ${s.number} ${s.from}→${s.to} ${s.departAt}→${s.arriveAt}, ${s.pricePerPerson}/人` : `${name}: 无`;
		return ["刚确定往返交通。", seg("去程", t.outbound), seg("返程", t.return)].join("\n");
	}

	private submission<T>(section: SectionKey, schema: TSchema, handler: (state: TripState, summary: string, data: T) => string): SubmissionSpec {
		return {
			section,
			schema,
			finalize: (state, summary, data) => handler(state, summary, data as T),
		};
	}

	/**
	 * 统一的子 agent 调用入口:
	 *  - 给每一步分配一个 transcript 文件 (output/steps/<session>/...)
	 *  - 把任务、摘要、转录路径写进 TripState.steps, 便于后续回溯/修改开发
	 */
	private async runLogged(
		state: TripState,
		spec: SubAgentSpec,
		task: string,
		meta: { action: string; day?: number },
		submission: SubmissionSpec,
		signal?: AbortSignal,
		extra: { maxToolCalls?: number } = {},
	): Promise<void> {
		const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const phase = state.plan?.phase ?? "transport";
		const seq = String(state.steps.length + 1).padStart(3, "0");
		// 落地项目/容器可通过 OUTPUT_DIR 把转录写到可写的临时目录, 再由上层归档
		const outputRoot = process.env.OUTPUT_DIR ? resolve(process.env.OUTPUT_DIR) : resolve(process.cwd(), "output");
		const transcriptPath = resolve(outputRoot, "steps", this.opts.getSessionId(), `${seq}-${spec.id}-${id}.json`);
		const startedAt = Date.now();
		try {
			const result = await runSubAgent(spec, task, {
				model: this.opts.model,
				state,
				signal,
				submission,
				contextText: state.renderContextFor(spec.id),
				transcriptPath,
				maxToolCalls: extra.maxToolCalls,
			});
			state.logAgentRun({
				id,
				at: Date.now(),
				phase,
				day: meta.day,
				action: meta.action,
				agent: spec.id,
				task,
				summary: result.summary,
				transcriptPath,
				durationMs: Date.now() - startedAt,
				llmTurns: result.metrics.turns,
				toolCalls: result.metrics.toolCalls,
				toolMs: result.metrics.toolMs,
				usage: result.metrics.usage,
			});
		} catch (err) {
			const usage = (err as Error & { usage?: UsageTotals }).usage;
			state.logAgentRun({
				id,
				at: Date.now(),
				phase,
				day: meta.day,
				action: meta.action,
				agent: spec.id,
				task,
				summary: "",
				transcriptPath,
				error: (err as Error).message,
				durationMs: Date.now() - startedAt,
				usage,
			});
			throw err;
		}
	}

	private spec(id: string): SubAgentSpec {
		const s = this.opts.specialists.find((x) => x.id === id);
		if (!s) throw new Error(`缺少专家: ${id}`);
		return s;
	}

	private dayCutoff(state: TripState, day: RouteDay): string {
		const plan = state.plan!;
		return computeDayCutoff(day.day, plan.days.length, state.get("transport")?.data.return?.departAt);
	}

	private shouldEndDay(state: TripState, day: RouteDay, cutoff: string): boolean {
		const current = state.plan!.current;
		if (!current) return true;
		if (minutesOf(current.time) >= minutesOf(cutoff)) return true;
		const count = day.stops.filter((s) => s.kind === "sight" || s.kind === "meal").length;
		return count >= planProfile.maxStopsPerDay;
	}
}

// ---------------------------------------------------------------- 时间工具

/** 修正 leg 时间线: 能确定修的直接修, 避免模型因小时间错误反复重试 */
export function normalizeLegData(now: string, data: LegDataT): void {
	if (data.transitMinutes !== undefined && data.transitMinutes > data.minutes) data.transitMinutes = data.minutes;
	if (minutesOf(data.arriveAt) < minutesOf(now)) data.arriveAt = now;
	if (data.meal) {
		const pureTravel = data.transitMinutes ?? data.minutes;
		const earliestStart = addMinutes(now, pureTravel);
		if (minutesOf(data.meal.start) < minutesOf(earliestStart)) data.meal.start = earliestStart;
		if (minutesOf(data.meal.end) < minutesOf(data.meal.start)) data.meal.end = addMinutes(data.meal.start, 60);
		if (minutesOf(data.meal.end) > minutesOf(data.arriveAt)) data.arriveAt = addMinutes(data.meal.end, 1);
	}
}

/** 当天结束时间: 普通日 19:00; 最后一天 = 返程发车 - 120 分钟 (无返程 17:00) */
export function computeDayCutoff(day: number, totalDays: number, returnDepartAt?: string): string {
	if (day !== totalDays) return DAY_END;
	if (returnDepartAt) return addMinutes(hhmm(returnDepartAt), -STATION_BUFFER_MIN);
	return "17:00";
}

/** "YYYY-MM-DD HH:mm" -> "HH:mm"; 已经是 HH:mm 时原样返回 */
function hhmm(s: string): string {
	return s.length >= 16 ? s.slice(11, 16) : s;
}

function maxTime(a: string, b: string): string {
	return minutesOf(a) >= minutesOf(b) ? a : b;
}

/** 大景区: 游览时长长且是湖/山/湿地/公园类 (单一坐标往往偏离常用入口) */
function isLargeArea(a: Attraction): boolean {
	if (a.suggestedHours < 2.5) return false;
	return /(风景名胜区|风景区|湿地|公园|景区|山|湖)$/.test(a.name.replace(/[（(][^）)]*[）)]/g, "")) || /山湖田园|自然风光|公园乐园|园林花园/.test(a.category ?? "");
}

/** get_weather_outlook 的输出 → WeatherInfo (source + 摘要); 解析失败返回 undefined */
export function weatherInfoFromTool(text: string | undefined): CandidatesDataT["weather"] | undefined {
	if (!text) return undefined;
	try {
		const o = JSON.parse(text) as { source?: string; summary?: Record<string, unknown>; basis?: string };
		if (o.source !== "forecast" && o.source !== "climate") return undefined;
		const s = o.summary ?? {};
		const num = (k: string) => (typeof s[k] === "number" ? (s[k] as number) : undefined);
		const hi = num("avgHighC");
		const lo = num("avgLowC");
		const rain = num("rainyDayRatio");
		const parts = [
			o.source === "forecast" ? "近期预报" : `历史同期气候${o.basis ? ` (${o.basis})` : ""}`,
			hi !== undefined && lo !== undefined ? `平均 ${Math.round(lo)}~${Math.round(hi)}°C` : "",
			rain !== undefined ? `降雨天占 ${Math.round(rain * 100)}%` : "",
			typeof s.clothing === "string" ? s.clothing : "",
		].filter(Boolean);
		return { source: o.source, summary: parts.join("; "), avgHighC: hi, avgLowC: lo, rainyDayRatio: rain };
	} catch {
		return undefined;
	}
}
