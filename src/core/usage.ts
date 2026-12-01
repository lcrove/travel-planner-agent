/**
 * LLM token / 费用汇总。pi-ai 的每条 assistant 消息带有 usage (含 cost, 单位美元),
 * 编排者消息与子 agent 转录都由这里统一汇总, 供配额与预算熔断使用。
 */
import type { Usage } from "@mariozechner/pi-ai";

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	costUsd: number;
}

export function emptyUsage(): UsageTotals {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costUsd: 0 };
}

export function usageFromRaw(usage: Usage): UsageTotals {
	return {
		input: usage.input ?? 0,
		output: usage.output ?? 0,
		cacheRead: usage.cacheRead ?? 0,
		cacheWrite: usage.cacheWrite ?? 0,
		totalTokens: usage.totalTokens ?? (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0),
		costUsd: usage.cost?.total ?? 0,
	};
}

export function addUsage(a: UsageTotals, b: UsageTotals): UsageTotals {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		totalTokens: a.totalTokens + b.totalTokens,
		costUsd: a.costUsd + b.costUsd,
	};
}

/** 汇总消息列表里 assistant 消息的 usage; 其他角色自动忽略 */
export function sumMessageUsage(messages: readonly { role?: string; usage?: Usage }[]): UsageTotals {
	let total = emptyUsage();
	for (const m of messages) {
		if (m.role === "assistant" && m.usage) total = addUsage(total, usageFromRaw(m.usage));
	}
	return total;
}

/** after - before, 负数按 0 处理 (会话恢复等场景防止出现负值) */
export function usageDelta(after: UsageTotals, before: UsageTotals): UsageTotals {
	return {
		input: Math.max(0, after.input - before.input),
		output: Math.max(0, after.output - before.output),
		cacheRead: Math.max(0, after.cacheRead - before.cacheRead),
		cacheWrite: Math.max(0, after.cacheWrite - before.cacheWrite),
		totalTokens: Math.max(0, after.totalTokens - before.totalTokens),
		costUsd: Math.max(0, after.costUsd - before.costUsd),
	};
}

/**
 * 自定义 OpenAI 兼容模型 (LLM_BASE_URL) 的 pi-ai cost 为 0;
 * 可用 LLM_PRICE_INPUT_PER_MTOK / LLM_PRICE_OUTPUT_PER_MTOK (美元/百万 token) 估算费用。
 */
export function estimateCostUsd(usage: UsageTotals): number {
	if (usage.costUsd > 0) return usage.costUsd;
	const inputPrice = Number(process.env.LLM_PRICE_INPUT_PER_MTOK) || 0;
	const outputPrice = Number(process.env.LLM_PRICE_OUTPUT_PER_MTOK) || 0;
	if (inputPrice <= 0 && outputPrice <= 0) return 0;
	return (usage.input / 1_000_000) * inputPrice + (usage.output / 1_000_000) * outputPrice;
}
