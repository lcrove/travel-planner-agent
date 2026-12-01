import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { UsageTotals } from "../src/core/usage.js";
import { QuotaManager } from "../src/web/quota.js";

function usage(totalTokens: number, costUsd = 0): UsageTotals {
	return { input: totalTokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens, costUsd };
}

async function withLedger(fn: (dir: string) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), "tp-usage-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("配额: 每访客每日次数上限", async () => {
	await withLedger(async (ledgerDir) => {
		const quota = new QuotaManager({ plansPerVisitorPerDay: 2, plansPerIpPerDay: 100, dailyTokenBudget: 0, dailyCostBudget: 0, ledgerDir });
		assert.equal(quota.check("v1", "1.1.1.1").ok, true);
		quota.recordStart("v1", "1.1.1.1");
		quota.recordStart("v1", "1.1.1.1");
		const blocked = quota.check("v1", "1.1.1.1");
		assert.equal(blocked.ok, false);
		assert.equal(blocked.reason, "visitor_limit");
		assert.match(blocked.message ?? "", /每访客 2 次/);
		assert.equal(quota.check("v2", "2.2.2.2").ok, true, "其他访客不受影响");
	});
});

test("配额: 每 IP 每日次数上限 (多访客共享)", async () => {
	await withLedger(async (ledgerDir) => {
		const quota = new QuotaManager({ plansPerVisitorPerDay: 10, plansPerIpPerDay: 2, dailyTokenBudget: 0, dailyCostBudget: 0, ledgerDir });
		quota.recordStart("v1", "1.1.1.1");
		quota.recordStart("v2", "1.1.1.1");
		const blocked = quota.check("v3", "1.1.1.1");
		assert.equal(blocked.ok, false);
		assert.equal(blocked.reason, "ip_limit");
		assert.equal(quota.check("v3", "3.3.3.3").ok, true);
	});
});

test("预算熔断: 每日 token / 费用用完后停止接单", async () => {
	await withLedger(async (ledgerDir) => {
		const base = { plansPerVisitorPerDay: 0, plansPerIpPerDay: 0, ledgerDir };
		const tokenQuota = new QuotaManager({ ...base, dailyTokenBudget: 1000, dailyCostBudget: 0 });
		await tokenQuota.recordUsage({ sessionId: "s1", visitorId: "v", ip: "i", provider: "p", model: "m", durationMs: 1, usage: usage(600) });
		assert.equal(tokenQuota.check("v", "i").ok, true);
		await tokenQuota.recordUsage({ sessionId: "s2", visitorId: "v", ip: "i", provider: "p", model: "m", durationMs: 1, usage: usage(500) });
		const blocked = tokenQuota.check("v", "i");
		assert.equal(blocked.ok, false);
		assert.equal(blocked.reason, "token_budget");

		const costQuota = new QuotaManager({ ...base, dailyTokenBudget: 0, dailyCostBudget: 0.5 });
		await costQuota.recordUsage({ sessionId: "s1", visitorId: "v", ip: "i", provider: "p", model: "m", durationMs: 1, usage: usage(10, 0.6) });
		const costBlocked = costQuota.check("v", "i");
		assert.equal(costBlocked.ok, false);
		assert.equal(costBlocked.reason, "cost_budget");
	});
});

test("配额为 0 表示不限制", async () => {
	await withLedger(async (ledgerDir) => {
		const quota = new QuotaManager({ plansPerVisitorPerDay: 0, plansPerIpPerDay: 0, dailyTokenBudget: 0, dailyCostBudget: 0, ledgerDir });
		for (let i = 0; i < 20; i++) quota.recordStart("v", "i");
		await quota.recordUsage({ sessionId: "s", visitorId: "v", ip: "i", provider: "p", model: "m", durationMs: 1, usage: usage(10_000_000) });
		assert.equal(quota.check("v", "i").ok, true);
	});
});

test("用量台账: 每个规划一行 JSONL, 含 provider/model/tokens/费用", async () => {
	await withLedger(async (ledgerDir) => {
		let now = new Date("2026-12-02T10:00:00");
		const quota = new QuotaManager({
			plansPerVisitorPerDay: 3,
			plansPerIpPerDay: 5,
			dailyTokenBudget: 0,
			dailyCostBudget: 0,
			ledgerDir,
			now: () => now,
		});
		await quota.recordUsage({ sessionId: "s1", visitorId: "v1", ip: "1.1.1.1", provider: "mock", model: "mock-travel", durationMs: 1234, usage: usage(5000, 0.01) });
		const raw = await readFile(join(ledgerDir, "usage-2026-12-02.jsonl"), "utf-8");
		const entry = JSON.parse(raw.trim());
		assert.equal(entry.sessionId, "s1");
		assert.equal(entry.provider, "mock");
		assert.equal(entry.model, "mock-travel");
		assert.equal(entry.totalTokens, 5000);
		assert.equal(entry.costUsd, 0.01);
		assert.equal(entry.day, "2026-12-02");
	});
});

test("跨天重置: 次数与预算按本地日期清零", async () => {
	await withLedger(async (ledgerDir) => {
		let now = new Date("2026-12-02T23:00:00");
		const quota = new QuotaManager({ plansPerVisitorPerDay: 1, plansPerIpPerDay: 1, dailyTokenBudget: 1000, dailyCostBudget: 0, ledgerDir, now: () => now });
		quota.recordStart("v", "i");
		await quota.recordUsage({ sessionId: "s", visitorId: "v", ip: "i", provider: "p", model: "m", durationMs: 1, usage: usage(1200) });
		assert.equal(quota.check("v", "i").ok, false);
		assert.equal(quota.usageFor("v", "i").day, "2026-12-02");

		now = new Date("2026-12-03T00:10:00");
		assert.equal(quota.check("v", "i").ok, true, "跨天后恢复");
		const info = quota.usageFor("v", "i");
		assert.equal(info.day, "2026-12-03");
		assert.equal(info.plans.visitor, 0);
		assert.equal(info.budget.tokensUsed, 0);
	});
});
