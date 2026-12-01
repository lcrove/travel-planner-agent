import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { SharedToolCache, toolCacheKey } from "./cache.js";
import { CircuitBreaker, countCircuitFailure, type CircuitOptions } from "./circuit.js";
import { FlyaiCliProvider } from "./flyai-provider.js";
import { createLimiter, RATE_LIMIT_ERROR, ToolTimeoutError, withRetry, withTimeout as withToolTimeout, type Limiter } from "./guard.js";
import { McpProvider } from "./mcp-provider.js";
import type {
	CircuitBreakerLike,
	IntegrationsConfig,
	ProviderConfig,
	ProviderConfigBase,
	ToolGuardBackends,
	ToolProvider,
	ToolResultCacheLike,
} from "./types.js";

export const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

/** 单个工具的运行统计, 供测试报告使用 */
export interface ToolStats {
	calls: number;
	ok: number;
	errors: number;
	timeouts: number;
	retries: number;
	cacheHits: number;
	totalMs: number;
	maxMs: number;
	lastError?: string;
}

interface GuardOptions {
	timeoutMs: number;
	limiter?: Limiter;
	maxRetries?: number;
	providerId?: string;
	/** >0 时启用共享缓存 */
	cacheTtlMs?: number;
	breaker?: CircuitBreakerLike;
}

export interface ProviderStatus {
	id: string;
	description: string;
	/** degraded = 运行时熔断 (启动时已连接, 当前暂不可用) */
	status: "connected" | "skipped" | "failed" | "degraded";
	tools: string[];
	reason?: string;
}

/**
 * 工具注册中心: 加载 mcp.config.json, 并发连接所有 provider, 汇总工具,
 * 按 glob 模式 (如 "amap__maps_direction_*") 给各 agent 分配工具。
 * 任一 provider 失败只会告警, 不影响其他能力。
 */
export class ToolRegistry {
	private tools = new Map<string, AgentTool<any>>();
	private providers: ToolProvider[] = [];
	/** 所有 provider 共享; key 含工具名, 不会串数据 */
	private readonly cache: ToolResultCacheLike;
	readonly status: ProviderStatus[] = [];
	readonly stats = new Map<string, ToolStats>();
	defaultTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS;

	constructor(private readonly backends: ToolGuardBackends = {}) {
		this.cache = backends.cache ?? new SharedToolCache();
	}

	/** 直接注册本地工具 (日期、预算计算等), 统一施加默认超时 */
	add(...tools: AgentTool<any>[]) {
		for (const t of tools) this.tools.set(t.name, this.guard(t, { timeoutMs: this.defaultTimeoutMs }));
		return this;
	}

	/**
	 * 给工具套上保护层: 频率限制 → 限流错误重试 → 总超时 (含排队与重试)。
	 * 超时会中止底层 signal 并抛出 ToolTimeoutError, LLM 会收到错误并可换条件或继续。
	 */
	private guard(tool: AgentTool<any>, opts: GuardOptions): AgentTool<any> {
		const stats: ToolStats = { calls: 0, ok: 0, errors: 0, timeouts: 0, retries: 0, cacheHits: 0, totalMs: 0, maxMs: 0 };
		this.stats.set(tool.name, stats);
		return {
			...tool,
			execute: async (id, params, signal, onUpdate) => {
				stats.calls++;
				const t0 = Date.now();

				// 真正访问上游; 缓存在外层, 命中时不会走到这里
				const runUpstream = async () => {
					if (opts.breaker) {
						let allowed = true;
						try {
							allowed = await opts.breaker.canRequest();
						} catch {
							allowed = true; // 熔断后端故障时不要阻塞业务
						}
						if (!allowed) {
							throw new Error(`数据源 ${opts.providerId ?? tool.name} 暂不可用 (连续失败熔断中), 请稍后重试或基于已有信息继续`);
						}
					}
					try {
						const result = await withToolTimeout(
							tool.name,
							opts.timeoutMs,
							(s) => {
								let attempt = 0;
								const once = () => {
									if (attempt++ > 0) stats.retries++;
									const call = () => tool.execute(id, params, s, onUpdate);
									return opts.limiter ? opts.limiter(call) : call();
								};
								return opts.maxRetries ? withRetry(once, { maxRetries: opts.maxRetries, retryOn: RATE_LIMIT_ERROR }, s) : once();
							},
							signal,
						);
						await opts.breaker?.recordSuccess();
						return result;
					} catch (err) {
						if (opts.breaker && countCircuitFailure(err)) {
							try {
								await opts.breaker.recordFailure();
							} catch {
								/* 熔断后端故障不覆盖原始错误 */
							}
						}
						throw err;
					}
				};

				try {
					let result;
					if (opts.cacheTtlMs && opts.cacheTtlMs > 0) {
						const outcome = await this.cache.remember(toolCacheKey(tool.name, params), opts.cacheTtlMs, runUpstream);
						if (outcome.hit) stats.cacheHits++;
						result = outcome.value;
					} else {
						result = await runUpstream();
					}
					stats.ok++;
					return result;
				} catch (err) {
					if (err instanceof ToolTimeoutError) stats.timeouts++;
					else stats.errors++;
					stats.lastError = (err as Error).message.slice(0, 200);
					throw err;
				} finally {
					const ms = Date.now() - t0;
					stats.totalMs += ms;
					stats.maxMs = Math.max(stats.maxMs, ms);
				}
			},
		};
	}

	async addProvider(
		provider: ToolProvider,
		timeoutMs = 20_000,
		cfg: ProviderConfigBase = {},
		defaults: { cacheTtlMs?: number; circuitBreaker?: { failureThreshold?: number; cooldownMs?: number } } = {},
	) {
		try {
			const tools = await withTimeout(provider.connect(), timeoutMs, `连接超时 (${timeoutMs}ms)`);
			this.providers.push(provider);
			const status: ProviderStatus = { id: provider.id, description: provider.description, status: "connected", tools: tools.map((t) => t.name) };
			this.status.push(status);

			const rl = cfg.rateLimit;
			const breakerCfg =
				cfg.circuitBreaker === false
					? undefined
					: {
							failureThreshold:
								(typeof cfg.circuitBreaker === "object" ? cfg.circuitBreaker.failureThreshold : undefined) ??
								defaults.circuitBreaker?.failureThreshold ??
								5,
							cooldownMs:
								(typeof cfg.circuitBreaker === "object" ? cfg.circuitBreaker.cooldownMs : undefined) ??
								defaults.circuitBreaker?.cooldownMs ??
								60_000,
						};
			let breaker: CircuitBreakerLike | undefined;
			if (breakerCfg) {
				const onStateChange = (state: "closed" | "open" | "half-open", info: { failures: number; openedUntil: number }) => {
					if (state === "closed") {
						status.status = "connected";
						status.reason = undefined;
					} else if (state === "open") {
						status.status = "degraded";
						status.reason = `连续失败 ${info.failures} 次, 熔断 ${Math.round(breakerCfg.cooldownMs / 1000)}s`;
					} else {
						status.status = "degraded";
						status.reason = "熔断恢复探测中";
					}
				};
				breaker = this.backends.createBreaker
					? this.backends.createBreaker(provider.id, breakerCfg, onStateChange)
					: new CircuitBreaker({ ...breakerCfg, onStateChange } satisfies CircuitOptions);
			}

			const limiterOptions = { maxConcurrency: rl?.maxConcurrency ?? 2, minIntervalMs: rl?.minIntervalMs };
			const guardOpts: GuardOptions = {
				timeoutMs: cfg.toolTimeoutMs ?? this.defaultTimeoutMs,
				limiter: rl ? (this.backends.createLimiter?.(provider.id, limiterOptions) ?? createLimiter(limiterOptions)) : undefined,
				maxRetries: rl?.maxRetries ?? 0,
				providerId: provider.id,
				cacheTtlMs: cfg.cacheTtlMs ?? defaults.cacheTtlMs ?? 0,
				breaker,
			};
			for (const t of tools) this.tools.set(t.name, this.guard(t, guardOpts));
		} catch (err) {
			await provider.close().catch(() => {});
			const reason = (err as Error).message.replace(/\s+/g, " ").slice(0, 160);
			this.status.push({ id: provider.id, description: provider.description, status: "failed", tools: [], reason });
		}
	}

	async loadConfig(path = resolve(process.cwd(), "mcp.config.json")) {
		const config = JSON.parse(readFileSync(path, "utf-8")) as IntegrationsConfig;
		const maxChars = config.maxResultChars ?? 8000;
		if (config.toolTimeoutMs) this.defaultTimeoutMs = config.toolTimeoutMs;
		const jobs: Promise<void>[] = [];

		for (const [id, raw] of Object.entries(config.providers)) {
			if (raw.enabled === false) continue;
			const missing = (raw.requiredEnv ?? []).filter((k) => !process.env[k]);
			if (missing.length) {
				this.status.push({ id, description: raw.description ?? id, status: "skipped", tools: [], reason: `缺少环境变量 ${missing.join(", ")}` });
				continue;
			}
			const cfg = expandEnv(raw);
			const limit = cfg.maxResultChars ?? maxChars;
			const provider = cfg.type === "flyai-cli" ? new FlyaiCliProvider(id, cfg, limit) : new McpProvider(id, cfg, limit);
			jobs.push(this.addProvider(provider, config.connectTimeoutMs, cfg, { cacheTtlMs: config.cacheTtlMs, circuitBreaker: config.circuitBreaker }));
		}
		await Promise.all(jobs);
		return this;
	}

	get(name: string) {
		return this.tools.get(name);
	}

	all() {
		return [...this.tools.values()];
	}

	/** 按名称或 glob 模式选择工具; 未连上的 provider 的工具会被静默忽略 */
	select(patterns: string[]): AgentTool<any>[] {
		const picked = new Map<string, AgentTool<any>>();
		for (const p of patterns) {
			const re = new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
			for (const [name, tool] of this.tools) if (re.test(name)) picked.set(name, tool);
		}
		return [...picked.values()];
	}

	async close() {
		await Promise.all(this.providers.map((p) => p.close()));
	}
}

function expandEnv<T extends ProviderConfig>(cfg: T): T {
	return JSON.parse(JSON.stringify(cfg), (k, v) =>
		typeof v === "string"
			? v.replace(/\$\{(\w+)\}/g, (_, name: string) => {
					const val = process.env[name] ?? "";
					return k === "url" ? encodeURIComponent(val) : val;
				})
			: v,
	) as T;
}

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
	let timer: NodeJS.Timeout;
	return Promise.race([p, new Promise<T>((_, rej) => (timer = setTimeout(() => rej(new Error(msg)), ms)))]).finally(() =>
		clearTimeout(timer),
	);
}
