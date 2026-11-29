import assert from "node:assert/strict";
import { test } from "node:test";
import {
	fromFliggyItems,
	mergeTransportOptions,
	parseRailTickets,
	parseStationCodes,
	renderTransportLookupTask,
	selectOptionsForPrompt,
	type TransportOption,
} from "../src/core/transport-lookup.js";

const railText = `车次|出发站 -> 到达站|出发时间 -> 到达时间|历时
G7541 上海虹桥(telecode:AOH) -> 杭州东(telecode:HGH) 05:52 -> 06:51 历时：00:59
- 商务座: 无票 199元
- 一等座: 剩余6张票 91元
- 二等座: 有票 57元
- 无座: 无票 57元
G7654 杭州站(telecode:HZH) -> 上海虹桥(telecode:AOH) 23:30 -> 00:20 历时：00:50
- 二等座: 剩余2张票 70元`;

test("12306 余票解析: 二等座优先、可用座席、跨天到达", () => {
	const [a, b] = parseRailTickets(railText, "2026-12-05");
	assert.equal(a!.number, "G7541");
	assert.equal(a!.seatClass, "二等座");
	assert.equal(a!.price, 57);
	assert.equal(a!.availability, "有票");
	assert.equal(a!.durationMin, 59);
	assert.equal(b!.arriveAt, "2026-12-06 00:20", "跨天到达应加一天");
	assert.equal(b!.availability, "剩余2张票");
});

test("12306 站码解析", () => {
	assert.deepEqual(
		parseStationCodes('{"上海":{"station_code":"SHH"},"杭州":{"station_code":"HZH"}}', "上海", "杭州"),
		{ from: "SHH", to: "HZH" },
	);
	assert.deepEqual(parseStationCodes("bad", "上海", "杭州"), {});
});

test("合并飞猪/12306: 同一车次保留余票与价格, 保留预订链接", () => {
	const fliggy = fromFliggyItems([
		{ mode: "train", number: "G1", from: "上海虹桥", to: "北京南", departAt: "2026-12-05 07:00", arriveAt: "2026-12-05 11:30", price: 100, bookingUrl: "https://x" },
	]);
	const rail = parseRailTickets(
		`G1 上海虹桥(telecode:AOH) -> 北京南(telecode:VNP) 07:00 -> 11:30 历时：04:30
- 二等座: 有票 90元`,
		"2026-12-05",
	);
	const merged = mergeTransportOptions(fliggy, rail);
	assert.equal(merged.length, 1);
	assert.equal(merged[0]!.price, 90);
	assert.equal(merged[0]!.availability, "有票");
	assert.equal(merged[0]!.bookingUrl, "https://x");
	assert.equal(merged[0]!.source, "12306");
});

test("飞猪条目校验: 缺字段/日期格式不对的条目被丢弃", () => {
	const items = fromFliggyItems([
		{ mode: "flight", number: "MU1", from: "虹桥", to: "大兴", departAt: "2026-12-20 07:00", arriveAt: "2026-12-20 09:00", price: 400 },
		{ mode: "flight", number: "", from: "x", to: "y", departAt: "2026-12-20 07:00", arriveAt: "2026-12-20 09:00" },
		{ mode: "train", number: "G1", from: "x", to: "y", departAt: "12-20 07:00", arriveAt: "12-20 09:00" },
	]);
	assert.equal(items.length, 1);
	assert.equal(items[0]!.mode, "flight");
});

function option(partial: Partial<TransportOption> & Pick<TransportOption, "number" | "departAt">): TransportOption {
	return {
		mode: "train",
		from: "上海",
		to: "杭州",
		arriveAt: partial.departAt,
		source: "fliggy",
		...partial,
	};
}

test("返程选项优先 14:00 之后, 并混合最快/最便宜", () => {
	const ret = [
		option({ number: "G1", departAt: "2026-12-07 08:00" }),
		option({ number: "G2", departAt: "2026-12-07 15:00" }),
		option({ number: "G3", departAt: "2026-12-07 18:00" }),
	];
	const picked = selectOptionsForPrompt(ret, "ret");
	assert.ok(picked.every((o) => o.departAt.slice(11) >= "15:00"));

	const out = [
		option({ number: "G1", departAt: "2026-12-05 07:00", durationMin: 300 }),
		option({ number: "G2", departAt: "2026-12-05 08:00", durationMin: 60 }),
		option({ number: "G3", departAt: "2026-12-05 09:00", durationMin: 120 }),
		option({ number: "G4", departAt: "2026-12-05 10:00", durationMin: 130 }),
		option({ number: "G5", departAt: "2026-12-05 11:00", durationMin: 140 }),
	];
	const pickedOut = selectOptionsForPrompt(out, "out");
	assert.ok(pickedOut.some((o) => o.number === "G2"), "最快车次应进入候选");
});

test("列表模式任务: 包含规则和两端选项, 不要求调用工具", () => {
	const out = [option({ number: "G1", departAt: "2026-12-05 08:00", price: 57, availability: "有票" })];
	const ret = [option({ number: "G2", departAt: "2026-12-07 15:00", price: 70 })];
	const text = renderTransportLookupTask({ origin: "上海", destination: "杭州", startDate: "2026-12-05", endDate: "2026-12-07", travelers: 2 }, out, ret);
	assert.match(text, /\[source:list\]/);
	assert.match(text, /不要调用任何工具/);
	assert.match(text, /G1/);
	assert.match(text, /G2/);
	assert.match(text, /15:00/);
});
