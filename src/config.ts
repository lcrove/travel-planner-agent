import "dotenv/config";
import type { ThinkingLevel } from "@mariozechner/pi-agent-core";
import { getModel, type Model, type OpenAICompletionsCompat } from "@mariozechner/pi-ai";

type ThinkingFormat = NonNullable<OpenAICompletionsCompat["thinkingFormat"]>;

/**
 * 根据 baseUrl 推断思考开关的参数格式:
 *  - 小米 MiMo / DeepSeek: thinking: { type: "enabled" | "disabled" } (+ reasoning_effort)
 *  - 千问 (DashScope): enable_thinking
 *  - 智谱: enable_thinking
 * 可用 LLM_THINKING_FORMAT 覆盖。
 */
function detectThinkingFormat(baseUrl: string): ThinkingFormat | undefined {
	const env = process.env.LLM_THINKING_FORMAT as ThinkingFormat | undefined;
	if (env) return env;
	if (/xiaomimimo|deepseek/i.test(baseUrl)) return "deepseek";
	if (/dashscope|aliyuncs/i.test(baseUrl)) return "qwen";
	if (/bigmodel|z\.ai/i.test(baseUrl)) return "zai";
	return undefined;
}

/**
 * 解析要使用的 LLM 模型。
 * - 设置了 LLM_BASE_URL: 构造一个 OpenAI 兼容的自定义模型 (MiMo / 千问 / Kimi / vLLM 等)
 * - 否则使用 pi-ai 内置的 provider + model id
 */
export function resolveModel(): Model<any> {
	const baseUrl = process.env.LLM_BASE_URL;
	const modelId = process.env.LLM_MODEL ?? "claude-sonnet-4-6";

	if (baseUrl) {
		const thinkingFormat = detectThinkingFormat(baseUrl);
		return {
			id: modelId,
			name: modelId,
			api: "openai-completions",
			provider: "custom",
			baseUrl,
			// 声明为推理模型, 这样 thinkingLevel=off 时 pi-ai 会显式发送 "关闭思考" 参数。
			// 否则像 MiMo 这类服务端默认开启思考的模型会在每轮输出上万字推理, 极慢。
			reasoning: !!thinkingFormat,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: Number(process.env.LLM_MAX_TOKENS) || 16_384,
			// MiMo/DeepSeek 只接受 none/low/medium/high; 把 minimal/xhigh 映射到相邻档位
			thinkingLevelMap: thinkingFormat === "deepseek" ? { minimal: "low", xhigh: "high" } : undefined,
			compat: thinkingFormat ? { thinkingFormat } : undefined,
		} satisfies Model<"openai-completions">;
	}

	const provider = process.env.LLM_PROVIDER ?? "anthropic";
	const model = getModel(provider as any, modelId as any) as Model<any> | undefined;
	if (!model) {
		throw new Error(`未知模型: ${provider}/${modelId}，请检查 .env 中的 LLM_PROVIDER / LLM_MODEL`);
	}
	return model;
}

const LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const parseLevel = (v: string | undefined, fallback: ThinkingLevel): ThinkingLevel =>
	LEVELS.includes(v as ThinkingLevel) ? (v as ThinkingLevel) : fallback;

/**
 * 思考强度 (off/minimal/low/medium/high)。默认全部关闭:
 * 本项目的子任务以工具调用 + 结构化输出为主, 深度思考收益小、延迟大。
 *   LLM_THINKING            总调度
 *   SUBAGENT_THINKING       专家子 agent
 */
export const thinking = {
	orchestrator: parseLevel(process.env.LLM_THINKING, "off"),
	subAgent: parseLevel(process.env.SUBAGENT_THINKING, "off"),
};

/**
 * 按专家覆盖思考强度, 便于逐个角色做成本/质量实验:
 *   SUBAGENT_THINKING_DESTINATION=low
 * 未设置时继承 SUBAGENT_THINKING。
 */
export function thinkingFor(agentId: string): ThinkingLevel {
	const key = `SUBAGENT_THINKING_${agentId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
	return parseLevel(process.env[key], thinking.subAgent);
}

/**
 * 速度/质量档位。不同档位只改“查询预算/每天站点数/评审车道/密度提示”，
 * 不改变代码状态机的顺序和审计能力。
 *
 * TRAVEL_PLAN_PROFILE=fast|balanced|quality (默认 balanced)
 * 实测 (同一 3 天查询, mimo-v2.6-flash):
 *   fast:     ~396s / 4 个景点
 *   balanced: ~510s / 9 个景点
 *   quality:  更高查询/站点上限, 未做完整基准
 */
export type PlanProfileName = "fast" | "balanced" | "quality";
export type PlanDensity = "low" | "normal" | "high";

export interface PlanProfileConfig {
	name: PlanProfileName;
	destinationMaxTools: number;
	transportMaxTools: number;
	itineraryMaxTools: number;
	maxStopsPerDay: number;
	reviewLanes: number;
	density: PlanDensity;
	description: string;
}

const PLAN_PROFILES: Record<PlanProfileName, PlanProfileConfig> = {
	fast: {
		name: "fast",
		destinationMaxTools: 5,
		transportMaxTools: 6,
		itineraryMaxTools: 3,
		maxStopsPerDay: 4,
		reviewLanes: 2,
		density: "low",
		description: "速度优先: 查询/站点/评审都收紧, 实测约 396s/4 景点",
	},
	balanced: {
		name: "balanced",
		destinationMaxTools: 7,
		transportMaxTools: 8,
		itineraryMaxTools: 4,
		maxStopsPerDay: 5,
		reviewLanes: 2,
		density: "normal",
		description: "默认平衡: 实测约 510s/9 景点",
	},
	quality: {
		name: "quality",
		destinationMaxTools: 9,
		transportMaxTools: 10,
		itineraryMaxTools: 5,
		maxStopsPerDay: 6,
		reviewLanes: 2,
		density: "high",
		description: "质量优先: 更多候选查询和每日站点, 更慢, 未做完整基准",
	},
};

export const planProfile: PlanProfileConfig =
	PLAN_PROFILES[(process.env.TRAVEL_PLAN_PROFILE as PlanProfileName) ?? "balanced"] ?? PLAN_PROFILES.balanced;

/**
 * 路线规划流水线:
 *  - batch (默认): 交通/候选景点池/酒店并行检索 → 代码按坐标排程每一天 → 代码直接调用高德算通行与餐食。
 *    每天只推进一次 plan_step, LLM 只用于检索与语义判断 (借鉴 FloatTrip / ITINERA "先检索候选, 再确定性排程")。
 *  - step: 旧的逐站模式, 每个景点 "目的地研究员选站 + 行程规划师算通行" 两次 LLM 调用。
 * TRAVEL_PLAN_MODE=batch|step; 已开始的会话沿用创建时的模式。
 */
export type PlanMode = "batch" | "step";
export const planMode: PlanMode = process.env.TRAVEL_PLAN_MODE === "step" ? "step" : "batch";

/**
 * 交通列表模式 (默认开启): 代码先并行查两端车次/航班和 12306 余票, LLM 只从列表挑选 (1 轮、不调用工具)。
 * 代码查不到足够选项时自动回退到带工具的交通 agent。
 * TRAVEL_TRANSPORT_LOOKUP=0 强制使用旧的 agent 模式。
 */
export const transportLookup = process.env.TRAVEL_TRANSPORT_LOOKUP !== "0";

/**
 * 景点选取的噪声强度 (0~1, 默认 0.3): 打乱检索类别/候选顺序、偶尔加一个探索类别、排程打分加抖动,
 * 让同一目的地多次规划结果不完全相同。0 = 完全确定。TRAVEL_PLAN_SEED 可固定种子复现。
 */
const noiseEnv = Number(process.env.TRAVEL_PLAN_NOISE);
export const planNoise = Number.isFinite(noiseEnv) && process.env.TRAVEL_PLAN_NOISE ? Math.min(1, Math.max(0, noiseEnv)) : 0.3;

/** 自定义 provider 的 key 走 LLM_API_KEY；内置 provider 返回 undefined 让 pi-ai 读取对应环境变量 */
export async function getApiKey(provider: string): Promise<string | undefined> {
	if (provider === "custom") {
		if (!process.env.LLM_API_KEY) throw new Error("已设置 LLM_BASE_URL, 请在 .env 中配置 LLM_API_KEY");
		return process.env.LLM_API_KEY;
	}
	return undefined;
}
