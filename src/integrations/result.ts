/**
 * 外部接口返回的数据通常很冗长, 直接塞给 LLM 浪费 token 且容易超上下文。
 * 这里做通用瘦身: 去掉 null/空值, 限制数组长度, 最后按字符数截断。
 */
export interface SlimOptions {
	maxArrayItems?: number;
	maxChars?: number;
	dropKeys?: string[];
	/** 单个字符串字段的最大长度 (如景点长描述) */
	maxStringLength?: number;
}

export function slim(value: unknown, opts: SlimOptions = {}): unknown {
	const { maxArrayItems = 10, dropKeys = [], maxStringLength = 300 } = opts;
	const drop = new Set(dropKeys);
	const walk = (v: unknown): unknown => {
		if (v === null || v === undefined || v === "") return undefined;
		if (Array.isArray(v)) {
			const items = v.slice(0, maxArrayItems).map(walk).filter((x) => x !== undefined);
			if (v.length > maxArrayItems) items.push(`…(共 ${v.length} 条, 已截取前 ${maxArrayItems} 条)`);
			return items.length ? items : undefined;
		}
		if (typeof v === "object") {
			const out: Record<string, unknown> = {};
			for (const [k, child] of Object.entries(v)) {
				if (drop.has(k)) continue;
				const w = walk(child);
				if (w !== undefined) out[k] = w;
			}
			return Object.keys(out).length ? out : undefined;
		}
		if (typeof v === "string" && v.length > maxStringLength) return `${v.slice(0, maxStringLength)}…`;
		return v;
	};
	return walk(value);
}

export function truncate(text: string, maxChars = 8000): string {
	if (text.length <= maxChars) return text;
	// 尽量按行截断, 避免把一条车次/价格从中间切开
	const cut = text.lastIndexOf("\n", maxChars);
	const head = cut > maxChars * 0.8 ? text.slice(0, cut) : text.slice(0, maxChars);
	return `${head}\n…[结果过长, 已截断 ${text.length - head.length} 字符。请缩小查询范围]`;
}

/** 文本若是 JSON 则瘦身后重新序列化, 否则只截断 */
export function compactText(text: string, opts: SlimOptions = {}): string {
	try {
		return truncate(JSON.stringify(slim(JSON.parse(text), opts)), opts.maxChars);
	} catch {
		return truncate(text, opts.maxChars);
	}
}
