/**
 * Mock 模式用的离线桩工具: 名称与真实 provider 工具一致 (<provider>__<tool>),
 * 让 agent 配置在 mock / 真实模式下完全相同。注册在本地工具之后, 同名时覆盖 (如联网的天气工具)。
 */
import { Type } from "@mariozechner/pi-ai";
import { defineTool } from "../core/tool.js";

const loose = Type.Object({}, { additionalProperties: true });

const stub = (name: string, description: string, data: (p: any) => unknown) =>
	defineTool({ name, label: `stub:${name}`, description: `[STUB] ${description}`, parameters: loose, run: (p) => ({ stub: true, ...(data(p) as object) }) });

/** 按名称生成稳定的杭州市区附近坐标, 让离线模式也能跑通代码排程 */
function stubLocation(name: string): string {
	let h = 0;
	for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
	const lng = 120.1 + (h % 1000) / 10000;
	const lat = 30.22 + ((h >>> 10) % 800) / 10000;
	return `${lng.toFixed(6)},${lat.toFixed(6)}`;
}

export const STUB_TOOLS = [
	// 模拟飞猪景点: 自带坐标; 不同类别返回不同子集, 便于离线验证合并/去重/噪声
	stub("fliggy__search_poi", "搜索景点", (p) => {
		const all = [
			["西湖", "山湖田园", "120.1413,30.2440"], ["灵隐寺", "宗教场所", "120.1010,30.2405"], ["浙江省博物馆", "博物馆", "120.1430,30.2520"],
			["宋城", "主题乐园", "120.0988,30.1698"], ["西溪湿地", "山湖田园", "120.0889,30.2750"], ["河坊街", "文创街区", "120.1709,30.2402"],
			["雷峰塔", "历史古迹", "120.1488,30.2309"], ["六和塔", "历史古迹", "120.1315,30.1963"], ["岳王庙", "历史古迹", "120.1346,30.2524"],
			["千岛湖", "山湖田园", "119.0185,29.5970"],
		] as const;
		const list = p.category ? all.filter(([, c]) => c === p.category) : all.slice(0, 6);
		return { itemList: list.map(([name, category, loc], i) => ({ id: String(1000 + i), name, category, longitude: loc.split(",")[0], latitude: loc.split(",")[1], poiLevel: 5 - (i % 3) })) };
	}),
	stub("fliggy__search_train", "搜索火车票", (p) => ({
		itemList: [{ no: "G1234", origin: p.origin, destination: p.destination, dep: "08:00", arr: "13:30", price: 553 }],
	})),
	stub("fliggy__search_flight", "搜索机票", (p) => ({
		itemList: [{ no: "MU5101", origin: p.origin, destination: p.destination, dep: "09:00", arr: "11:20", price: 890 }],
	})),
	stub("fliggy__search_hotel", "搜索酒店", () => ({
		itemList: [
			{ name: "湖滨精选酒店", price: "¥420", star: "高档型", longitude: "120.16", latitude: "30.25", address: "湖滨路 1 号" },
			{ name: "西湖边民宿", price: "¥320", star: "舒适型", longitude: "120.15", latitude: "30.245" },
			{ name: "城站快捷酒店", price: "¥180", star: "经济型", longitude: "120.182", latitude: "30.248" },
		],
	})),
	stub("get_weather_outlook", "天气/气候", (p) => ({ city: p.city, source: "climate", summary: { avgHighC: 13, avgLowC: 4, rainyDayRatio: 0.3 } })),
	stub("amap__maps_weather", "天气", (p) => ({ city: p.city, forecasts: [{ date: "D1", dayweather: "晴", temp: "15~24" }] })),
	stub("amap__maps_text_search", "关键词搜 POI", (p) => ({ pois: [{ name: `${p.keywords}`, location: "120.15,30.28" }] })),
	stub("amap__maps_direction_transit_integrated", "公交路线", (p) => ({
		origin: p.origin,
		destination: p.destination,
		distance: "6200",
		transits: [{ duration: "1680", walking_distance: "600", segments: [{ bus: { buslines: [{ name: "地铁1号线(湘湖--临平)" }] } }] }],
	})),
	stub("amap__maps_direction_walking", "步行路线", () => ({ route: { paths: [{ distance: 900, duration: 720 }] } })),
	stub("amap__maps_geo", "地理编码", (p) => ({ results: [{ location: stubLocation(String(p.address ?? "")) }] })),
	stub("amap__maps_around_search", "周边搜索", (p) => ({ pois: [{ id: "stub", name: `${p.keywords ?? "餐厅"}·知味小馆`, address: "附近" }] })),
	stub("rail12306__get-tickets", "12306 余票", () => ({ tickets: [{ train: "G1234", second: "有" }] })),
];
