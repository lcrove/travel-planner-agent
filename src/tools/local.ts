/**
 * 本地工具: 不依赖外部服务, 负责 LLM 不擅长的确定性工作 (日期、算术、汇率、导出)。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Type } from "@mariozechner/pi-ai";
import { defineTool } from "../core/tool.js";
import { computeBudget } from "../core/trip-state.js";
import { resolveDateTool } from "./dates.js";
import { getWeatherOutlook } from "./weather.js";
import { webSearch } from "./web-search.js";

const TZ = "Asia/Shanghai";
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** 以上海时区取 YYYY-MM-DD */
function ymd(d: Date): string {
	return new Intl.DateTimeFormat("sv-SE", { timeZone: TZ }).format(d);
}
function parseYmd(s: string): Date {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`日期格式应为 YYYY-MM-DD: ${s}`);
	return new Date(`${s}T00:00:00Z`);
}
const weekday = (s: string) => WEEKDAYS[parseYmd(s).getUTCDay()]!;

export const getCurrentDate = defineTool({
	name: "get_current_date",
	label: "当前日期",
	description: "获取今天的日期和星期 (上海时区)。解析 '下周五'、'国庆' 等相对日期前先调用",
	parameters: Type.Object({}),
	run: () => {
		const today = ymd(new Date());
		return { today, weekday: weekday(today), timezone: TZ };
	},
});

export interface DateRangeInfo {
	days: number;
	nights: number;
	startDate: string;
	endDate: string;
	dates: { day: number; date: string; weekday: string }[];
}

/** date_range 的纯函数版本, 供工具和 route-planner 共用 */
export function computeDateRange(startDate: string, endDate?: string, days?: number): DateRangeInfo {
	const start = parseYmd(startDate);
	let total: number;
	if (endDate) total = Math.round((parseYmd(endDate).getTime() - start.getTime()) / 86_400_000) + 1;
	else if (days) total = days;
	else throw new Error("需要 endDate 或 days");
	if (total < 1 || total > 60) throw new Error(`行程天数不合理: ${total}`);
	const dates = Array.from({ length: total }, (_, i) => {
		const d = new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10);
		return { day: i + 1, date: d, weekday: weekday(d) };
	});
	return { days: total, nights: total - 1, startDate, endDate: dates.at(-1)!.date, dates };
}

export const dateRange = defineTool({
	name: "date_range",
	label: "日期区间",
	description: "根据开始日期 + 结束日期 (或天数) 计算行程天数、晚数和逐日日期/星期",
	parameters: Type.Object({
		startDate: Type.String({ description: "YYYY-MM-DD" }),
		endDate: Type.Optional(Type.String({ description: "YYYY-MM-DD" })),
		days: Type.Optional(Type.Number({ description: "行程天数 (不传 endDate 时使用)" })),
	}),
	run: ({ startDate, endDate, days }) => computeDateRange(startDate, endDate, days),
});

export const budgetCalculator = defineTool({
	name: "budget_calculator",
	label: "预算计算",
	description: "精确汇总费用明细 (单价 × 数量), 按类别小计, 并与总预算对比。所有金额须先换算为同一币种",
	parameters: Type.Object({
		items: Type.Array(
			Type.Object({
				category: Type.String({ description: "交通/住宿/门票/餐饮/市内交通/购物/其他" }),
				name: Type.String(),
				unitPrice: Type.Number(),
				quantity: Type.Optional(Type.Number({ description: "数量 (人数×次数/晚数), 默认 1" })),
			}),
		),
		budget: Type.Optional(Type.Number({ description: "总预算" })),
		travelers: Type.Optional(Type.Number({ description: "人数, 用于计算人均" })),
		currency: Type.Optional(Type.String({ description: "默认 CNY" })),
	}),
	run: ({ items, budget, travelers, currency }) => computeBudget(items, { budget, travelers, currency }),
});

const rateCache = new Map<string, { at: number; rates: Record<string, number> }>();

export const convertCurrency = defineTool({
	name: "convert_currency",
	label: "汇率换算",
	description: "按实时汇率换算货币 (数据源 open.er-api.com, 每日更新)",
	parameters: Type.Object({
		amount: Type.Number(),
		from: Type.String({ description: "ISO 币种, 如 JPY" }),
		to: Type.String({ description: "ISO 币种, 如 CNY" }),
	}),
	run: async ({ amount, from, to }, signal) => {
		const base = from.toUpperCase();
		const target = to.toUpperCase();
		let cached = rateCache.get(base);
		if (!cached || Date.now() - cached.at > 6 * 3600_000) {
			const res = await fetch(`https://open.er-api.com/v6/latest/${base}`, { signal });
			const json = (await res.json()) as { result: string; rates?: Record<string, number>; "error-type"?: string };
			if (json.result !== "success" || !json.rates) throw new Error(`汇率查询失败: ${json["error-type"] ?? res.status}`);
			cached = { at: Date.now(), rates: json.rates };
			rateCache.set(base, cached);
		}
		const rate = cached.rates[target];
		if (!rate) throw new Error(`不支持的币种: ${target}`);
		return { amount, from: base, to: target, rate, result: Math.round(amount * rate * 100) / 100 };
	},
});

export const exportPlan = defineTool({
	name: "export_plan",
	label: "导出方案",
	description: "把最终旅行方案 (Markdown) 保存到 output/ 目录, 返回文件路径",
	parameters: Type.Object({
		title: Type.String({ description: "文件标题, 如 '杭州3日游'" }),
		markdown: Type.String(),
	}),
	run: async ({ title, markdown }) => {
		const dir = resolve(process.cwd(), "output");
		await mkdir(dir, { recursive: true });
		const file = join(dir, `${title.replace(/[\\/:*?"<>|\s]+/g, "_")}-${ymd(new Date())}.md`);
		await writeFile(file, markdown, "utf-8");
		return { saved: file };
	},
});

export const LOCAL_TOOLS = [getCurrentDate, resolveDateTool, dateRange, budgetCalculator, convertCurrency, exportPlan, getWeatherOutlook, webSearch];
