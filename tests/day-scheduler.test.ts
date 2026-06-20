import assert from "node:assert/strict";
import { test } from "node:test";
import {
	estimateLeg,
	haversineKm,
	isClosedOn,
	needsMeal,
	parseAmapFirstPoi,
	parseAmapFirstPoiId,
	parseAmapGeo,
	parseAmapPois,
	parseAmapPoiDetail,
	parseAmapRoute,
	parseOpenHours,
	pickDayStops,
	LUNCH,
} from "../src/core/day-scheduler.js";
import type { Attraction } from "../src/core/schemas.js";

const A = (name: string, location: string, extra: Partial<Attraction> = {}): Attraction => ({
	name,
	location,
	suggestedHours: 1.5,
	ticketPrice: 0,
	priority: "recommended",
	...extra,
});

const slot = { place: "酒店", location: "120.160,30.250", time: "09:00", cutoff: "19:00", weekday: "周一", maxStops: 4 };

test("距离与通行估算: 近距离步行, 远距离公交并计票价", () => {
	const km = haversineKm("120.160,30.250", "120.170,30.250")!;
	assert.ok(km > 0.9 && km < 1.0, `约 0.96km, 实际 ${km}`);
	assert.equal(estimateLeg(km).mode, "walk");
	const far = estimateLeg(10);
	assert.equal(far.mode, "transit");
	assert.ok(far.minutes > 40 && far.costPerPerson > 0);
	// 与高德实测量级一致 (1.5km 道路 ≈ 30 分, 16km ≈ 67 分)
	const short = estimateLeg(1.6).minutes;
	assert.ok(short >= 25 && short <= 35, `1.6km 直线约 2km 道路, 实际 ${short} 分`);
	const long = estimateLeg(12.5).minutes;
	assert.ok(long >= 60 && long <= 80, `12.5km 直线约 16km 道路, 实际 ${long} 分`);
	assert.equal(haversineKm(undefined, "1,2"), undefined);
});

test("高德周边搜索: 解析 POI 列表", () => {
	const pois = parseAmapPois(
		'{"pois":[{"name":"附近景点A","location":"120.150,30.250"},{"name":"附近景点B","location":"120.151,30.251"}]}',
	);
	assert.deepEqual(
		pois.map((p) => [p.name, p.location]),
		[
			["附近景点A", "120.150,30.250"],
			["附近景点B", "120.151,30.251"],
		],
	);
	assert.deepEqual(parseAmapPois("bad"), []);
	assert.deepEqual(parseAmapPoiDetail('{"name":"灵隐景区","location":"120.100804,30.240882","address":"灵隐路"}'), {
		name: "灵隐景区",
		location: "120.100804,30.240882",
		address: "灵隐路",
	});
});

test("选点: 最近邻成链, 不跨城来回", () => {
	const near = A("近景点", "120.165,30.250");
	const mid = A("中景点", "120.180,30.250");
	const far = A("远景点", "120.300,30.300");
	const picked = pickDayStops([far, mid, near], slot).map((p) => p.attraction.name);
	assert.deepEqual(picked.slice(0, 2), ["近景点", "中景点"]);
});

test("选点: 闭馆日/已安排/截止时间都会排除", () => {
	const museum = A("博物馆", "120.161,30.250", { closedOn: ["星期一"] });
	const done = A("西湖", "120.162,30.250");
	const long = A("长景点", "120.163,30.250", { suggestedHours: 12 });
	const ok = A("可去", "120.164,30.250");
	const picked = pickDayStops([museum, done, long, ok], slot, ["西湖"]).map((p) => p.attraction.name);
	assert.deepEqual(picked, ["可去"]);
	assert.ok(isClosedOn(museum, "周一"));
});

test("选点: 用户自定义想去景点优先于稍近的 optional; 不超过当天上限", () => {
	const opt = A("随便看看", "120.161,30.250", { priority: "optional" });
	const wanted = A("想去", "120.175,30.250", { priority: "recommended" });
	const picked = pickDayStops([opt, wanted], { ...slot, maxStops: 1 }, [], undefined, new Set(["想去"]));
	assert.equal(picked.length, 1);
	assert.equal(picked[0]!.attraction.name, "想去");
});

test("选点: 开放时间未到会等待; 跨午饭预留用餐", () => {
	const late = A("晚开门", "120.161,30.250", { openHours: "10:00-17:00", suggestedHours: 2 });
	const [p] = pickDayStops([late], slot);
	assert.equal(p!.estArrive, "10:00");
	assert.equal(p!.estEnd, "12:00");
	const [q] = pickDayStops([A("中午景点", "120.161,30.250", { suggestedHours: 2 })], { ...slot, time: "11:40" });
	assert.ok(q!.estArrive >= "12:40", `应先吃午饭, 实际 ${q!.estArrive}`);
	assert.ok(needsMeal("11:00", 180, LUNCH));
	assert.ok(!needsMeal("09:00", 60, LUNCH));
	assert.ok(!needsMeal("15:00", 60, LUNCH));
});

test("开放时间解析", () => {
	assert.deepEqual(parseOpenHours("9:00-17:30"), ["09:00", "17:30"]);
	assert.deepEqual(parseOpenHours("全天 08:30~22:00"), ["08:30", "22:00"]);
	assert.equal(parseOpenHours("全天开放"), undefined);
});

test("高德结果解析: 公交/步行/地理编码/周边 (含被截断的文本)", () => {
	const transit =
		'{"origin":"120.2133,30.2913","destination":"120.169899,30.239827","distance":"9891","transits":[{"duration":"2441","walking_distance":"1261","segments":[{"walking":{"distance":"175","duration":"149"},"bus":{"buslines":[{"name":"地铁1号线(萧山国际机场--湘湖)","distance":"9230","duration":"1170"';
	assert.deepEqual(parseAmapRoute(transit, "transit"), { mode: "transit", minutes: 41, distanceKm: 9.9, detail: "地铁1号线" });
	const walk = '{"route":{"origin":"a","destination":"b","paths":[{"distance":596,"duration":477,"steps":[]}]}}';
	assert.deepEqual(parseAmapRoute(walk, "walk"), { mode: "walk", minutes: 8, distanceKm: 0.6, detail: undefined });
	assert.equal(parseAmapRoute('{"error":"x"}', "walk"), undefined);
	assert.equal(parseAmapGeo('{"results":[{"city":"杭州市","location":"120.212600,30.290851"}]}'), "120.212600,30.290851");
	assert.deepEqual(parseAmapFirstPoi('{"pois":[{"id":"B0H6","name":"禹庭盏碟(鼓楼店)","address":"中河中路29号"},{"name":"别的","location":"1,2"}]}'), {
		name: "禹庭盏碟(鼓楼店)",
		location: undefined,
	});
	assert.equal(parseAmapFirstPoiId('{"pois":[{"id":"B0FFFDIGWR","name":"杭州西湖风景名胜区-岳王庙"}]}'), "B0FFFDIGWR");
	assert.equal(parseAmapGeo('{"id":"B0FFFDIGWR","location":"120.134590,30.252443","address":"北山街80号"}'), "120.134590,30.252443");
	assert.equal(parseAmapGeo('{"id":"","name":"","location":""}'), undefined);
});

test("饭点: 早上出发不会为了午饭在原地等; 接近饭点才先吃", async () => {
	const { needsMeal, LUNCH } = await import("../src/core/day-scheduler.js");
	assert.equal(needsMeal("09:00", 300, LUNCH), false, "09:00 出发游 4 小时不应先吃午饭");
	assert.equal(needsMeal("11:05", 180, LUNCH), true, "接近饭点且会跨过饭点 (14:05 > 13:30) 时先吃");
	assert.equal(needsMeal("11:05", 120, LUNCH), false, "13:05 前就能结束的不必先吃");
	assert.equal(needsMeal("14:00", 30, LUNCH), true, "14:30 前仍可补午饭");
	assert.equal(needsMeal("14:40", 30, LUNCH), false);
	const [p] = pickDayStops([A("大景区", "120.161,30.250", { suggestedHours: 4 })], slot);
	assert.equal(p!.estArrive < "10:00", true, `应直接出发, 实际 ${p!.estArrive}`);
});

test("回程纳入截止: 远处景点游完回不了酒店就不选; 同坐标视为同一地点", async () => {
	const { exceedsReturn, sameSpot } = await import("../src/core/day-scheduler.js");
	assert.equal(exceedsReturn("18:30", "120.40,30.30", "120.16,30.25", "19:00"), true, "约 24km, 估算回程约 2 小时");
	assert.equal(exceedsReturn("18:30", "120.30,30.30", "120.16,30.25", "19:00"), false, "约 14km, 估算回程约 83 分钟, 仍在宽限内");
	assert.equal(exceedsReturn("18:30", "120.165,30.25", "120.16,30.25", "19:00"), false);
	assert.equal(exceedsReturn("18:30", undefined, "120.16,30.25", "19:00"), false);
	const far = A("远郊景点", "120.40,30.30", { suggestedHours: 2 });
	const late = { ...slot, time: "14:30", hadLunch: true, endLocation: "120.160,30.250" };
	assert.deepEqual(pickDayStops([far], late), [], "约 16:20 到达、18:20 游完 (未超 19:00), 但回酒店约需 110 分钟, 超过 20:00");
	assert.equal(pickDayStops([far], { ...late, endLocation: undefined }).length, 1, "不知道日终地点时不限制");
	assert.ok(sameSpot("120.101101,30.239119", "120.101101,30.239119"));
	assert.ok(!sameSpot("120.1709,30.2402", "120.1690,30.2398"), "河坊街与胡庆余堂相距约 190m, 不算同一地点");
});
