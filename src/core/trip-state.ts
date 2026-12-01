/**
 * 共享黑板 (Blackboard): 各个子 agent 把结构化结果写到这里,
 * 编排者和后续子 agent 都能读到, 避免只靠自然语言在 agent 之间传递信息。
 */
import { clusterByDistance } from "./geo-cluster.js";
import type {
	AccommodationData,
	Attraction,
	BudgetAllocation,
	BudgetData,
	CostLine,
	DestinationData,
	ItineraryData,
	ReviewData,
	ReviewFinding,
	TransportData,
} from "./schemas.js";

import { bus as globalBus, TravelEventBus } from "./events.js";
import type { UsageTotals } from "./usage.js";

/** 固定活动 (漫展/演唱会/展会): 会作为指定日期的一个固定站点 */
export interface TripEvent {
	name: string;
	/** YYYY-MM-DD; 没有日期时不能自动排进路线 */
	date?: string;
	startTime?: string; // HH:mm
	endTime?: string; // HH:mm
	venue?: string;
	location?: string; // '经度,纬度'
	ticketPrice?: number; // 人均
	note?: string;
}

export interface TripRequest {
	origin?: string;
	destination?: string;
	startDate?: string;
	endDate?: string;
	travelers?: number;
	budget?: number;
	currency?: string;
	preferences?: string[];
	/** 用户自定义想去的景点 (可为空); 用作分区锚点, 排程时给予软优先级 */
	customAttractions?: string[];
	events?: TripEvent[];
}

export interface SectionDataMap {
	destination: DestinationData;
	transport: TransportData;
	accommodation: AccommodationData;
	itinerary: ItineraryData;
	budget: BudgetData & { lines?: CostLine[]; report: BudgetReport };
	review: ReviewData;
}
export type SectionKey = keyof SectionDataMap;

// ---------------- 增量路线 (plan_step 状态机) ----------------
export interface RouteTransit {
	from: string;
	mode: "walk" | "transit" | "driving" | "train" | "other";
	minutes: number;
	distanceKm?: number;
	costPerPerson?: number;
	detail?: string;
}

export interface RouteStop {
	day: number;
	date: string;
	kind: "sight" | "meal" | "hotel" | "station" | "free" | "event";
	place: string;
	activity: string;
	start: string; // HH:mm (活动/游览开始)
	end?: string; // HH:mm
	/** 实际到达时间; 活动类站点可能先到达、等活动开始 */
	arriveAt?: string;
	location?: string;
	costPerPerson?: number;
	/** 从上一地点到这里的通行方式 */
	transit?: RouteTransit;
}

export interface RouteDay {
	day: number;
	date: string;
	weekday: string;
	startPlace: string;
	startTime: string;
	stops: RouteStop[];
	endPlace?: string;
	endTime?: string;
	closed: boolean;
}

export interface RoutePlan {
	phase: "transport" | "day" | "finalize" | "done";
	days: RouteDay[];
	current?: { day: number; place: string; time: string };
	/** 已选酒店 (跨天复用) */
	hotelName?: string;
	/** 已安排的景点名, 用于去重 */
	scheduled: string[];
	/** 已排入路线的固定活动 key (date:name), 防止重复 */
	eventKeys?: string[];
	/** 规划流水线; 缺省为 step (兼容旧会话) */
	mode?: "batch" | "step";
	/** batch 模式的候选景点池 (研究阶段一次性检索, 代码逐天排程) */
	candidates?: Attraction[];
	/** 本次规划的随机种子 (景点选取噪声); 用 TRAVEL_PLAN_SEED=<seed> 可复现 */
	seed?: number;
}

/** 每次子 agent 运行都留一条记录; 完整对话/提交数据在 transcriptPath */
export interface AgentRunLog {
	id: string;
	at: number;
	phase: RoutePlan["phase"];
	day?: number;
	action: string;
	agent: string;
	task: string;
	summary: string;
	transcriptPath?: string;
	error?: string;
	/** 诊断指标: 周期长时区分 LLM 轮次/推理 vs 工具耗时 */
	durationMs?: number;
	llmTurns?: number;
	toolCalls?: number;
	toolMs?: number;
	/** 本次子 agent 的 token / 费用 (失败时也尽量记录) */
	usage?: UsageTotals;
}

export interface TripSection<K extends SectionKey = SectionKey> {
	author: string;
	summary: string;
	data: SectionDataMap[K];
	updatedAt: number;
}

export interface TripStateJSON {
	request: TripRequest;
	/** 推测 (非用户明确给出) 且尚未确认的需求字段 */
	assumed?: string[];
	/** 推测产生时的用户轮次; 只有之后的轮次 (用户看到并回复后) 才能确认 */
	assumedTurn?: number;
	sections: Partial<{ [K in SectionKey]: TripSection<K> }>;
	/** 逐步路线的持久化状态; 旧会话没有该字段 */
	plan?: RoutePlan;
	/** 所有子 agent 的逐步运行日志 (跨 reset 保留) */
	steps?: AgentRunLog[];
}

// ---------------- 预算计算 (确定性) ----------------
type LineInput = { category: string; name: string; unitPrice: number; quantity?: number; estimated?: boolean };

export interface BudgetReport {
	currency: string;
	lines: (LineInput & { quantity: number; subtotal: number })[];
	byCategory: Record<string, number>;
	/** 明细合计; 行程预算里只含固定支出 (大交通 + 住宿) */
	total: number;
	perPerson?: number;
	budget?: number;
	remaining?: number;
	status: "预算内" | "接近上限" | "超支" | "无预算";
	/** 应急金比例 / 金额 (按总预算计) */
	reserveRate?: number;
	reserve?: number;
	/** 可支配预算 = 总预算 − 固定支出 − 应急金, 由预算审计师分配到门票/餐饮/市内交通等 */
	discretionary?: number;
	allocation?: BudgetAllocation[];
	allocatedTotal?: number;
}

/** 应急金占总预算的比例 */
export const BUDGET_RESERVE_RATE = 0.15;

const round2 = (n: number) => Math.round(n * 100) / 100;

export function computeBudget(
	lines: LineInput[],
	opts: { budget?: number; travelers?: number; currency?: string; reserveRate?: number; allocation?: BudgetAllocation[] } = {},
): BudgetReport {
	const withSub = lines.map((l) => {
		const quantity = l.quantity ?? 1;
		return { ...l, quantity, subtotal: round2(l.unitPrice * quantity) };
	});
	const byCategory: Record<string, number> = {};
	for (const l of withSub) byCategory[l.category] = round2((byCategory[l.category] ?? 0) + l.subtotal);
	const total = round2(withSub.reduce((s, l) => s + l.subtotal, 0));
	const { budget, travelers, reserveRate } = opts;
	const report: BudgetReport = {
		currency: opts.currency ?? "CNY",
		lines: withSub,
		byCategory,
		total,
		perPerson: travelers ? round2(total / travelers) : undefined,
		budget,
		remaining: budget !== undefined ? round2(budget - total) : undefined,
		status: budget === undefined ? "无预算" : total > budget ? "超支" : total > budget * 0.9 ? "接近上限" : "预算内",
	};
	if (reserveRate !== undefined && budget !== undefined) {
		report.reserveRate = reserveRate;
		report.reserve = Math.round(budget * reserveRate);
		report.discretionary = round2(budget - total - report.reserve);
		// 固定支出超过总预算才算超支; 挤占应急金算接近上限
		report.status = total > budget ? "超支" : report.discretionary < 0 ? "接近上限" : "预算内";
	}
	if (opts.allocation?.length) {
		report.allocation = opts.allocation;
		report.allocatedTotal = round2(opts.allocation.reduce((s, a) => s + a.amount, 0));
	}
	return report;
}

/**
 * 可支配预算的分配不得超过可支配金额: 超出时按比例缩减 (模型给的是建议, 代码保证总额守恒)。
 * 可支配金额 <= 0 时分配全部归零。
 */
export function fitAllocation(allocation: BudgetAllocation[], discretionary: number | undefined): BudgetAllocation[] {
	if (discretionary === undefined) return allocation;
	const sum = allocation.reduce((s, a) => s + a.amount, 0);
	if (sum <= discretionary + 1) return allocation;
	const k = discretionary > 0 ? discretionary / sum : 0;
	return allocation.map((a) => ({ ...a, amount: Math.floor(a.amount * k) }));
}

/** 预算一句话 (给子 agent 任务上下文用) */
export function budgetBrief(r: BudgetReport | undefined): string {
	if (!r) return "尚未产生费用";
	if (r.budget === undefined) return `固定支出 (大交通+住宿) ${r.total}, 未设置总预算`;
	if (r.discretionary === undefined) return `固定支出 ${r.total}/${r.budget} (${r.status})`;
	return `总预算 ${r.budget}, 固定支出 (大交通+住宿) ${r.total}, 应急金 ${r.reserve}, 可支配 ${r.discretionary} (${r.status})`;
}

// ---------------- TripState ----------------
export class TripState {
	request: TripRequest = {};
	sections: Partial<{ [K in SectionKey]: TripSection<K> }> = {};
	assumed: string[] = [];
	assumedTurn = 0;
	plan?: RoutePlan;
	/** 子 agent 运行日志; 与 plan 分开, reset_plan 不会清掉历史步骤 */
	steps: AgentRunLog[] = [];

	/** Web 服务为每个访客注入独立总线; CLI / 单测使用进程级默认总线 */
	constructor(readonly bus: TravelEventBus = globalBus) {}

	static fromJSON(json: TripStateJSON, eventBus: TravelEventBus = globalBus): TripState {
		const s = new TripState(eventBus);
		s.request = json.request ?? {};
		s.sections = json.sections ?? {};
		s.assumed = json.assumed ?? [];
		s.assumedTurn = json.assumedTurn ?? 0;
		s.plan = json.plan;
		s.steps = json.steps ?? [];
		// 旧会话的预算按逐笔口径核算: 按新口径 (固定支出 + 应急金 + 可支配) 重算, 保留建议
		const budget = s.sections.budget;
		if (budget && budget.data.report?.reserveRate === undefined) {
			const report = s.budgetReport(budget.data.allocation);
			s.sections.budget = { ...budget, data: { ...budget.data, lines: s.draftCostLines(), report, allocation: report.allocation } };
		}
		if (s.plan) {
			s.plan.days = s.plan.days ?? [];
			s.plan.scheduled = s.plan.scheduled ?? [];
			s.plan.eventKeys = s.plan.eventKeys ?? [];
		}
		return s;
	}

	/** 记录一次子 agent 运行 (任务、摘要、完整转录路径) */
	logAgentRun(entry: AgentRunLog) {
		this.steps.push(entry);
	}

	/** 标记推测字段 (在第 turn 个用户轮次产生) */
	markAssumed(fields: string[], turn: number) {
		const add = fields.filter((f) => !this.assumed.includes(f));
		if (!add.length) return;
		this.assumed = [...this.assumed, ...add];
		this.assumedTurn = turn;
		this.bus.emitEvent({ type: "state_update", key: "request" });
	}

	/** 移除推测标记 (用户明确给出或确认) */
	unmarkAssumed(fields?: string[]) {
		const before = this.assumed.length;
		this.assumed = fields ? this.assumed.filter((f) => !fields.includes(f)) : [];
		if (this.assumed.length !== before) this.bus.emitEvent({ type: "state_update", key: "request" });
	}

	updateRequest(patch: TripRequest) {
		this.request = { ...this.request, ...stripUndefined(patch) };
		this.bus.emitEvent({ type: "state_update", key: "request" });
	}

	get<K extends SectionKey>(key: K): TripSection<K> | undefined {
		return this.sections[key] as TripSection<K> | undefined;
	}

	write<K extends SectionKey>(key: K, author: string, summary: string, data: SectionDataMap[K]) {
		(this.sections as Record<string, TripSection>)[key] = { author, summary, data, updatedAt: Date.now() };
		this.bus.emitEvent({ type: "state_update", key });
	}

	// ---------------- 增量路线 ----------------

	/** 初始化逐日路线 (transport 成功后调用) */
	initRoute(days: RouteDay[]) {
		this.plan = { phase: "day", days: days.map((d) => ({ ...d, stops: [...d.stops] })), scheduled: [], eventKeys: [] };
	}

	/** 当前正在规划的一天 */
	currentDay(): RouteDay | undefined {
		const plan = this.plan;
		if (!plan) return undefined;
		if (plan.current) return plan.days.find((d) => d.day === plan.current!.day);
		return plan.days.find((d) => !d.closed);
	}

	/** 追加一个站点并推进当前地点/时间 */
	appendStop(stop: RouteStop) {
		const plan = this.plan;
		const day = plan?.days.find((d) => d.day === stop.day);
		if (!plan || !day) throw new Error(`路线中不存在第 ${stop.day} 天`);
		day.stops.push(stop);
		if (stop.kind === "sight" && !plan.scheduled.includes(stop.place)) plan.scheduled.push(stop.place);
		plan.current = { day: stop.day, place: stop.place, time: stop.end ?? stop.start };
	}

	/** 标记某天结束, 等下一次 day_start 进入下一天 */
	finishDay(day: number, endPlace: string, endTime: string) {
		const plan = this.plan;
		const d = plan?.days.find((x) => x.day === day);
		if (!plan || !d) throw new Error(`路线中不存在第 ${day} 天`);
		d.endPlace = endPlace;
		d.endTime = endTime;
		d.closed = true;
		plan.current = undefined;
	}

	setHotel(name: string) {
		if (this.plan) this.plan.hotelName = name;
	}

	/** 把增量路线转成现有 ItineraryData; 每段通行单独成一条 transit, 时间线更明确 */
	toItineraryData(): ItineraryData | undefined {
		if (!this.plan) return undefined;
		const kindOf = (k: RouteStop["kind"]): ItineraryData["days"][number]["items"][number]["kind"] =>
			k === "station" ? "transit" : k === "event" ? "sight" : k;
		const days = this.plan.days
			.filter((d) => d.stops.length > 0)
			.map((d) => ({
				day: d.day,
				date: d.date,
				theme: `第${d.day}天`,
				items: (() => {
					const items: ItineraryData["days"][number]["items"] = [];
					let cursor = d.startTime || d.stops[0]?.start || "";
					for (const s of d.stops) {
						const arrival = s.arriveAt ?? s.start;
						if (s.transit && s.transit.minutes > 0) {
							const transitStart = minusMinutes(arrival, s.transit.minutes);
							// 上一点结束到通行开始之间的空档单列为自由活动, 不要算进通行时间
							if (cursor && minutesOfTime(transitStart) > minutesOfTime(cursor) + 1) {
								items.push({ start: cursor, end: transitStart, place: "自由活动", activity: "未单列安排", kind: "free" });
							}
							items.push({
								start: transitStart,
								end: arrival,
								place: `${s.transit.from} → ${s.place}`,
								activity: `${modeLabel(s.transit.mode)} ${s.transit.minutes} 分钟`,
								kind: "transit",
								transport: s.transit.detail,
							});
							// 活动类站点可能提前到达, 等待到活动开始
							if (minutesOfTime(s.start) > minutesOfTime(arrival) + 1) {
								items.push({ start: arrival, end: s.start, place: "自由活动", activity: "等待活动开始", kind: "free" });
							}
						}
						items.push({
							start: s.start,
							end: s.end,
							place: s.place,
							activity: s.activity,
							kind: kindOf(s.kind),
							// 只保留门票参考价; 餐费/市内交通不逐笔核算 (由预算审计师整体分配)
							costPerPerson: s.kind === "sight" || s.kind === "event" ? s.costPerPerson : undefined,
						});
						cursor = s.end ?? s.start;
					}
					return items;
				})(),
			}));
		if (!days.length) return undefined;
		return { days };
	}

	/** 确定性逐日时间线 (给最终汇总直接使用, 避免把通行时间误写成景点时间) */
	renderItineraryTimeline(): string {
		const plan = this.plan;
		if (!plan) return "";
		const lines: string[] = ["#### 逐日时间线"];
		for (const d of plan.days) {
			if (!d.stops.length) continue;
			lines.push("", `**第${d.day}天 ${d.date} (${d.weekday})**`, "", "| 时间 | 类型 | 安排 | 通行/费用 |", "|---|---|---|---|");
			let cursor = d.startTime || d.stops[0]?.start || "";
			for (const s of d.stops) {
				const arrival = s.arriveAt ?? s.start;
				if (s.transit && s.transit.minutes > 0) {
					const transitStart = minusMinutes(arrival, s.transit.minutes);
					if (cursor && minutesOfTime(transitStart) > minutesOfTime(cursor) + 1) {
						lines.push(`| ${cursor}–${transitStart} | 自由活动 | 未单列安排 | |`);
					}
					const detail = s.transit.detail ? ` · ${s.transit.detail}` : "";
					lines.push(
						`| ${transitStart}–${arrival} | 通行 | ${s.transit.from} → ${s.place} | ${modeLabel(s.transit.mode)} ${s.transit.minutes} 分钟${detail} |`,
					);
					if (minutesOfTime(s.start) > minutesOfTime(arrival) + 1) {
						lines.push(`| ${arrival}–${s.start} | 自由活动 | 等待活动开始 | |`);
					}
				}
				const label =
					s.kind === "sight"
						? "游览"
						: s.kind === "event"
							? "活动"
							: s.kind === "meal"
								? "用餐"
								: s.kind === "hotel"
									? "住宿"
									: s.kind === "free"
										? "自由活动"
										: "车站";
				const cost = (s.kind === "sight" || s.kind === "event") && s.costPerPerson && s.costPerPerson > 0 ? `门票 ¥${s.costPerPerson}` : "";
				const time = s.end && s.end !== s.start ? `${s.start}–${s.end}` : s.start;
				lines.push(`| ${time} | ${label} | ${s.place} · ${s.activity} | ${cost} |`);
				cursor = s.end ?? s.start;
			}
		}
		return lines.join("\n");
	}

	/** 路线变化时刷新 itinerary 分区 (内容相同则不写, 避免地图产生无意义的版本) */
	syncItinerary(summary = "逐日路线 (逐步生成中)"): ItineraryData | undefined {
		const data = this.toItineraryData();
		if (!data) return undefined;
		const prev = this.get("itinerary")?.data;
		if (prev && JSON.stringify(prev) === JSON.stringify(data)) return data;
		this.write("itinerary", "route-planner", summary, data);
		return data;
	}

	// ---------------- 预算 ----------------

	/**
	 * 固定支出明细 (确定性): 大交通按人数, 住宿按晚数×房间。
	 * 门票/餐饮/市内交通不逐笔核算 (价格多为估算), 由预算审计师在可支配预算内给出分配建议。
	 */
	draftCostLines(): CostLine[] {
		const travelers = this.request.travelers ?? 1;
		const lines: CostLine[] = [];
		const t = this.get("transport")?.data;
		for (const [label, seg] of [["去程", t?.outbound], ["返程", t?.return]] as const) {
			if (seg) lines.push({ category: "交通", name: `${label} ${seg.number} ${seg.from}→${seg.to}`, unitPrice: seg.pricePerPerson, quantity: travelers });
		}
		const a = this.get("accommodation")?.data;
		if (a && a.nights > 0) {
			lines.push({ category: "住宿", name: `${a.recommended.name} (${a.rooms}间×${a.nights}晚)`, unitPrice: a.recommended.pricePerNight, quantity: a.rooms * a.nights });
		}
		return lines;
	}

	/** 按当前黑板计算预算报告 (固定支出 + 应急金 + 可支配), 可附带模型给的分配 */
	budgetReport(allocation?: BudgetAllocation[]): BudgetReport {
		const { budget, travelers, currency } = this.request;
		const opts = { budget, travelers, currency, reserveRate: BUDGET_RESERVE_RATE };
		const base = computeBudget(this.draftCostLines(), opts);
		if (!allocation?.length) return base;
		return computeBudget(this.draftCostLines(), { ...opts, allocation: fitAllocation(allocation, base.discretionary) });
	}

	/** 给预算审计师参考的行程概况: 景点票价 (研究员给出的参考价)、正餐次数、非步行通行段数 */
	spendingContext(): { days: number; tickets: { name: string; price: number }[]; ticketTotal: number; meals: number; transitLegs: number } {
		const travelers = this.request.travelers ?? 1;
		const stops = this.plan?.days.flatMap((d) => d.stops) ?? [];
		const tickets = stops
			.filter((s) => (s.kind === "sight" || s.kind === "event") && (s.costPerPerson ?? 0) > 0)
			.map((s) => ({ name: s.place, price: s.costPerPerson! }));
		return {
			days: this.plan?.days.length ?? 0,
			tickets,
			ticketTotal: tickets.reduce((n, t) => n + t.price, 0) * travelers,
			meals: stops.filter((s) => s.kind === "meal").length,
			transitLegs: stops.filter((s) => s.transit && s.transit.mode !== "walk" && s.transit.minutes > 0).length,
		};
	}

	/** 重算预算并写入 budget 分区 (保留已有的分配建议) */
	refreshBudget(author = "route-planner", summaryPrefix = "") {
		const prev = this.get("budget")?.data;
		const report = this.budgetReport(prev?.allocation);
		this.write("budget", author, `${summaryPrefix}${renderBudgetTable(report)}`, {
			lines: this.draftCostLines(),
			report,
			allocation: report.allocation,
			suggestions: prev?.suggestions,
		});
		return report;
	}

	// ---------------- 评审 ----------------

	/** 合并评审 findings (按 day+place+issue 去重), 空 findings 也确保分区存在 */
	addReview(findings: ReviewFinding[], summary = "行程评审") {
		const prev = this.get("review")?.data.findings ?? [];
		const seen = new Set(prev.map(reviewKey));
		const add: ReviewFinding[] = [];
		for (const f of findings) {
			const k = reviewKey(f);
			if (seen.has(k)) continue;
			seen.add(k);
			add.push(f);
		}
		this.write("review", "review", summary, { findings: [...prev, ...add] });
		return add;
	}

	reviewFindings(): ReviewFinding[] {
		return this.get("review")?.data.findings ?? [];
	}

	/** 渲染成给 LLM 看的上下文片段 (摘要 + 结构化数据) */
	render(): string {
		const lines = ["## 旅行需求", "```json", JSON.stringify(this.request, null, 2), "```"];
		if (this.plan) {
			const p = this.plan;
			lines.push("## 当前路线进度", `- 阶段: ${p.phase}`);
			if (p.current) lines.push(`- 当前: 第${p.current.day}天 ${p.current.time} @ ${p.current.place}`);
			for (const d of p.days) {
				const places = d.stops.filter((s) => s.kind === "sight").map((s) => s.place);
				lines.push(`- 第${d.day}天 ${d.date} (${d.weekday}) ${d.closed ? "已完成" : "进行中"}: ${places.join(" → ") || "(尚未安排)"}`);
			}
			if (p.scheduled.length) lines.push(`- 已安排景点: ${p.scheduled.join("、")}`);
			const report = this.get("budget")?.data.report;
			if (report) lines.push(`- 预算: ${budgetBrief(report)}`);
		}
		const keys = Object.keys(this.sections) as SectionKey[];
		if (keys.length) {
			lines.push("## 已有规划结果");
			for (const k of keys) {
				const s = this.sections[k]!;
				// review / budget 只放压缩版, 避免每个子 agent 的 prompt 被明细撑大
				if (k === "review") {
					const findings = (s.data as ReviewData).findings.slice(-8);
					lines.push(`### review (by ${s.author})`, s.summary, "结构化数据:", "```json", JSON.stringify({ findings }), "```");
				} else if (k === "budget") {
					const report = (s.data as SectionDataMap["budget"]).report;
					lines.push(`### budget (by ${s.author})`, s.summary, "结构化数据:", "```json", JSON.stringify({ report }), "```");
				} else {
					lines.push(`### ${k} (by ${s.author})`, s.summary, "结构化数据:", "```json", JSON.stringify(s.data), "```");
				}
			}
		}
		return lines.join("\n");
	}

	/**
	 * 按 agent 裁剪的上下文: 只给当前任务需要的信息。
	 * 这是子 agent 延迟的主要优化点 —— 不再把完整 itinerary/目的地/预算表塞进每个 prompt。
	 */
	renderContextFor(agentId: string): string {
		const r = this.request;
		const lines = [
			"## 旅行需求",
			"```json",
			JSON.stringify(
				{
					origin: r.origin,
					destination: r.destination,
					startDate: r.startDate,
					endDate: r.endDate,
					travelers: r.travelers,
					budget: r.budget,
					currency: r.currency,
					preferences: r.preferences,
					events: r.events,
				},
				null,
				2,
			),
			"```",
		];
		const plan = this.plan;
		const report = this.get("budget")?.data.report;
		const transport = this.get("transport")?.data;
		const hotel = this.get("accommodation")?.data;

		if (plan && agentId !== "budget") {
			lines.push("## 路线进度", `- 阶段: ${plan.phase}`);
			if (plan.current) {
				lines.push(`- 当前: 第${plan.current.day}天 ${plan.current.time} @ ${plan.current.place}`);
				const curDay = plan.days.find((d) => d.day === plan.current!.day);
				const curStop = curDay?.stops.at(-1);
				if (curStop?.location) lines.push(`- 当前坐标: ${curStop.location}`);
			}
			// 目的地/行程只关心当前这一天; 评审需要看全部天
			const planDays =
				(agentId === "destination" || agentId === "itinerary") && plan.current
					? plan.days.filter((d) => d.day === plan.current!.day)
					: plan.days;
			for (const d of planDays) {
				if (!d.stops.length) continue;
				const stops = d.stops.map((s) => `${s.start}${s.end && s.end !== s.start ? `-${s.end}` : ""} ${kindLabel(s.kind)} ${s.place}`).join(" → ");
				lines.push(`- 第${d.day}天 ${d.date} (${d.weekday}): ${stops}`);
			}
			if (plan.scheduled.length) lines.push(`- 已安排景点: ${plan.scheduled.join("、")}`);
		}

		if (agentId === "destination") {
			if (transport) {
				const ret = transport.return;
				lines.push(
					"## 交通锚点",
					`- 去程: ${transport.outbound.number} ${transport.outbound.from}→${transport.outbound.to} ${transport.outbound.arriveAt}`,
					`- 返程: ${ret ? `${ret.number} ${ret.from} ${ret.departAt}` : "无"}`,
				);
			}
			if (hotel) lines.push("## 住宿", `- ${hotel.recommended.name} (${hotel.area})${hotel.recommended.location ? `, ${hotel.recommended.location}` : ""}`);
			const attractions = this.get("destination")?.data.attractions ?? [];
			if (attractions.length) {
				lines.push(
					"## 已选景点",
					...attractions.map((a) => `- ${a.name} | ${a.priority} | ${a.location ?? "坐标未知"} | 门票 ${a.ticketPrice}`),
				);
			}
		} else if (agentId === "itinerary") {
			if (transport) {
				const ret = transport.return;
				lines.push(
					"## 交通/住宿",
					`- 去程到达: ${transport.outbound.to} ${transport.outbound.arriveAt}`,
					`- 返程: ${ret ? `${ret.number} ${ret.from} ${ret.departAt}` : "无"}`,
					...(hotel ? [`- 酒店: ${hotel.recommended.name}${hotel.recommended.location ? ` ${hotel.recommended.location}` : ""}`] : []),
				);
			}
			const attractions = this.get("destination")?.data.attractions ?? [];
			if (attractions.length) lines.push("## 地点坐标", ...attractions.map((a) => `- ${a.name}: ${a.location ?? "未知"}`));
		}

		if (report) lines.push("## 预算", `- ${budgetBrief(report)}`);
		if (agentId !== "budget" && agentId !== "transport") {
			const findings = this.reviewFindings().slice(-5);
			if (findings.length) {
				lines.push(
					"## 最近的评审告警",
					...findings.map((f) => `- [${f.severity}] ${f.day ? `第${f.day}天 ` : ""}${f.place ? `${f.place}: ` : ""}${f.issue}`),
				);
			}
		}
		return lines.join("\n");
	}

	/**
	 * 行程完成后给用户同片区备选: 对每天已安排的景点, 找出同一地理片区 (≤3km) 内
	 * 尚未排入的候选景点, 供用户选择替换。
	 */
	private renderAreaAlternatives(): string | undefined {
		const plan = this.plan;
		const candidates = (plan?.candidates ?? []).filter((a): a is Attraction & { location: string } => !!a.location);
		if (!plan || candidates.length < 3) return undefined;
		const clusters = clusterByDistance(candidates, 3);
		const scheduled = new Set((plan.scheduled ?? []).map((s) => s.trim()));
		const lines: string[] = [];
		for (const day of plan.days) {
			const sights = day.stops.filter((s) => s.kind === "sight" && s.activity !== "继续游览").map((s) => s.place);
			if (!sights.length) continue;
			const pool = new Set<string>();
			for (const place of sights) {
				const cluster = clusters.find((c) => c.some((n) => n === place || n.includes(place) || place.includes(n)));
				if (cluster) for (const n of cluster) pool.add(n);
			}
			const alternatives = [...pool]
				.filter((n) => ![...scheduled].some((s) => n.includes(s) || s.includes(n)))
				.filter((n) => !sights.some((s) => n.includes(s) || s.includes(n)))
				.slice(0, 3);
			if (alternatives.length) lines.push(`- 第${day.day}天（${sights.join("、")} 所在片区）: 备选 ${alternatives.join("、")}`);
		}
		if (!lines.length) return undefined;
		return [...lines, "", "想换的话直接回复「第 X 天把 A 换成 B」（B 来自上面的备选），我会只重排第 X 天，其他天不变。"].join("\n");
	}

	/**
	 * 直接可发给用户的完整方案 (代码生成)。
	 * plan_step 完成时不再让总调度用长上下文重写一遍, 省掉一次很慢的最终 LLM 生成。
	 */
	renderFinalPlan(): string {
		const r = this.request;
		const t = this.get("transport")?.data;
		const a = this.get("accommodation")?.data;
		const d = this.get("destination")?.data;
		const report = this.get("budget")?.data.report;
		const lines: string[] = [];
		const days = this.plan?.days.length ?? 0;

		lines.push(`# ${r.destination ?? "行程"}${days ? ` ${days} 日游方案` : ""}`);
		lines.push(
			`> ${r.origin ? `${r.origin} → ` : ""}${r.destination ?? ""}｜${r.startDate ?? ""}${r.endDate ? ` 至 ${r.endDate}` : ""}｜${r.travelers ?? 1} 人` +
				(r.budget !== undefined ? `｜预算 ${r.budget} ${r.currency ?? "CNY"}` : ""),
		);
		if (r.events?.length) {
			lines.push(`> 固定活动：${r.events.map((e) => `${e.name}${e.date ? ` ${e.date}` : ""}${e.venue ? ` @ ${e.venue}` : ""}`).join("；")}`);
		}

		lines.push("", "## 交通");
		if (t) {
			const seg = (label: string, s: typeof t.outbound | undefined) =>
				s
					? `- **${label}**：${s.number} ${s.from} → ${s.to}，${s.departAt} → ${s.arriveAt}，${s.pricePerPerson} 元/人` +
						(s.seatClass ? `，${s.seatClass}` : "") +
						(s.availability ? `，余票：${s.availability}` : "") +
						(s.bookingUrl ? `，[预订](${s.bookingUrl})` : "")
					: `- **${label}**：待确认`;
			lines.push(seg("去程", t.outbound), seg("返程", t.return));
			for (const alt of t.alternatives ?? []) {
				lines.push(`- 备选：${alt.number} ${alt.from} → ${alt.to} ${alt.departAt}→${alt.arriveAt}，${alt.pricePerPerson} 元/人`);
			}
		} else {
			lines.push("- 尚未确定");
		}

		lines.push("", "## 住宿");
		if (a) {
			lines.push(
				`- **${a.recommended.name}**（${a.area}）${a.recommended.type ? ` · ${a.recommended.type}` : ""}`,
				`- ${a.checkIn} 入住，${a.checkOut} 退房；${a.nights} 晚 × ${a.rooms} 间；${a.recommended.pricePerNight} 元/间/晚` +
					(a.recommended.address ? `；地址：${a.recommended.address}` : "") +
					(a.recommended.bookingUrl ? `；[预订](${a.recommended.bookingUrl})` : ""),
			);
			for (const alt of a.alternatives ?? []) lines.push(`- 备选：${alt.name}，${alt.pricePerNight} 元/晚`);
		} else {
			lines.push("- 无住宿安排（当日往返或未安排）");
		}

		lines.push("", "## 行程", this.renderItineraryTimeline());
		const alternatives = this.renderAreaAlternatives();
		if (alternatives) lines.push("", "## 同片区备选景点（可替换）", alternatives);
		if (d) {
			lines.push("", "## 天气与提示", `- 天气：${d.weather.summary}（${d.weather.source}）`);
			if (d.foods.length) {
				lines.push(
					`- 美食：${d.foods.map((f) => `${f.name}${f.area ? `（${f.area}）` : ""}${f.avgCostPerPerson ? ` 人均 ¥${f.avgCostPerPerson}` : ""}`).join("；")}`,
				);
			}
			for (const tip of d.tips ?? []) lines.push(`- ${tip}`);
		}

		lines.push("", "## 预算", this.get("budget")?.summary ?? (report ? renderBudgetTable(report) : "尚未核算"));
		const findings = this.reviewFindings();
		if (findings.length) {
			lines.push("", "## 评审告警（只提示，未自动改路线）");
			for (const f of findings) {
				lines.push(`- [${f.severity}] ${f.day ? `第${f.day}天 ` : ""}${f.place ? `${f.place}：` : ""}${f.issue} —— ${f.suggestion}`);
			}
		}
		lines.push(
			"",
			"## 提示",
			"- 车次/航班/酒店价格为查询时数据，以实际预订为准。",
			"- 需要调整日期/景点/酒店时，告诉我具体改哪一项即可，我会重置对应部分重新规划。",
		);
		return lines.join("\n");
	}

	toJSON(): TripStateJSON {
		return { request: this.request, assumed: this.assumed, assumedTurn: this.assumedTurn, sections: this.sections, plan: this.plan, steps: this.steps };
	}
}

function kindLabel(kind: RouteStop["kind"]): string {
	return { sight: "游览", event: "活动", meal: "用餐", hotel: "住宿", station: "车站", free: "自由" }[kind];
}

function reviewKey(f: ReviewFinding): string {
	return `${f.day ?? ""}|${f.place ?? ""}|${f.issue}`;
}

function minutesOfTime(t: string): number {
	const [h, m] = t.split(":").map(Number);
	return (h ?? 0) * 60 + (m ?? 0);
}

function minusMinutes(t: string, n: number): string {
	const total = minutesOfTime(t) - n;
	if (total < 0) return "00:00";
	if (total >= 24 * 60) return "23:59";
	return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function modeLabel(mode: RouteTransit["mode"]): string {
	return { walk: "步行", transit: "公共交通", driving: "驾车", train: "火车", other: "通行" }[mode];
}

/** 预算表: 固定支出明细 + 应急金 + 可支配预算及其分配 (代码核算, 供摘要和最终预算分区共用) */
export function renderBudgetTable(r: BudgetReport): string {
	const rows = r.lines.map((l) => `| ${l.category} | ${l.name} | ${l.unitPrice} × ${l.quantity} | ${l.subtotal} |`);
	const out = [
		`#### 固定支出 (系统核算, ${r.currency})`,
		"| 类别 | 项目 | 单价 × 数量 | 小计 |",
		"|---|---|---|---|",
		...rows,
		"",
		`**固定支出合计**: ${r.total}`,
	];
	if (r.budget !== undefined && r.discretionary !== undefined) {
		out.push(
			`**总预算** ${r.budget} − 固定支出 ${r.total} − 应急金 ${r.reserve} (${Math.round((r.reserveRate ?? 0) * 100)}%) = **可支配 ${r.discretionary}** · ${r.status}`,
		);
	} else if (r.budget !== undefined) out.push(`**总预算** ${r.budget} · 剩余 ${r.remaining} · **${r.status}**`);
	if (r.allocation?.length) {
		out.push("", "#### 可支配预算分配 (建议)", "| 类别 | 建议金额 | 说明 |", "|---|---|---|", ...r.allocation.map((a) => `| ${a.category} | ${a.amount} | ${a.note} |`));
		out.push("", `分配合计 ${r.allocatedTotal}${r.discretionary !== undefined ? ` / 可支配 ${r.discretionary}` : ""}`);
	}
	return out.join("\n");
}

function stripUndefined<T extends object>(o: T): Partial<T> {
	return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
