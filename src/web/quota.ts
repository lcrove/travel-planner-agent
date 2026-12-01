/**
 * 每日配额与预算熔断。
 *
 * - 每访客 / 每 IP 每日规划次数上限 (0 = 不限制)
 * - 全局每日 token / 费用预算 (0 = 不限制); 用完后停止接单并打告警日志
 * - 每次规划记录 provider/model/tokens/估算费用到 output/usage/usage-<day>.jsonl
 *
 * 计数在规划被接受时 +1 (排队中也占名额), 用量在规划结束后累加。
 */
import { appendFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { estimateCostUsd, type UsageTotals } from "../core/usage.js";
import { logger } from "./logger.js";

export type QuotaReason = "visitor_limit" | "ip_limit" | "token_budget" | "cost_budget";

export interface QuotaCheck {
	ok: boolean;
	reason?: QuotaReason;
	message?: string;
}

export interface QuotaConfig {
	plansPerVisitorPerDay: number;
	plansPerIpPerDay: number;
	/** 全局每日 token 预算; 0 = 不限制 */
	dailyTokenBudget: number;
	/** 全局每日费用预算 (美元); 0 = 不限制 */
	dailyCostBudget: number;
	/** 测试注入 */
	now?: () => Date;
	ledgerDir?: string;
}

interface DayCounters {
	day: string;
	plans: number;
	tokens: number;
	costUsd: number;
	visitorPlans: Map<string, number>;
	ipPlans: Map<string, number>;
	visitorTokens: Map<string, number>;
	visitorCost: Map<string, number>;
}

function localDay(d: Date): string {
	const mm = String(d.getMonth() + 1).padStart(2, "0");
	const dd = String(d.getDate()).padStart(2, "0");
	return `${d.getFullYear()}-${mm}-${dd}`;
}

function freshCounters(day: string): DayCounters {
	return {
		day,
		plans: 0,
		tokens: 0,
		costUsd: 0,
		visitorPlans: new Map(),
		ipPlans: new Map(),
		visitorTokens: new Map(),
		visitorCost: new Map(),
	};
}

export interface PlanUsageRecord {
	sessionId: string;
	visitorId: string;
	ip: string;
	provider: string;
	model: string;
	durationMs: number;
	usage: UsageTotals;
}

export class QuotaManager {
	private state: DayCounters;
	private readonly now: () => Date;
	private readonly ledgerDir: string;

	constructor(private readonly config: QuotaConfig) {
		this.now = config.now ?? (() => new Date());
		this.ledgerDir = config.ledgerDir ?? resolve(process.cwd(), "output", "usage");
		this.state = freshCounters(localDay(this.now()));
	}

	/** 接纳新规划前调用; 只做检查, 不改计数 (通过后调用 recordStart) */
	check(visitorId: string, ip: string): QuotaCheck {
		this.rollover();
		const visitorLimit = this.config.plansPerVisitorPerDay;
		if (visitorLimit > 0 && (this.state.visitorPlans.get(visitorId) ?? 0) >= visitorLimit) {
			return {
				ok: false,
				reason: "visitor_limit",
				message: `今日规划次数已用完（每访客 ${visitorLimit} 次），请明天再试。`,
			};
		}
		const ipLimit = this.config.plansPerIpPerDay;
		if (ipLimit > 0 && (this.state.ipPlans.get(ip) ?? 0) >= ipLimit) {
			return {
				ok: false,
				reason: "ip_limit",
				message: `今日该网络的规划次数已用完（每 IP ${ipLimit} 次），请明天再试。`,
			};
		}
		if (this.config.dailyTokenBudget > 0 && this.state.tokens >= this.config.dailyTokenBudget) {
			return { ok: false, reason: "token_budget", message: "今日服务额度已用完，暂停接单，请明天再试。" };
		}
		if (this.config.dailyCostBudget > 0 && this.state.costUsd >= this.config.dailyCostBudget) {
			return { ok: false, reason: "cost_budget", message: "今日服务额度已用完，暂停接单，请明天再试。" };
		}
		return { ok: true };
	}

	/** 规划被接受 (开始或排队) 时计数 */
	recordStart(visitorId: string, ip: string): void {
		this.rollover();
		this.state.plans++;
		this.state.visitorPlans.set(visitorId, (this.state.visitorPlans.get(visitorId) ?? 0) + 1);
		this.state.ipPlans.set(ip, (this.state.ipPlans.get(ip) ?? 0) + 1);
	}

	/** 规划结束后记录 token / 费用, 并追加 JSONL 台账 */
	async recordUsage(record: PlanUsageRecord): Promise<void> {
		this.rollover();
		const costUsd = estimateCostUsd(record.usage);
		const beforeTokens = this.state.tokens;
		const beforeCost = this.state.costUsd;
		this.state.tokens += record.usage.totalTokens;
		this.state.costUsd += costUsd;
		this.state.visitorTokens.set(record.visitorId, (this.state.visitorTokens.get(record.visitorId) ?? 0) + record.usage.totalTokens);
		this.state.visitorCost.set(record.visitorId, (this.state.visitorCost.get(record.visitorId) ?? 0) + costUsd);

		const tokenBudget = this.config.dailyTokenBudget;
		if (tokenBudget > 0 && beforeTokens < tokenBudget && this.state.tokens >= tokenBudget) {
			logger.warn("budget_exhausted", { kind: "token", used: this.state.tokens, budget: tokenBudget });
		}
		const costBudget = this.config.dailyCostBudget;
		if (costBudget > 0 && beforeCost < costBudget && this.state.costUsd >= costBudget) {
			logger.warn("budget_exhausted", { kind: "cost", usedUsd: Number(this.state.costUsd.toFixed(4)), budgetUsd: costBudget });
		}

		const entry = {
			day: this.state.day,
			at: new Date().toISOString(),
			sessionId: record.sessionId,
			visitorId: record.visitorId,
			ip: record.ip,
			provider: record.provider,
			model: record.model,
			durationMs: record.durationMs,
			...record.usage,
			costUsd,
		};
		try {
			await mkdir(this.ledgerDir, { recursive: true });
			await appendFile(resolve(this.ledgerDir, `usage-${this.state.day}.jsonl`), `${JSON.stringify(entry)}\n`, "utf-8");
		} catch (err) {
			logger.error("usage_ledger_write_failed", { error: err });
		}
	}

	/** 当前访客 / IP 的今日用量与限额 */
	usageFor(visitorId: string, ip: string) {
		this.rollover();
		return {
			day: this.state.day,
			plans: {
				visitor: this.state.visitorPlans.get(visitorId) ?? 0,
				ip: this.state.ipPlans.get(ip) ?? 0,
			},
			limits: {
				plansPerVisitorPerDay: this.config.plansPerVisitorPerDay,
				plansPerIpPerDay: this.config.plansPerIpPerDay,
			},
			tokens: this.state.visitorTokens.get(visitorId) ?? 0,
			costUsd: this.state.visitorCost.get(visitorId) ?? 0,
			budget: {
				tokensUsed: this.state.tokens,
				tokenBudget: this.config.dailyTokenBudget,
				costUsedUsd: this.state.costUsd,
				costBudgetUsd: this.config.dailyCostBudget,
			},
		};
	}

	/** 全局汇总 (健康检查 / 管理用) */
	global() {
		this.rollover();
		return {
			day: this.state.day,
			plans: this.state.plans,
			tokens: this.state.tokens,
			costUsd: this.state.costUsd,
			tokenBudget: this.config.dailyTokenBudget,
			costBudgetUsd: this.config.dailyCostBudget,
			visitors: this.state.visitorPlans.size,
		};
	}

	/** 跨天重置计数 (台账文件按天分开, 不删除) */
	private rollover(): void {
		const day = localDay(this.now());
		if (day === this.state.day) return;
		this.state = freshCounters(day);
	}
}
