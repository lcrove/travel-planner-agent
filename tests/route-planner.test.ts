import assert from "node:assert/strict";
import { test } from "node:test";
import { END } from "@langchain/langgraph";
import {
	computeDayCutoff,
	normalizeLegData,
	PLAN_NODES,
	RESEARCH_BRANCHES,
	routeAfterPickStop,
	routeAfterPrepare,
	routeAfterSelectDay,
	routeAfterStopLeg,
	type PlanStepGraphStateT,
} from "../src/core/route-planner.js";
import { TripState } from "../src/core/trip-state.js";
import type { Attraction, LegData } from "../src/core/schemas.js";

function buildState(): TripState {
	const s = new TripState();
	s.request = { origin: "上海", destination: "杭州", startDate: "2026-12-05", endDate: "2026-12-07", travelers: 2, budget: 4000, currency: "CNY" };
	s.write("transport", "transport", "交通", {
		outbound: { mode: "train", number: "G1", from: "上海虹桥", to: "杭州东", departAt: "2026-12-05 06:13", arriveAt: "2026-12-05 07:07", pricePerPerson: 65 },
		return: { mode: "train", number: "G2", from: "杭州东", to: "上海虹桥", departAt: "2026-12-07 19:38", arriveAt: "2026-12-07 20:23", pricePerPerson: 74 },
	});
	s.write("accommodation", "destination", "住宿", {
		area: "湖滨",
		checkIn: "2026-12-05",
		checkOut: "2026-12-07",
		nights: 2,
		rooms: 1,
		recommended: { name: "测试酒店", pricePerNight: 400 },
	});
	s.write("destination", "destination", "目的地", {
		attractions: [
			{ name: "西湖", suggestedHours: 2, ticketPrice: 0, priority: "recommended" },
			{ name: "收费景点", suggestedHours: 2, ticketPrice: 50, priority: "recommended" },
		],
		foods: [],
		weather: { source: "knowledge", summary: "晴" },
	});
	s.initRoute([
		{ day: 1, date: "2026-12-05", weekday: "周六", startPlace: "", startTime: "", stops: [], closed: false },
		{ day: 2, date: "2026-12-06", weekday: "周日", startPlace: "", startTime: "", stops: [], closed: false },
		{ day: 3, date: "2026-12-07", weekday: "周一", startPlace: "", startTime: "", stops: [], closed: false },
	]);
	s.appendStop({ day: 1, date: "2026-12-05", kind: "station", place: "杭州东", activity: "到达", start: "07:07", end: "07:07" });
	s.appendStop({
		day: 1,
		date: "2026-12-05",
		kind: "sight",
		place: "收费景点",
		activity: "游览",
		start: "07:27",
		end: "09:27",
		costPerPerson: 50,
		transit: { from: "杭州东", mode: "transit", minutes: 20, costPerPerson: 5 },
	});
	s.appendStop({
		day: 1,
		date: "2026-12-05",
		kind: "meal",
		place: "餐厅",
		activity: "用餐",
		start: "09:37",
		end: "10:37",
		costPerPerson: 80,
		transit: { from: "收费景点", mode: "walk", minutes: 10 },
	});
	s.appendStop({
		day: 1,
		date: "2026-12-05",
		kind: "hotel",
		place: "测试酒店",
		activity: "入住酒店",
		start: "10:57",
		end: "10:57",
		transit: { from: "餐厅", mode: "transit", minutes: 20, costPerPerson: 5 },
	});
	s.syncItinerary();
	return s;
}

test("日终截止: 普通日 19:00, 最后一天按返程提前 120 分钟", () => {
	assert.equal(computeDayCutoff(1, 3), "19:00");
	assert.equal(computeDayCutoff(3, 3, "2026-12-07 19:38"), "17:38");
	assert.equal(computeDayCutoff(3, 3), "17:00");
});

test("增量路线 -> ItineraryData: 每段通行单独成 transit, station 映射为 transit", () => {
	const s = buildState();
	const data = s.toItineraryData();
	assert.ok(data);
	assert.equal(data.days.length, 1);
	assert.deepEqual(
		data.days[0]!.items.map((i) => i.kind),
		["transit", "transit", "sight", "transit", "meal", "transit", "hotel"],
	);
	const sight = data.days[0]!.items.find((i) => i.kind === "sight")!;
	assert.equal(sight.place, "收费景点");
	assert.equal(sight.costPerPerson, 50);
	const transit = data.days[0]!.items.find((i) => i.kind === "transit" && i.place.includes("→"))!;
	assert.match(transit.place, /→/);
	assert.ok(transit.start && transit.end);
});

test("逐日时间线明确区分通行和游览, 并标注通行耗时", () => {
	const s = buildState();
	const md = s.renderItineraryTimeline();
	assert.match(md, /逐日时间线/);
	assert.match(md, /\| 通行 \| 杭州东 → 收费景点 \| 公共交通 20 分钟/);
	assert.match(md, /\| 游览 \| 收费景点 · 游览 \| 人均 ¥50/);
});

test("固定活动: 提前到达时单列等待时间, 活动票计入预算", () => {
	const s = buildState();
	s.appendStop({ day: 2, date: "2026-12-06", kind: "hotel", place: "测试酒店", activity: "出发", start: "09:00", end: "09:00" });
	s.appendStop({
		day: 2,
		date: "2026-12-06",
		kind: "event",
		place: "杭州国际博览中心",
		activity: "参加活动",
		start: "10:00",
		end: "17:00",
		arriveAt: "09:20",
		costPerPerson: 100,
		transit: { from: "测试酒店", mode: "transit", minutes: 20, costPerPerson: 5 },
	});
	s.syncItinerary();
	const md = s.renderItineraryTimeline();
	assert.match(md, /\| 09:20–10:00 \| 自由活动 \| 等待活动开始 \|/);
	assert.match(md, /\| 10:00–17:00 \| 活动 \| 杭州国际博览中心 · 参加活动 \| 人均 ¥100 \|/);
	const lines = s.draftCostLines();
	assert.ok(lines.some((l) => l.category === "门票" && l.name === "杭州国际博览中心" && l.unitPrice === 100));
});

test("leg 时间线可确定性修正: 到达早于用餐结束不再触发模型重试", () => {
	const data: LegData = {
		mode: "transit",
		minutes: 85,
		transitMinutes: 20,
		arriveAt: "12:58",
		meal: { place: "餐厅", start: "09:00", end: "13:40", costPerPerson: 60 },
	};
	normalizeLegData("09:00", data);
	assert.equal(data.meal!.start, "09:20", "用餐开始不早于当前 + 纯通行");
	assert.equal(data.arriveAt, "13:41", "到达不早于用餐结束");

	const plain: LegData = { mode: "walk", minutes: 10, transitMinutes: 30, arriveAt: "10:30" };
	normalizeLegData("09:00", plain);
	assert.equal(plain.transitMinutes, 10);
});

test("最终方案由代码生成, 含交通/住宿/时间线/预算", () => {
	const s = buildState();
	const md = s.renderFinalPlan();
	assert.match(md, /^# 杭州 3 日游方案/m);
	assert.match(md, /## 交通/);
	assert.match(md, /## 住宿/);
	assert.match(md, /## 行程/);
	assert.match(md, /逐日时间线/);
	assert.match(md, /## 预算/);
	assert.match(md, /车次\/航班\/酒店价格为查询时数据/);
});

test("同片区备选: 完成后列出未安排的同片区候选", () => {
	const s = buildState();
	const candidates: Attraction[] = [
		{ name: "收费景点", location: "120.160,30.250", suggestedHours: 2, ticketPrice: 50, priority: "recommended" },
		{ name: "备选A", location: "120.161,30.251", suggestedHours: 2, ticketPrice: 0, priority: "recommended" },
		{ name: "备选B", location: "120.162,30.249", suggestedHours: 2, ticketPrice: 0, priority: "optional" },
	];
	s.plan!.candidates = candidates;
	const md = s.renderFinalPlan();
	assert.match(md, /同片区备选景点/);
	assert.match(md, /备选A/);
});

test("子 agent 运行日志持久化并在 fromJSON 恢复", () => {
	const s = buildState();
	s.logAgentRun({
		id: "step-1",
		at: 1,
		phase: "day",
		day: 1,
		action: "第1天 选择下一站",
		agent: "destination",
		task: "pick",
		summary: "选了收费景点",
		transcriptPath: "output/steps/x/001-destination.json",
	});
	assert.equal(s.steps.length, 1);
	const restored = TripState.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
	assert.equal(restored.steps.length, 1);
	assert.equal(restored.steps[0]!.transcriptPath, "output/steps/x/001-destination.json");
});

test("预算推导: 门票/餐费/市内交通逐笔记一次, 目的地候选不重复计入", () => {
	const s = buildState();
	const lines = s.draftCostLines();
	const by = (category: string) => lines.filter((l) => l.category === category);

	assert.equal(by("交通").length, 2);
	assert.equal(by("住宿").length, 1);
	assert.equal(by("门票").length, 1, "收费景点只在行程里计一次");
	assert.equal(by("门票")[0]!.name, "收费景点");
	assert.equal(by("餐饮").length, 1);
	assert.equal(by("市内交通").length, 2, "两段有费用的 leg");

	// 收费景点门票 50×2, 餐厅 80×2, 两段市内交通 5×2
	const total = lines.reduce((n, l) => n + l.unitPrice * l.quantity, 0);
	assert.equal(total, 65 * 2 + 74 * 2 + 400 * 2 + 50 * 2 + 80 * 2 + 5 * 2 + 5 * 2);
});

test("评审 findings 按 day+place+issue 去重", () => {
	const s = buildState();
	s.addReview([{ severity: "warning", day: 1, place: "西湖", issue: "时间紧", suggestion: "调整" }]);
	s.addReview([{ severity: "warning", day: 1, place: "西湖", issue: "时间紧", suggestion: "改顺序" }]);
	assert.equal(s.reviewFindings().length, 1);
	s.addReview([{ severity: "info", day: 2, place: "灵隐寺", issue: "闭馆", suggestion: "换一天" }]);
	assert.equal(s.reviewFindings().length, 2);
});

test("LangGraph 路由: prepare 按 phase 分派, 已有结果直接结束", () => {
	const empty = {} as PlanStepGraphStateT;
	assert.equal(routeAfterPrepare(empty, undefined), PLAN_NODES.transport);
	assert.equal(routeAfterPrepare(empty, "transport"), PLAN_NODES.transport);
	assert.equal(routeAfterPrepare(empty, "day"), PLAN_NODES.selectDay);
	assert.equal(routeAfterPrepare(empty, "finalize"), PLAN_NODES.finalize);
	assert.equal(routeAfterPrepare(empty, "done"), PLAN_NODES.done);
	const withResult = { result: { done: false, phase: "day", next: "" } } as PlanStepGraphStateT;
	assert.equal(routeAfterPrepare(withResult, "day"), END);
});

test("LangGraph 路由: 活动优先 > 日终 > 选下一站; 选站/通行可转日终", () => {
	const s = (x: Partial<PlanStepGraphStateT>) => x as PlanStepGraphStateT;
	const event = { name: "漫展", date: "2026-12-06" };
	assert.equal(routeAfterSelectDay(s({ event, endNote: "上限" })), PLAN_NODES.attendEvent);
	assert.equal(routeAfterSelectDay(s({ endNote: "上限" })), PLAN_NODES.dayEnd);
	assert.equal(routeAfterSelectDay(s({})), PLAN_NODES.pickStop);
	assert.equal(routeAfterSelectDay(s({ result: { done: false, phase: "finalize", next: "" } })), END);
	assert.equal(routeAfterPickStop(s({ endNote: "今天结束" })), PLAN_NODES.dayEnd);
	assert.equal(routeAfterPickStop(s({ attraction: { name: "西湖", suggestedHours: 2, priority: "recommended" } })), PLAN_NODES.stopLeg);
	assert.equal(routeAfterStopLeg(s({ result: { done: false, phase: "day", next: "" } })), END);
	assert.equal(routeAfterStopLeg(s({ endNote: "过晚" })), PLAN_NODES.dayEnd);
});

test("LangGraph 路由 (batch): 交通阶段并行扇出三个研究分支, 逐天走代码排程", () => {
	const empty = {} as PlanStepGraphStateT;
	assert.deepEqual(routeAfterPrepare(empty, "transport", "batch"), [...RESEARCH_BRANCHES]);
	assert.deepEqual(routeAfterPrepare(empty, undefined, "batch"), [...RESEARCH_BRANCHES]);
	assert.equal(routeAfterPrepare(empty, "day", "batch"), PLAN_NODES.selectDay);
	assert.equal(routeAfterSelectDay(empty, "batch"), PLAN_NODES.scheduleDay);
	assert.equal(routeAfterSelectDay({ event: { name: "漫展" } } as PlanStepGraphStateT, "batch"), PLAN_NODES.scheduleDay);
	assert.equal(routeAfterSelectDay({ result: { done: false, phase: "finalize", next: "" } } as PlanStepGraphStateT, "batch"), END);
});

test("天气工具输出 → WeatherInfo (候选池不等天气时由代码补写)", async () => {
	const { weatherInfoFromTool } = await import("../src/core/route-planner.js");
	const w = weatherInfoFromTool(JSON.stringify({ source: "climate", basis: "2021-2025 年同期", summary: { avgHighC: 13.4, avgLowC: 4.2, rainyDayRatio: 0.3, clothing: "毛衣+外套" } }));
	assert.deepEqual(w, { source: "climate", summary: "历史同期气候 (2021-2025 年同期); 平均 4~13°C; 降雨天占 30%; 毛衣+外套", avgHighC: 13.4, avgLowC: 4.2, rainyDayRatio: 0.3 });
	assert.equal(weatherInfoFromTool("not json"), undefined);
	assert.equal(weatherInfoFromTool(JSON.stringify({ stub: true })), undefined);
	assert.equal(weatherInfoFromTool(undefined), undefined);
});
