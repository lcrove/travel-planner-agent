import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TravelEventBus, type TravelEvent } from "../src/core/events.js";
import { SessionStore, SESSION_VERSION, type SessionSnapshot } from "../src/core/session.js";
import { TripState } from "../src/core/trip-state.js";

function snapshot(id: string, ownerId?: string): SessionSnapshot {
	return {
		version: SESSION_VERSION,
		id,
		title: id,
		createdAt: 1,
		updatedAt: 2,
		model: { provider: "mock", id: "mock" },
		ownerId,
		messages: [],
		trip: new TripState().toJSON(),
	};
}

test("TripState: 事件只写入注入的总线, 恢复后仍保持同一总线", () => {
	const busA = new TravelEventBus();
	const busB = new TravelEventBus();
	const seenA: TravelEvent[] = [];
	const seenB: TravelEvent[] = [];
	busA.onEvent((e) => seenA.push(e));
	busB.onEvent((e) => seenB.push(e));

	const a = new TripState(busA);
	const b = new TripState(busB);
	a.updateRequest({ destination: "杭州" });
	b.updateRequest({ destination: "苏州" });

	assert.equal(seenA.length, 1, "A 只收到自己的事件");
	assert.equal(seenB.length, 1, "B 只收到自己的事件");
	assert.deepEqual(seenA[0], { type: "state_update", key: "request" });
	assert.notEqual(busA, busB);

	const restored = TripState.fromJSON(a.toJSON(), busA);
	restored.updateRequest({ origin: "上海" });
	assert.equal(seenA.length, 2, "fromJSON 后仍使用注入的总线");
	assert.equal(seenB.length, 1);
});

test("SessionStore: 按 ownerId 过滤, 仅本机兼容无归属旧会话", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tp-sessions-"));
	try {
		const store = new SessionStore(dir);
		await store.save(snapshot("owned-a", "visitor-a"));
		await store.save(snapshot("owned-b", "visitor-b"));
		await store.save(snapshot("legacy"));

		assert.deepEqual(
			(await store.list({ ownerId: "visitor-a" })).map((s) => s.id),
			["owned-a"],
		);
		assert.deepEqual(
			(await store.list({ ownerId: "visitor-a", includeUnowned: true })).map((s) => s.id).sort(),
			["legacy", "owned-a"],
			"仅显式允许时包含旧会话",
		);
		assert.deepEqual(
			(await store.list({ ownerId: "visitor-b" })).map((s) => s.id),
			["owned-b"],
		);
		assert.equal((await store.list()).length, 3);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
