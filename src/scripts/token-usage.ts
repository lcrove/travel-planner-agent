/**
 * 会话 token 消耗统计 (供 npm run tokens 和 e2e 报告复用)。
 *
 * 数据来源:
 *  - sessions/<id>.json 里 orchestrator 的消息 usage
 *  - output/steps/<id>/*.json 转录里各子 agent 的 usage / prompt / 工具结果长度
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

interface Usage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
}

interface Message {
	role?: string;
	content?: unknown;
	usage?: Usage;
}

interface SessionFile {
	id?: string;
	messages?: Message[];
}

interface Transcript {
	agent?: string;
	systemPrompt?: string;
	task?: string;
	messages?: Message[];
}

export interface TokenRow {
	agent: string;
	calls: number;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	total: number;
	/** 每个角色最近一次 system prompt 字符数 */
	sysChars: number;
	/** 任务文本平均字符数 */
	taskChars: number;
	/** 单次工具结果最大字符数 */
	maxToolChars: number;
}

export interface SessionTokens {
	id: string;
	path: string;
	rows: TokenRow[];
	total: TokenRow;
}

const emptyRow = (agent: string): TokenRow => ({
	agent,
	calls: 0,
	input: 0,
	cacheRead: 0,
	cacheWrite: 0,
	output: 0,
	total: 0,
	sysChars: 0,
	taskChars: 0,
	maxToolChars: 0,
});

function contentChars(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (Array.isArray(content)) {
		return content.reduce((n, c) => {
			const text = (c as { text?: string })?.text;
			return n + (typeof text === "string" ? text.length : JSON.stringify(c).length);
		}, 0);
	}
	return content ? JSON.stringify(content).length : 0;
}

function addUsage(row: TokenRow, usage: Usage) {
	row.calls++;
	row.input += usage.input ?? 0;
	row.cacheRead += usage.cacheRead ?? 0;
	row.cacheWrite += usage.cacheWrite ?? 0;
	row.output += usage.output ?? 0;
	row.total += usage.totalTokens ?? (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

function sumRows(rows: TokenRow[]): TokenRow {
	const total = emptyRow("合计");
	for (const r of rows) {
		total.calls += r.calls;
		total.input += r.input;
		total.cacheRead += r.cacheRead;
		total.cacheWrite += r.cacheWrite;
		total.output += r.output;
		total.total += r.total;
		total.maxToolChars = Math.max(total.maxToolChars, r.maxToolChars);
	}
	return total;
}

/** 默认取最近 n 个真实会话 (跳过 mock) */
export function defaultSessionPaths(n = 3): string[] {
	const dir = resolve(process.cwd(), "sessions");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
		.sort((a, b) => b.mtime - a.mtime)
		.slice(0, n)
		.map((x) => x.path);
}

export function summarizeSession(sessionPath: string): SessionTokens {
	const file = resolve(sessionPath);
	const session = JSON.parse(readFileSync(file, "utf8")) as SessionFile;
	const id = session.id ?? file.replace(/^.*[\\/]/, "").replace(/\.json$/, "");
	const rows = new Map<string, TokenRow>();

	const orchestrator = emptyRow("orchestrator");
	for (const m of session.messages ?? []) {
		if (m.role === "assistant" && m.usage) addUsage(orchestrator, m.usage);
	}
	if (orchestrator.calls) rows.set(orchestrator.agent, orchestrator);

	const stepsDir = resolve(process.cwd(), "output", "steps", id);
	const taskChars = new Map<string, { sum: number; n: number }>();
	if (existsSync(stepsDir)) {
		for (const f of readdirSync(stepsDir).filter((x) => x.endsWith(".json"))) {
			const t = JSON.parse(readFileSync(join(stepsDir, f), "utf8")) as Transcript;
			const agent = t.agent ?? "unknown";
			const row = rows.get(agent) ?? emptyRow(agent);
			for (const m of t.messages ?? []) {
				if (m.role === "assistant" && m.usage) addUsage(row, m.usage);
				if (m.role === "toolResult") row.maxToolChars = Math.max(row.maxToolChars, contentChars(m.content));
			}
			row.sysChars = Math.max(row.sysChars, (t.systemPrompt ?? "").length);
			if (t.task) {
				const acc = taskChars.get(agent) ?? { sum: 0, n: 0 };
				acc.sum += t.task.length;
				acc.n++;
				taskChars.set(agent, acc);
			}
			rows.set(agent, row);
		}
	}
	for (const row of rows.values()) {
		const acc = taskChars.get(row.agent);
		if (acc?.n) row.taskChars = Math.round(acc.sum / acc.n);
	}
	const list = [...rows.values()].sort((a, b) => b.total - a.total);
	return { id, path: file, rows: list, total: sumRows(list) };
}

export function renderTokenTable(s: SessionTokens): string {
	const n = (x: number) => x.toLocaleString("en-US");
	const lines = [
		`### ${s.id}`,
		"",
		"| agent | LLM 调用 | input | cacheRead | output | total | system 字数 | 任务字数 | 最大工具结果 |",
		"|---|---:|---:|---:|---:|---:|---:|---:|---:|",
		...s.rows.map(
			(r) =>
				`| ${r.agent} | ${r.calls} | ${n(r.input)} | ${n(r.cacheRead)} | ${n(r.output)} | **${n(r.total)}** | ${r.sysChars || "-"} | ${r.taskChars || "-"} | ${r.maxToolChars ? n(r.maxToolChars) : "-"} |`,
		),
		`| **${s.total.agent}** | **${s.total.calls}** | **${n(s.total.input)}** | **${n(s.total.cacheRead)}** | **${n(s.total.output)}** | **${n(s.total.total)}** | - | - | - |`,
	];
	return lines.join("\n");
}
