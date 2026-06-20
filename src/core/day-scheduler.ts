/**
 * batch 模式的确定性排程 (纯函数, 无 LLM)。
 *
 * 思路借鉴 FloatTrip (候选池 + 优化器排程) / ITINERA (空间连贯): LLM 只负责一次性给出候选景点池,
 * 每天的选点、顺序、时间由代码基于坐标、优先级、闭馆日、开放时间决定; 真实通行再由代码直接查高德。
 */
import type { Rng } from "./random.js";
import type { Attraction } from "./schemas.js";

export const LUNCH = { from: "11:30", to: "13:30", latest: "14:30" };
export const DINNER = { from: "17:30", to: "19:30", latest: "20:00" };
export const MEAL_MINUTES = 60;
/** 步行阈值: 直线距离小于它时步行 */
export const WALK_MAX_KM = 1.5;

// ---------------------------------------------------------------- 时间

export function minutesOf(t: string): number {
	const [h, m] = t.split(":").map(Number);
	return (h ?? 0) * 60 + (m ?? 0);
}

export function addMinutes(t: string, n: number): string {
	const total = minutesOf(t) + n;
	if (total < 0) return "00:00";
	if (total >= 24 * 60) return "23:59";
	return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/** "09:00-17:00" / "09:00~17:30" → [open, close]; 无法解析返回 undefined */
export function parseOpenHours(s: string | undefined): [string, string] | undefined {
	const m = s?.match(/(\d{1,2}):(\d{2})\s*[-~—–至到]\s*(\d{1,2}):(\d{2})/);
	if (!m) return undefined;
	const pad = (h: string, mm: string) => `${h.padStart(2, "0")}:${mm}`;
	return [pad(m[1]!, m[2]!), pad(m[3]!, m[4]!)];
}

// ---------------------------------------------------------------- 距离 / 通行估算

export function parseLngLat(s: string | undefined): [number, number] | undefined {
	const m = s?.match(/^\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\s*$/);
	return m ? [Number(m[1]), Number(m[2])] : undefined;
}

export function haversineKm(a: string | undefined, b: string | undefined): number | undefined {
	const p = parseLngLat(a);
	const q = parseLngLat(b);
	if (!p || !q) return undefined;
	const R = 6371;
	const rad = (d: number) => (d * Math.PI) / 180;
	const dLat = rad(q[1] - p[1]);
	const dLng = rad(q[0] - p[0]);
	const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(p[1])) * Math.cos(rad(q[1])) * Math.sin(dLng / 2) ** 2;
	return 2 * R * Math.asin(Math.sqrt(h));
}

export interface LegEstimate {
	mode: "walk" | "transit";
	minutes: number;
	distanceKm: number;
	costPerPerson: number;
}

/**
 * 无路线数据时的估算 (直线距离 × 1.3 道路系数)。
 * 步行 4.5km/h; 公交/地铁按高德实测标定 (杭州, 2026-11-29: 1.5km≈30 分、4.8km≈57 分、16km≈67 分):
 * 5km 内 18 + 6 分/km (步行接驳+等车占比大), 之后每 km 2.5 分 (地铁段)。
 * 早期版本按 10 分 + 18km/h 估算, 比实测乐观约一半, 导致按估算选点后真实时间线放不下。
 */
export function estimateLeg(km: number | undefined): LegEstimate {
	const d = km ?? 5;
	const road = d * 1.3;
	if (d < WALK_MAX_KM) return { mode: "walk", minutes: Math.max(5, Math.round((road / 4.5) * 60)), distanceKm: round1(road), costPerPerson: 0 };
	const minutes = road <= 5 ? 18 + 6 * road : 48 + 2.5 * (road - 5);
	return { mode: "transit", minutes: Math.round(minutes), distanceKm: round1(road), costPerPerson: transitFare(road) };
}

/** 城市公交/地铁的粗略票价 (人均) */
export function transitFare(km: number): number {
	if (km <= 4) return 2;
	if (km <= 12) return 4;
	if (km <= 24) return 6;
	return 8;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

// ---------------------------------------------------------------- 出入口

/** 景点的所有可达点: 主坐标 + 大景区的其它出入口 (去重) */
export function accessPoints(a: { location?: string; entrances?: string[] }): string[] {
	return [...new Set([a.location, ...(a.entrances ?? [])].filter((x): x is string => !!x))];
}

/**
 * 两组点之间最近的一对 (出发点集合 × 目的地出入口)。
 * 大景区游览时会穿过景区, 所以离开时可以从离下一站最近的出口走; 进入时选离当前位置最近的入口。
 */
export function closestPair(from: string[], to: string[]): { from?: string; to?: string; km?: number } {
	let best: { from?: string; to?: string; km?: number } = { from: from[0], to: to[0], km: haversineKm(from[0], to[0]) };
	for (const a of from) {
		for (const b of to) {
			const km = haversineKm(a, b);
			if (km !== undefined && (best.km === undefined || km < best.km)) best = { from: a, to: b, km };
		}
	}
	return best;
}

// ---------------------------------------------------------------- 选点

export interface DaySlot {
	/** 出发地点与时间 */
	place: string;
	location?: string;
	time: string;
	/** 当天最晚结束时间 (游览需在此前结束) */
	cutoff: string;
	weekday: string;
	/** 当天最多安排的景点数 */
	maxStops: number;
	/** 今天之前已经吃过午/晚餐 (例如活动日) */
	hadLunch?: boolean;
	hadDinner?: boolean;
	/** 日终地点坐标 (酒店/车站): 游览结束后的回程也要在截止 + 宽限内 */
	endLocation?: string;
	/** 出发点为一组坐标时 (刚游完大景区, 可从任一出口离开) 使用, 优先于 location */
	locations?: string[];
}

export interface PickedStop {
	attraction: Attraction;
	/** 估算的到达/离开时间 (真实时间线由代码查完路线后重算) */
	estArrive: string;
	estEnd: string;
}

/** 优先级加分 (分钟): must 仅为兼容旧会话保留, 与 recommended 同权; 真正的偏好来自用户自定义景点 */
const PRIORITY_BONUS: Record<Attraction["priority"], number> = { must: 15, recommended: 15, optional: 0 };
/** 用户自定义想去景点的软优先级: 高于 recommended, 但不强制 (排不下时仍可被替代) */
const CUSTOM_BONUS = 45;
/** 噪声=1 时的最大打分抖动 (分钟); 0.3 默认噪声约 ±9 分钟, 足以改变相近景点的先后/分天 */
export const NOISE_MINUTES = 30;

export function isClosedOn(a: Attraction, weekday: string): boolean {
	const norm = (s: string) => s.replace("星期", "周").replace("礼拜", "周").replace("周天", "周日");
	return (a.closedOn ?? []).some((c) => norm(c) === norm(weekday));
}

/**
 * 贪心 + 最近邻选点: 每次从剩余候选里选 "通行耗时 - 优先级加分" 最小、且能在开放时间/当天截止前游完的景点。
 * 预计跨过午/晚餐时预留 60 分钟用餐。返回有序站点 (不修改入参)。
 */
export function pickDayStops(
	candidates: Attraction[],
	slot: DaySlot,
	scheduled: Iterable<string> = [],
	/** 打分噪声: noise∈[0,1], 每个候选每轮抖动 ±noise×NOISE_MINUTES 分钟 */
	random?: { rng: Rng; noise: number },
	/** 用户自定义想去景点 (名称匹配按包含关系), 只加软优先级, 不强制 */
	preferred?: ReadonlySet<string>,
	/** 精确替换时强制优先选中的景点 (仍受开放/截止/回程约束) */
	forced?: ReadonlySet<string>,
): PickedStop[] {
	const taken = new Set(scheduled);
	const isTaken = (name: string) => [...taken].some((t) => t.includes(name) || name.includes(t));
	const pool = candidates.filter((a) => !isTaken(a.name) && !isClosedOn(a, slot.weekday));
	const picked: PickedStop[] = [];
	// 当前位置可能是一组点 (刚游完的大景区的各出口)
	let place: string[] = slot.locations?.length ? slot.locations : slot.location ? [slot.location] : [];
	let time = slot.time;
	let hadLunch = slot.hadLunch ?? false;
	let hadDinner = slot.hadDinner ?? false;

	while (picked.length < slot.maxStops) {
		let best: { a: Attraction; score: number; arrive: string; end: string; lunch: boolean; dinner: boolean } | undefined;
		for (const a of pool) {
			if (picked.some((p) => p.attraction === a)) continue;
			const pair = closestPair(place, accessPoints(a));
			const leg = estimateLeg(pair.km);
			let depart = time;
			let lunch = false;
			let dinner = false;
			// 出发前用餐: 已到饭点, 或这段行程 + 游览会跨过饭点
			const visitMin = Math.round(a.suggestedHours * 60);
			if (!hadLunch && needsMeal(depart, leg.minutes + visitMin, LUNCH)) {
				depart = addMinutes(maxTime(depart, addMinutes(LUNCH.from, -30)), MEAL_MINUTES);
				lunch = true;
			} else if (!hadDinner && needsMeal(depart, leg.minutes + visitMin, DINNER)) {
				depart = addMinutes(maxTime(depart, addMinutes(DINNER.from, -30)), MEAL_MINUTES);
				dinner = true;
			}
			let arrive = addMinutes(depart, leg.minutes);
			const hours = parseOpenHours(a.openHours);
			if (hours && minutesOf(arrive) < minutesOf(hours[0])) arrive = hours[0];
			const end = addMinutes(arrive, visitMin);
			if (minutesOf(end) > minutesOf(slot.cutoff)) continue;
			const exit = slot.endLocation ? closestPair(accessPoints(a), [slot.endLocation]).from : a.location;
			if (exceedsReturn(end, exit, slot.endLocation, slot.cutoff)) continue;
			// 必须在闭园前游完 (原规则只要求留一半时间, 评测发现灵隐寺被排到 16:07-18:07, 17:30 已闭园)
			if (hours && minutesOf(end) > minutesOf(hours[1])) continue;
			const wait = Math.max(0, minutesOf(arrive) - minutesOf(addMinutes(depart, leg.minutes)));
			const noise = random && random.noise > 0 ? (random.rng() * 2 - 1) * random.noise * NOISE_MINUTES : 0;
			const isPreferred = preferred && [...preferred].some((p) => p.includes(a.name) || a.name.includes(p));
			const isForced = forced && [...forced].some((p) => p.includes(a.name) || a.name.includes(p));
			const score = leg.minutes + wait - PRIORITY_BONUS[a.priority] + noise - (isPreferred ? CUSTOM_BONUS : 0) - (isForced ? 100_000 : 0);
			if (!best || score < best.score) best = { a, score, arrive, end, lunch, dinner };
		}
		if (!best) break;
		picked.push({ attraction: best.a, estArrive: best.arrive, estEnd: best.end });
		const next = accessPoints(best.a);
		if (next.length) place = next;
		time = best.end;
		hadLunch ||= best.lunch;
		hadDinner ||= best.dinner;
	}
	return picked;
}

/** 饭点前最多提前多少分钟吃 (再早就不在出发前吃, 等下一段再判断; 实测会出现 09:00 在酒店等到 11:00 吃午饭) */
export const MEAL_EARLY_MIN = 30;

/**
 * 出发前是否先用餐: 已到饭点, 或接近饭点 (提前不超过 30 分钟) 且这段行程 + 游览会跨过饭点; 过了最晚用餐时间不再吃。
 */
export function needsMeal(now: string, span: number, w: { from: string; to: string; latest: string }): boolean {
	const t = minutesOf(now);
	if (t > minutesOf(w.latest)) return false;
	if (t >= minutesOf(w.from)) return true;
	if (t < minutesOf(w.from) - MEAL_EARLY_MIN) return false;
	return t + span > minutesOf(w.to);
}

/** 游览结束后回日终地点 (酒店/车站) 允许超出当天截止时间的分钟数 */
export const RETURN_GRACE_MIN = 60;

/** 游览结束 + 估算回程 是否超出 截止 + 回程宽限 */
export function exceedsReturn(end: string, from: string | undefined, endLocation: string | undefined, cutoff: string): boolean {
	if (!endLocation || !from) return false;
	const back = estimateLeg(haversineKm(from, endLocation)).minutes;
	return minutesOf(end) + back > minutesOf(cutoff) + RETURN_GRACE_MIN;
}

/** 坐标几乎相同 (默认 < 80m) 视为同一地点, 例如飞猪的 "灵隐飞来峰" 与 "飞来峰造像" */
export function sameSpot(a: string | undefined, b: string | undefined, km = 0.08): boolean {
	const d = haversineKm(a, b);
	return d !== undefined && d < km;
}

function maxTime(a: string, b: string): string {
	return minutesOf(a) >= minutesOf(b) ? a : b;
}

// ---------------------------------------------------------------- 高德结果解析

export interface RouteResult {
	mode: "walk" | "transit" | "driving";
	minutes: number;
	distanceKm?: number;
	detail?: string;
}

/** 解析 amap__maps_direction_* 的文本结果 (可能被截断, 所以用正则而不是 JSON.parse) */
export function parseAmapRoute(text: string, mode: RouteResult["mode"]): RouteResult | undefined {
	const num = (re: RegExp) => {
		const m = text.match(re);
		return m ? Number(m[1]) : undefined;
	};
	let seconds: number | undefined;
	let meters: number | undefined;
	let detail: string | undefined;
	if (mode === "transit") {
		seconds = num(/"transits"\s*:\s*\[\s*\{[^{]*?"duration"\s*:\s*"?(\d+)/);
		meters = num(/"distance"\s*:\s*"?(\d+)"?\s*,\s*"transits"/);
		const lines = [...text.matchAll(/"buslines"\s*:\s*\[\s*\{\s*"name"\s*:\s*"([^"(]+)/g)].map((m) => m[1]!);
		if (lines.length) detail = [...new Set(lines)].slice(0, 3).join(" → ");
	} else {
		seconds = num(/"paths"\s*:\s*\[\s*\{\s*"distance"\s*:\s*"?\d+"?\s*,\s*"duration"\s*:\s*"?(\d+)/);
		meters = num(/"paths"\s*:\s*\[\s*\{\s*"distance"\s*:\s*"?(\d+)/);
	}
	if (seconds === undefined || !Number.isFinite(seconds)) return undefined;
	return { mode, minutes: Math.max(1, Math.round(seconds / 60)), distanceKm: meters !== undefined ? round1(meters / 1000) : undefined, detail };
}

/** amap__maps_geo → 全部结果的 location (大景区常返回多个点, 可作为出入口) */
export function parseAmapGeoAll(text: string): string[] {
	return [...new Set([...text.matchAll(/"location"\s*:\s*"(-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?)"/g)].map((m) => m[1]!))];
}

/** amap__maps_geo → 第一个结果的 location */
export function parseAmapGeo(text: string): string | undefined {
	const m = text.match(/"location"\s*:\s*"(-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?)"/);
	return m?.[1];
}

/** amap__maps_text_search → 第一个 POI 的 id (用于 search_detail 取坐标) */
export function parseAmapFirstPoiId(text: string): string | undefined {
	return text.match(/"pois"\s*:\s*\[\s*\{\s*"id"\s*:\s*"([^"]+)"/)?.[1];
}

/** amap__maps_around_search / text_search → POI 列表 (优先解析 JSON, 失败时退回正则) */
export function parseAmapPois(text: string): { name: string; location?: string; address?: string; id?: string }[] {
	const out: { name: string; location?: string; address?: string; id?: string }[] = [];
	try {
		const obj = JSON.parse(text) as Record<string, unknown>;
		const list =
			(obj.pois as unknown[]) ??
			((obj.data as Record<string, unknown> | undefined)?.pois as unknown[]) ??
			((obj.result as Record<string, unknown> | undefined)?.pois as unknown[]) ??
			((obj.data as Record<string, unknown> | undefined)?.poiList as unknown[]) ??
			[];
		if (Array.isArray(list)) {
			for (const raw of list) {
				const p = raw as { name?: unknown; location?: unknown; address?: unknown; id?: unknown };
				if (typeof p.name === "string") {
					out.push({
						name: p.name,
						location: typeof p.location === "string" ? p.location : undefined,
						address: typeof p.address === "string" ? p.address : undefined,
						id: typeof p.id === "string" ? p.id : undefined,
					});
				}
			}
		}
	} catch {
		/* fall through */
	}
	if (out.length) return out;
	const re = /\{[^{}]*?"name"\s*:\s*"([^"]+)"[^{}]*?\}/g;
	for (const m of text.matchAll(re)) {
		const block = m[0];
		out.push({
			name: m[1]!,
			location: parseAmapGeo(block),
			address: block.match(/"address"\s*:\s*"([^"]+)"/)?.[1],
			id: block.match(/"id"\s*:\s*"([^"]+)"/)?.[1],
		});
	}
	return out;
}

/** amap__maps_search_detail → 单个 POI (JSON 或文本) */
export function parseAmapPoiDetail(text: string): { name: string; location?: string; address?: string } | undefined {
	try {
		const o = JSON.parse(text) as { name?: unknown; location?: unknown; address?: unknown };
		if (typeof o.name === "string") {
			return {
				name: o.name,
				location: typeof o.location === "string" ? o.location : undefined,
				address: typeof o.address === "string" ? o.address : undefined,
			};
		}
	} catch {
		/* fall through */
	}
	return parseAmapFirstPoi(text);
}

/** amap__maps_around_search / text_search → 第一个 POI 名 (+坐标, 如果有) */
export function parseAmapFirstPoi(text: string): { name: string; location?: string } | undefined {
	const m = text.match(/"pois"\s*:\s*\[\s*\{[^}]*?"name"\s*:\s*"([^"]+)"/);
	if (!m) return undefined;
	const start = m.index ?? 0;
	const close = text.indexOf("}", start + m[0].length);
	const block = text.slice(start, close < 0 ? undefined : close);
	return { name: m[1]!, location: parseAmapGeo(block) };
}
