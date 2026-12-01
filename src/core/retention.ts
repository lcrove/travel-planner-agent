/**
 * 数据保留策略: 清理过期会话 JSON、步骤转录目录与用量台账。
 *
 * - 会话: 按快照 updatedAt 判断 (解析失败时回退文件 mtime)
 * - 步骤转录: output/steps/<sessionId>/ 按目录 mtime
 * - 用量台账: output/usage/usage-<YYYY-MM-DD>.jsonl 按文件名日期
 *
 * 服务运行中调用时用 excludeSessionIds 排除正在使用的会话;
 * CLI 的 `npm run cleanup` 可先加 --dry-run 查看将删除的内容。
 */
import { readFile, readdir, rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

export interface RetentionOptions {
	sessionsDir: string;
	outputDir: string;
	/** 会话与转录保留天数 */
	retentionDays: number;
	/** 用量台账保留天数; 默认 90 */
	usageRetentionDays?: number;
	/** 当前时间 (测试注入) */
	now?: number;
	/** 正在使用、不能删除的会话 id */
	excludeSessionIds?: Iterable<string>;
	/** 只统计不删除 */
	dryRun?: boolean;
}

export interface RetentionResult {
	sessions: string[];
	stepDirs: string[];
	usageFiles: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

function localDay(ms: number): string {
	const d = new Date(ms);
	const mm = String(d.getMonth() + 1).padStart(2, "0");
	const dd = String(d.getDate()).padStart(2, "0");
	return `${d.getFullYear()}-${mm}-${dd}`;
}

async function sessionUpdatedAt(file: string): Promise<number | undefined> {
	try {
		const raw = JSON.parse(await readFile(file, "utf-8")) as { updatedAt?: unknown };
		if (typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)) return raw.updatedAt;
	} catch {
		/* 损坏文件回退 mtime */
	}
	try {
		return (await stat(file)).mtimeMs;
	} catch {
		return undefined;
	}
}

export async function cleanupExpiredData(options: RetentionOptions): Promise<RetentionResult> {
	const now = options.now ?? Date.now();
	const cutoff = now - options.retentionDays * DAY_MS;
	const usageCutoffDay = localDay(now - (options.usageRetentionDays ?? 90) * DAY_MS);
	const exclude = new Set(options.excludeSessionIds ?? []);
	const result: RetentionResult = { sessions: [], stepDirs: [], usageFiles: [] };

	// 1) 会话 JSON
	let files: string[] = [];
	try {
		files = (await readdir(options.sessionsDir)).filter((f) => f.endsWith(".json") && !f.endsWith(".tmp"));
	} catch {
		files = [];
	}
	for (const file of files) {
		const id = file.slice(0, -5);
		if (exclude.has(id)) continue;
		const updatedAt = await sessionUpdatedAt(join(options.sessionsDir, file));
		if (updatedAt === undefined || updatedAt >= cutoff) continue;
		result.sessions.push(id);
		if (!options.dryRun) await unlink(join(options.sessionsDir, file)).catch(() => {});
	}

	// 2) 步骤转录目录
	const stepsDir = join(options.outputDir, "steps");
	let stepEntries: string[] = [];
	try {
		stepEntries = await readdir(stepsDir);
	} catch {
		stepEntries = [];
	}
	for (const name of stepEntries) {
		if (exclude.has(name)) continue;
		const dir = join(stepsDir, name);
		let mtime: number;
		try {
			const info = await stat(dir);
			if (!info.isDirectory()) continue;
			mtime = info.mtimeMs;
		} catch {
			continue;
		}
		if (mtime >= cutoff) continue;
		result.stepDirs.push(name);
		if (!options.dryRun) await rm(dir, { recursive: true, force: true }).catch(() => {});
	}

	// 3) 用量台账 (按文件名日期, 与保留天数比较)
	const usageDir = join(options.outputDir, "usage");
	let usageEntries: string[] = [];
	try {
		usageEntries = await readdir(usageDir);
	} catch {
		usageEntries = [];
	}
	for (const name of usageEntries) {
		const match = /^usage-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
		if (!match) continue;
		if (match[1]! >= usageCutoffDay) continue;
		result.usageFiles.push(name);
		if (!options.dryRun) await unlink(join(usageDir, name)).catch(() => {});
	}

	return result;
}
