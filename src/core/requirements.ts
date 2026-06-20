/**
 * 旅行需求的完整性与 "推测值" 管理。
 *
 * 问题: LLM 倾向于用合理默认值补全缺失信息 (如用户只说 "去杭州玩", 就自行假设从上海出发、1 人、预算 3000、
 * 偏好西湖...), 然后直接开始规划。这里在代码层面约束:
 *   1. 用户没有明确说出的字段一律标记为 "推测" (LLM 自报 + 与用户原话比对的启发式检测, 取并集)
 *   2. 委派专家前检查: 必填项缺失 → 拒绝; 存在未经用户确认的推测 → 拒绝
 *   3. 推测只能在用户 "看到并回复之后" 才能确认 (同一轮内 LLM 不能自己确认自己的推测)
 */
import type { TripRequest } from "./trip-state.js";

export type RequestField = keyof Omit<TripRequest, "currency">;

export const FIELD_LABELS: Record<RequestField, string> = {
	origin: "出发地",
	destination: "目的地",
	startDate: "出发日期",
	endDate: "返回日期",
	travelers: "人数",
	budget: "预算",
	preferences: "偏好",
	customAttractions: "想去景点",
	events: "固定活动",
};

/** 开始规划前必须明确的字段; 交通规划额外需要出发地 */
export const REQUIRED_FIELDS: RequestField[] = ["destination", "startDate", "endDate"];
export const REQUIRED_BY_AGENT: Record<string, RequestField[]> = { transport: ["origin"] };

const DATE_HINT = /\d|[今明后昨]天|[今明后]儿|大后天|[这本下上]周|星期|礼拜|周[一二三四五六日天末]|月|号|日|国庆|元旦|春节|五一|端午|中秋|清明|寒假|暑假|假期|小长假|天后|几天|一天|两天|三天|周末/;
const TRAVELER_HINT = /\d+\s*(个)?人|[一二两三四五六七八九十俩仨]\s*(个)?人|俩|仨|我和|我们|我跟|和我|一家|全家|家人|父母|爸妈|孩子|小孩|宝宝|老婆|老公|女朋友|男朋友|对象|情侣|夫妻|闺蜜|朋友|同事|独自|一个人|自己|单人|solo/i;
const BUDGET_HINT = /预算|元|块|[kKwW万千]|budget|\d{3,}|穷游|奢华|豪华|经济|便宜|省钱|不差钱|性价比/;

/**
 * 用户原话里是否明确写了这个日期的 月+日 (只差年份): "12月5日" / "12月5号" / "12-5" / "12/5",
 * 或区间写法里的结束日 "12月5日到7日" (同月省略月份)。年份由 resolve_date 换算, 不算推测。
 */
export function dateExplicitlyStated(date: string, userText: string): boolean {
	const m = date.match(/^\d{4}-(\d{2})-(\d{2})$/);
	if (!m) return false;
	const mon = Number(m[1]);
	const day = Number(m[2]);
	const text = userText.replace(/\s+/g, "");
	if ([`${mon}月${day}日`, `${mon}月${day}号`, `${mon}/${day}`, `${mon}-${day}`].some((f) => text.includes(f))) return true;
	return new RegExp(`(^|[^\\d])${mon}月\\d{1,2}[日号]?(到|至|-|~|—)${day}[日号](?!\\d)`).test(text);
}

/** 模型自报的 assumed 里, 去掉用户原话已明确给出的日期字段 (实测: 模型换算年份后把日期标成推测, 导致要求用户再确认) */
export function dropStatedDateAssumptions(assumed: string[], request: TripRequest, userText: string): string[] {
	return assumed.filter((f) => {
		if (f === "startDate" && request.startDate) return !dateExplicitlyStated(request.startDate, userText);
		if (f === "endDate" && request.endDate) return !dateExplicitlyStated(request.endDate, userText);
		return true;
	});
}

/**
 * 启发式判断哪些字段在用户原话中没有依据。
 * 宁可多标 (多问一句), 不可漏标 (擅自假设)。
 */
export function detectUnstated(patch: TripRequest, userText: string): RequestField[] {
	const out: RequestField[] = [];
	const text = userText.replace(/\s+/g, "");
	const mentions = (v: string) => {
		const core = v.replace(/(市|省|县|区|站|机场|自治区|特别行政区)$/, "");
		return core.length > 0 && text.includes(core);
	};
	if (patch.origin && !mentions(patch.origin)) out.push("origin");
	if (patch.destination && !mentions(patch.destination)) out.push("destination");
	if ((patch.startDate || patch.endDate) && !DATE_HINT.test(text)) {
		if (patch.startDate) out.push("startDate");
		if (patch.endDate) out.push("endDate");
	}
	if (patch.travelers !== undefined && !TRAVELER_HINT.test(text)) out.push("travelers");
	if (patch.budget !== undefined && !BUDGET_HINT.test(text)) out.push("budget");
	if (patch.preferences?.length && !patch.preferences.some((p) => mentions(p))) out.push("preferences");
	if (patch.customAttractions?.length && !patch.customAttractions.some((p) => mentions(p))) out.push("customAttractions");
	// 活动信息来自搜索/外部推断时, 必须让用户确认; 用户原话里没出现活动名或确切日期就标记
	if (patch.events?.length) {
		const dateMentioned = (date: string) => {
			const [, m, d] = date.split("-").map(Number);
			return [date, `${m}月${d}日`, `${m}月${d}号`, `${m}/${d}`, `${m}-${d}`].some((f) => text.includes(f));
		};
		const mentioned = patch.events.every((e) => mentions(e.name) && (!e.date || dateMentioned(e.date)));
		if (!mentioned) out.push("events");
	}
	return out;
}

/**
 * 从用户原话中提取明确的出发地 ("从上海出发/去/到/飞/坐...")。
 * 只在 origin 缺失且用户确实写了 "从X..." 时兜底, 不做任何猜测。
 */
export function extractOrigin(userText: string): string | undefined {
	const m = userText.replace(/\s+/g, "").match(/从([一-龥A-Za-z]{2,12}?)(?:出发|启程|去|到|飞|坐|前往)/);
	if (!m) return undefined;
	const place = m[1]!.replace(/^(?:我家|家里|公司|这边|那里)/, "");
	if (!place || /^(?:这里|那里|哪里|哪)/.test(place)) return undefined;
	return place;
}

export interface Readiness {
	ok: boolean;
	missing: RequestField[];
	unconfirmed: RequestField[];
	message?: string;
}

/** 委派某个专家前的检查 */
export function checkReadiness(request: TripRequest, assumed: string[], agentId?: string): Readiness {
	const need = [...REQUIRED_FIELDS, ...(agentId ? (REQUIRED_BY_AGENT[agentId] ?? []) : [])];
	const missing = need.filter((f) => request[f] === undefined || request[f] === "");
	const unconfirmed = assumed.filter((f): f is RequestField => f in FIELD_LABELS);
	if (!missing.length && !unconfirmed.length) return { ok: true, missing, unconfirmed };
	const parts: string[] = [];
	if (missing.length) parts.push(`缺少必要信息: ${missing.map((f) => FIELD_LABELS[f]).join("、")}`);
	if (unconfirmed.length) {
		const list = unconfirmed.map((f) => `${FIELD_LABELS[f]}=${JSON.stringify(request[f])}`).join(", ");
		parts.push(`以下信息是推测的, 用户尚未确认: ${list}`);
	}
	return {
		ok: false,
		missing,
		unconfirmed,
		message: `${parts.join("; ")}。现在不能开始规划: 请停止调用工具, 用一条简洁的消息向用户询问缺失信息并列出推测值请其确认 (可给出建议默认值), 然后等待用户回复。`,
	};
}
