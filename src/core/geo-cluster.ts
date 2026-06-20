/**
 * 景点物理距离的简单估算 (纯函数, 不调用外部服务), 结果交给模型做候选选择:
 *  - 两两直线距离 (haversine);
 *  - 全链接层次聚类分片区: 同一片区内任意两点直线距离 ≤ maxDiameterKm (默认 3km, 步行/短途可达);
 *  - 片区概况: 成员、片区直径、离城市中心距离; 片区之间的距离与公交耗时估算;
 *  - 离群景点 (距中心远、单独成区) 单独列出, 提示往返成本。
 *
 * 只用坐标, 所以飞猪景点在调用模型前就能算出来; 公交耗时用 estimateLeg (按高德实测标定)。
 */
import { estimateLeg, haversineKm } from "./day-scheduler.js";

export interface GeoPoint {
	name: string;
	/** '经度,纬度' */
	location?: string;
	/** 可选地址, 用于给片区起名 (取多数成员的 区/县) */
	address?: string;
}

export interface GeoArea {
	/** A, B, C ... (自定义景点片区优先, 其余按成员数从多到少) */
	id: string;
	/** 该片区以哪个用户想去景点为锚点 */
	anchor?: string;
	/** 例如 "上城区"; 地址不足时为空 */
	district?: string;
	members: string[];
	/** 片区质心 '经度,纬度' */
	center: string;
	/** 片区内两点最大直线距离 (km) */
	diameterKm: number;
	/** 质心离城市中心的直线距离 (km) */
	fromCityKm: number;
}

export interface GeoSummary {
	areas: GeoArea[];
	/** 景点名 → 片区 id (无坐标的不在其中) */
	areaOf: Map<string, string>;
	/** 片区间质心直线距离 (km), key "A-B" (字母序) */
	between: Map<string, number>;
	/** 城市中心 (所有坐标的中位数) */
	cityCenter?: string;
	/** 远郊片区 id: 质心离城市中心超过 outlierKm (去一次往往占半天) */
	farAreas: string[];
	/** 远郊片区里的景点 */
	outliers: string[];
	/** 没有坐标、无法估算的景点 */
	unknown: string[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;

function parse(loc: string): [number, number] {
	const [lng, lat] = loc.split(",").map(Number);
	return [lng!, lat!];
}

function median(xs: number[]): number {
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.floor(s.length / 2)]!;
}

/** 从地址里取 区/县/市辖市 (如 "浙江省杭州市西湖区龙井路1号" → "西湖区") */
export function districtOf(address: string | undefined): string | undefined {
	if (!address) return undefined;
	const m = address.replace(/^.*?(省|自治区)/, "").replace(/^.*?市(?=.+[区县])/, "").match(/([一-龥]{1,6}?(区|县))/);
	return m?.[1];
}

/**
 * 全链接 (complete-linkage) 聚类: 每次合并 "合并后直径最小" 的两簇, 直到任何合并都会超过 maxDiameterKm。
 * n ≤ 50 时 O(n³) 足够快; 全链接保证片区内任意两点都在阈值内, 不会像单链接那样连成一串覆盖全城。
 */
export function clusterByDistance(points: { name: string; location: string }[], maxDiameterKm = 3): string[][] {
	const n = points.length;
	const d: number[][] = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 0 : haversineKm(points[i]!.location, points[j]!.location)!)));
	let clusters: number[][] = points.map((_, i) => [i]);
	for (;;) {
		let best: { a: number; b: number; dia: number } | undefined;
		for (let a = 0; a < clusters.length; a++) {
			for (let b = a + 1; b < clusters.length; b++) {
				let dia = 0;
				for (const i of clusters[a]!) for (const j of clusters[b]!) dia = Math.max(dia, d[i]![j]!);
				if (dia <= maxDiameterKm && (!best || dia < best.dia)) best = { a, b, dia };
			}
		}
		if (!best) break;
		const merged = [...clusters[best.a]!, ...clusters[best.b]!];
		clusters = clusters.filter((_, k) => k !== best!.a && k !== best!.b);
		clusters.push(merged);
	}
	return clusters.map((c) => c.map((i) => points[i]!.name));
}

export function summarizeGeo(pois: GeoPoint[], opts: { maxDiameterKm?: number; outlierKm?: number; anchors?: string[] } = {}): GeoSummary {
	const maxDiameterKm = opts.maxDiameterKm ?? 3;
	const outlierKm = opts.outlierKm ?? 12;
	const located = pois.filter((p): p is GeoPoint & { location: string } => !!p.location && haversineKm(p.location, p.location) !== undefined);
	const unknown = pois.filter((p) => !located.includes(p as GeoPoint & { location: string })).map((p) => p.name);
	if (!located.length) return { areas: [], areaOf: new Map(), between: new Map(), farAreas: [], outliers: [], unknown };

	const coords = located.map((p) => parse(p.location));
	const cityCenter = `${median(coords.map((c) => c[0]))},${median(coords.map((c) => c[1]))}`;
	const byName = new Map(located.map((p) => [p.name, p]));

	// 用户自定义景点优先作为片区锚点: 每个锚点先成为一个片区, 再把 1.5km 内、且不撑破片区直径的景点并进去;
	// 剩余景点按原来的全链接聚类补充片区。没有锚点/锚点无坐标时完全退回原规则。
	const anchorPois: { anchor: string; poi: GeoPoint & { location: string } }[] = [];
	for (const raw of opts.anchors ?? []) {
		const anchor = raw.trim();
		if (!anchor || anchorPois.some((x) => x.anchor === anchor)) continue;
		const hit = located.find((p) => p.name === anchor) ?? located.find((p) => p.name.includes(anchor) || anchor.includes(p.name));
		if (hit && !anchorPois.some((x) => x.poi.name === hit.name)) anchorPois.push({ anchor, poi: hit });
	}

	let groups: { members: string[]; anchor?: string }[];
	if (anchorPois.length) {
		const radius = maxDiameterKm / 2;
		const anchorClusters = anchorPois.map((a) => ({ anchor: a.anchor, members: [a.poi.name] }));
		const assigned = new Set(anchorPois.map((a) => a.poi.name));
		for (const p of located) {
			if (assigned.has(p.name)) continue;
			const choices = anchorClusters
				.map((c) => ({ c, km: haversineKm(p.location, byName.get(c.members[0]!)!.location)! }))
				.filter((x) => x.km <= radius)
				.sort((a, b) => a.km - b.km);
			for (const { c } of choices) {
				const fits = c.members.every((m) => haversineKm(p.location, byName.get(m)!.location)! <= maxDiameterKm);
				if (fits) {
					c.members.push(p.name);
					assigned.add(p.name);
					break;
				}
			}
		}
		const remaining = located.filter((p) => !assigned.has(p.name));
		const extra = clusterByDistance(remaining, maxDiameterKm)
			.filter((m) => m.length)
			.sort((a, b) => b.length - a.length);
		groups = [...anchorClusters.map((c) => ({ members: c.members, anchor: c.anchor })), ...extra.map((members) => ({ members }))];
	} else {
		groups = clusterByDistance(located, maxDiameterKm)
			.sort((a, b) => b.length - a.length)
			.map((members) => ({ members }));
	}

	const areas: GeoArea[] = groups.map(({ members, anchor }, k) => {
		const pts = members.map((m) => parse(byName.get(m)!.location));
		const center = `${(pts.reduce((s, p) => s + p[0], 0) / pts.length).toFixed(6)},${(pts.reduce((s, p) => s + p[1], 0) / pts.length).toFixed(6)}`;
		let diameter = 0;
		for (const a of members) for (const b of members) diameter = Math.max(diameter, haversineKm(byName.get(a)!.location, byName.get(b)!.location)!);
		const districts = members.map((m) => districtOf(byName.get(m)!.address)).filter((x): x is string => !!x);
		const counts = new Map<string, number>();
		for (const x of districts) counts.set(x, (counts.get(x) ?? 0) + 1);
		const district = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
		return {
			id: areaId(k),
			...(anchor ? { anchor } : {}),
			district,
			members,
			center,
			diameterKm: round1(diameter),
			fromCityKm: round1(haversineKm(center, cityCenter)!),
		};
	});

	const areaOf = new Map<string, string>();
	for (const a of areas) for (const m of a.members) areaOf.set(m, a.id);
	const between = new Map<string, number>();
	for (let i = 0; i < areas.length; i++) {
		for (let j = i + 1; j < areas.length; j++) between.set(`${areas[i]!.id}-${areas[j]!.id}`, round1(haversineKm(areas[i]!.center, areas[j]!.center)!));
	}
	const far = areas.filter((a) => a.fromCityKm > outlierKm);
	return { areas, areaOf, between, cityCenter, farAreas: far.map((a) => a.id), outliers: far.flatMap((a) => a.members), unknown };
}

/** A..Z, 之后 A1, B1 ... */
function areaId(k: number): string {
	const letter = String.fromCharCode(65 + (k % 26));
	return k < 26 ? letter : `${letter}${Math.floor(k / 26)}`;
}

export interface HotelAnchor {
	area: GeoArea;
	/** 片区中离质心最近的景点 (作为飞猪酒店搜索的 poiName) */
	poiName: string;
	center: string;
}

/**
 * 酒店锚点: 选 "景点价值" 最高的非远郊片区 (成员按权重累加, 默认 5A=3、4A=2、其它=1),
 * 以其中离质心最近的景点作为酒店搜索中心。住在景点最密集的片区, 每天出门/回程最短。
 */
export function pickHotelAnchor(g: GeoSummary, weightOf: (name: string) => number = () => 1, locOf?: (name: string) => string | undefined): HotelAnchor | undefined {
	const areas = g.areas.filter((a) => !g.farAreas.includes(a.id));
	if (!areas.length) return undefined;
	const score = (a: GeoArea) => a.members.reduce((s, m) => s + weightOf(m), 0);
	const area = [...areas].sort((x, y) => score(y) - score(x) || x.fromCityKm - y.fromCityKm)[0]!;
	const poiName = locOf
		? [...area.members].sort((x, y) => (haversineKm(locOf(x), area.center) ?? 99) - (haversineKm(locOf(y), area.center) ?? 99))[0]!
		: area.members[0]!;
	return { area, poiName, center: area.center };
}

/** 片区间距离: 每个 (非远郊) 片区取最近的 neighbors 个邻区, 去重后按距离排序, 最多 maxPairs 对 */
export function nearestAreaPairs(g: GeoSummary, neighbors = 2, maxPairs = 12): [string, number][] {
	const dist = (x: string, y: string) => g.between.get(x < y ? `${x}-${y}` : `${y}-${x}`);
	const picked = new Map<string, number>();
	for (const a of g.areas) {
		if (g.farAreas.includes(a.id)) continue;
		const near = g.areas
			.filter((b) => b.id !== a.id)
			.map((b) => [b.id, dist(a.id, b.id)!] as const)
			.sort((x, y) => x[1] - y[1])
			.slice(0, neighbors);
		for (const [b, km] of near) picked.set(a.id < b ? `${a.id}-${b}` : `${b}-${a.id}`, km);
	}
	return [...picked.entries()].sort((x, y) => x[1] - y[1]).slice(0, maxPairs);
}

/** 给模型看的距离概况 (紧凑文本) */
export function renderGeoSummary(g: GeoSummary): string {
	if (!g.areas.length) return "(景点均无坐标, 无法估算距离)";
	const transit = (km: number) => {
		const e = estimateLeg(km);
		return e.mode === "walk" ? `步行约 ${e.minutes} 分钟` : `公交约 ${e.minutes} 分钟`;
	};
	const lines: string[] = [];
	for (const a of g.areas) {
		const far = g.farAreas.includes(a.id) ? " [远郊]" : "";
		const anchor = a.anchor ? ` [用户想去: ${a.anchor}]` : "";
		const spread = a.members.length > 1 ? `, 彼此 ≤${a.diameterKm}km` : "";
		lines.push(`- 片区 ${a.id}${a.district ? ` (${a.district})` : ""}${anchor}${far}: ${a.members.length} 个${spread}, 距市中心 ${a.fromCityKm}km — ${a.members.join("、")}`);
	}
	const pairs = nearestAreaPairs(g);
	if (pairs.length) {
		lines.push("", "相邻片区 (质心直线距离, 单程):", ...pairs.map(([k, km]) => `- ${k.replace("-", " ↔ ")}: ${km}km, ${transit(km)}`));
	}
	if (g.farAreas.length) {
		const desc = g.farAreas.map((id) => {
			const a = g.areas.find((x) => x.id === id)!;
			return `片区 ${id} (${a.fromCityKm}km, 单程${transit(a.fromCityKm).replace(/^公交/, "")})`;
		});
		lines.push("", `远郊片区 (距市中心 >12km, 去一次通常要占半天): ${desc.join("、")}`);
	}
	if (g.unknown.length) lines.push("", `无坐标 (距离未知): ${g.unknown.join("、")}`);
	return lines.join("\n");
}
