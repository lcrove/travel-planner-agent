import { Type } from "@mariozechner/pi-ai";
import { planProfile } from "../config.js";
import type { SubAgentSpec } from "../core/sub-agent.js";
import { defineTool } from "../core/tool.js";
import type { TripState } from "../core/trip-state.js";
import type { ToolRegistry } from "../integrations/registry.js";
import { agentPrompt } from "../prompts/index.js";

/** 专家定义: 工具以名称 / glob 模式声明, 启动时从 ToolRegistry 解析 (未连接的 provider 自动忽略) */
export interface SpecialistDef extends Omit<SubAgentSpec, "tools" | "systemPrompt"> {
	toolPatterns: string[];
}

/**
 * 专家子 agent 注册表。新增一个专家 = 在这里加一项 + src/prompts/agents/<id>.md。
 * 编排者会自动获得对应的 delegate 能力。
 */
export const SPECIALIST_DEFS: SpecialistDef[] = [
	{
		id: "destination",
		name: "目的地与住宿研究员",
		section: "destination",
		description: "逐步选下一站景点/餐厅, 并在每天结束时选择酒店或车站; 同时负责天气、美食与注意事项",
		// 每步只需要少量查询; 任务里已给日期/当前点/坐标, 不需要再查当前日期
		softTurnLimit: 6,
		hardTurnLimit: 10,
		maxToolCalls: 7,
		toolPatterns: [
			"get_weather_outlook",
			"fliggy__search_poi",
			"fliggy__search_hotel",
			"amap__maps_text_search",
			"amap__maps_geo",
			"amap__maps_around_search",
			"amap__maps_distance",
		],
	},
	{
		id: "transport",
		name: "交通规划师",
		section: "transport",
		description: "规划往返大交通 (机票/高铁), 比较时间、价格与余票; 去程是路线的锚点",
		softTurnLimit: 8,
		hardTurnLimit: 12,
		maxToolCalls: 8,
		toolPatterns: [
			"get_current_date",
			"fliggy__search_flight",
			"fliggy__search_train",
			"rail12306__get-station-code-of-citys",
			"rail12306__get-tickets",
		],
	},
	{
		id: "itinerary",
		name: "行程规划师",
		section: "itinerary",
		description: "每次只规划一段 A→B 的通行方式与时间; 跨餐点时就近插入餐厅",
		// 每段任务不大, 但仍保留较长超时以容忍高德限流排队
		timeoutMs: Number(process.env.ITINERARY_TIMEOUT_MS) || 8 * 60_000,
		softTurnLimit: 5,
		hardTurnLimit: 8,
		maxToolCalls: 4,
		toolPatterns: [
			"amap__maps_geo",
			"amap__maps_direction_transit_integrated",
			"amap__maps_direction_walking",
			"amap__maps_direction_driving",
			"amap__maps_distance",
			"amap__maps_around_search",
			// batch 代码排程地理编码失败时的兜底 (text_search → search_detail)
			"amap__maps_text_search",
			"amap__maps_search_detail",
		],
	},
	{
		id: "review",
		name: "行程评审师",
		section: "review",
		description: "异步评审每一段行程的合理性 (时间、闭馆、动线、节奏) 和预算风险; 只告警, 不自动重排",
		// 只读黑板里已经算好的时间线/预算, 不调用外部服务; 避免拖慢主流程和触发高德限流
		softTurnLimit: 3,
		hardTurnLimit: 5,
		maxToolCalls: 0,
		toolPatterns: [],
	},
	{
		id: "budget",
		name: "预算审计师",
		section: "budget",
		description: "在全部路线完成后, 把可支配预算 (总预算 − 大交通 − 住宿 − 应急金) 分配到门票/餐饮/市内交通并给建议",
		// 任务里已附固定支出与可支配预算; 缺失时可调用 collect_cost_items
		softTurnLimit: 3,
		hardTurnLimit: 5,
		maxToolCalls: 1,
		toolPatterns: [],
		contextTools: (state) => [collectCostItems(state)],
	},
];

/** 从黑板结构化数据确定性地生成固定支出 (大交通×人数, 住宿×晚数×房间) 与可支配预算 */
function collectCostItems(state: TripState) {
	return defineTool({
		name: "collect_cost_items",
		label: "汇集费用",
		description: "返回系统核算的固定支出 (大交通+住宿)、应急金与可支配预算, 以及行程概况 (收费景点、正餐顿数、通行段数)",
		parameters: Type.Object({}),
		run: () => {
			const report = state.budgetReport();
			const missing = (["transport", "accommodation"] as const).filter((k) => !state.get(k));
			return {
				travelers: state.request.travelers ?? 1,
				fixedLines: report.lines,
				fixedTotal: report.total,
				budget: report.budget,
				reserve: report.reserve,
				discretionary: report.discretionary,
				trip: state.spendingContext(),
				missingSections: missing,
			};
		},
	});
}

/** 编排者自身可用的工具 */
export const ORCHESTRATOR_TOOL_PATTERNS = ["get_current_date", "resolve_date", "date_range", "web_search", "export_plan"];

export function buildSpecialists(registry: ToolRegistry): SubAgentSpec[] {
	const maxTools: Record<string, number> = {
		destination: planProfile.destinationMaxTools,
		transport: planProfile.transportMaxTools,
		itinerary: planProfile.itineraryMaxTools,
		review: 0,
		budget: 1,
	};
	const densityHint =
		planProfile.density === "low"
			? "当前速度档位 fast: 时间不够就 endDay, 不要为了凑景点反复查询。"
			: planProfile.density === "high"
				? "当前质量档位 quality: 尽量每天安排 3-4 个主要景点, 可多查候选和坐标。"
				: "当前平衡档位 balanced: 每天保持 2-3 个主要景点, 不要过早 endDay。";
	return SPECIALIST_DEFS.map(({ toolPatterns, ...def }) => ({
		...def,
		maxToolCalls: maxTools[def.id] ?? def.maxToolCalls,
		systemPrompt: agentPrompt(def.id) + (def.id === "destination" ? `\n\n## 当前速度/质量档位\n${densityHint}` : ""),
		tools: registry.select(toolPatterns),
	}));
}
