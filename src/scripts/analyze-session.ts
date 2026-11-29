/**
 * 分析一次规划会话的耗时构成。
 *
 *   npm run analyze -- <会话id>
 *   npm run analyze              # 默认最近一次非 mock 会话
 *
 * 输出:
 *  - 总墙钟时间 / 首轮 LLM / 各 plan_step 工具耗时 / 总调度 LLM 间隙
 *  - 每个子 agent 的次数、平均/总 duration、LLM 轮数、外部工具耗时
 *  - 每步的 prompt 大小 (system prompt + 消息 JSON 字符数)
 *  - 评审重叠/收尾等待的近似值
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentRunLog, TripStateJSON } from "../core/trip-state.js";

interface SessionFile {
	id: string;
	updatedAt: number;
	trip: TripStateJSON;
	messages: {
		role: string;
		timestamp?: number;
		content: unknown;
		toolName?: string;
		toolCallId?: string;
	}[];
}

interface ToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
}

function latestSession(): string {
	const dir = resolve(process.cwd(), "sessions");
	const files = readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.map((f) => ({ f, m: statSync(resolve(dir, f)).mtimeMs }))
		.sort((a, b) => b.m - a.m);
	if (!files.length) throw new Error("sessions/ 下没有会话");
	return files[0]!.f.replace(/\.json$/, "");
}

const id = process.argv[2] ?? latestSession();
let file = resolve(process.cwd(), "sessions", `${id}.json`);
if (!existsSync(file)) file = resolve(process.cwd(), "sessions", ".mock", `${id}.json`);
const session = JSON.parse(readFileSync(file, "utf8")) as SessionFile;
const steps: AgentRunLog[] = session.trip.steps ?? [];
const msgs = session.messages;
const first = msgs.find((m) => m.timestamp)?.timestamp ?? 0;
const last = [...msgs].reverse().find((m) => m.timestamp)?.timestamp ?? 0;
const wall = last - first;
const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

console.log(`# 会话耗时分析: ${id}`);
console.log(`文件: ${file}`);
console.log(`消息数: ${msgs.length}; 墙钟(消息时间): ${sec(wall)}; 步数: ${steps.length}`);

// ---- plan_step 工具耗时 (assistant toolCall -> toolResult) ----
const assistantByCall = new Map<string, number>();
for (const m of msgs) {
	if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
	for (const c of m.content as (ToolCallBlock | { type: string })[]) {
		if (c.type === "toolCall") assistantByCall.set((c as ToolCallBlock).id, m.timestamp ?? 0);
	}
}
const planStepDurations: number[] = [];
let planStepTotal = 0;
let orchestratorGaps = 0;
let lastPlanResult: number | undefined;
for (const m of msgs) {
	if (m.role === "toolResult" && m.toolName === "plan_step" && m.toolCallId) {
		const start = assistantByCall.get(m.toolCallId);
		if (start && m.timestamp) {
			planStepDurations.push(m.timestamp - start);
			planStepTotal += m.timestamp - start;
			if (lastPlanResult) orchestratorGaps += start - lastPlanResult;
		}
		lastPlanResult = m.timestamp;
	}
}
const firstAssistant = msgs.find((m) => m.role === "assistant")?.timestamp ?? first;
const initialLlm = firstAssistant - first;
const finalAssistant = [...msgs].reverse().find((m) => m.role === "assistant")?.timestamp ?? last;
const finalLlm = Math.max(0, finalAssistant - (lastPlanResult ?? firstAssistant));
console.log(`\n## 总调度时间分解`);
console.log(`- 首轮 LLM: ${sec(initialLlm)}`);
console.log(`- plan_step 工具总耗时 (含子 agent / finalize 等待): ${sec(planStepTotal)}; 次数 ${planStepDurations.length}`);
console.log(`- 步与步之间的总调度 LLM 间隙: ${sec(orchestratorGaps)}`);
console.log(`- 最终回复 LLM: ${sec(finalLlm)}`);
if (planStepDurations.length) {
	const sorted = [...planStepDurations].sort((a, b) => b - a);
	console.log(`- 最慢 plan_step: ${sorted.slice(0, 5).map(sec).join(" / ")}`);
}

// ---- 子 agent 统计 ----
interface Agg {
	n: number;
	duration: number;
	llmTurns: number;
	toolCalls: number;
	toolMs: number;
	max: number;
	maxAction: string;
}
const byAgent = new Map<string, Agg>();
for (const s of steps) {
	const a = byAgent.get(s.agent) ?? { n: 0, duration: 0, llmTurns: 0, toolCalls: 0, toolMs: 0, max: 0, maxAction: "" };
	a.n++;
	a.duration += s.durationMs ?? 0;
	a.llmTurns += s.llmTurns ?? 0;
	a.toolCalls += s.toolCalls ?? 0;
	a.toolMs += s.toolMs ?? 0;
	if ((s.durationMs ?? 0) > a.max) {
		a.max = s.durationMs ?? 0;
		a.maxAction = s.action;
	}
	byAgent.set(s.agent, a);
}
console.log(`\n## 子 agent 统计`);
console.log(`| agent | 次数 | 总耗时 | 平均 | 最大 | LLM轮 | 工具次数 | 工具耗时 |`);
console.log(`|---|---|---|---|---|---|---|---|`);
for (const [agent, a] of [...byAgent.entries()].sort((x, y) => y[1].duration - x[1].duration)) {
	console.log(
		`| ${agent} | ${a.n} | ${sec(a.duration)} | ${sec(a.duration / a.n)} | ${sec(a.max)} (${a.maxAction}) | ${a.llmTurns} | ${a.toolCalls} | ${sec(a.toolMs)} |`,
	);
}
const stepSum = [...byAgent.values()].reduce((n, a) => n + a.duration, 0);
console.log(`\n子 agent duration 合计: ${sec(stepSum)}; 占总墙钟 ${wall ? ((stepSum / wall) * 100).toFixed(0) : "?"}%`);
console.log(`plan_step 工具耗时 - 子 agent duration = ${sec(planStepTotal - stepSum)} (代码/finalize/评审等待等)`);

// ---- 每步 prompt 大小 ----
console.log(`\n## 每步 prompt / 转录大小`);
console.log(`| # | agent | action | duration | 轮 | 工具 | toolMs | system | messages |`);
console.log(`|---|---|---|---|---|---|---|---|---|`);
steps.forEach((s, i) => {
	let system = 0;
	let messageChars = 0;
	if (s.transcriptPath) {
		try {
			const t = JSON.parse(readFileSync(s.transcriptPath, "utf8")) as { systemPrompt?: string; messages?: unknown[] };
			system = t.systemPrompt?.length ?? 0;
			messageChars = JSON.stringify(t.messages ?? []).length;
		} catch {
			/* transcript missing */
		}
	}
	console.log(
		`| ${i + 1} | ${s.agent} | ${s.action.replace(/\|/g, "/")} | ${sec(s.durationMs ?? 0)} | ${s.llmTurns ?? "?"} | ${s.toolCalls ?? "?"} | ${sec(s.toolMs ?? 0)} | ${(system / 1024).toFixed(1)}KB | ${(messageChars / 1024).toFixed(1)}KB |`,
	);
});

// ---- 评审时间线 (可与主循环重叠) ----
const reviews = steps.filter((s) => s.agent === "review" && s.at != null);
if (reviews.length) {
	const starts = reviews.map((r) => (r.at ?? 0) - (r.durationMs ?? 0));
	const reviewTotal = reviews.reduce((n, r) => n + (r.durationMs ?? 0), 0);
	console.log(`\n## 评审`);
	console.log(`- 次数: ${reviews.length}; 评审总耗: ${sec(reviewTotal)}; 平均: ${sec(reviewTotal / reviews.length)}`);
	console.log(`- 评审窗口: ${sec(Math.min(...starts) - first)} ~ ${sec(Math.max(...reviews.map((r) => r.at ?? 0)) - first)} (相对会话开始)`);
}

// ---- LLM vs 工具 ----
const totalTool = [...byAgent.values()].reduce((n, a) => n + a.toolMs, 0);
const totalTurns = [...byAgent.values()].reduce((n, a) => n + a.llmTurns, 0);
console.log(`\n## 子 agent 汇总`);
console.log(`- LLM 轮数: ${totalTurns}; 外部工具: ${[...byAgent.values()].reduce((n, a) => n + a.toolCalls, 0)} 次 / ${sec(totalTool)}`);
console.log(`- 子 agent duration - toolMs ≈ LLM/开销: ${sec(stepSum - totalTool)}`);
console.log(`- 总墙钟内未被 plan_step 覆盖的部分 (近似): ${sec(wall - planStepTotal - initialLlm - orchestratorGaps - finalLlm)}`);
