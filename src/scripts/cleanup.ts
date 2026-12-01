/**
 * 清理过期数据: npm run cleanup [-- --days 30 --usage-days 90 --dry-run]
 *
 * 默认读取 DATA_RETENTION_DAYS / USAGE_RETENTION_DAYS。
 * 会同时清理 sessions/ 与 sessions/.mock/ (mock 演示数据), 以及 output/steps、output/usage。
 */
import "dotenv/config";
import { resolve } from "node:path";
import { cleanupExpiredData, type RetentionResult } from "../core/retention.js";

const argv = process.argv.slice(2);
const value = (flag: string, fallback: number) => {
	const i = argv.indexOf(flag);
	const n = i >= 0 ? Number(argv[i + 1]) : NaN;
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

const retentionDays = value("--days", Number(process.env.DATA_RETENTION_DAYS) || 30);
const usageRetentionDays = value("--usage-days", Number(process.env.USAGE_RETENTION_DAYS) || 90);
const dryRun = argv.includes("--dry-run");
const cwd = process.cwd();
const sessionsDirs = [resolve(cwd, "sessions"), resolve(cwd, "sessions", ".mock")];

const merged: RetentionResult = { sessions: [], stepDirs: [], usageFiles: [] };
for (const sessionsDir of sessionsDirs) {
	const result = await cleanupExpiredData({
		sessionsDir,
		outputDir: resolve(cwd, "output"),
		retentionDays,
		usageRetentionDays,
		dryRun,
	});
	merged.sessions.push(...result.sessions);
	merged.stepDirs.push(...result.stepDirs);
	merged.usageFiles.push(...result.usageFiles);
}

console.log(
	JSON.stringify(
		{
			dryRun,
			retentionDays,
			usageRetentionDays,
			removed: {
				sessions: merged.sessions.length,
				stepDirs: merged.stepDirs.length,
				usageFiles: merged.usageFiles.length,
			},
			sessions: merged.sessions,
			stepDirs: merged.stepDirs,
			usageFiles: merged.usageFiles,
		},
		null,
		2,
	),
);
