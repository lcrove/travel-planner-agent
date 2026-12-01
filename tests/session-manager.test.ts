import assert from "node:assert/strict";
import { test } from "node:test";
import { TravelEventBus } from "../src/core/events.js";
import type { TravelOrchestrator } from "../src/core/orchestrator.js";
import { WebSessionManager, canAccessSession, type VisitorSession } from "../src/web/session-manager.js";
import type { ItineraryTracker } from "../src/web/itinerary-tracker.js";

function fakeSession(visitorId: string, running = false): VisitorSession {
	const bus = new TravelEventBus();
	return {
		visitorId,
		bus,
		orchestrator: {
			running,
			save: async () => {},
		} as unknown as TravelOrchestrator,
		tracker: { dispose: () => {} } as unknown as ItineraryTracker,
		clients: new Set(),
		lastActiveAt: Date.now(),
		dispose: () => {
			bus.removeAllListeners();
		},
	};
}

test("会话归属: 有 ownerId 只允许本人, 旧会话只允许本机直连", () => {
	assert.equal(canAccessSession("visitor-a", "visitor-a", false), true);
	assert.equal(canAccessSession("visitor-a", "visitor-b", false), false);
	assert.equal(canAccessSession("visitor-a", "visitor-b", true), false, "本机也不能读别人的会话");
	assert.equal(canAccessSession(undefined, "visitor-a", true), true);
	assert.equal(canAccessSession(undefined, "visitor-a", false), false);
});

test("WebSessionManager: 不同访客拿到独立会话, 重复访问复用", () => {
	const manager = new WebSessionManager(fakeSession, { idleMs: 60_000, maxSessions: 10 });
	const a = manager.getOrCreate("a");
	const b = manager.getOrCreate("b");
	assert.ok(a && b);
	assert.notEqual(a, b);
	assert.equal(a.bus, manager.getOrCreate("a")?.bus);
	assert.equal(manager.size, 2);
});

test("WebSessionManager: 空闲回收, 运行中的会话不回收", () => {
	const manager = new WebSessionManager((id) => fakeSession(id, id === "running"), { idleMs: 1_000, maxSessions: 10 });
	const idle = manager.getOrCreate("idle")!;
	idle.lastActiveAt = 0;
	const running = manager.getOrCreate("running")!;
	running.lastActiveAt = 0;

	manager.sweep(5_000);
	assert.equal(manager.get("idle"), undefined);
	assert.ok(manager.get("running"));
});

test("WebSessionManager: 达到上限且无可回收会话时拒绝新访客", () => {
	const manager = new WebSessionManager(fakeSession, { idleMs: 60_000, maxSessions: 1 });
	assert.ok(manager.getOrCreate("a"));
	assert.equal(manager.getOrCreate("b"), undefined);
	// 让 a 变为可回收后, b 可以创建
	manager.get("a")!.lastActiveAt = 0;
	assert.ok(manager.getOrCreate("b"));
});

test("WebSessionManager: remove 结束 SSE 连接并执行 dispose", () => {
	const manager = new WebSessionManager(fakeSession, { idleMs: 60_000, maxSessions: 10 });
	const a = manager.getOrCreate("a")!;
	let ended = false;
	let disposed = false;
	const originalDispose = a.dispose;
	a.dispose = () => {
		disposed = true;
		originalDispose();
	};
	a.clients.add({ end: () => (ended = true) } as never);
	manager.remove("a");
	assert.equal(ended, true);
	assert.equal(disposed, true);
	assert.equal(manager.size, 0);
});
