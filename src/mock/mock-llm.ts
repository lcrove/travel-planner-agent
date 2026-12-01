/**
 * 离线 Mock 模式: 用 pi-ai 的 faux provider 模拟 LLM, 无需 API Key 即可跑通整条 multi-agent 链路。
 * 通过 system prompt 识别当前是哪个 agent, 并从任务文本里的 [mode:...] 判断当前步骤。
 */
import {
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	registerFauxProvider,
	type Context,
	type Model,
} from "@mariozechner/pi-ai";

const ATTRACTIONS = [
	{ name: "西湖", suggestedHours: 2, ticketPrice: 0, priority: "recommended", location: "120.14,30.25" },
	{ name: "灵隐寺", suggestedHours: 2, ticketPrice: 75, priority: "recommended", openHours: "07:00-18:00", location: "120.10,30.23" },
	{ name: "浙江省博物馆", suggestedHours: 2, ticketPrice: 0, priority: "recommended", closedOn: ["周一"] },
	{ name: "宋城", suggestedHours: 3, ticketPrice: 310, priority: "optional" },
	{ name: "西溪湿地", suggestedHours: 3, ticketPrice: 80, priority: "recommended" },
	{ name: "河坊街", suggestedHours: 1.5, ticketPrice: 0, priority: "recommended" },
	{ name: "雷峰塔", suggestedHours: 1.5, ticketPrice: 40, priority: "recommended" },
	{ name: "六和塔", suggestedHours: 1.5, ticketPrice: 30, priority: "optional" },
];

const TRANSPORT = {
	outbound: { mode: "train", number: "G7331", from: "上海虹桥", to: "杭州东", departAt: "2026-12-05 06:13", arriveAt: "2026-12-05 07:07", pricePerPerson: 65 },
	return: { mode: "train", number: "G7562", from: "杭州东", to: "上海虹桥", departAt: "2026-12-07 19:38", arriveAt: "2026-12-07 20:23", pricePerPerson: 74 },
};

const WEATHER = { source: "climate", summary: "12 月上旬 4~13°C, 偏干燥", avgHighC: 13, avgLowC: 4 };
const FOODS = [{ name: "知味观", area: "湖滨", avgCostPerPerson: 80 }];

function lastUserText(ctx: Context): string {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i]!;
		if (m.role !== "user") continue;
		return typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
	}
	return "";
}

function toolNamesSinceLastUser(ctx: Context): string[] {
	const names: string[] = [];
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i]!;
		if (m.role === "user") break;
		if (m.role === "toolResult") names.push(m.toolName);
	}
	return names;
}

function lastToolText(ctx: Context, toolName: string): string | undefined {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i]!;
		if (m.role !== "toolResult" || m.toolName !== toolName) continue;
		return m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
	}
	return undefined;
}

/** 只看最后一条用户消息之后的工具结果 (避免读到上一轮的旧结果) */
function lastToolTextSinceLastUser(ctx: Context, toolName: string): string | undefined {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i]!;
		if (m.role === "user") break;
		if (m.role !== "toolResult" || m.toolName !== toolName) continue;
		return m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
	}
	return undefined;
}

const modeOf = (ctx: Context) => lastUserText(ctx).match(/\[mode:([\w-]+)\]/)?.[1];
const mark = (ctx: Context, key: string) => lastUserText(ctx).match(new RegExp(`\\[${key}:([^\\]]*)\\]`))?.[1] ?? "";

function addMinutes(t: string, n: number): string {
	const [h, m] = t.split(":").map(Number);
	const total = (h ?? 0) * 60 + (m ?? 0) + n;
	const hh = Math.floor(Math.min(total, 23 * 60 + 59) / 60);
	const mm = Math.min(total, 23 * 60 + 59) % 60;
	return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

/** 每个模式第一次需要调用哪些工具 (用来演示工具链路, 然后再 submit) */
function toolsFor(subId: string, mode: string): { name: string; args: Record<string, unknown> }[] {
	if (subId === "destination") {
		if (mode === "stop-first") {
			return [
				{ name: "fliggy__search_poi", args: { cityName: "杭州", category: "历史古迹" } },
				{ name: "get_weather_outlook", args: { city: "杭州", startDate: "2026-12-05", endDate: "2026-12-07" } },
			];
		}
		if (mode === "stop") return [{ name: "fliggy__search_poi", args: { cityName: "杭州", category: "历史古迹" } }];
		// 飞猪景点列表已由代码放进任务, 直接提交
		if (mode === "candidates") return [];
		if (mode === "hotel") return [{ name: "fliggy__search_hotel", args: { destName: "杭州", poiName: "西湖", checkInDate: "2026-12-05", checkOutDate: "2026-12-07" } }];
		if (mode === "day-end") return [{ name: "fliggy__search_hotel", args: { destName: "杭州", poiName: "西湖", checkInDate: "2026-12-05", checkOutDate: "2026-12-07" } }];
	}
	if (subId === "itinerary") {
		return [{ name: "amap__maps_direction_transit_integrated", args: { origin: "120.15,30.28", destination: "120.10,30.23", city: "杭州" } }];
	}
	if (subId === "transport") {
		return [
			{ name: "fliggy__search_train", args: { origin: "上海", destination: "杭州", depDate: "2026-12-05" } },
			{ name: "rail12306__get-tickets", args: { date: "2026-12-05", fromStation: "SHH", toStation: "HZH" } },
		];
	}
	// 最终审计的任务里已附费用明细, 直接提交
	if (subId === "budget") return [];
	return [];
}

function destinationData(mode: string, ctx: Context): unknown {
	// batch: 一次性候选池 (不带坐标的由代码地理编码) / 预选酒店
	if (mode === "candidates") return { attractions: ATTRACTIONS, weather: WEATHER, foods: FOODS, tips: ["灵隐寺建议早到避开人流"] };
	if (mode === "hotel") {
		return {
			area: "湖滨",
			recommended: { name: "湖滨精选酒店", pricePerNight: 420, address: "湖滨路 1 号", location: "120.16,30.25" },
			alternatives: [{ name: "西湖边民宿", pricePerNight: 320 }],
		};
	}
	if (mode === "stop-first") {
		return { attraction: ATTRACTIONS[0], weather: WEATHER, foods: FOODS, tips: ["灵隐寺建议早到避开人流"], reason: "从杭州东站过来方便, 先环湖热身" };
	}
	if (mode === "day-end") {
		const existing = lastUserText(ctx).includes("已有住宿");
		const lastDay = mark(ctx, "lastDay") === "true";
		if (lastDay) return { endAt: "station", reason: "mock: 最后一天去车站赶返程" };
		if (existing) return { endAt: "hotel", reason: "mock: 回已选酒店" };
		return {
			endAt: "hotel",
			hotel: {
				area: "湖滨",
				recommended: { name: "湖滨精选酒店", pricePerNight: 420, address: "湖滨路 1 号", location: "120.16,30.25" },
				alternatives: [{ name: "西湖边民宿", pricePerNight: 320 }],
			},
			reason: "mock: 湖滨离西湖和地铁都近",
		};
	}
	const stopsToday = Number(mark(ctx, "stopsToday") || "0");
	if (stopsToday >= 3) return { endDay: true, reason: "mock: 今天安排已够, 结束当天" };
	const scheduled = mark(ctx, "scheduled").split(",").filter(Boolean);
	const next = ATTRACTIONS.find((a) => !scheduled.some((s) => s.includes(a.name) || a.name.includes(s)));
	if (!next) return { endDay: true, reason: "mock: 没有更多候选景点" };
	return { attraction: next, reason: "mock: 与当前地点动线连贯" };
}

function legData(ctx: Context): unknown {
	const now = mark(ctx, "now") || "09:00";
	const [h, m] = now.split(":").map(Number);
	const minutes = (h ?? 0) * 60 + (m ?? 0);
	const lunch = minutes >= 11 * 60 && minutes <= 13 * 60 + 30;
	const dinner = minutes >= 17 * 60 + 30 && minutes <= 19 * 60 + 30;
	if (lunch || dinner) {
		const start = addMinutes(now, 20);
		const end = addMinutes(now, 80);
		return {
			mode: "transit",
			minutes: 85,
			transitMinutes: 20,
			distanceKm: 3.2,
			costPerPerson: 5,
			detail: "mock: 地铁 3 站 + 步行 400m",
			arriveAt: addMinutes(now, 85),
			meal: { place: lunch ? "知味观 (湖滨店)" : "楼外楼", start, end, costPerPerson: 80 },
		};
	}
	return {
		mode: "transit",
		minutes: 20,
		transitMinutes: 20,
		distanceKm: 3.2,
		costPerPerson: 5,
		detail: "mock: 地铁 3 站 + 步行 400m",
		arriveAt: addMinutes(now, 20),
	};
}

function submitData(subId: string, mode: string, ctx: Context): unknown {
	if (subId === "transport") return TRANSPORT;
	if (subId === "destination") return destinationData(mode, ctx);
	if (subId === "itinerary") return legData(ctx);
	if (subId === "budget")
		return {
			allocation: [
				{ category: "门票", amount: 300, note: "mock: 按参考票价留足" },
				{ category: "餐饮", amount: 900, note: "mock: 正餐人均 60~80" },
				{ category: "市内交通", amount: 150, note: "mock: 地铁为主, 少量打车" },
			],
			suggestions: ["mock: 灵隐寺建议早到避开人流", "mock: 住宿可选湖滨, 减少市内交通"],
		};
	if (subId === "review") {
		const day = Number(lastUserText(ctx).match(/第(\d+)天/)?.[1] ?? "0") || undefined;
		return {
			findings: [
				{
					severity: "info",
					day,
					place: mark(ctx, "to") || undefined,
					issue: "mock 评审: 时间段与动线已检查",
					suggestion: "无 (mock)",
				},
			],
		};
	}
	return {};
}

function respond(ctx: Context) {
	const subId = ctx.systemPrompt?.match(/agent-id: (\w+)/)?.[1];
	const done = toolNamesSinceLastUser(ctx);

	if (subId) {
		const mode = modeOf(ctx) ?? "";
		const tools = toolsFor(subId, mode);
		if (done.length === 0 && tools.length) {
			return fauxAssistantMessage(
				tools.map((t) => fauxToolCall(t.name, t.args)),
				{ stopReason: "toolUse" },
			);
		}
		const summary = `【${subId}${mode ? `:${mode}` : ""}】(mock) 已基于 ${done.filter((n) => n !== "submit_result").join(", ") || "任务上下文"} 完成本步。`;
		return fauxAssistantMessage(fauxToolCall("submit_result", { summary, data: submitData(subId, mode, ctx) }), { stopReason: "toolUse" });
	}

	// orchestrator
	// 用全量历史判断需求是否已记录: done 只统计最后一条用户消息之后的工具调用
	const hasRequest = ctx.messages.some((m) => m.role === "toolResult" && m.toolName === "update_trip_request");
	const mockRequest = {
		origin: "上海",
		destination: "杭州",
		startDate: "2026-12-05",
		endDate: "2026-12-07",
		travelers: 2,
		budget: 4000,
		currency: "CNY",
		preferences: ["历史", "美食"],
		events: [
			{
				name: "杭州漫展",
				date: "2026-12-06",
				startTime: "10:00",
				endTime: "17:00",
				venue: "杭州国际博览中心",
				ticketPrice: 100,
			},
		],
	};
	if (!hasRequest) {
		return fauxAssistantMessage(fauxToolCall("update_trip_request", mockRequest), { stopReason: "toolUse" });
	}

	// 离线演示: 用户回复确认后, 带着 confirmed 重发一次需求, 清掉推测标记
	// (真实模型会自己判断; mock 脚本不解析语义, 只看常见确认词)
	const confirming = toolNamesSinceLastUser(ctx).length === 0 && /确认|可以|好的|没问题|都行|就这样|开始|出发|嗯/.test(lastUserText(ctx));
	if (confirming) {
		return fauxAssistantMessage(fauxToolCall("update_trip_request", { ...mockRequest, confirmed: true }), {
			stopReason: "toolUse",
		});
	}

	// 只看本轮用户回复之后的 plan_step 结果, 避免上一轮的确认提示被重复消费
	const planResult = lastToolTextSinceLastUser(ctx, "plan_step");
	if (planResult) {
		let parsed: { done?: boolean; lastAction?: string } | undefined;
		try {
			parsed = JSON.parse(planResult) as { done?: boolean; lastAction?: string };
		} catch {
			// 需求有未确认的推测值: 按真实流程请用户确认, 而不是报「无法解析」
			return fauxAssistantMessage(
				fauxText(`开始规划前还需要确认以下信息:\n\n${planResult.trim().slice(0, 600)}\n\n回复「确认」即可按以上信息继续规划 (mock)。`),
				{ stopReason: "stop" },
			);
		}
		if (parsed.done) {
			return fauxAssistantMessage(
				fauxText(
					`# 杭州 3 日游方案 (mock)\n\n逐步路线规划已完成: ${parsed.lastAction ?? "交通 → 景点 → 两点交通 → 酒店/车站 → 预算/评审"}。\n\n请查看黑板中的 transport / destination / accommodation / itinerary / budget / review 分区。`,
				),
				{ stopReason: "stop" },
			);
		}
	}
	return fauxAssistantMessage(fauxToolCall("plan_step", {}), { stopReason: "toolUse" });
}

export function createMockModel(responseCount = 500): Model<any> {
	const faux = registerFauxProvider({ provider: "mock", models: [{ id: "mock-travel" }] });
	faux.setResponses(Array.from({ length: Math.max(1, responseCount) }, () => (ctx: Context) => respond(ctx)));
	return faux.getModel();
}
