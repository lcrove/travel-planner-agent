/**
 * 景点来源: 飞猪 search_poi 的结果自带坐标/地址/等级/类别, 作为候选池和坐标的首选来源;
 * 高德只在飞猪没有该景点时兜底。纯函数, 便于单测。
 */
import { haversineKm } from "./day-scheduler.js";
import { normalizePoiName } from "./poi-cache.js";
import { shuffle, type Rng } from "./random.js";

export interface SourcePoi {
	name: string;
	/** '经度,纬度' */
	location?: string;
	address?: string;
	category?: string;
	poiLevel?: number;
	free?: boolean;
	listRank?: string;
	poiId?: string;
}

/** 偏好关键词 → 飞猪景点类别 (search_poi 的 category 枚举) */
const PREF_CATEGORIES: [RegExp, string[]][] = [
	[/历史|古迹|文化|人文|古建/, ["历史古迹"]],
	[/博物|展览|艺术|美术/, ["博物馆"]],
	[/自然|山|湖|风景|徒步|爬山/, ["山湖田园"]],
	[/古镇|古村|水乡/, ["古镇古村"]],
	[/亲子|乐园|孩子|儿童|游乐/, ["主题乐园"]],
	[/美食|小吃|逛街|购物|夜市|街区/, ["文创街区"]],
	[/寺|庙|宗教|佛|道观/, ["宗教场所"]],
	[/园林|花园|赏花/, ["园林花园"]],
	[/动物|熊猫/, ["动物园"]],
];

/** 偏好之外偶尔探索的类别 (噪声), 让候选不总是同一批热门景点 */
export const EXPLORE_CATEGORIES = ["古镇古村", "园林花园", "宗教场所", "文创街区", "博物馆", "纪念馆", "地标建筑", "山湖田园"];

/**
 * 根据偏好选择要搜索的类别: 总是包含一次不限类别的综合搜索 (热门景点),
 * 再按偏好加类别; 没有可识别偏好时补 "历史古迹 + 山湖田园"。最多 max 次查询。
 * 有噪声时: 偏好类别顺序随机 (超出 max 时保留哪些也随机), 并以 noise 的概率加入一个探索类别。
 */
export function poiSearchPlan(preferences: string[] = [], max = 4, random?: { rng: Rng; noise: number }): (string | undefined)[] {
	let cats: string[] = [];
	for (const p of preferences) {
		for (const [re, list] of PREF_CATEGORIES) if (re.test(p)) for (const c of list) if (!cats.includes(c)) cats.push(c);
	}
	if (!cats.length) cats.push("历史古迹", "山湖田园");
	if (random && random.noise > 0) {
		cats = shuffle(cats, random.rng);
		if (random.rng() < random.noise) {
			const extra = shuffle(EXPLORE_CATEGORIES.filter((c) => !cats.includes(c)), random.rng)[0];
			// 探索类别占一个名额: 偏好类别超过名额时替换最后一个, 保证探索真的发生
			if (extra) cats = [...cats.slice(0, Math.max(1, max - 2)), extra];
		}
	}
	return [undefined, ...cats].slice(0, max);
}

/** 解析飞猪 search_poi 的 itemList (原始 JSON 对象或文本) */
export function parseFliggyPois(raw: unknown): SourcePoi[] {
	let data: unknown = raw;
	if (typeof raw === "string") {
		try {
			data = JSON.parse(raw);
		} catch {
			return [];
		}
	}
	const list = findItemList(data);
	const out: SourcePoi[] = [];
	for (const it of list) {
		if (!it || typeof it !== "object") continue;
		const o = it as Record<string, unknown>;
		const name = typeof o.name === "string" ? o.name.trim() : "";
		if (!name) continue;
		const lng = Number(o.longitude);
		const lat = Number(o.latitude);
		const level = Number(o.poiLevel);
		out.push({
			name,
			location: Number.isFinite(lng) && Number.isFinite(lat) && (lng !== 0 || lat !== 0) ? `${lng},${lat}` : undefined,
			address: typeof o.address === "string" ? o.address : undefined,
			category: typeof o.category === "string" ? o.category : undefined,
			poiLevel: Number.isFinite(level) && level > 0 ? level : undefined,
			free: o.freePoiStatus === "FREE" ? true : o.freePoiStatus === "NOT_FREE" ? false : undefined,
			listRank: typeof o.listRank === "string" ? o.listRank : undefined,
			poiId: o.id !== undefined && o.id !== null ? String(o.id) : undefined,
		});
	}
	return out;
}

function findItemList(data: unknown): unknown[] {
	if (!data || typeof data !== "object") return [];
	const o = data as Record<string, unknown>;
	if (Array.isArray(o.itemList)) return o.itemList;
	if (o.data) return findItemList(o.data);
	return [];
}

/** 合并多次搜索结果: 按规范化名称去重, 同名保留信息更全的一条 */
export function mergePois(lists: SourcePoi[][]): SourcePoi[] {
	const map = new Map<string, SourcePoi>();
	for (const list of lists) {
		for (const p of list) {
			const k = normalizePoiName(p.name);
			const prev = map.get(k);
			if (!prev || (!prev.location && p.location)) map.set(k, { ...prev, ...p });
		}
	}
	return [...map.values()];
}

/**
 * 去掉明显不在城市主城区的景点 (例如 "杭州" 搜出千岛湖):
 * 以所有有坐标景点的坐标中位数为中心, 超过 maxKm 的丢弃; 没有坐标的保留 (由后续地理编码决定)。
 */
export function filterNearCity(pois: SourcePoi[], maxKm = 60): SourcePoi[] {
	const pts = pois.map((p) => p.location?.split(",").map(Number)).filter((x): x is number[] => !!x && x.length === 2);
	if (pts.length < 3) return pois;
	const median = (xs: number[]) => {
		const s = [...xs].sort((a, b) => a - b);
		return s[Math.floor(s.length / 2)]!;
	};
	const center = `${median(pts.map((p) => p[0]!))},${median(pts.map((p) => p[1]!))}`;
	return pois.filter((p) => !p.location || (haversineKm(center, p.location) ?? 0) <= maxKm);
}

/** 按名称在来源景点里找最匹配的一条: 规范化后完全相同优先, 其次互相包含 (取名称最接近的) */
export function matchPoi(name: string, pois: SourcePoi[]): SourcePoi | undefined {
	const k = normalizePoiName(name);
	if (!k) return undefined;
	const exact = pois.find((p) => normalizePoiName(p.name) === k);
	if (exact) return exact;
	const partial = pois
		.map((p) => ({ p, n: normalizePoiName(p.name) }))
		.filter(({ n }) => n.length >= 2 && (n.includes(k) || k.includes(n)))
		.sort((a, b) => Math.abs(a.n.length - k.length) - Math.abs(b.n.length - k.length));
	return partial[0]?.p;
}

export interface SourceHotel {
	name: string;
	/** 每晚价格 (CNY) */
	price?: number;
	star?: string;
	location?: string;
	address?: string;
	/** 飞猪给的 "近 xx" 标签 */
	near?: string;
}

/** 解析飞猪 search_hotel 的 itemList (details.items 或原始 JSON) */
export function parseFliggyHotels(raw: unknown): SourceHotel[] {
	let data: unknown = raw;
	if (typeof raw === "string") {
		try {
			data = JSON.parse(raw);
		} catch {
			return [];
		}
	}
	return findItemList(data).flatMap((it) => {
		if (!it || typeof it !== "object") return [];
		const o = it as Record<string, unknown>;
		const name = typeof o.name === "string" ? o.name.trim() : "";
		if (!name) return [];
		const lng = Number(o.longitude);
		const lat = Number(o.latitude);
		const price = Number(String(o.price ?? "").replace(/[^\d.]/g, ""));
		return [
			{
				name,
				price: Number.isFinite(price) && price > 0 ? price : undefined,
				star: typeof o.star === "string" ? o.star : undefined,
				location: Number.isFinite(lng) && Number.isFinite(lat) && (lng !== 0 || lat !== 0) ? `${lng},${lat}` : undefined,
				address: typeof o.address === "string" ? o.address : undefined,
				near: typeof o.interestsPoi === "string" ? o.interestsPoi : undefined,
			},
		];
	});
}

/** 给 LLM 看的紧凑列表 (不含坐标, 省 token); 一行一个; 提供 areaOf 时前缀片区 [A] */
export function renderPoiList(pois: SourcePoi[], areaOf?: Map<string, string>): string {
	return pois
		.map((p) => {
			const area = areaOf ? `[${areaOf.get(p.name) ?? "?"}] ` : "";
			const tags = [p.category, p.poiLevel ? `${p.poiLevel}A` : "", p.free === true ? "免费" : p.free === false ? "收费" : "", p.listRank ?? ""]
				.filter(Boolean)
				.join(" / ");
			return `- ${area}${p.name}${tags ? ` (${tags})` : ""}${p.address ? ` @ ${p.address}` : ""}`;
		})
		.join("\n");
}
