/**
 * 行程质量评测 (规则化、可复现, 不调用 LLM)。
 *
 *   npm run eval -- output/e2e-batch-run13.log output/e2e-batch-run14.log ...   # e2e 日志
 *   npm run eval -- sessions/2026xxxx.json                                       # 或会话文件
 *   npm run eval                                                                 # 默认最近 3 个 e2e 日志
 *
 * 参考 TripTailor / TravelPlanner 的 "可行性 + 合理性 + 个性化" 三维评估, 加上预算与数据可信度:
 *
 *   维度 (权重)        检查项
 *   可行性 (35%)       时间线有序 / 开放时间 / 闭馆日 / 赶上返程 / 每天闭合 / 景点不重复 / 交通日期
 *   合理性 (25%)       通行占比 / 晚归 / 空档 / 景点密度 / 正餐 / 跨片区 / 末日到站过早
 *   个性化 (15%)       偏好匹配率 / 美食偏好 / 多样性 / 自定义景点覆盖
 *   预算 (10%)         是否超支、预算利用率
 *   数据可信度 (15%)   景点坐标 / 通行来自地图 / 交通车次票价 / 酒店坐标价格 / 具体餐厅
 *
 * 另列 (不计分): 评审师告警数、端到端耗时、LLM 调用数。结果写入 output/eval-<时间>.md
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isClosedOn, minutesOf, parseOpenHours } from "../core/day-scheduler.js";
import { clusterByDistance } from "../core/geo-cluster.js";
import type { Attraction } from "../core/schemas.js";
import type { RouteDay, RouteStop, TripStateJSON } from "../core/trip-state.js";

export interface Issue {
	dim: Dimension;
	penalty: number;
	day?: number;
	text: string;
}
export type Dimension = "可行性" | "合理性" | "个性化" | "预算" | "数据可信度";
export const WEIGHTS: Record<Dimension, number> = { 可行性: 0.35, 合理性: 0.25, 个性化: 0.15, 预算: 0.1, 数据可信度: 0.15 };

export interface EvalResult {
	scores: Record<Dimension, number>;
	overall: number;
	grade: "A" | "B" | "C" | "D";
	issues: Issue[];
	metrics: {
		days: number;
		sights: number;
		meals: number;
		transitMinutes: number;
		transitShare: number;
		budgetTotal?: number;
		budget?: number;
		reviewWarnings: number;
		reviewCritical: number;
		preferenceMatch: number;
		estimatedLegs: number;
		legs: number;
	};
}

const PREF_PATTERNS: [RegExp, RegExp][] = [
	[/历史|古迹|文化|人文/, /历史|古迹|博物|纪念|寺|祠|庙|故居|遗址|街区|古|塔|书院|御街|城隍|陵|宫|府|园林|印社/],
	[/博物|展览|艺术/, /博物|美术|艺术|展览|纪念馆/],
	[/自然|山|湖|风景|徒步/, /山|湖|湿地|公园|风景|溪|峰|岛|植物园|森林/],
	[/古镇|水乡/, /古镇|古村|水乡|街区/],
	[/亲子|乐园|孩子/, /乐园|动物园|海洋|游乐|主题/],
	[/寺|佛|宗教/, /寺|庙|观|佛|禅/],
];
const isGenericMeal = (name: string) => /附近餐厅$|^餐厅$/.test(name);

export function evaluateTrip(trip: TripStateJSON): EvalResult {
	const issues: Issue[] = [];
	const add = (dim: Dimension, penalty: number, text: string, day?: number) => issues.push({ dim, penalty, text, day });
	const plan = trip.plan;
	const days: RouteDay[] = plan?.days ?? [];
	const cands = new Map<string, Attraction>((plan?.candidates ?? []).map((a) => [a.name, a]));
	const transport = trip.sections.transport?.data;
	const hotel = trip.sections.accommodation?.data;
	const req = trip.request;
	const sightsAll = days.flatMap((d) => d.stops.filter((s) => s.kind === "sight"));
	/** 去掉 "继续游览" (大景区午饭后的下半程), 用于计数 */
	const uniqueSights = sightsAll.filter((s) => s.activity !== "继续游览");
	const legs = days.flatMap((d) => d.stops.filter((s) => s.transit));

	// ------------------------------------------------ 可行性
	for (const d of days) {
		let prevEnd: string | undefined;
		for (const s of d.stops) {
			const end = s.end ?? s.start;
			if (minutesOf(end) < minutesOf(s.start)) add("可行性", 15, `${s.place} 结束 ${end} 早于开始 ${s.start}`, d.day);
			if (prevEnd && minutesOf(s.start) + 1 < minutesOf(prevEnd)) add("可行性", 15, `${s.place} ${s.start} 开始早于上一站结束 ${prevEnd} (时间重叠)`, d.day);
			prevEnd = end;
			if (s.kind !== "sight") continue;
			const a = cands.get(s.place);
			const hours = parseOpenHours(a?.openHours);
			if (hours && (minutesOf(s.start) < minutesOf(hours[0]) - 1 || minutesOf(end) > minutesOf(hours[1]) + 30)) {
				add("可行性", 10, `${s.place} 游览 ${s.start}-${end} 超出开放时间 ${hours[0]}-${hours[1]}`, d.day);
			}
			if (a && isClosedOn(a, d.weekday)) add("可行性", 20, `${s.place} ${d.weekday} 闭馆`, d.day);
		}
		if (!d.closed) add("可行性", 20, `第${d.day}天没有闭合 (缺日终酒店/车站)`, d.day);
	}
	const lastDay = days.at(-1);
	const ret = transport?.return;
	if (lastDay && ret) {
		const station = [...lastDay.stops].reverse().find((s) => s.kind === "station");
		const depart = ret.departAt.slice(11, 16);
		if (!station) add("可行性", 30, "最后一天没有前往返程车站", lastDay.day);
		else if (minutesOf(station.arriveAt ?? station.start) > minutesOf(depart) - 30) {
			add("可行性", 30, `到站 ${station.arriveAt ?? station.start} 距发车 ${depart} 不足 30 分钟`, lastDay.day);
		}
	}
	if (transport && req.startDate && transport.outbound.departAt.slice(0, 10) !== req.startDate) add("可行性", 20, "去程日期与行程开始日期不符");
	if (transport && ret && req.endDate && ret.departAt.slice(0, 10) !== req.endDate) add("可行性", 20, "返程日期与行程结束日期不符");
	const seen = new Set<string>();
	for (const s of sightsAll) {
		if (seen.has(s.place) && s.activity !== "继续游览") add("可行性", 10, `景点重复: ${s.place}`);
		seen.add(s.place);
	}

	// ------------------------------------------------ 合理性
	let transitMinutes = 0;
	let activeMinutes = 0;
	// "全天" 按行程本身判定 (不能按实际结束时间, 否则提前收工的天反而不算全天):
	// 中间几天都是全天; 第一天 12:00 前到达、最后一天 16:00 后发车也算全天
	const arrivalAt = transport?.outbound.arriveAt.slice(11, 16);
	const departAt = transport?.return?.departAt.slice(11, 16);
	const fullDays = days.filter((d, i) => {
		if (days.length === 1) return true;
		if (i === 0) return !arrivalAt || minutesOf(arrivalAt) <= minutesOf("12:00");
		if (i === days.length - 1) return !departAt || minutesOf(departAt) >= minutesOf("16:00");
		return true;
	});
	for (const d of days) {
		const start = d.startTime || d.stops[0]?.start || "09:00";
		const endAt = d.endTime ?? d.stops.at(-1)?.arriveAt ?? d.stops.at(-1)?.start ?? start;
		const dayTransit = d.stops.reduce((s, x) => s + (x.transit?.minutes ?? 0), 0);
		const span = Math.max(1, minutesOf(endAt) - minutesOf(start));
		transitMinutes += dayTransit;
		activeMinutes += span;
		const share = dayTransit / span;
		if (share > 0.35) add("合理性", Math.min(20, Math.round((share - 0.35) * 100)), `通行占全天 ${(share * 100).toFixed(0)}% (${dayTransit} 分钟)`, d.day);
		const end = [...d.stops].reverse().find((s) => s.kind === "hotel");
		if (end && d !== lastDay) {
			const at = end.arriveAt ?? end.start;
			if (minutesOf(at) < minutesOf("17:30")) add("合理性", 12, `${at} 就回酒店, 提前收工 (下午/傍晚未安排)`, d.day);
			if (minutesOf(at) > minutesOf("21:30")) add("合理性", 15, `${at} 才回酒店`, d.day);
			else if (minutesOf(at) > minutesOf("21:00")) add("合理性", 8, `${at} 才回酒店`, d.day);
		}
		// 空档: 上一站结束 → 本站到达 之间扣除通行后的空闲
		for (let i = 1; i < d.stops.length; i++) {
			const prev = d.stops[i - 1]!;
			const s = d.stops[i]!;
			if (s.kind === "station" && d === lastDay) continue;
			const arrive = s.arriveAt ?? s.start;
			const idle = minutesOf(arrive) - minutesOf(prev.end ?? prev.start) - (s.transit?.minutes ?? 0);
			if (idle > 90) add("合理性", 5, `${prev.place} → ${s.place} 有 ${idle} 分钟空档`, d.day);
		}
		const n = d.stops.filter((s) => s.kind === "sight" || s.kind === "event").length;
		if (fullDays.includes(d) && n < 2) add("合理性", 15, `全天只安排了 ${n} 个景点`, d.day);
		if (n > 6) add("合理性", 10, `一天 ${n} 个景点过赶`, d.day);
		if (fullDays.includes(d)) {
			const meals = d.stops.filter((s) => s.kind === "meal");
			if (!meals.some((m) => minutesOf(m.start) < minutesOf("15:00"))) add("合理性", 5, "缺午餐", d.day);
			if (!meals.some((m) => minutesOf(m.start) >= minutesOf("16:30")) && minutesOf(endAt) > minutesOf("19:00")) add("合理性", 5, "缺晚餐", d.day);
		}
		const pts = d.stops.filter((s) => s.kind === "sight" && s.location).map((s) => ({ name: s.place, location: s.location! }));
		const areas = pts.length ? clusterByDistance(pts, 3).length : 0;
		if (areas > 2) add("合理性", 5 * (areas - 2), `当天景点分散在 ${areas} 个片区`, d.day);
	}
	if (lastDay && ret) {
		const station = [...lastDay.stops].reverse().find((s) => s.kind === "station");
		const at = station?.arriveAt ?? station?.start;
		const depart = ret.departAt.slice(11, 16);
		if (at && minutesOf(depart) - minutesOf(at) > 180) add("合理性", 10, `最后一天 ${at} 到站, 距发车 ${depart} 超过 3 小时, 时间浪费`, lastDay.day);
	}

	// ------------------------------------------------ 个性化
	const prefs = req.preferences ?? [];
	const textOf = (s: RouteStop) => `${s.place} ${cands.get(s.place)?.category ?? ""}`;
	const patterns = PREF_PATTERNS.filter(([p]) => prefs.some((x) => p.test(x))).map(([, re]) => re);
	const matched = patterns.length ? uniqueSights.filter((s) => patterns.some((re) => re.test(textOf(s)))).length : uniqueSights.length;
	const preferenceMatch = uniqueSights.length ? matched / uniqueSights.length : 0;
	const pScores: number[] = [patterns.length ? preferenceMatch * 100 : 100];
	if (patterns.length && preferenceMatch < 0.6) add("个性化", 0, `只有 ${(preferenceMatch * 100).toFixed(0)}% 的景点符合偏好 (${prefs.join("、")})`);
	const meals = days.flatMap((d) => d.stops.filter((s) => s.kind === "meal"));
	if (prefs.some((x) => /美食|吃/.test(x))) {
		const expect = Math.max(1, fullDays.length * 2);
		const ratio = Math.min(1, meals.length / expect);
		pScores.push(ratio * 100);
		if (ratio < 0.8) add("个性化", 0, `偏好美食, 但只安排了 ${meals.length} 顿正餐 (期望 ${expect})`);
	}
	const cats = new Set(sightsAll.map((s) => cands.get(s.place)?.category).filter(Boolean));
	pScores.push(Math.min(1, cats.size / Math.min(4, Math.max(1, sightsAll.length))) * 100);
	const custom = trip.request.customAttractions ?? [];
	if (custom.length) {
		const covered = custom.filter((name) => sightsAll.some((s) => s.place.includes(name) || name.includes(s.place))).length;
		pScores.push((covered / custom.length) * 100);
		if (covered < custom.length) {
			add(
				"个性化",
				0,
				`自定义景点未覆盖: ${custom.filter((name) => !sightsAll.some((s) => s.place.includes(name) || name.includes(s.place))).join("、")}`,
			);
		}
	}

	// ------------------------------------------------ 预算
	const report = trip.sections.budget?.data.report;
	let budgetScore = 100;
	if (report?.budget) {
		// 固定支出 + 模型分配的可支配花费 + 应急金 (未分配时只看固定支出)
		const spend = report.total + (report.allocatedTotal ?? 0) + (report.allocatedTotal !== undefined ? (report.reserve ?? 0) : 0);
		const use = spend / report.budget;
		if (use > 1) {
			budgetScore = Math.max(0, 100 - (use - 1) * 200);
			add("预算", 100 - budgetScore, `超支 ${(use * 100 - 100).toFixed(0)}% (${spend}/${report.budget})`);
		} else if (use < 0.25) {
			budgetScore = 85;
			add("预算", 15, `预算只用了 ${(use * 100).toFixed(0)}%, 可以适当升级住宿/餐饮`);
		}
	}

	// ------------------------------------------------ 数据可信度
	const g: number[] = [];
	g.push(sightsAll.length ? (sightsAll.filter((s) => s.location).length / sightsAll.length) * 100 : 0);
	const estimated = legs.filter((s) => /距离估算/.test(s.transit?.detail ?? "")).length;
	const legScore = legs.length ? (1 - estimated / legs.length) * 100 : 0;
	g.push(legScore);
	if (estimated) add("数据可信度", 0, `${estimated}/${legs.length} 段通行为距离估算 (未查到地图路线)`);
	g.push(transport ? (transport.outbound.number && transport.outbound.pricePerPerson > 0 ? 50 : 0) + (ret?.number ? 50 : 0) : 0);
	if (transport && !ret) add("数据可信度", 0, "没有返程车次");
	g.push(hotel ? (hotel.recommended.location ? 50 : 0) + (hotel.recommended.pricePerNight > 0 ? 50 : 0) : fullDays.length ? 0 : 100);
	const genericMeals = meals.filter((m) => isGenericMeal(m.place)).length;
	g.push(meals.length ? (1 - genericMeals / meals.length) * 100 : 100);
	if (genericMeals) add("数据可信度", 0, `${genericMeals} 顿餐食没有具体餐厅`);

	// ------------------------------------------------ 汇总
	const deduct = (dim: Dimension) => Math.max(0, 100 - issues.filter((i) => i.dim === dim).reduce((s, i) => s + i.penalty, 0));
	const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
	const scores: Record<Dimension, number> = {
		可行性: deduct("可行性"),
		合理性: deduct("合理性"),
		个性化: Math.round(avg(pScores)),
		预算: Math.round(budgetScore),
		数据可信度: Math.round(avg(g)),
	};
	const overall = Math.round((Object.keys(WEIGHTS) as Dimension[]).reduce((s, k) => s + scores[k] * WEIGHTS[k], 0));
	const findings = trip.sections.review?.data.findings ?? [];
	return {
		scores,
		overall,
		grade: overall >= 90 ? "A" : overall >= 80 ? "B" : overall >= 70 ? "C" : "D",
		issues,
		metrics: {
			days: days.length,
			sights: uniqueSights.length,
			meals: meals.length,
			transitMinutes,
			transitShare: activeMinutes ? transitMinutes / activeMinutes : 0,
			budgetTotal: report?.total,
			budget: report?.budget,
			reviewWarnings: findings.filter((f) => f.severity === "warning").length,
			reviewCritical: findings.filter((f) => f.severity === "critical").length,
			preferenceMatch,
			estimatedLegs: estimated,
			legs: legs.length,
		},
	};
}

// ---------------------------------------------------------------- CLI

interface RunInput {
	label: string;
	trip: TripStateJSON;
	totalMs?: number;
	llmCalls: number;
}

function loadRun(arg: string): RunInput {
	if (arg.endsWith(".log")) {
		const log = readFileSync(arg, "utf8");
		const rel = log.match(/sessions\/[\w-]+\.json/)?.[0];
		if (!rel) throw new Error(`${arg}: 找不到会话路径`);
		const s = JSON.parse(readFileSync(resolve(process.cwd(), rel), "utf8"));
		const total = Number(log.match(/总耗时: ([\d.]+)s/)?.[1]);
		return { label: arg.replace(/^.*[\\/]/, "").replace(/\.log$/, ""), trip: s.trip, totalMs: Number.isFinite(total) ? total * 1000 : undefined, llmCalls: llmCallsOf(s.trip) };
	}
	const s = JSON.parse(readFileSync(arg, "utf8"));
	return { label: arg.replace(/^.*[\\/]/, "").replace(/\.json$/, ""), trip: s.trip, llmCalls: llmCallsOf(s.trip) };
}

const llmCallsOf = (trip: TripStateJSON) => (trip.steps ?? []).filter((s) => s.agent !== "planner").length;

function defaultInputs(): string[] {
	const dir = resolve(process.cwd(), "output");
	return readdirSync(dir)
		.filter((f) => /^e2e-batch-run\d+\.log$/.test(f))
		.map((f) => ({ f: resolve(dir, f), m: statSync(resolve(dir, f)).mtimeMs }))
		.sort((a, b) => b.m - a.m)
		.slice(0, 3)
		.map((x) => x.f)
		.reverse();
}

export function renderEval(runs: (RunInput & { result: EvalResult })[]): string {
	const dims = Object.keys(WEIGHTS) as Dimension[];
	const lines: string[] = [`# 行程质量评测 (${runs.length} 次运行)`, ""];
	lines.push(`| 维度 (权重) | ${runs.map((r) => r.label).join(" | ")} | 平均 |`, `|---|${runs.map(() => "---:").join("|")}|---:|`);
	for (const d of dims) {
		const v = runs.map((r) => r.result.scores[d]);
		lines.push(`| ${d} (${WEIGHTS[d] * 100}%) | ${v.join(" | ")} | ${(v.reduce((a, b) => a + b, 0) / v.length).toFixed(0)} |`);
	}
	const ov = runs.map((r) => r.result.overall);
	lines.push(`| **综合** | ${runs.map((r) => `**${r.result.overall} (${r.result.grade})**`).join(" | ")} | **${(ov.reduce((a, b) => a + b, 0) / ov.length).toFixed(1)}** |`);
	const m = (f: (r: RunInput & { result: EvalResult }) => string) => runs.map(f).join(" | ");
	lines.push(
		"",
		`| 指标 | ${m((r) => r.label)} |`,
		`|---|${runs.map(() => "---:").join("|")}|`,
		`| 景点 / 正餐 | ${m((r) => `${r.result.metrics.sights} / ${r.result.metrics.meals}`)} |`,
		`| 全程通行 (占活动时间) | ${m((r) => `${r.result.metrics.transitMinutes} 分 (${(r.result.metrics.transitShare * 100).toFixed(0)}%)`)} |`,
		`| 偏好匹配率 | ${m((r) => `${(r.result.metrics.preferenceMatch * 100).toFixed(0)}%`)} |`,
		`| 通行为估算 | ${m((r) => `${r.result.metrics.estimatedLegs}/${r.result.metrics.legs}`)} |`,
		`| 预算 | ${m((r) => (r.result.metrics.budgetTotal !== undefined ? `${r.result.metrics.budgetTotal}/${r.result.metrics.budget ?? "-"}` : "-"))} |`,
		`| 评审告警 (warning/critical) | ${m((r) => `${r.result.metrics.reviewWarnings}/${r.result.metrics.reviewCritical}`)} |`,
		`| 端到端耗时 / LLM 调用 | ${m((r) => `${r.totalMs ? (r.totalMs / 1000).toFixed(1) + "s" : "-"} / ${r.llmCalls}`)} |`,
	);
	for (const r of runs) {
		lines.push("", `## ${r.label} — ${r.result.overall} 分 (${r.result.grade})`);
		const days = r.trip.plan?.days ?? [];
		for (const d of days) {
			lines.push(`- 第${d.day}天: ${d.stops.filter((s) => s.kind !== "meal").map((s) => `${s.arriveAt ?? s.start} ${s.place}`).join(" → ")}`);
		}
		const issues = [...r.result.issues].sort((a, b) => b.penalty - a.penalty);
		lines.push(issues.length ? "\n扣分/问题:" : "\n无扣分项。");
		for (const i of issues) lines.push(`- [${i.dim}${i.penalty ? ` -${i.penalty}` : ""}]${i.day ? ` 第${i.day}天` : ""} ${i.text}`);
	}
	return lines.join("\n");
}

const isMain = process.argv[1] && /evaluate\.ts$/.test(process.argv[1]);
if (isMain) {
	const args = process.argv.slice(2).length ? process.argv.slice(2) : defaultInputs();
	const runs = args.filter((a) => existsSync(a)).map((a) => {
		const run = loadRun(a);
		return { ...run, result: evaluateTrip(run.trip) };
	});
	if (!runs.length) throw new Error("没有可评测的运行");
	const md = renderEval(runs);
	console.log(md);
	const out = resolve(process.cwd(), "output", `eval-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}.md`);
	writeFileSync(out, md);
	console.log(`\n已写入 ${out}`);
}

