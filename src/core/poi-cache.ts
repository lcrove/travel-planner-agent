/**
 * 景点/地点坐标缓存钩子。
 *
 * batch 排程每次都要把景点名解析成坐标 (飞猪 POI → 高德兜底)。这里只定义接口和两个最小实现,
 * 方便后续接入持久化缓存 (JSON 文件 / SQLite / Redis / 自建 POI 库) 而不用改排程代码:
 *
 *   const orchestrator = new TravelOrchestrator(model, specialists, tools, store, { poiCache: myCache });
 *
 * 约定:
 *  - 所有方法都可以是同步或异步; 抛错会被调用方吞掉并降级为实时查询, 缓存故障不会影响规划。
 *  - key 由 (city, normalizePoiName(name)) 组成; 城市用请求里的目的地原文。
 *  - listCity 可选: 实现后, 候选池可以直接复用缓存里的城市景点, 跳过飞猪搜索 (后续扩展点)。
 */

export type PoiSource = "fliggy" | "amap" | "llm" | "cache" | (string & {});

export interface CachedPoi {
	city: string;
	name: string;
	/** '经度,纬度' (GCJ-02, 与高德一致) */
	location: string;
	address?: string;
	category?: string;
	/** 景区等级 1-5 (5=5A) */
	poiLevel?: number;
	/** 来源提供方的 id (如飞猪 POI id), 便于后续拉详情 */
	poiId?: string;
	source: PoiSource;
	updatedAt: number;
}

export interface PoiCache {
	get(city: string, name: string): CachedPoi | undefined | Promise<CachedPoi | undefined>;
	set(poi: CachedPoi): void | Promise<void>;
	/** 可选: 列出某城市已缓存的景点 (后续可直接作为候选池) */
	listCity?(city: string): CachedPoi[] | Promise<CachedPoi[]>;
}

/** 去掉空白、括号内容和常见后缀, 让 "西湖风景名胜区" / "杭州西湖风景名胜区-岳王庙" 这类名称更容易对上 */
export function normalizePoiName(name: string): string {
	return name
		.replace(/[（(][^）)]*[）)]/g, "")
		.replace(/\s+/g, "")
		.replace(/^.*?风景名胜区[-·]/, "")
		.replace(/(风景名胜区|旅游区|景区|遗址公园)$/, "")
		.toLowerCase();
}

/** 不缓存 (显式关闭缓存时使用) */
export const noopPoiCache: PoiCache = {
	get: () => undefined,
	set: () => {},
};

/** 进程内缓存: 默认实现。同一进程里 reset_plan 重排、多次会话去同一城市时复用坐标 */
export class MemoryPoiCache implements PoiCache {
	private readonly map = new Map<string, CachedPoi>();

	private key(city: string, name: string) {
		return `${city}|${normalizePoiName(name)}`;
	}

	get(city: string, name: string) {
		return this.map.get(this.key(city, name));
	}

	set(poi: CachedPoi) {
		this.map.set(this.key(poi.city, poi.name), poi);
	}

	listCity(city: string) {
		return [...this.map.values()].filter((p) => p.city === city);
	}

	get size() {
		return this.map.size;
	}
}

/** 调用方使用的安全包装: 缓存抛错时返回 undefined / 静默忽略 */
export async function safeCacheGet(cache: PoiCache, city: string, name: string): Promise<CachedPoi | undefined> {
	try {
		return await cache.get(city, name);
	} catch {
		return undefined;
	}
}

export async function safeCacheSet(cache: PoiCache, poi: CachedPoi): Promise<void> {
	try {
		await cache.set(poi);
	} catch {
		/* 缓存故障不影响规划 */
	}
}
