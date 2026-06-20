import assert from "node:assert/strict";
import { test } from "node:test";
import { checkReadiness, detectUnstated, extractOrigin } from "../src/core/requirements.js";
import { resolveDate } from "../src/tools/dates.js";

// 2026-11-28 是周六
const TODAY = "2026-11-28";

test("resolve_date: 相对日期", () => {
	assert.equal(resolveDate("明天", TODAY).date, "2026-11-29");
	assert.equal(resolveDate("后天", TODAY).date, "2026-11-30");
	assert.equal(resolveDate("后天", TODAY).weekday, "周一");
	assert.equal(resolveDate("大后天", TODAY).date, "2026-12-01");
	assert.equal(resolveDate("3天后", TODAY).date, "2026-12-01");
	assert.equal(resolveDate("十天后", TODAY).date, "2026-12-08");
});

test("resolve_date: 星期与周末", () => {
	assert.equal(resolveDate("下周五", TODAY).date, "2026-12-04");
	assert.equal(resolveDate("下周一", TODAY).date, "2026-11-30");
	assert.equal(resolveDate("周日", TODAY).date, "2026-11-29");
	assert.ok(resolveDate("周三", TODAY).note, "本周三已过去应提示");
	const weekend = resolveDate("本周末", TODAY);
	assert.deepEqual([weekend.date, weekend.endDate], ["2026-11-28", "2026-11-29"]);
	const next = resolveDate("下周末", TODAY);
	assert.deepEqual([next.date, next.endDate], ["2026-12-05", "2026-12-06"]);
});

test("resolve_date: 具体日期与节日", () => {
	assert.equal(resolveDate("12月5号", TODAY).date, "2026-12-05");
	assert.equal(resolveDate("十二月五日", TODAY).date, "2026-12-05");
	assert.equal(resolveDate("3月1日", TODAY).date, "2027-03-01", "已过去的月日 → 明年");
	assert.equal(resolveDate("2027-01-02", TODAY).date, "2027-01-02");
	assert.equal(resolveDate("5号", TODAY).date, "2026-12-05", "只说几号 → 下个月");
	assert.equal(resolveDate("元旦", TODAY).date, "2027-01-01");
	assert.throws(() => resolveDate("2月30日", TODAY), /不存在/);
});

test("resolve_date: 笔误/无法解析时要求向用户确认, 不猜测", () => {
	assert.throws(() => resolveDate("后台", TODAY), /请向用户确认/);
});

test("推测检测: 用户只说 '后台去杭州玩一趟' 时, 出发地/日期/人数/预算/偏好均为推测", () => {
	const unstated = detectUnstated(
		{ origin: "上海", destination: "杭州", startDate: "2026-12-04", endDate: "2026-12-06", travelers: 1, budget: 3000, preferences: ["西湖", "灵隐寺", "美食", "慢节奏"] },
		"后台去杭州玩一趟",
	);
	assert.deepEqual(unstated.sort(), ["budget", "endDate", "origin", "preferences", "startDate", "travelers"].sort());
	assert.ok(!unstated.includes("destination"));
});

test("推测检测: 搜索得到的活动信息需要用户确认", () => {
	const event = { name: "杭州漫展", date: "2026-12-06", venue: "杭州国际博览中心" };
	assert.ok(detectUnstated({ events: [event] }, "下周去杭州看漫展").includes("events"));
	assert.ok(detectUnstated({ events: [event] }, "下周去参加杭州漫展").includes("events"), "只说了活动名、没说日期也要确认");
	assert.ok(!detectUnstated({ events: [event] }, "下周日 12 月 6 日去参加杭州漫展").includes("events"));
});

test("推测检测: 用户明确给出的信息不被标记", () => {
	const text = "12月20日到22日, 我和女朋友从上海去南京, 预算4000, 喜欢历史和美食";
	assert.deepEqual(
		detectUnstated({ origin: "上海市", destination: "南京", startDate: "2026-12-20", endDate: "2026-12-22", travelers: 2, budget: 4000, preferences: ["历史", "美食"] }, text),
		[],
	);
});

test("出发地兜底: 只提取用户原话里明确的 '从X...'", () => {
	assert.equal(extractOrigin("12月5日到7日, 2个人从上海去杭州玩3天"), "上海");
	assert.equal(extractOrigin("从上海市出发, 去杭州"), "上海市");
	assert.equal(extractOrigin("我们一家从北京飞到三亚"), "北京");
	assert.equal(extractOrigin("从家里出发去杭州"), undefined);
	assert.equal(extractOrigin("明天去杭州玩"), undefined);
});

test("自定义想去景点: 模型自行补的名称会被标为推测", () => {
	assert.ok(detectUnstated({ customAttractions: ["良渚古城遗址公园"] }, "去杭州玩三天").includes("customAttractions"));
	assert.ok(!detectUnstated({ customAttractions: ["良渚古城遗址公园"] }, "想去良渚古城遗址公园").includes("customAttractions"));
});

test("委派前检查: 缺必填项或有未确认推测时拒绝", () => {
	const r1 = checkReadiness({ destination: "杭州" }, []);
	assert.equal(r1.ok, false);
	assert.deepEqual(r1.missing, ["startDate", "endDate"]);
	const r2 = checkReadiness({ destination: "杭州", startDate: "2026-11-30", endDate: "2026-12-01", origin: "上海" }, ["origin"], "transport");
	assert.equal(r2.ok, false);
	assert.deepEqual(r2.unconfirmed, ["origin"]);
	assert.match(r2.message!, /推测/);
	assert.equal(checkReadiness({ destination: "杭州", startDate: "2026-11-30", endDate: "2026-12-01" }, [], "destination").ok, true);
	assert.deepEqual(checkReadiness({ destination: "杭州", startDate: "2026-11-30", endDate: "2026-12-01" }, [], "transport").missing, ["origin"], "交通需要出发地");
});

test("日期: 用户写明月日时, 模型换算年份后自报的 '推测' 会被去掉", async () => {
	const { dateExplicitlyStated, dropStatedDateAssumptions } = await import("../src/core/requirements.js");
	const text = "12月5日到7日, 2个人从上海去杭州玩3天";
	assert.equal(dateExplicitlyStated("2026-12-05", text), true);
	assert.equal(dateExplicitlyStated("2026-12-07", text), true, "区间写法的结束日");
	assert.equal(dateExplicitlyStated("2026-12-17", text), false);
	assert.equal(dateExplicitlyStated("2026-12-06", "下周末去杭州"), false);
	assert.equal(dateExplicitlyStated("2026-12-20", "12月20号出发"), true);
	const req = { startDate: "2026-12-05", endDate: "2026-12-07", travelers: 2 };
	assert.deepEqual(dropStatedDateAssumptions(["startDate", "endDate", "travelers"], req, text), ["travelers"]);
	assert.deepEqual(dropStatedDateAssumptions(["startDate", "endDate"], req, "下个月去杭州玩3天"), ["startDate", "endDate"]);
});
