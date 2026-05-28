/**
 * 查看会话的 token 消耗:
 *   npm run tokens                          # 最近 3 个真实会话
 *   npm run tokens -- sessions/xxx.json     # 指定会话
 *
 * 按 agent 汇总 LLM 调用次数、input / cacheRead / output / total tokens,
 * 以及 system prompt、任务文本和最大工具结果的字符数, 方便定位上下文膨胀点。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defaultSessionPaths, renderTokenTable, summarizeSession } from "./token-usage.js";

const args = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const paths = args.length ? args : defaultSessionPaths(3);
if (!paths.length) {
	console.error("没有找到会话文件 (sessions/*.json)");
	process.exit(1);
}

const sections: string[] = ["# Token 消耗", ""];
for (const p of paths) {
	const s = summarizeSession(p);
	sections.push(renderTokenTable(s), "");
}

const report = sections.join("\n");
console.log(report);
const dir = resolve(process.cwd(), "output");
mkdirSync(dir, { recursive: true });
const file = resolve(dir, `tokens-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}.md`);
writeFileSync(file, report, "utf-8");
console.log(`已写入 ${file}`);
