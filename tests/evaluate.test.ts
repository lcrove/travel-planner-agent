import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateTrip } from "../src/scripts/evaluate.js";
import type { TripStateJSON } from "../src/core/trip-state.js";

const transport = {
	outbound: { mode: "train", number: "G1", from: "上海虹桥", to: "杭州东", departAt: "2026-12-05 07:00", arriveAt: "2026-12-05 08:00", pricePerPerson: 70 },
	return: { mode: "train", number: "G2", from: "杭州东", to: "上海虹桥", departAt: "2026-12-07 18:00", arriveAt: "2026-12-07 19:00", pricePerPerson: 70 },
};
const A = (name: string, extra: object = {}) => ({ name, suggestedHours: 2, ticketPrice: 0, priority: "recommended", category: "历史古迹", location: "120.16,30.24", ...extra });
const stop = (kind: string, place: string, start: string, end = start, extra: object = {}) => ({
	day: 0,
	date: "",
	kind,
	place,
	activity: kind === "sight" ? "游览" : kind,
	start,
	end,
	location: "120.16,30.24",
	transit: kind === "station" && start === "08:00" ? undefined : { from: "x", mode: "transit", minutes: 20, detail: "地铁" },
	...extra,
});

function trip(days: { stops: object[]; weekday?: string }[], candidates = [A("南宋御街"), A("清河坊街"), A("灵隐寺", { openHours: "07:00-17:30" })]): TripStateJSON {
	return {
		request: { destination: "杭州", startDate: "2026-12-05", endDate: "2026-12-07", travelers: 2, budget: 4000, preferences: ["历史", "美食"] },
		sections: {
			transport: { key: "transport", author: "transport", summary: "", data: transport, updatedAt: 0 },
			accommodation: {
				key: "accommodation",
				author: "destination",
				summary: "",
				data: { area: "湖滨", checkIn: "2026-12-05", checkOut: "2026-12-07", nights: 2, rooms: 1, recommended: { name: "酒店", pricePerNight: 300, location: "120.17,30.25" } },
				updatedAt: 0,
			},
		},
		plan: {
			phase: "done",
			scheduled: [],
			candidates,
			days: days.map((d, i) => ({
				day: i + 1,
				date: `2026-12-0${5 + i}`,
				weekday: d.weekday ?? ["周六", "周日", "周一"][i]!,
				startPlace: "",
				startTime: (d.stops[0] as { start: string }).start,
				stops: d.stops.map((s) => ({ ...(s as object), day: i + 1 })),
				endTime: (d.stops.at(-1) as { start: string }).start,
				closed: true,
			})),
		},
	} as unknown as TripStateJSON;
}

const goodDays = [
	{ stops: [stop("station", "杭州东", "08:00"), stop("sight", "南宋御街", "09:00", "11:00"), stop("meal", "知味观", "11:30", "12:30"), stop("sight", "清河坊街", "13:00", "16:00"), stop("meal", "楼外楼", "17:30", "18:30"), stop("hotel", "酒店", "19:00")] },
	{ stops: [stop("hotel", "酒店", "09:00"), stop("sight", "灵隐寺", "09:40", "12:00"), stop("meal", "素斋", "12:10", "13:10"), stop("sight", "岳王庙", "14:00", "16:30"), stop("meal", "杭帮菜", "17:30", "18:30"), stop("hotel", "酒店", "19:10")] },
	{ stops: [stop("hotel", "酒店", "09:00"), stop("sight", "西湖", "09:30", "11:30"), stop("meal", "面馆", "11:40", "12:40"), stop("sight", "雷峰塔", "13:00", "15:00"), stop("station", "杭州东", "15:50")] },
];

test("评测: 合理行程得高分", () => {
	const r = evaluateTrip(trip(goodDays));
	assert.equal(r.scores["可行性"], 100, JSON.stringify(r.issues));
	assert.ok(r.overall >= 90, `综合 ${r.overall}: ${JSON.stringify(r.issues)}`);
	assert.equal(r.grade, "A");
});

test("评测: 超出开放时间 / 闭馆日 / 赶不上返程 都扣可行性", () => {
	const days = structuredClone(goodDays);
	days[1]!.stops[1] = stop("sight", "灵隐寺", "16:07", "18:07"); // 17:30 闭园
	days[2]!.stops[4] = stop("station", "杭州东", "17:45"); // 18:00 发车, 不足 30 分钟
	const r = evaluateTrip(trip(days, [A("南宋御街"), A("清河坊街", { closedOn: ["周六"] }), A("灵隐寺", { openHours: "07:00-17:30" })]));
	const texts = r.issues.filter((i) => i.dim === "可行性").map((i) => i.text).join("\n");
	assert.match(texts, /灵隐寺 游览 16:07-18:07 超出开放时间/);
	assert.match(texts, /清河坊街 周六 闭馆/);
	assert.match(texts, /距发车 18:00 不足 30 分钟/);
	assert.ok(r.scores["可行性"] <= 40);
});

test("评测: 提前收工按行程判定全天, 不会因为结束早就不算全天", () => {
	const days = structuredClone(goodDays);
	days[1]!.stops = [stop("hotel", "酒店", "09:00"), stop("sight", "灵隐寺", "09:40", "12:00"), stop("meal", "素斋", "12:10", "13:10"), stop("hotel", "酒店", "14:24")];
	const r = evaluateTrip(trip(days));
	const texts = r.issues.map((i) => i.text).join("\n");
	assert.match(texts, /14:24 就回酒店, 提前收工/);
	assert.match(texts, /全天只安排了 1 个景点/);
	assert.ok(r.scores["合理性"] <= 75);
});

test("评测: 大景区 '继续游览' 不算重复景点", () => {
	const days = structuredClone(goodDays);
	days[2]!.stops = [
		stop("hotel", "酒店", "09:00"),
		stop("sight", "西湖", "09:30", "12:00"),
		stop("meal", "湖边餐厅", "12:05", "13:05"),
		stop("sight", "西湖", "13:05", "15:00", { activity: "继续游览" }),
		stop("station", "杭州东", "15:50"),
	];
	const r = evaluateTrip(trip(days));
	assert.ok(!r.issues.some((i) => /景点重复/.test(i.text)), JSON.stringify(r.issues));
	assert.equal(r.metrics.sights, 5);
});

test("评测: 缺午餐与超过 90 分钟空档扣合理性", () => {
	const days = structuredClone(goodDays);
	days[0]!.stops = [
		stop("station", "杭州东", "08:00"),
		stop("sight", "南宋御街", "09:00", "11:00"),
		stop("sight", "清河坊街", "13:30", "16:00"),
		stop("meal", "楼外楼", "17:30", "18:30"),
		stop("hotel", "酒店", "19:00"),
	];
	const r = evaluateTrip(trip(days));
	const texts = r.issues.map((i) => i.text).join("\n");
	assert.match(texts, /缺午餐/);
	assert.match(texts, /分钟空档/);
	assert.ok(r.scores["合理性"] < 100);
});
