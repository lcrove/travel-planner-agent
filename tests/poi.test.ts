import assert from "node:assert/strict";
import { test } from "node:test";
import { pickDayStops } from "../src/core/day-scheduler.js";
import { MemoryPoiCache, normalizePoiName, safeCacheGet, safeCacheSet, type PoiCache } from "../src/core/poi-cache.js";
import { EXPLORE_CATEGORIES, filterNearCity, matchPoi, mergePois, parseFliggyPois, poiSearchPlan, renderPoiList } from "../src/core/poi-source.js";
import { createRng, deriveSeed, shuffle } from "../src/core/random.js";
import type { Attraction } from "../src/core/schemas.js";

const FLIGGY = {
	data: {
		itemList: [
			{ id: 202760, name: "杭州宋城", longitude: "120.098741", latitude: "30.169795", address: "之江路148号", category: "主题乐园", poiLevel: "4", freePoiStatus: "NOT_FREE", listRank: "浙江综合乐园景点榜第1名" },
			{ id: 1874, name: "西湖风景名胜区", longitude: "120.121303", latitude: "30.222741", category: "山湖田园", poiLevel: "5", freePoiStatus: "FREE" },
			{ id: 9, name: "岳王庙", longitude: "120.13459", latitude: "30.252443", category: "历史古迹", poiLevel: null },
			{ id: 10, name: "千岛湖魁星楼", longitude: "119.018545", latitude: "29.597054", category: "历史古迹" },
			{ id: 11, name: "无坐标景点", category: "博物馆" },
		],
	},
};

test("飞猪 search_poi 解析: 坐标/等级/免费/排名", () => {
	const pois = parseFliggyPois(JSON.stringify(FLIGGY));
	assert.equal(pois.length, 5);
	assert.deepEqual(pois[0], {
		name: "杭州宋城",
		location: "120.098741,30.169795",
		address: "之江路148号",
		category: "主题乐园",
		poiLevel: 4,
		free: false,
		listRank: "浙江综合乐园景点榜第1名",
		poiId: "202760",
	});
	assert.equal(pois[2]!.poiLevel, undefined);
	assert.equal(pois[4]!.location, undefined);
	assert.deepEqual(parseFliggyPois("not json"), []);
	// registry 给代码的 details.items 形式
	assert.equal(parseFliggyPois({ itemList: FLIGGY.data.itemList }).length, 5);
});

test("合并去重 + 过滤城市外景点 + 名称匹配", () => {
	const a = parseFliggyPois(FLIGGY);
	const merged = mergePois([a, [{ name: "西湖风景名胜区", category: "山湖田园" }], [{ name: "灵隐寺", location: "120.1010,30.2405" }]]);
	assert.equal(merged.filter((p) => normalizePoiName(p.name) === "西湖").length, 1);
	assert.equal(merged.find((p) => p.name === "西湖风景名胜区")!.location, "120.121303,30.222741", "同名保留有坐标的");
	const near = filterNearCity(merged);
	assert.ok(!near.some((p) => p.name === "千岛湖魁星楼"), "100+km 外的千岛湖被过滤");
	assert.ok(near.some((p) => p.name === "无坐标景点"), "无坐标的保留给后续地理编码");

	assert.equal(matchPoi("西湖", near)?.name, "西湖风景名胜区");
	assert.equal(matchPoi("杭州西湖风景名胜区-岳王庙", near)?.name, "岳王庙");
	assert.equal(matchPoi("宋城", near)?.name, "杭州宋城");
	assert.equal(matchPoi("不存在的地方", near), undefined);
	assert.match(renderPoiList(near), /- 杭州宋城 \(主题乐园 \/ 4A \/ 收费 \/ 浙江综合乐园景点榜第1名\) @ 之江路148号/);
});

test("缓存钩子: 规范化 key, 故障不影响调用方", async () => {
	const cache = new MemoryPoiCache();
	await safeCacheSet(cache, { city: "杭州", name: "西湖风景名胜区", location: "1,2", source: "fliggy", updatedAt: 0 });
	assert.equal((await safeCacheGet(cache, "杭州", "西湖"))?.location, "1,2");
	assert.equal(await safeCacheGet(cache, "苏州", "西湖"), undefined);
	assert.equal(cache.listCity("杭州").length, 1);

	const broken: PoiCache = {
		get: () => Promise.reject(new Error("db down")),
		set: () => {
			throw new Error("db down");
		},
	};
	assert.equal(await safeCacheGet(broken, "杭州", "西湖"), undefined);
	await safeCacheSet(broken, { city: "杭州", name: "x", location: "1,2", source: "amap", updatedAt: 0 });
});

test("随机数: 同种子可复现, 派生种子互不相同", () => {
	const a = createRng(42);
	const b = createRng(42);
	assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
	assert.notEqual(deriveSeed(42, "day1"), deriveSeed(42, "day2"));
	const items = [1, 2, 3, 4, 5, 6, 7, 8];
	assert.deepEqual(shuffle(items, createRng(7)), shuffle(items, createRng(7)));
	assert.deepEqual([...shuffle(items, createRng(7))].sort(), items);
});

test("检索类别噪声: 无噪声确定; 有噪声时不同种子会探索不同类别", () => {
	assert.deepEqual(poiSearchPlan(["历史", "美食"]), [undefined, "历史古迹", "文创街区"]);
	assert.deepEqual(poiSearchPlan([]), [undefined, "历史古迹", "山湖田园"]);
	const plans = new Set<string>();
	for (let seed = 0; seed < 30; seed++) {
		const plan = poiSearchPlan(["历史", "美食"], 4, { rng: createRng(seed), noise: 1 });
		assert.equal(plan[0], undefined, "总是保留一次综合搜索");
		assert.ok(plan.length <= 4);
		assert.ok(plan.some((c) => c && EXPLORE_CATEGORIES.includes(c) && c !== "文创街区"), "noise=1 时必然加入探索类别");
		plans.add(plan.join("/"));
	}
	assert.ok(plans.size >= 3, `不同种子应产生不同检索组合, 实际 ${plans.size} 种`);
});

test("排程噪声: 相近景点的顺序随种子变化, 用户自定义景点不会被噪声挤掉", () => {
	const A = (name: string, lng: number, extra: Partial<Attraction> = {}): Attraction => ({
		name,
		location: `${lng},30.250`,
		suggestedHours: 1,
		ticketPrice: 0,
		priority: "recommended",
		...extra,
	});
	const pool = [A("甲", 120.165), A("乙", 120.166), A("丙", 120.167), A("丁", 120.168)];
	const slot = { place: "酒店", location: "120.160,30.250", time: "09:00", cutoff: "19:00", weekday: "周二", maxStops: 1 };
	assert.equal(pickDayStops(pool, slot)[0]!.attraction.name, "甲", "无噪声: 最近的优先");
	const firsts = new Set<string>();
	for (let seed = 0; seed < 20; seed++) firsts.add(pickDayStops(pool, slot, [], { rng: createRng(seed), noise: 0.3 })[0]!.attraction.name);
	assert.ok(firsts.size >= 2, `默认噪声下首站应有变化, 实际 ${[...firsts].join(",")}`);

	const withPreferred = [...pool, A("想去", 120.19)];
	for (let seed = 0; seed < 20; seed++) {
		const names = pickDayStops(withPreferred, { ...slot, maxStops: 3 }, [], { rng: createRng(seed), noise: 0.3 }, new Set(["想去"])).map(
			(p) => p.attraction.name,
		);
		assert.ok(names.includes("想去"), `种子 ${seed}: 用户自定义景点被挤掉 ${names.join(",")}`);
	}
});
