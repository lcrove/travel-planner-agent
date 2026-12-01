/**
 * Provider 级熔断器。
 *
 * closed: 正常放行
 * open: 连续失败达到阈值, 冷却期内直接拒绝 (缓存命中仍可返回)
 * half-open: 冷却结束, 放行一个探测请求; 成功恢复, 失败重新进入 open
 */

import type { CircuitBreakerLike } from "./types.js";

export type CircuitState = "closed" | "open" | "half-open";

export interface CircuitOptions {
	failureThreshold?: number;
	cooldownMs?: number;
	now?: () => number;
	onStateChange?: (state: CircuitState, info: { failures: number; openedUntil: number }) => void;
}

export class CircuitBreaker implements CircuitBreakerLike {
	private state: CircuitState = "closed";
	private failures = 0;
	private openedUntil = 0;
	private probing = false;
	private readonly threshold: number;
	private readonly cooldownMs: number;
	private readonly now: () => number;

	constructor(private readonly options: CircuitOptions = {}) {
		this.threshold = Math.max(1, options.failureThreshold ?? 5);
		this.cooldownMs = Math.max(100, options.cooldownMs ?? 60_000);
		this.now = options.now ?? Date.now;
	}

	/** 是否允许发起一次上游请求 (open 冷却结束后自动进入 half-open) */
	canRequest(): boolean {
		const now = this.now();
		if (this.state === "closed") return true;
		if (this.state === "open") {
			if (now < this.openedUntil) return false;
			this.transition("half-open");
			this.probing = true;
			return true;
		}
		// half-open: 只允许一个探测请求
		if (this.probing) return false;
		this.probing = true;
		return true;
	}

	recordSuccess(): void {
		this.failures = 0;
		this.probing = false;
		if (this.state !== "closed") this.transition("closed");
	}

	recordFailure(): void {
		this.failures++;
		this.probing = false;
		const now = this.now();
		if (this.state === "half-open" || this.failures >= this.threshold) {
			this.openedUntil = now + this.cooldownMs;
			this.transition("open");
		}
	}

	get current(): CircuitState {
		return this.state;
	}

	info() {
		return { state: this.state, failures: this.failures, openedUntil: this.openedUntil, remainingMs: Math.max(0, this.openedUntil - this.now()) };
	}

	private transition(state: CircuitState): void {
		if (this.state === state) return;
		this.state = state;
		this.options.onStateChange?.(state, { failures: this.failures, openedUntil: this.openedUntil });
	}
}

/** 哪些错误应计入熔断 (参数错误等业务失败不算) */
export function countCircuitFailure(err: unknown): boolean {
	if (err instanceof Error && err.name === "ToolTimeoutError") return true;
	const msg = err instanceof Error ? err.message : String(err);
	if (/abort|cancel/i.test(msg)) return false;
	return /\b429\b|\b5\d\d\b|QPS|EXCEEDED_THE_LIMIT|rate.?limit|too many requests|timeout|超时|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket|unavailable|服务不可用/i.test(
		msg,
	);
}
