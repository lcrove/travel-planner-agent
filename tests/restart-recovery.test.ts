import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSpecialists, ORCHESTRATOR_TOOL_PATTERNS } from "../src/agents/index.js";
import { TravelEventBus } from "../src/core/events.js";
import { TravelOrchestrator } from "../src/core/orchestrator.js";
import { newSessionId, SESSION_VERSION, type SessionSnapshot } from "../src/core/session.js";
import { TripState } from "../src/core/trip-state.js";
import { ToolRegistry } from "../src/integrations/registry.js";
import { createMockModel } from "../src/mock/mock-llm.js";
import { LOCAL_TOOLS } from "../src/tools/local.js";
import { STUB_TOOLS } from "../src/tools/stubs.js";

const registry = new ToolRegistry().add(...LOCAL_TOOLS, ...STUB_TOOLS);
const model = createMockModel();
const specialists = buildSpecialists(registry);

function newOrchestrator() {
	return new TravelOrchestrator(model, specialists, registry.select(ORCHESTRATOR_TOOL_PATTERNS), undefined, {
		bus: new TravelEventBus(),
	});
}

function snapshot(id = newSessionId(), status: "running" | "completed" | "idle" = "idle"): SessionSnapshot {
	return {
		version: SESSION_VERSION,
		id,
		title: "test",
		createdAt: 1,
		updatedAt: 2,
		model: { provider: model.provider, id: model.id },
		runtime: status === "idle" ? { status } : { status, startedAt: 1000 },
		messages: [],
		trip: new TripState().toJSON(),
	};
}

test("重启恢复: 快照仍是 running 时标记为 interrupted", () => {
	const orchestrator = newOrchestrator();
	orchestrator.restore(snapshot("s1", "running"));
	assert.equal(orchestrator.runtime.status, "interrupted");
	assert.ok(orchestrator.runtime.endedAt);
	assert.equal(orchestrator.snapshot().runtime?.status, "interrupted");
});

test("重启恢复: 正常结束/旧会话状态保持不变", () => {
	const orchestrator = newOrchestrator();
	orchestrator.restore(snapshot("s2", "completed"));
	assert.equal(orchestrator.runtime.status, "completed");

	const legacy = snapshot("s3");
	delete legacy.runtime;
	orchestrator.restore(legacy);
	assert.equal(orchestrator.runtime.status, "idle");
});

test("markInterrupted: 只把 running 改为 interrupted", () => {
	const orchestrator = newOrchestrator();
	assert.equal(orchestrator.runtime.status, "idle");
	orchestrator.markInterrupted();
	assert.equal(orchestrator.runtime.status, "idle");

	orchestrator.runtime = { status: "running", startedAt: 123 };
	orchestrator.markInterrupted();
	assert.equal(orchestrator.runtime.status, "interrupted");
	assert.equal(orchestrator.runtime.startedAt, 123);
	assert.ok(orchestrator.runtime.endedAt);

	const completed = { status: "completed" as const, endedAt: 456 };
	orchestrator.runtime = completed;
	orchestrator.markInterrupted();
	assert.deepEqual(orchestrator.runtime, completed);
});
