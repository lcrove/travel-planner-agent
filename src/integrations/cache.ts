import type { ToolResultCacheLike } from "./types.js";

/**
 * 外部工具结果共享缓存 (进程内)。
 *
 * - key = 工具名 + 参数 (对象键排序, 保证 {a,b} 与 {b,a} 命中同一项)
 * - 只缓存成功结果; TTL 由 provider 配置决定
 * - 并发相同 key 只真正请求一次 (in-flight 去重)
 * - 返回结果做深拷贝, 避免不同 agent 互相修改
 * - 条目上限 500, 超限淘汰最久未使用 (Map 插入顺序)
 *
 * 多实例部署时每个实例各有一份缓存; 需要跨实例共享时可在 E1 阶段替换为 Redis。
 */
export class SharedToolCache implements ToolResultCacheLike {
	hits = 0;
	misses = 0;
	private readonly entries = new Map<string, { value: unknown; expiresAt: number }>();
	private readonly inflight = new Map<string, Promise<unknown>>();

	constructor(private readonly maxEntries = 500) {}

	async remember<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<{ value: T; hit: boolean }> {
		const now = Date.now();
		const entry = this.entries.get(key);
		if (entry && entry.expiresAt > now) {
			// 刷新 LRU 位置
			this.entries.delete(key);
			this.entries.set(key, entry);
			this.hits++;
			return { value: clone(entry.value) as T, hit: true };
		}

		const pending = this.inflight.get(key);
		if (pending) {
			this.hits++;
			return { value: clone(await pending) as T, hit: true };
		}

		this.misses++;
		const task = load()
			.then((value) => {
				if (ttlMs > 0) {
					this.entries.set(key, { value: clone(value), expiresAt: Date.now() + ttlMs });
					this.evict();
				}
				return value;
			})
			.finally(() => this.inflight.delete(key));
		this.inflight.set(key, task);
		return { value: await task, hit: false };
	}

	clear(): void {
		this.entries.clear();
		this.inflight.clear();
	}

	get size(): number {
		return this.entries.size;
	}

	private evict(): void {
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value as string | undefined;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}
}

/** 稳定序列化: 对象键排序, 忽略 undefined; 用于生成可复现的缓存 key */
export function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj)
		.filter((k) => obj[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function toolCacheKey(toolName: string, params: unknown): string {
	return `${toolName}:${stableStringify(params)}`;
}

function clone<T>(value: T): T {
	try {
		return structuredClone(value);
	} catch {
		return JSON.parse(JSON.stringify(value)) as T;
	}
}
