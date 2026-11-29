/**
 * 飞猪 FlyAI 适配器。
 *
 * 飞猪官方以 `@fly-ai/flyai-cli` 形式开放能力 (内部走 flyai.open.fliggy.com 的 streamable-http MCP,
 * 请求需签名, 签名逻辑封装在 CLI 内)。因此这里通过子进程调用官方 CLI, 把每个命令包装成 AgentTool,
 * 对 agent 而言与其他 MCP 工具无差别。若将来拿到飞猪开放平台的 MCP 直连凭证,
 * 可在 mcp.config.json 中改为 type: "http" 直接接入。
 */
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type, type TSchema } from "@mariozechner/pi-ai";
import { compactText } from "./result.js";
import { toolName, type FlyaiCliProviderConfig, type ToolProvider } from "./types.js";

const require = createRequire(import.meta.url);

const POI_CATEGORIES = [
	"自然风光", "山湖田园", "森林丛林", "峡谷瀑布", "沙滩海岛", "沙漠草原", "人文古迹", "古镇古村", "历史古迹",
	"园林花园", "宗教场所", "公园乐园", "主题乐园", "水上乐园", "影视基地", "动物园", "植物园", "海洋馆",
	"体育场馆", "演出赛事", "剧院剧场", "博物馆", "纪念馆", "展览馆", "地标建筑", "市集", "文创街区",
	"城市观光", "户外活动", "滑雪", "漂流", "冲浪", "潜水", "露营", "温泉",
];

const DATE = { description: "YYYY-MM-DD" };
const S = (description: string) => Type.Optional(Type.String({ description }));
const N = (description: string) => Type.Optional(Type.Number({ description }));

/** 交通类 (机票/火车票) 共用参数 */
const journeyParams = (seatHint: string) => ({
	origin: Type.String({ description: "出发城市名/机场/车站" }),
	destination: Type.String({ description: "到达城市名/机场/车站" }),
	depDate: Type.Optional(Type.String(DATE)),
	depDateStart: S("出发日期范围起 YYYY-MM-DD"),
	depDateEnd: S("出发日期范围止 YYYY-MM-DD"),
	backDate: S("回程日期 YYYY-MM-DD (往返时填写)"),
	journeyType: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2)], { description: "1=直达 2=中转" })),
	seatClassName: S(seatHint),
	transportNo: S("航班号/车次号, 逗号分隔"),
	depHourStart: N("出发时间起 (0-23)"),
	depHourEnd: N("出发时间止 (0-23)"),
	maxPrice: N("最高价 (CNY)"),
	sortType: N("排序: 2=推荐 3=价格升序 4=耗时升序 6=出发早→晚 8=直达优先"),
});

interface FlyaiCommand {
	name: string;
	command: string;
	description: string;
	parameters: TSchema;
}

const COMMANDS: FlyaiCommand[] = [
	{
		name: "search_flight",
		command: "search-flight",
		description: "搜索国内/国际机票, 返回航班、时刻、价格和飞猪预订链接",
		parameters: Type.Object(journeyParams("舱位: economy/business/first, 逗号分隔")),
	},
	{
		name: "search_train",
		command: "search-train",
		description: "搜索火车票 (高铁/动车/普速), 返回车次、时刻、坐席价格和飞猪预订链接",
		parameters: Type.Object(journeyParams("坐席: second class/first class/business class/hard sleeper/soft sleeper")),
	},
	{
		name: "search_hotel",
		command: "search-hotel",
		description: "搜索酒店/民宿/客栈, 可按目的地、附近景点、星级、价格筛选",
		parameters: Type.Object({
			destName: Type.String({ description: "目的地: 国家/省/市/区" }),
			poiName: S("附近景点名 (按景点就近找酒店)"),
			keyWords: S("关键词"),
			hotelTypes: S("hotel / homestay / inn"),
			checkInDate: Type.Optional(Type.String(DATE)),
			checkOutDate: Type.Optional(Type.String(DATE)),
			hotelStars: S("星级 1-5, 逗号分隔"),
			hotelBedTypes: S("床型: king/twin/multi"),
			maxPrice: N("每晚最高价 (CNY)"),
			sort: S("distance_asc / rate_desc / price_asc / price_desc"),
		}),
	},
	{
		name: "search_poi",
		command: "search-poi",
		description: "搜索城市景点 (含简介、门票/免费信息、等级)",
		parameters: Type.Object({
			cityName: Type.String({ description: "城市名" }),
			keyword: S("景点名关键词"),
			category: Type.Optional(Type.Union(POI_CATEGORIES.map((c) => Type.Literal(c)), { description: "景点类型" })),
			poiLevel: N("景点等级 1-5 (5=5A)"),
		}),
	},
	{
		name: "ai_search",
		command: "ai-search",
		description: "飞猪语义搜索: 用一句完整的自然语言描述复杂需求 (酒店/机票/线路等), 适合结构化搜索不好表达的条件",
		parameters: Type.Object({ query: Type.String({ description: "完整自然语言需求" }) }),
	},
];

const DROP_KEYS = ["mainPic", "picUrl", "commissionMoneyYuan", "brandName", "arrTerm", "depTerm", "miles", "quantity", "stopInfos"];

/** 需要给代码完整结构化列表的命令及保留字段 (坐标/价格等; 去掉长描述和图片) */
const STRUCTURED_KEYS: Record<string, string[]> = {
	"search-poi": ["id", "name", "longitude", "latitude", "address", "category", "poiLevel", "freePoiStatus", "listRank"],
	"search-hotel": ["shId", "name", "price", "star", "longitude", "latitude", "address", "interestsPoi"],
};

/** 原始输出 → 精简的 itemList */
function structuredItems(out: string, keys: string[]): Record<string, unknown>[] | undefined {
	try {
		const list = (JSON.parse(out) as { data?: { itemList?: Record<string, unknown>[] } }).data?.itemList;
		return list?.map((it) => Object.fromEntries(keys.filter((k) => it[k] !== undefined).map((k) => [k, it[k]])));
	} catch {
		return undefined;
	}
}

/**
 * 机票/火车票结果的 JSON 冗余字段很多 (站点编码、城市编码、周几、图片等)。
 * 压成每行一个方案, 只保留车次/航班、站点、时刻、时长、价格和预订链接。
 */
function formatTransportItems(out: string, maxItems = 8): string | undefined {
	try {
		const list = (JSON.parse(out) as { data?: { itemList?: unknown[] } }).data?.itemList;
		if (!Array.isArray(list) || list.length === 0) return undefined;
		const lines: string[] = [];
		for (const item of list.slice(0, maxItems) as Record<string, any>[]) {
			const journeys = Array.isArray(item.journeys) ? item.journeys : [];
			const segments = journeys.flatMap((j: any) => (Array.isArray(j?.segments) ? j.segments : []));
			if (!segments.length) continue;
			const transfer = journeys.length === 1 && journeys[0]?.journeyType ? `, ${journeys[0].journeyType}` : "";
			const legs = segments.map((s: any) => {
				const no = s.marketingTransportNo ?? s.flightNo ?? s.transportNo ?? s.trainNo ?? "";
				const dep = s.depStationName ?? s.depAirportName ?? s.depCityName ?? "";
				const arr = s.arrStationName ?? s.arrAirportName ?? s.arrCityName ?? "";
				const depAt = s.depDateTime ?? s.depTime ?? "";
				const arrAt = s.arrDateTime ?? s.arrTime ?? "";
				const dur = s.duration ? (/^\d+$/.test(String(s.duration)) ? `${s.duration}分` : String(s.duration)) : "";
				const seat = s.seatClassName ? ` ${s.seatClassName}` : "";
				return `${no}${seat} ${dep} ${depAt} → ${arr} ${arrAt}${dur || transfer ? ` (${[dur, transfer.replace(/^, /, "")].filter(Boolean).join(", ")})` : ""}`.trim();
			});
			const price = item.price ?? item.totalPrice ?? "";
			const url = item.jumpUrl ?? "";
			lines.push(`- ${legs.join(" / ")}${price ? ` | ¥${price}` : ""}${url ? ` | ${url}` : ""}`);
		}
		if (!lines.length) return undefined;
		if (list.length > maxItems) lines.push(`…(共 ${list.length} 条, 已列前 ${maxItems} 条)`);
		return lines.join("\n");
	} catch {
		return undefined;
	}
}

/** camelCase 参数 -> CLI 的 --kebab-case 选项 */
function toCliArgs(params: Record<string, unknown>): string[] {
	const args: string[] = [];
	for (const [k, v] of Object.entries(params)) {
		if (v === undefined || v === null || v === "") continue;
		args.push(`--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, String(v));
	}
	return args;
}

export class FlyaiCliProvider implements ToolProvider {
	private bin = "";

	constructor(
		readonly id: string,
		private config: FlyaiCliProviderConfig,
		private maxResultChars: number,
	) {}

	get description() {
		return this.config.description ?? "飞猪 FlyAI";
	}

	async connect(): Promise<AgentTool<any>[]> {
		const pkgJsonPath = require.resolve("@fly-ai/flyai-cli/package.json");
		const pkg = require(pkgJsonPath) as { bin: Record<string, string> };
		this.bin = join(dirname(pkgJsonPath), pkg.bin.flyai!);
		await this.run(["--help"]); // 健康检查
		const prefix = this.config.toolPrefix ?? this.id;
		return COMMANDS.map((c) => this.wrap(prefix, c));
	}

	/** 限流 / 重试 / 超时由 ToolRegistry 按 mcp.config.json 统一施加 */
	private run(args: string[], signal?: AbortSignal): Promise<string> {
		return this.exec(args, signal);
	}

	private exec(args: string[], signal?: AbortSignal): Promise<string> {
		return new Promise((resolve, reject) => {
			execFile(
				process.execPath,
				[this.bin, ...args],
				{ signal, timeout: 60_000, maxBuffer: 20 * 1024 * 1024, windowsHide: true },
				(err, stdout, stderr) => {
					if (err) return reject(new Error((stderr || stdout || err.message).trim().slice(0, 500)));
					resolve(stdout);
				},
			);
		});
	}

	private wrap(prefix: string, c: FlyaiCommand): AgentTool<any> {
		return {
			name: toolName(prefix, c.name),
			label: `飞猪:${c.name}`,
			description: `[飞猪] ${c.description}`,
			parameters: c.parameters,
			execute: async (_id, params, signal) => {
				const out = (await this.run([c.command, ...toCliArgs(params as Record<string, unknown>)], signal)).trim();
				if (out.startsWith("Error")) throw new Error(out.slice(0, 500));
				const compact = () => compactText(out, { maxChars: this.maxResultChars, maxArrayItems: 8, dropKeys: DROP_KEYS });
				const text = c.command === "search-flight" || c.command === "search-train" ? (formatTransportItems(out) ?? compact()) : compact();
				// 给 LLM 的文本会截断 (最多 8 条); 代码直接调用时从 details.items 读取完整列表 (只留结构化字段)
				return { content: [{ type: "text", text }], details: { provider: prefix, command: c.command, items: STRUCTURED_KEYS[c.command] ? structuredItems(out, STRUCTURED_KEYS[c.command]!) : undefined } };
			},
		};
	}

	async close() {}
}
