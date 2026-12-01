import type { AgentTool } from "@mariozechner/pi-agent-core";

/** 工具结果缓存 (开源版进程内实现; 落地项目可换成 Redis) */
export interface ToolResultCacheLike {
	remember<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<{ value: T; hit: boolean }>;
}

export type CircuitStateLike = "closed" | "open" | "half-open";

/** 熔断器 (开源版本地; 落地项目可换成 Redis 共享状态) */
export interface CircuitBreakerLike {
	canRequest(): boolean | Promise<boolean>;
	recordSuccess(): void | Promise<void>;
	recordFailure(): void | Promise<void>;
}

export type LimiterLike = <T>(fn: () => Promise<T>) => Promise<T>;

export interface LimiterOptionsLike {
	maxConcurrency: number;
	minIntervalMs?: number;
}

/** 允许落地项目替换限流、缓存、熔断的后端 */
export interface ToolGuardBackends {
	cache?: ToolResultCacheLike;
	createLimiter?: (providerId: string, options: LimiterOptionsLike) => LimiterLike;
	createBreaker?: (
		providerId: string,
		options: { failureThreshold: number; cooldownMs: number },
		onStateChange: (state: CircuitStateLike, info: { failures: number; openedUntil: number }) => void,
	) => CircuitBreakerLike;
}

/** 一个外部能力提供方 (MCP server / CLI 适配器 / 本地工具集) */
export interface ToolProvider {
	readonly id: string;
	readonly description: string;
	/** 建立连接并发现工具 */
	connect(signal?: AbortSignal): Promise<AgentTool<any>[]>;
	close(): Promise<void>;
}

export interface ProviderConfigBase {
	description?: string;
	enabled?: boolean;
	/** 缺失任一环境变量时跳过该 provider */
	requiredEnv?: string[];
	/** 工具名前缀, 默认等于 provider id。最终工具名为 <prefix>__<tool> */
	toolPrefix?: string;
	/** 单条工具结果的最大字符数, 默认取全局 maxResultChars (路线类结果很长, 可调小以节省上下文) */
	maxResultChars?: number;
	/** 单次工具调用超时 (含排队与重试), 默认取全局 toolTimeoutMs */
	toolTimeoutMs?: number;
	/** 频率限制: 该 provider 所有工具共享 (进程内跨会话生效) */
	rateLimit?: {
		maxConcurrency?: number;
		/** 相邻调用最小间隔 ms (QPS 限制, 如 3 QPS ≈ 350) */
		minIntervalMs?: number;
		/** 限流类错误 (429 / QPS 超限) 的最大重试次数 */
		maxRetries?: number;
	};
	/** 工具结果共享缓存 TTL (ms); 0 / 未设置表示不缓存。设置后按 工具名+参数 去重 */
	cacheTtlMs?: number;
	/** 连续失败熔断; 设为 false 可禁用 */
	circuitBreaker?: false | { failureThreshold?: number; cooldownMs?: number };
}

export interface StdioProviderConfig extends ProviderConfigBase {
	type: "stdio";
	/** 本地 npm 包名, 用当前 node 运行其 bin (Windows 下比 npx 可靠) */
	package?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
}

export interface HttpProviderConfig extends ProviderConfigBase {
	type: "http";
	url: string;
	headers?: Record<string, string>;
}

export interface FlyaiCliProviderConfig extends ProviderConfigBase {
	type: "flyai-cli";
}

export type ProviderConfig = StdioProviderConfig | HttpProviderConfig | FlyaiCliProviderConfig;

export interface IntegrationsConfig {
	providers: Record<string, ProviderConfig>;
	maxResultChars?: number;
	connectTimeoutMs?: number;
	/** 全局默认单次工具调用超时 ms */
	toolTimeoutMs?: number;
	/** 全局默认缓存 TTL (ms), 可被 provider 覆盖 */
	cacheTtlMs?: number;
	/** 全局熔断默认值, 可被 provider 覆盖 */
	circuitBreaker?: { failureThreshold?: number; cooldownMs?: number };
}

export const toolName = (prefix: string, name: string) => `${prefix}__${name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
