/**
 * 单次规划任务的分环节耗时统计 (batch 流水线), 支持多次运行汇总。
 *
 *   npm run stats -- output/e2e-batch-run13.log output/e2e-batch-run14.log ...
 *   npm run stats                      # 默认最近 3 个 output/e2e-batch-run*.log
 *
 * 环节 (按关键路径):
 *   启动 (连接外部服务) → 需求解析 (编排者首轮) → 研究阶段 (交通 ∥ 酒店 ∥ 候选池, 取最慢) → 逐天排程 → 收尾 (预算审计 ∥ 评审清空)
 *   + 编排者在 plan_step 之间的间隙。
 * 结果打印并写入 output/phase-stats-<时间>.md
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentRunLog, TripStateJSON } from "../core/trip-state.js";

interface Msg {
	role: string;
	timestamp?: number;
	content: unknown;
	toolName?: string;
	toolCallId?: string;
}
interface SessionFile {
	id: string;
	trip: TripStateJSON;
	messages: Msg[];
}

export interface PhaseRow {
	run: string;
	session: string;
	total: number;
	startup: number;
	requirement: number;
	research: number;
	transport: number;
	hotel: number;
	candidates: number;
	poiSearch: number;
	candidatesLlm: number;
	days: number[];
	finalize: number;
	budget: number;
	orchestratorGaps: number;
	planSteps: number;
	llmCalls: number;
	toolCalls: number;
	sights: number;
}

const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

function defaultLogs(): string[] {
	const dir = resolve(process.cwd(), "output");
	return readdirSync(dir)
		.filter((f) => /^e2e-batch-run\d+\.log$/.test(f))
		.map((f) => ({ f: resolve(dir, f), m: statSync(resolve(dir, f)).mtimeMs }))
		.sort((a, b) => b.m - a.m)
		.slice(0, 3)
		.map((x) => x.f)
		.reverse();
}

export function analyzeRun(logPath: string): PhaseRow {
	const log = readFileSync(logPath, "utf8");
	const sessionRel = log.match(/sessions\/[\w-]+\.json/)?.[0];
	if (!sessionRel) throw new Error(`${logPath}: 找不到会话路径`);
	const total = Number(log.match(/总耗时: ([\d.]+)s/)?.[1] ?? NaN) * 1000;
	const session = JSON.parse(readFileSync(resolve(process.cwd(), sessionRel), "utf8")) as SessionFile;
	const steps: AgentRunLog[] = session.trip.steps ?? [];
	const msgs = session.messages;
	const first = msgs.find((m) => m.timestamp)?.timestamp ?? 0;
	const last = [...msgs].reverse().find((m) => m.timestamp)?.timestamp ?? first;

	// plan_step 墙钟 (assistant toolCall → toolResult)
	const callAt = new Map<string, number>();
	for (const m of msgs) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const c of m.content as { type: string; id?: string }[]) if (c.type === "toolCall" && c.id) callAt.set(c.id, m.timestamp ?? 0);
	}
	const planSteps: { start: number; end: number }[] = [];
	for (const m of msgs) {
		if (m.role === "toolResult" && m.toolName === "plan_step" && m.toolCallId && m.timestamp) {
			const start = callAt.get(m.toolCallId);
			if (start) planSteps.push({ start, end: m.timestamp });
		}
	}
	// 注意: 消息时间戳是该轮 LLM 开始的时间, plan_step 墙钟会包含一轮编排者 LLM; 各环节改用步骤日志自身的起止时间
	const span = (pred: (s: AgentRunLog) => boolean) => {
		const xs = steps.filter(pred);
		if (!xs.length) return { start: NaN, end: NaN, ms: 0 };
		const start = Math.min(...xs.map((x) => x.at - (x.durationMs ?? 0)));
		const end = Math.max(...xs.map((x) => x.at));
		return { start, end, ms: end - start };
	};
	const RESEARCH = new Set(["飞猪景点检索", "选择酒店", "酒店检索 (按景点片区)", "交通检索 (代码)", "交通选择 (代码检索)", "交通规划", "候选景点池", "候选景点坐标解析", "大景区出入口", "酒店重排 (按候选景点)", "候选景点批量地理编码"]);
	const research = span((s) => RESEARCH.has(s.action));
	const daySteps = steps.filter((s) => /^第\d+天 代码排程$/.test(s.action));
	const budgetSpan = span((s) => s.action === "最终预算审计");
	const finalizeMs = Number.isFinite(budgetSpan.start) ? last - budgetSpan.start : 0;

	const dur = (pred: (s: AgentRunLog) => boolean) => steps.filter(pred).reduce((s, x) => s + (x.durationMs ?? 0), 0);
	const byAction = (a: string) => dur((s) => s.action === a);
	const poiSearch = byAction("飞猪景点检索");
	const candidatesLlm = byAction("候选景点池");
	const startup = Number.isFinite(total) ? Math.max(0, total - (last - first)) : NaN;
	const requirement = (Number.isFinite(research.start) ? research.start : (planSteps[0]?.start ?? last)) - first;
	const days = daySteps.map((s) => s.durationMs ?? 0);
	return {
		run: logPath.replace(/^.*[\\/]/, "").replace(/\.log$/, ""),
		session: session.id,
		total,
		startup,
		requirement,
		research: research.ms,
		transport: byAction("交通规划") + byAction("交通检索 (代码)") + byAction("交通选择 (代码检索)"),
		// 酒店检索计时从分支开始 (含等待共享景点检索) 到列表返回
		hotel: byAction("酒店检索 (按景点片区)") + byAction("选择酒店"),
		candidates: poiSearch + candidatesLlm + byAction("候选景点坐标解析") + byAction("大景区出入口"),
		poiSearch,
		candidatesLlm,
		days,
		finalize: finalizeMs,
		budget: byAction("最终预算审计"),
		// 剩余部分: 编排者在 plan_step 之间的 LLM 轮次、plan_step 内的保存/调度等
		orchestratorGaps: Math.max(0, total - startup - requirement - research.ms - days.reduce((a, b) => a + b, 0) - finalizeMs),
		planSteps: planSteps.length,
		llmCalls: steps.filter((s) => (s.llmTurns ?? 0) > 0 || (s.agent !== "planner" && s.durationMs)).length,
		toolCalls: steps.reduce((s, x) => s + (x.toolCalls ?? 0), 0),
		sights: session.trip.plan?.scheduled.length ?? 0,
	};
}

function stats(xs: number[]) {
	const v = xs.filter((x) => Number.isFinite(x));
	if (!v.length) return { mean: NaN, min: NaN, max: NaN };
	return { mean: v.reduce((a, b) => a + b, 0) / v.length, min: Math.min(...v), max: Math.max(...v) };
}

export function renderStats(rows: PhaseRow[]): string {
	const lines: string[] = [];
	const dayN = Math.max(...rows.map((r) => r.days.length));
	const phases: [string, (r: PhaseRow) => number, string][] = [
		["启动 (连接外部服务)", (r) => r.startup, "e2e 总耗时 − 会话墙钟; 飞猪 CLI / 12306 / 高德 MCP 连接"],
		["需求解析 (编排者首轮 LLM)", (r) => r.requirement, "到第一次 plan_step 开始"],
		["研究阶段 (并行, plan_step #1)", (r) => r.research, "取三条分支中最慢的一条"],
		["  ├ 交通分支", (r) => r.transport, "交通规划师 LLM + 12306/飞猪"],
		["  ├ 酒店分支", (r) => r.hotel, "等共享景点检索 + 飞猪酒店 + LLM 挑选"],
		["  └ 候选池分支", (r) => r.candidates, "景点检索 + LLM 挑选 + 坐标 + 出入口"],
		["      ├ 飞猪景点检索 (共享)", (r) => r.poiSearch, "代码, 3~4 次 search_poi"],
		["      └ 候选挑选 LLM", (r) => r.candidatesLlm, "1 轮, 不调用工具"],
		...Array.from({ length: dayN }, (_, i) => [`逐天排程 第${i + 1}天`, (r: PhaseRow) => r.days[i] ?? NaN, "代码 + 高德"] as [string, (r: PhaseRow) => number, string]),
		["收尾 (预算审计 ∥ 评审清空)", (r) => r.finalize, "从预算审计开始到结束"],
		["  └ 预算审计 LLM", (r) => r.budget, "1 轮"],
		["编排者轮次/调度", (r) => r.orchestratorGaps, "每次 plan_step 前编排者的一轮 LLM + 保存等 (总耗时减去以上各项)"],
		["**端到端总耗时**", (r) => r.total, ""],
	];
	lines.push(`# 单次任务分环节耗时 (${rows.length} 次运行)`, "");
	lines.push(`| 环节 | ${rows.map((r) => r.run).join(" | ")} | 平均 | 最小 | 最大 | 占比(均值) | 说明 |`);
	lines.push(`|---|${rows.map(() => "---:").join("|")}|---:|---:|---:|---:|---|`);
	const meanTotal = stats(rows.map((r) => r.total)).mean;
	for (const [name, f, note] of phases) {
		const vals = rows.map(f);
		const s = stats(vals);
		const share = name.startsWith("  ") || name.startsWith("      ") ? "" : `${((s.mean / meanTotal) * 100).toFixed(0)}%`;
		lines.push(`| ${name} | ${vals.map((v) => (Number.isFinite(v) ? sec(v) : "-")).join(" | ")} | ${sec(s.mean)} | ${sec(s.min)} | ${sec(s.max)} | ${share} | ${note} |`);
	}
	lines.push(
		"",
		`| 指标 | ${rows.map((r) => r.run).join(" | ")} |`,
		`|---|${rows.map(() => "---:").join("|")}|`,
		`| plan_step 次数 | ${rows.map((r) => r.planSteps).join(" | ")} |`,
		`| LLM 调用次数 (子 agent) | ${rows.map((r) => r.llmCalls).join(" | ")} |`,
		`| 外部工具调用 | ${rows.map((r) => r.toolCalls).join(" | ")} |`,
		`| 景点数 | ${rows.map((r) => r.sights).join(" | ")} |`,
		`| 会话 | ${rows.map((r) => r.session).join(" | ")} |`,
	);
	return lines.join("\n");
}

const isMain = process.argv[1] && /phase-stats\.ts$/.test(process.argv[1]);
if (isMain) {
	const logs = process.argv.slice(2).length ? process.argv.slice(2) : defaultLogs();
	const rows = logs.filter((l) => existsSync(l)).map(analyzeRun);
	if (!rows.length) throw new Error("没有可分析的 e2e 日志");
	const md = renderStats(rows);
	console.log(md);
	const out = resolve(process.cwd(), "output", `phase-stats-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}.md`);
	writeFileSync(out, md);
	console.log(`\n已写入 ${out}`);
}
