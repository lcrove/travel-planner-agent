import assert from "node:assert/strict";
import { test } from "node:test";
import { TravelEventBus } from "../src/core/events.js";
import type { TravelOrchestrator } from "../src/core/orchestrator.js";
import { PlanScheduler } from "../src/web/plan-scheduler.js";
import type { VisitorSession } from "../src/web/session-manager.js";
import type { ItineraryTracker } from "../src/web/itinerary-tracker.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

interface Harness {
	scheduler: PlanScheduler;
	notices: { id: string; position: number; waiting: number }[];
	starts: string[];
	errors: unknown[];
	finished: { id: string; ip: string; durationMs: number }[];
	create(id: string): VisitorSession;
	finish(id: string): Promise<void>;
}

function harness(opts: { maxConcurrent?: number; maxQueued?: number; timeoutMs?: number; failStart?: boolean } = {}): Harness {
	const pending = new Map<string, () => void>();
	const sessions = new Map<string, VisitorSession>();
	const notices: { id: string; position: number; waiting: number }[] = [];
	const starts: string[] = [];
	const errors: unknown[] = [];
	const finished: { id: string; ip: string; durationMs: number }[] = [];

	const create = (id: string): VisitorSession => {
		const existing = sessions.get(id);
		if (existing) return existing;
		const orchestrator = {
			running: false,
			save: async () => {},
			abort() {
				(this as { running: boolean }).running = false;
				pending.get(id)?.();
			},
		};
		const session: VisitorSession = {
			visitorId: id,
			bus: new TravelEventBus(),
			orchestrator: orchestrator as unknown as TravelOrchestrator,
			tracker: { dispose: () => {} } as unknown as ItineraryTracker,
			clients: new Set(),
			lastActiveAt: Date.now(),
			dispose: () => {},
		};
		sessions.set(id, session);
		return session;
	};

	const scheduler = new PlanScheduler({
		maxConcurrent: opts.maxConcurrent ?? 1,
		maxQueued: opts.maxQueued ?? 10,
		timeoutMs: opts.timeoutMs ?? 60_000,
		start: (plan) => {
			const id = plan.session.visitorId;
			starts.push(id);
			(plan.session.orchestrator as unknown as { running: boolean }).running = true;
			if (opts.failStart) return Promise.reject(new Error("boom"));
			return new Promise<void>((resolve) => pending.set(id, resolve));
		},
		notify: (session, position, waiting) => notices.push({ id: session.visitorId, position, waiting }),
		onFinish: (plan, info) => finished.push({ id: plan.session.visitorId, ip: plan.ip, durationMs: info.durationMs }),
		onError: (err) => errors.push(err),
	});

	return {
		scheduler,
		notices,
		starts,
		errors,
		finished,
		create,
		finish: async (id: string) => {
			await tick(); // 等待 start 回调被调度
			pending.get(id)?.();
			pending.delete(id);
			await tick();
		},
	};
}

test("PlanScheduler: 全局并发上限 + FIFO 排队 + 位置前移", async () => {
	const h = harness({ maxConcurrent: 1 });
	const a = h.create("a");
	const b = h.create("b");
	const c = h.create("c");
	const d = h.create("d");
	assert.deepEqual(h.scheduler.enqueue(a, "a", "9.9.9.9"), { ok: true, position: 0, waiting: 0 });
	assert.deepEqual(h.scheduler.enqueue(b, "b", "9.9.9.9"), { ok: true, position: 1, waiting: 1 });
	assert.deepEqual(h.scheduler.enqueue(c, "c"), { ok: true, position: 2, waiting: 2 });
	assert.deepEqual(h.scheduler.enqueue(d, "d"), { ok: true, position: 3, waiting: 3 });
	assert.deepEqual(h.scheduler.enqueue(a, "again"), { ok: false, reason: "busy" });

	await h.finish("a");
	assert.deepEqual(h.starts, ["a", "b"], "a 结束后 b 自动开始");
	assert.equal(h.finished[0]?.id, "a");
	assert.equal(h.finished[0]?.ip, "9.9.9.9", "onFinish 应带上提交时的 IP");
	assert.ok((h.finished[0]?.durationMs ?? -1) >= 0);
	assert.equal(h.scheduler.queueInfo("c")?.position, 1, "c 前移到第 1 位");
	assert.equal(h.scheduler.queueInfo("d")?.position, 2);
	assert.deepEqual(h.notices.find((n) => n.id === "b" && n.position === 0), { id: "b", position: 0, waiting: 2 });

	await h.finish("b");
	assert.deepEqual(h.starts, ["a", "b", "c"]);
});

test("PlanScheduler: 每个访客只能有 1 个规划, 排队满了拒绝", () => {
	const h = harness({ maxConcurrent: 1, maxQueued: 1 });
	const a = h.create("a");
	const b = h.create("b");
	const c = h.create("c");
	assert.equal(h.scheduler.enqueue(a, "a").ok, true);
	assert.equal(h.scheduler.enqueue(b, "b").ok, true);
	assert.deepEqual(h.scheduler.enqueue(a, "again"), { ok: false, reason: "busy" });
	assert.deepEqual(h.scheduler.enqueue(c, "c"), { ok: false, reason: "full" });
});

test("PlanScheduler: 排队中取消会回到 position 0, 后面的位置前移", () => {
	const h = harness({ maxConcurrent: 1, maxQueued: 5 });
	const a = h.create("a");
	const b = h.create("b");
	const c = h.create("c");
	h.scheduler.enqueue(a, "a");
	h.scheduler.enqueue(b, "b");
	h.scheduler.enqueue(c, "c");
	assert.equal(h.scheduler.cancel("a"), "active");
	assert.equal(h.scheduler.cancel("b"), "queued");
	assert.deepEqual(h.notices.filter((n) => n.id === "b").at(-1), { id: "b", position: 0, waiting: 1 });
	assert.equal(h.scheduler.queueInfo("c")?.position, 1);
	assert.equal(h.scheduler.cancel("nobody"), "none");
});

test("PlanScheduler: 单次规划超时自动 abort 并释放队列", async () => {
	const h = harness({ maxConcurrent: 1, timeoutMs: 20 });
	const a = h.create("a");
	const b = h.create("b");
	h.scheduler.enqueue(a, "a");
	h.scheduler.enqueue(b, "b");
	await new Promise((r) => setTimeout(r, 80));
	assert.equal((a.orchestrator as unknown as { running: boolean }).running, false, "超时后应 abort");
	assert.deepEqual(h.starts, ["a", "b"], "超时释放槽位后 b 开始");
});

test("PlanScheduler: 规划失败也会释放槽位并继续队列", async () => {
	const h = harness({ maxConcurrent: 1, failStart: true });
	const a = h.create("a");
	const b = h.create("b");
	h.scheduler.enqueue(a, "a");
	h.scheduler.enqueue(b, "b");
	await tick();
	await tick();
	assert.equal(h.errors.length >= 1, true, "错误应被上报");
	assert.deepEqual(h.starts, ["a", "b"]);
});
