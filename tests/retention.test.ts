import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupExpiredData } from "../src/core/retention.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-02T12:00:00").getTime();

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "tp-retention-"));
	const sessionsDir = join(root, "sessions");
	const outputDir = join(root, "output");
	const stepsDir = join(outputDir, "steps");
	const usageDir = join(outputDir, "usage");
	await mkdir(sessionsDir, { recursive: true });
	await mkdir(usageDir, { recursive: true });
	await mkdir(join(stepsDir, "old-session"), { recursive: true });
	await mkdir(join(stepsDir, "new-session"), { recursive: true });

	const old = new Date(NOW - 40 * DAY);
	const fresh = new Date(NOW - 1 * DAY);
	await writeFile(join(sessionsDir, "old.json"), JSON.stringify({ id: "old", updatedAt: NOW - 40 * DAY }));
	await writeFile(join(sessionsDir, "new.json"), JSON.stringify({ id: "new", updatedAt: NOW - 1 * DAY }));
	await writeFile(join(sessionsDir, "excluded.json"), JSON.stringify({ id: "excluded", updatedAt: NOW - 40 * DAY }));
	await writeFile(join(sessionsDir, "broken.json"), "{not json");
	await utimes(join(sessionsDir, "broken.json"), old, old);
	await utimes(join(stepsDir, "old-session"), old, old);
	await utimes(join(stepsDir, "new-session"), fresh, fresh);
	await writeFile(join(usageDir, "usage-2026-08-01.jsonl"), "{}\n");
	await writeFile(join(usageDir, "usage-2026-11-30.jsonl"), "{}\n");
	return { root, sessionsDir, outputDir };
}

test("数据保留: dry-run 只报告, 不删除", async () => {
	const { root, sessionsDir, outputDir } = await setup();
	try {
		const result = await cleanupExpiredData({ sessionsDir, outputDir, retentionDays: 30, now: NOW, dryRun: true, excludeSessionIds: ["excluded"] });
		assert.deepEqual(result.sessions.sort(), ["broken", "old"]);
		assert.deepEqual(result.stepDirs, ["old-session"]);
		assert.deepEqual(result.usageFiles, ["usage-2026-08-01.jsonl"]);
		assert.equal((await readdir(sessionsDir)).filter((f) => f.endsWith(".json")).length, 4);
		assert.ok((await readdir(join(outputDir, "steps"))).includes("old-session"));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("数据保留: 删除过期会话/转录/台账, 保留最近与排除项", async () => {
	const { root, sessionsDir, outputDir } = await setup();
	try {
		const result = await cleanupExpiredData({ sessionsDir, outputDir, retentionDays: 30, now: NOW, excludeSessionIds: ["excluded"] });
		assert.deepEqual(result.sessions.sort(), ["broken", "old"]);
		assert.deepEqual(result.stepDirs, ["old-session"]);
		assert.deepEqual(result.usageFiles, ["usage-2026-08-01.jsonl"]);

		const sessions = (await readdir(sessionsDir)).filter((f) => f.endsWith(".json")).sort();
		assert.deepEqual(sessions, ["excluded.json", "new.json"]);
		const steps = await readdir(join(outputDir, "steps"));
		assert.deepEqual(steps, ["new-session"]);
		const usage = await readdir(join(outputDir, "usage"));
		assert.deepEqual(usage, ["usage-2026-11-30.jsonl"]);
		// 未删除的文件内容不受影响
		assert.match(await readFile(join(sessionsDir, "new.json"), "utf-8"), /"new"/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("数据保留: 目录不存在时不报错", async () => {
	const empty = await mkdtemp(join(tmpdir(), "tp-retention-empty-"));
	try {
		const result = await cleanupExpiredData({ sessionsDir: join(empty, "nope"), outputDir: join(empty, "none"), retentionDays: 30, now: NOW });
		assert.deepEqual(result, { sessions: [], stepDirs: [], usageFiles: [] });
	} finally {
		await rm(empty, { recursive: true, force: true });
	}
});
