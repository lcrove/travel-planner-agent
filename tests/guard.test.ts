import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "@mariozechner/pi-ai";
import { countCircuitFailure } from "../src/integrations/circuit.js";
import { createLimiter, sleep, ToolTimeoutError } from "../src/integrations/guard.js";
import { ToolRegistry } from "../src/integrations/registry.js";
import type { ToolProvider } from "../src/integrations/types.js";

const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("");

function fakeProvider(id: string, tools: AgentTool<any>[]): ToolProvider {
	return { id, description: id, connect: async () => tools, close: async () => {} };
}

function fakeTool(name: string, impl: (signal?: AbortSignal) => Promise<string>): AgentTool<any> {
	return {
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		execute: async (_id, _p, signal) => ({ content: [{ type: "text", text: await impl(signal) }], details: {} }),
	};
}

test("limiter: 并发不超过上限, 且满足最小启动间隔", async () => {
	const limit = createLimiter({ maxConcurrency: 2, minIntervalMs: 50 });
	let active = 0;
	let peak = 0;
	const starts: number[] = [];
	await Promise.all(
		Array.from({ length: 6 }, () =>
			limit(async () => {
				starts.push(Date.now());
				peak = Math.max(peak, ++active);
				await new Promise((r) => setTimeout(r, 120));
				active--;
			}),
		),
	);
	assert.equal(peak, 2);
	starts.sort((a, b) => a - b);
	for (let i = 1; i < starts.length; i++) assert.ok(starts[i]! - starts[i - 1]! >= 45, `间隔过短: ${starts[i]! - starts[i - 1]!}ms`);
});

test("重试: 高德 QPS 超限错误会退避重试直到成功", async () => {
	let n = 0;
	const reg = new ToolRegistry();
	await reg.addProvider(
		fakeProvider("amap", [
			fakeTool("amap__maps_geo", async () => {
				if (++n < 3) throw new Error("API 调用失败：CUQPS_HAS_EXCEEDED_THE_LIMIT");
				return "ok";
			}),
		]),
		1000,
		{ rateLimit: { maxConcurrency: 1, maxRetries: 3 }, toolTimeoutMs: 20_000 },
	);
	const r = await reg.get("amap__maps_geo")!.execute("1", {});
	assert.equal(text(r), "ok");
	assert.equal(n, 3);
	const s = reg.stats.get("amap__maps_geo")!;
	assert.equal(s.retries, 2);
	assert.equal(s.ok, 1);
});

test("重试: 非限流错误不重试", async () => {
	let n = 0;
	const reg = new ToolRegistry();
	await reg.addProvider(
		fakeProvider("p", [
			fakeTool("p__x", async () => {
				n++;
				throw new Error("参数错误");
			}),
		]),
		1000,
		{ rateLimit: { maxRetries: 3 } },
	);
	await assert.rejects(reg.get("p__x")!.execute("1", {}), /参数错误/);
	assert.equal(n, 1);
	assert.equal(reg.stats.get("p__x")!.errors, 1);
});

test("超时: 超过 toolTimeoutMs 抛出 ToolTimeoutError 并中止底层 signal", async () => {
	let innerAborted = false;
	const reg = new ToolRegistry();
	await reg.addProvider(
		fakeProvider("slow", [
			fakeTool("slow__hang", (signal) => {
				signal?.addEventListener("abort", () => (innerAborted = true));
				return new Promise(() => {}); // 永不返回
			}),
		]),
		1000,
		{ toolTimeoutMs: 200 },
	);
	const t0 = Date.now();
	await assert.rejects(reg.get("slow__hang")!.execute("1", {}), (e: unknown) => e instanceof ToolTimeoutError);
	assert.ok(Date.now() - t0 < 1000);
	assert.ok(innerAborted, "底层 signal 应被中止");
	assert.equal(reg.stats.get("slow__hang")!.timeouts, 1);
});

test("超时: 限流重试的退避时间也计入总超时", async () => {
	const reg = new ToolRegistry();
	await reg.addProvider(
		fakeProvider("rl", [
			fakeTool("rl__x", async () => {
				throw new Error("HTTP 429 Too Many Requests");
			}),
		]),
		1000,
		{ rateLimit: { maxRetries: 10 }, toolTimeoutMs: 1500 },
	);
	const t0 = Date.now();
	await assert.rejects(reg.get("rl__x")!.execute("1", {}), (e: unknown) => e instanceof ToolTimeoutError);
	assert.ok(Date.now() - t0 < 2500);
});

test("本地工具 add() 也带默认超时", async () => {
	const reg = new ToolRegistry();
	reg.defaultTimeoutMs = 100;
	reg.add(fakeTool("local_hang", () => new Promise(() => {})));
	await assert.rejects(reg.get("local_hang")!.execute("1", {}), (e: unknown) => e instanceof ToolTimeoutError);
});

test("共享缓存: 相同参数 (键顺序无关) 命中, 不同参数与过期后重新请求", async () => {
	let n = 0;
	const reg = new ToolRegistry();
	await reg.addProvider(
		fakeProvider("cache", [fakeTool("cache__query", async () => `v${++n}`)]),
		1000,
		{ cacheTtlMs: 80 },
	);
	const tool = reg.get("cache__query")!;
	assert.equal(text(await tool.execute("1", { a: 1, b: 2 })), "v1");
	assert.equal(text(await tool.execute("2", { b: 2, a: 1 })), "v1", "参数键顺序不同应命中同一缓存");
	assert.equal(n, 1);
	assert.equal(reg.stats.get("cache__query")!.cacheHits, 1);

	assert.equal(text(await tool.execute("3", { a: 2 })), "v2", "不同参数不共享");
	await sleep(100);
	assert.equal(text(await tool.execute("4", { a: 1, b: 2 })), "v3", "TTL 过期后重新请求");
});

test("熔断: 连续失败后快速失败, 冷却后恢复", async () => {
	let fail = true;
	let n = 0;
	const reg = new ToolRegistry();
	await reg.addProvider(
		fakeProvider("cb", [
			fakeTool("cb__query", async () => {
				n++;
				if (fail) throw new Error("503 upstream unavailable");
				return "ok";
			}),
		]),
		1000,
		{ circuitBreaker: { failureThreshold: 2, cooldownMs: 60 } },
	);
	const tool = reg.get("cb__query")!;
	await assert.rejects(tool.execute("1", { q: 1 }), /503/);
	await assert.rejects(tool.execute("2", { q: 2 }), /503/);
	assert.equal(reg.status[0]!.status, "degraded", "连续失败后 provider 应标记降级");
	assert.match(reg.status[0]!.reason ?? "", /熔断/);

	const before = n;
	await assert.rejects(tool.execute("3", { q: 3 }), /暂不可用/);
	assert.equal(n, before, "熔断期间不应访问上游");

	await sleep(150); // CircuitBreaker 最小冷却 100ms
	fail = false;
	assert.equal(text(await tool.execute("4", { q: 4 })), "ok");
	assert.equal(reg.status[0]!.status, "connected", "探测成功后恢复");
});

test("熔断期间仍可使用未过期的缓存结果", async () => {
	let fail = false;
	let n = 0;
	const reg = new ToolRegistry();
	await reg.addProvider(
		fakeProvider("cb2", [
			fakeTool("cb2__query", async () => {
				n++;
				if (fail) throw new Error("503");
				return `v${n}`;
			}),
		]),
		1000,
		{ cacheTtlMs: 5000, circuitBreaker: { failureThreshold: 1, cooldownMs: 1000 } },
	);
	const tool = reg.get("cb2__query")!;
	assert.equal(text(await tool.execute("1", { city: "杭州" })), "v1");

	fail = true;
	await assert.rejects(tool.execute("2", { city: "苏州" }), /503/);
	assert.equal(reg.status[0]!.status, "degraded");
	const before = n;
	assert.equal(text(await tool.execute("3", { city: "杭州" })), "v1", "缓存命中不访问上游");
	assert.equal(n, before);
});

test("熔断失败判定: 业务错误与主动中止不计入", () => {
	assert.equal(countCircuitFailure(new Error("参数错误")), false);
	assert.equal(countCircuitFailure(new Error("aborted")), false);
	assert.equal(countCircuitFailure(new Error("HTTP 503 Service Unavailable")), true);
	assert.equal(countCircuitFailure(new Error("请求超时")), true);
	assert.equal(countCircuitFailure(new ToolTimeoutError("x", 10)), true);
});

test("可注入 guard 后端: 自定义限流/缓存/熔断被使用", async () => {
	let limiterCalls = 0;
	let cacheLoads = 0;
	let breakerChecks = 0;
	const reg = new ToolRegistry({
		cache: {
			async remember(_key, _ttl, load) {
				cacheLoads++;
				return { value: await load(), hit: false };
			},
		},
		createLimiter: () => async (fn) => {
			limiterCalls++;
			return fn();
		},
		createBreaker: () => ({
			async canRequest() {
				breakerChecks++;
				return true;
			},
			async recordSuccess() {},
			async recordFailure() {},
		}),
	});
	await reg.addProvider(fakeProvider("inject", [fakeTool("inject__x", async () => "ok")]), 1000, {
		rateLimit: { maxConcurrency: 1 },
		cacheTtlMs: 1000,
		circuitBreaker: { failureThreshold: 2 },
	});
	const r = await reg.get("inject__x")!.execute("1", { a: 1 });
	assert.equal(text(r), "ok");
	assert.equal(limiterCalls, 1);
	assert.equal(cacheLoads, 1);
	assert.equal(breakerChecks, 1);
});
