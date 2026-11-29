import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import type { ItineraryData } from "../src/core/schemas.js";
import { TripState } from "../src/core/trip-state.js";
import { ItineraryTracker } from "../src/web/itinerary-tracker.js";

const require = createRequire(import.meta.url);
const ML = require("../web/map-logic.js");

const day = (d: number, places: string[]): ItineraryData["days"][number] => ({
	day: d,
	date: `2026-12-0${d}`,
	items: places.map((p, i) => ({ start: `0${8 + i}:00`, place: p, activity: "游览", kind: "sight" as const })),
});

test("地图映射: 高德路线工具调用 → 地图路线动作 (公交默认取目的地城市)", () => {
	const a = ML.toLiveAction(
		{ type: "tool_call", agent: "itinerary", tool: "amap__maps_direction_transit_integrated", args: { origin: "118.79,32.06", destination: "118.85, 32.04" } },
		"南京",
	);
	assert.deepEqual(a, { kind: "route", type: "transit", from: [118.79, 32.06], to: [118.85, 32.04], city: "南京", source: "itinerary → amap__maps_direction_transit_integrated" });
	const w = ML.toLiveAction({ type: "tool_call", agent: "x", tool: "amap__maps_direction_walking", args: { origin: "1,2", destination: "3,4" } }, "南京");
	assert.equal(w.type, "walking");
	assert.equal(w.city, undefined);
});

test("地图映射: 关键词/周边搜索 → 地图打点; 无关工具与非法坐标忽略", () => {
	assert.deepEqual(ML.toLiveAction({ type: "tool_call", agent: "d", tool: "amap__maps_text_search", args: { keywords: "盐水鸭" } }, "南京"), {
		kind: "poi",
		keyword: "盐水鸭",
		city: "南京",
		center: undefined,
		radius: undefined,
		source: "d → amap__maps_text_search",
	});
	const near = ML.toLiveAction({ type: "tool_call", agent: "d", tool: "amap__maps_around_search", args: { keywords: "餐厅", location: "118.8,32.0", radius: "800" } }, "南京");
	assert.deepEqual(near.center, [118.8, 32.0]);
	assert.equal(near.city, undefined, "周边搜索以坐标为准");
	assert.equal(near.radius, 800);
	assert.equal(ML.toLiveAction({ type: "tool_call", agent: "t", tool: "fliggy__search_train", args: {} }, "南京"), null);
	assert.equal(ML.toLiveAction({ type: "tool_call", agent: "i", tool: "amap__maps_direction_walking", args: { origin: "中山陵", destination: "1,2" } }), null);
});

test("每日路线点: 地名补全城市, 不足两点返回 null", () => {
	assert.deepEqual(ML.dayRoutePoints(["中山陵", "南京博物院"], "南京"), [
		{ keyword: "南京中山陵", city: "南京" },
		{ keyword: "南京博物院", city: "南京" },
	]);
	assert.equal(ML.dayRoutePoints(["中山陵"], "南京"), null);
});

test("错误码解释: Key 类型不匹配给出可操作提示", () => {
	assert.match(ML.explainError("USERKEY_PLAT_NOMATCH"), /Web端\(JS API\)/);
	assert.match(ML.explainError("INVALID_USER_SCODE"), /AMAP_SECURITY_KEY/);
});

test("行程版本: 每次更新生成新版本, 对比每日地点增删", () => {
	const state = new TripState();
	state.request.destination = "南京";
	const tracker = new ItineraryTracker(() => state);
	state.write("itinerary", "itinerary", "v1", { days: [day(1, ["中山陵", "明孝陵（含石象路）", "夫子庙"]), day(2, ["南京博物院", "老门东"])] });
	state.write("itinerary", "itinerary", "v2", { days: [day(1, ["中山陵", "美龄宫", "夫子庙"]), day(2, ["南京博物院", "老门东"])] });
	assert.equal(tracker.versions.length, 2);
	const [v1, v2] = tracker.versions;
	assert.deepEqual(v1!.days[0]!.places, ["中山陵", "明孝陵", "夫子庙"], "去掉括号注释");
	assert.equal(v2!.city, "南京");
	assert.deepEqual(v2!.days[0]!.added, ["美龄宫"]);
	assert.deepEqual(v2!.days[0]!.removed, ["明孝陵"]);
	assert.deepEqual(v2!.days[1]!.added, []);
	tracker.reset();
	assert.equal(tracker.versions.length, 1, "重置后当前行程作为 v1");
	tracker.dispose();
});
