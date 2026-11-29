/**
 * 相对日期解析 (确定性): "明天/后天/下周五/本周末/12月5号/3天后/国庆" → 具体日期。
 * LLM 自行推算日期经常出错 (如把 "后天" 算成一周后), 统一交给代码。
 */
import { Type } from "@mariozechner/pi-ai";
import { defineTool } from "../core/tool.js";

const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

const DAY_MS = 86_400_000;
const parse = (s: string) => new Date(`${s}T00:00:00Z`);
const fmt = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (s: string, n: number) => fmt(new Date(parse(s).getTime() + n * DAY_MS));
const weekdayOf = (s: string) => `周${WEEK[parse(s).getUTCDay()]}`;

function num(s: string): number {
	if (/^\d+$/.test(s)) return Number(s);
	if (s === "十") return 10;
	if (s.startsWith("十")) return 10 + (CN_NUM[s[1]!] ?? 0);
	if (s.endsWith("十")) return (CN_NUM[s[0]!] ?? 0) * 10;
	if (s.includes("十")) return (CN_NUM[s[0]!] ?? 0) * 10 + (CN_NUM[s[2]!] ?? 0);
	return CN_NUM[s] ?? NaN;
}

/** 本周 (周一为一周开始) 中星期 w (0=周日) 的日期 */
function dayInWeek(today: string, w: number, weekOffset: number): string {
	const t = parse(today).getUTCDay();
	const mondayOffset = t === 0 ? -6 : 1 - t;
	const idx = w === 0 ? 6 : w - 1;
	return addDays(today, mondayOffset + idx + weekOffset * 7);
}

export interface ResolvedDate {
	expression: string;
	date: string;
	weekday: string;
	endDate?: string;
	note?: string;
}

export function resolveDate(expression: string, today: string): ResolvedDate {
	const e = expression.replace(/\s+/g, "");
	const out = (date: string, extra: Partial<ResolvedDate> = {}): ResolvedDate => ({ expression, date, weekday: weekdayOf(date), ...extra });
	const year = Number(today.slice(0, 4));

	const rel: Record<string, number> = { 今天: 0, 今日: 0, 明天: 1, 明日: 1, 后天: 2, 大后天: 3, 大大后天: 4 };
	if (e in rel) return out(addDays(today, rel[e]!));

	let m = e.match(/^(\d+|[一二两三四五六七八九十]+)天(之)?后$/);
	if (m) return out(addDays(today, num(m[1]!)));

	m = e.match(/^(这|本|下|下下|上)?(个)?(周|星期|礼拜)([一二三四五六日天])$/);
	if (m) {
		const offset = m[1] === "下" ? 1 : m[1] === "下下" ? 2 : m[1] === "上" ? -1 : 0;
		const d = dayInWeek(today, m[4] === "天" ? 0 : WEEK.indexOf(m[4]!), offset);
		return out(d, d < today ? { note: "该日期已过去, 请向用户确认是否指下周" } : {});
	}

	m = e.match(/^(这|本|下|下下)?(个)?(周末)$/);
	if (m) {
		const offset = m[1] === "下" ? 1 : m[1] === "下下" ? 2 : 0;
		const sat = dayInWeek(today, 6, offset);
		const sun = addDays(sat, 1);
		return sun < today ? out(dayInWeek(today, 6, offset + 1), { endDate: dayInWeek(today, 0, offset + 1) }) : out(sat < today ? today : sat, { endDate: sun });
	}

	m = e.match(/^(?:(\d{4})[年\-/.])?(\d{1,2}|[一二三四五六七八九十]+)[月\-/.](\d{1,2}|[一二三四五六七八九十]+)[日号]?$/);
	if (m) {
		let y = m[1] ? Number(m[1]) : year;
		const mo = num(m[2]!);
		const d = num(m[3]!);
		if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) throw new Error(`日期不合法: ${expression}`);
		let date = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
		if (!m[1] && date < today) date = `${++y}${date.slice(4)}`; // 未写年份且已过去 → 明年
		if (fmt(parse(date)) !== date) throw new Error(`日期不存在: ${expression}`);
		return out(date);
	}

	m = e.match(/^(\d{1,2}|[一二三四五六七八九十]+)[日号]$/);
	if (m) {
		const d = num(m[1]!);
		let date = `${today.slice(0, 8)}${String(d).padStart(2, "0")}`;
		if (date < today) {
			const next = new Date(Date.UTC(year, Number(today.slice(5, 7)), d)); // 下个月
			date = fmt(next);
		}
		return out(date, { note: "仅给出了日, 已按最近的未来日期解析" });
	}

	const holidays: Record<string, [string, string]> = { 元旦: ["01-01", "01-01"], 五一: ["05-01", "05-05"], 劳动节: ["05-01", "05-05"], 国庆: ["10-01", "10-07"], 国庆节: ["10-01", "10-07"] };
	if (e in holidays) {
		const [s, t] = holidays[e]!;
		let y = year;
		if (`${y}-${t}` < today) y++;
		return out(`${y}-${s}`, { endDate: `${y}-${t}`, note: "按惯例日期估算, 具体放假安排以国务院当年通知为准" });
	}

	throw new Error(`无法解析 "${expression}"。可能是笔误或表述不明确, 请向用户确认具体日期 (不要自行猜测)。`);
}

export const resolveDateTool = defineTool({
	name: "resolve_date",
	label: "解析日期",
	description: "把用户说的相对/口语日期 (今天、明天、后天、大后天、N天后、下周五、本周末、12月5号、国庆等) 换算为具体日期。凡涉及日期换算必须用它, 不要自己推算",
	parameters: Type.Object({
		expressions: Type.Array(Type.String(), { description: "日期表述, 如 ['后天', '下周日']" }),
	}),
	run: ({ expressions }) => {
		const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
		return {
			today: `${today} ${weekdayOf(today)}`,
			results: expressions.map((x) => {
				try {
					return resolveDate(x, today);
				} catch (err) {
					return { expression: x, error: (err as Error).message };
				}
			}),
		};
	},
});
