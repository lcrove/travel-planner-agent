/**
 * 外部调用的通用保护: 并发/频率限制、可重试错误的指数退避、单次调用超时。
 */

export function sleep(ms: number, signal?: AbortSignal) {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("aborted"));
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => (clearTimeout(t), reject(new Error("aborted"))), { once: true });
	});
}

export interface LimiterOptions {
	/** 最大并发数 */
	maxConcurrency: number;
	/** 相邻两次调用的最小启动间隔 (ms), 用于按 QPS 限流 */
	minIntervalMs?: number;
}

export type Limiter = <T>(fn: () => Promise<T>) => Promise<T>;

/** 并发 + 启动间隔限制器 (FIFO) */
export function createLimiter({ maxConcurrency, minIntervalMs = 0 }: LimiterOptions): Limiter {
	let active = 0;
	let nextStartAt = 0;
	const queue: (() => void)[] = [];
	return async (fn) => {
		if (active >= maxConcurrency) await new Promise<void>((r) => queue.push(r));
		active++;
		try {
			const wait = nextStartAt - Date.now();
			nextStartAt = Math.max(Date.now(), nextStartAt) + minIntervalMs;
			if (wait > 0) await sleep(wait);
			return await fn();
		} finally {
			active--;
			queue.shift()?.();
		}
	};
}

export interface RetryOptions {
	maxRetries: number;
	/** 错误信息匹配该正则时才重试 (限流类错误) */
	retryOn: RegExp;
	baseDelayMs?: number;
}

/** 对可重试错误做指数退避 (base × 2^n + 抖动) */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions, signal?: AbortSignal): Promise<T> {
	const base = opts.baseDelayMs ?? 1000;
	for (let attempt = 0; ; attempt++) {
		try {
			return await fn();
		} catch (err) {
			const msg = (err as Error).message ?? "";
			if (!opts.retryOn.test(msg) || attempt >= opts.maxRetries || signal?.aborted) throw err;
			await sleep(base * 2 ** attempt + Math.random() * 300, signal);
		}
	}
}

/** 常见限流错误: HTTP 429、高德 CUQPS_HAS_EXCEEDED_THE_LIMIT / 各类 QPS 超限 */
export const RATE_LIMIT_ERROR = /\b429\b|QPS|EXCEEDED_THE_LIMIT|rate.?limit|too many requests/i;

export class ToolTimeoutError extends Error {
	constructor(
		readonly toolName: string,
		readonly timeoutMs: number,
	) {
		super(`工具 ${toolName} 超时 (>${Math.round(timeoutMs / 1000)}s), 已停止。请换个查询条件或基于已有信息继续`);
		this.name = "ToolTimeoutError";
	}
}

/**
 * 给一次调用加超时: 到时中止内部 signal (让底层 fetch/子进程/MCP 请求真正停止) 并抛出 ToolTimeoutError。
 */
export async function withTimeout<T>(
	toolName: string,
	timeoutMs: number,
	fn: (signal: AbortSignal) => Promise<T>,
	outer?: AbortSignal,
): Promise<T> {
	const ctrl = new AbortController();
	const onOuterAbort = () => ctrl.abort(outer?.reason);
	outer?.addEventListener("abort", onOuterAbort, { once: true });
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			ctrl.abort(new ToolTimeoutError(toolName, timeoutMs));
			reject(new ToolTimeoutError(toolName, timeoutMs));
		}, timeoutMs);
	});
	try {
		return await Promise.race([fn(ctrl.signal), timeout]);
	} finally {
		clearTimeout(timer);
		outer?.removeEventListener("abort", onOuterAbort);
	}
}
