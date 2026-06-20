import assert from "node:assert/strict";
import { test } from "node:test";
import { clusterByDistance, districtOf, nearestAreaPairs, pickHotelAnchor, renderGeoSummary, summarizeGeo, type GeoPoint } from "../src/core/geo-cluster.js";
import { accessPoints, closestPair, haversineKm, parseAmapGeoAll } from "../src/core/day-scheduler.js";
import { parseFliggyHotels } from "../src/core/poi-source.js";

// 杭州真实坐标 (飞猪 search_poi, 2026-11-29)
const HZ: GeoPoint[] = [
	{ name: "清河坊街", location: "120.170344,30.238921", address: "浙江省杭州市上城区河坊街" },
	{ name: "南宋御街", location: "120.169960,30.247680", address: "浙江省杭州市上城区中山中路" },
	{ name: "城隍阁景区", location: "120.164726,30.236413", address: "浙江省杭州市上城区吴山" },
	{ name: "钱王祠", location: "120.157932,30.242848", address: "浙江省杭州市上城区南山路" },
	{ name: "灵隐寺", location: "120.101101,30.240900", address: "浙江省杭州市西湖区法云弄1号" },
	{ name: "灵隐飞来峰", location: "120.101101,30.239119", address: "浙江省杭州市西湖区灵隐路法云弄1号" },
	{ name: "桥西历史街区", location: "120.143255,30.301757", address: "浙江省杭州市拱墅区桥弄街" },
	{ name: "小河直街", location: "120.135972,30.307029", address: "浙江省杭州市拱墅区小河路" },
	{ name: "良渚古城遗址公园", location: "119.991005,30.389549", address: "浙江省杭州市余杭区瓶窑镇" },
	{ name: "没有坐标的景点" },
];

test("地址提取 区/县", () => {
	assert.equal(districtOf("浙江省杭州市西湖区龙井路1号"), "西湖区");
	assert.equal(districtOf("浙江省杭州市余杭区瓶窑镇"), "余杭区");
	assert.equal(districtOf("之江路148号"), undefined);
	assert.equal(districtOf(undefined), undefined);
});

test("自定义锚点: 以指定景点为片区中心, 剩余景点退回原聚类", () => {
	const pois: GeoPoint[] = [
		{ name: "想去A", location: "120.150,30.250" },
		{ name: "附近B", location: "120.151,30.250" },
		{ name: "远C", location: "120.300,30.300" },
		{ name: "远D", location: "120.301,30.300" },
	];
	const g = summarizeGeo(pois, { anchors: ["想去A"] });
	const anchored = g.areas.find((a) => a.anchor === "想去A");
	assert.ok(anchored, "应生成自定义锚点片区");
	assert.deepEqual(new Set(anchored!.members), new Set(["想去A", "附近B"]));
	assert.ok(!anchored!.members.includes("远C"));
	assert.ok(g.areas.some((a) => !a.anchor && a.members.includes("远C")), "剩余景点应退回原聚类");
	assert.equal(g.areaOf.get("附近B"), anchored!.id);
});

test("全链接聚类: 片区内任意两点 ≤ 阈值, 不会连成一串", () => {
	// 一串间隔 1km 的点: 单链接会全部连成一片, 全链接按 3km 直径切开
	const chain = Array.from({ length: 8 }, (_, i) => ({ name: `P${i}`, location: `${(120 + i * 0.0104).toFixed(4)},30.25` }));
	const groups = clusterByDistance(chain, 3);
	assert.ok(groups.length >= 2, `应切成多个片区, 实际 ${groups.length}`);
	const loc = new Map(chain.map((p) => [p.name, p.location]));
	for (const g of groups) for (const a of g) for (const b of g) assert.ok(haversineKm(loc.get(a), loc.get(b))! <= 3.0001);
	assert.deepEqual(groups.flat().sort(), chain.map((p) => p.name).sort(), "每个点恰好属于一个片区");
});

test("杭州真实景点: 河坊街一带 / 灵隐 / 运河 各成片区, 良渚为远郊", () => {
	const g = summarizeGeo(HZ);
	const areaOf = (n: string) => g.areaOf.get(n);
	assert.equal(areaOf("清河坊街"), areaOf("南宋御街"));
	assert.equal(areaOf("清河坊街"), areaOf("城隍阁景区"));
	assert.equal(areaOf("灵隐寺"), areaOf("灵隐飞来峰"));
	assert.equal(areaOf("桥西历史街区"), areaOf("小河直街"));
	assert.notEqual(areaOf("清河坊街"), areaOf("灵隐寺"));
	assert.notEqual(areaOf("清河坊街"), areaOf("小河直街"));
	assert.deepEqual(g.outliers, ["良渚古城遗址公园"]);
	assert.deepEqual(g.unknown, ["没有坐标的景点"]);
	const hefang = g.areas.find((a) => a.members.includes("清河坊街"))!;
	assert.equal(hefang.id, "A", "成员最多的片区排第一");
	assert.equal(hefang.district, "上城区");
	assert.ok(hefang.diameterKm <= 3);
});

test("给模型的距离概况: 片区/相邻片区/远郊/无坐标, 片区间不列成大矩阵", () => {
	const g = summarizeGeo(HZ);
	const text = renderGeoSummary(g);
	assert.match(text, /- 片区 A \(上城区\): 4 个, 彼此 ≤[\d.]+km, 距市中心 [\d.]+km — /);
	assert.match(text, /相邻片区 \(质心直线距离, 单程\):\n- [A-Z] ↔ [A-Z]: [\d.]+km, 公交约 \d+ 分钟/);
	assert.match(text, /远郊片区 \(距市中心 >12km, 去一次通常要占半天\): 片区 [A-Z] \([\d.]+km, 单程约 \d+ 分钟\)/);
	assert.match(text, /无坐标 \(距离未知\): 没有坐标的景点/);
	const pairs = nearestAreaPairs(g);
	assert.ok(pairs.length <= 12);
	assert.ok(!pairs.some(([k]) => k.split("-").every((id) => g.farAreas.includes(id))), "远郊片区之间的距离不列");
	assert.equal(renderGeoSummary(summarizeGeo([{ name: "x" }])), "(景点均无坐标, 无法估算距离)");
});

test("大景区出入口: 进入取离当前位置最近的入口, 离开取离下一站最近的出口", () => {
	// 西湖: 飞猪坐标在西南角龙井路; 高德给出湖滨 / 北山路两个点
	const xihu = { location: "120.121303,30.222741", entrances: ["120.158108,30.241651", "120.156832,30.260652"] };
	assert.equal(accessPoints(xihu).length, 3);
	const hotel = "120.165501,30.252960"; // 湖滨仁和路附近
	const enter = closestPair([hotel], accessPoints(xihu));
	assert.notEqual(enter.to, xihu.location, "不应走飞猪给的西南角坐标");
	assert.equal(enter.to, "120.156832,30.260652", "北山路点约 1.2km, 比湖滨点 (约 1.45km) 更近");
	assert.ok(enter.km! < 1.5, `最近入口应在 1.5km 内, 实际 ${enter.km}`);
	assert.ok(haversineKm(hotel, xihu.location)! > 5, "飞猪单一坐标离酒店 5km 以上");
	const lingyin = "120.101101,30.240900";
	assert.equal(closestPair(accessPoints(xihu), [lingyin]).from, "120.121303,30.222741", "去灵隐从西南侧离开");
	assert.deepEqual(parseAmapGeoAll('{"results":[{"location":"120.158108,30.241651"},{"location":"120.156832,30.260652"},{"location":"120.158108,30.241651"}]}'), [
		"120.158108,30.241651",
		"120.156832,30.260652",
	]);
});

test("酒店: 飞猪酒店解析; 锚点选景点价值最高的非远郊片区", () => {
	const hotels = parseFliggyHotels({
		itemList: [
			{ name: "汉庭杭州西湖仁和路酒店", price: "¥222", star: "舒适型", latitude: "30.2529599", longitude: "120.165501", interestsPoi: "近杭州西湖风景名胜区" },
			{ name: "无坐标酒店", price: "价格待定" },
		],
	});
	assert.deepEqual(hotels[0], { name: "汉庭杭州西湖仁和路酒店", price: 222, star: "舒适型", location: "120.165501,30.2529599", address: undefined, near: "近杭州西湖风景名胜区" });
	assert.equal(hotels[1]!.price, undefined);
	assert.equal(hotels[1]!.location, undefined);

	const g = summarizeGeo(HZ);
	const loc = new Map(HZ.map((p) => [p.name, p.location]));
	const anchor = pickHotelAnchor(g, () => 1, (n) => loc.get(n))!;
	assert.equal(anchor.area.id, "A", "成员最多的河坊街片区");
	assert.ok(anchor.area.members.includes(anchor.poiName));
	// 远郊片区即使权重很高也不作为锚点
	const far = pickHotelAnchor(g, (n) => (n === "良渚古城遗址公园" ? 100 : 1));
	assert.notEqual(far!.poiName, "良渚古城遗址公园");
});
