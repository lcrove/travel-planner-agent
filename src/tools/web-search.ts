/**
 * 轻量网页搜索: 用 Bing 的 HTML 结果页做无 Key 搜索。
 * 主要给总调度在“日期由活动决定”的场景使用 (例如查下周杭州漫展的时间/场馆);
 * 结果只返回标题/链接/摘要, 具体信息仍需模型阅读摘要并让用户确认。
 */
import { Type } from "@mariozechner/pi-ai";
import { defineTool } from "../core/tool.js";

export interface WebSearchResult {
	title: string;
	url: string;
	snippet: string;
}

function decodeEntities(s: string): string {
	return s
		.replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
		.replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
		.replace(/&nbsp;|&ensp;|&emsp;|&thinsp;/gi, " ")
		.replace(/&middot;/gi, "·")
		.replace(/&hellip;/gi, "…")
		.replace(/&mdash;/gi, "—")
		.replace(/&ndash;/gi, "–")
		.replace(/&ldquo;/gi, "“")
		.replace(/&rdquo;/gi, "”")
		.replace(/&lsquo;/gi, "‘")
		.replace(/&rsquo;/gi, "’")
		.replace(/&amp;/gi, "&")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">");
}

function stripHtml(s: string): string {
	return decodeEntities(
		s
			.replace(/<script[\s\S]*?<\/script>/gi, " ")
			.replace(/<style[\s\S]*?<\/style>/gi, " ")
			.replace(/<[^>]+>/g, " "),
	)
		.replace(/\s+/g, " ")
		.trim();
}

/** 从 Bing 结果页 HTML 中解析自然结果 (HTML 结构变化时返回空数组, 由调用方提示换关键词) */
export function parseBingResults(html: string, limit: number): WebSearchResult[] {
	const out: WebSearchResult[] = [];
	const blocks = html.split(/<li class="b_algo"/i).slice(1);
	for (const block of blocks) {
		if (out.length >= limit) break;
		const a = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
		if (!a) continue;
		const title = stripHtml(a[2]!);
		const url = decodeEntities(a[1]!);
		const p = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
		const snippet = p ? stripHtml(p[1]!) : "";
		if (title) out.push({ title, url, snippet });
	}
	return out;
}

export const webSearch = defineTool({
	name: "web_search",
	label: "网页搜索",
	description:
		"搜索网页/新闻/活动信息 (Bing), 返回标题、链接和摘要。用于查找漫展/展会/演唱会等日期与场馆。查询要短, 核心词加引号 (如 '\"杭州漫展\"'); 不要堆太多限定词, 否则 Bing 容易返回泛化结果。",
	parameters: Type.Object({
		query: Type.String({ description: "搜索关键词, 如 '杭州 2026年12月 漫展 时间 地点'" }),
		count: Type.Optional(Type.Number({ description: "返回条数, 默认 5, 最多 8" })),
	}),
	run: async ({ query, count = 5 }, signal) => {
		const limit = Math.min(Math.max(1, Math.floor(count)), 8);
		const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN&cc=CN`;
		const res = await fetch(url, {
			signal,
			headers: {
				"user-agent":
					"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
				"accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
			},
		});
		if (!res.ok) throw new Error(`搜索失败: HTTP ${res.status}`);
		const html = await res.text();
		let results = parseBingResults(html, limit);
		let fallbackQuery: string | undefined;

		// 长查询很容易被 Bing 泛化; 如果结果里连核心词都没出现, 只用引号里的核心词再搜一次
		const quoted = query.match(/"([^"]+)"/)?.[1]?.replace(/\s+/g, "");
		const hasCore = quoted
			? results.some((r) => (r.title + r.snippet).replace(/\s+/g, "").includes(quoted))
			: true;
		if (quoted && !hasCore) {
			fallbackQuery = `"${quoted}"`;
			const url2 = `https://www.bing.com/search?q=${encodeURIComponent(fallbackQuery)}&setlang=zh-CN&cc=CN`;
			const res2 = await fetch(url2, {
				signal,
				headers: {
					"user-agent":
						"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
					"accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
				},
			});
			if (res2.ok) results = parseBingResults(await res2.text(), limit);
		}

		return {
			query,
			fallbackQuery,
			results,
			note: results.length
				? "这是本轮返回的搜索结果, 不要用相同/近似查询重复搜索。如果摘要仍不足以确定日期/场馆, 直接向用户询问活动名称/日期/场馆; 不要编造活动名/日期/场馆, 也不要先给一个未确认的日期再改口。"
				: "没有解析到结果。只允许再换一次核心词短查询 (如 '\"杭州漫展\"'); 仍无结果就请用户提供活动名称/日期/场馆, 不要继续搜索或反复说要去查, 也不要编造。",
		};
	},
});
