/**
 * 端到端真实测试: npm run e2e [-- --timeout 900 --query "..."]
 *
 * 用真实 LLM + 真实外部服务跑一次完整规划, 全程受总时长上限约束 (超时立即中止),
 * 结束后输出测试报告 (终端 + output/e2e-report-<时间>.md):
 *   - 整体结果 / 耗时 / 外部服务连接状态
 *   - 每个 agent 的耗时、工具调用数、错误
 *   - 每个工具的调用 / 成功 / 失败 / 超时 / 重试 / 平均与最大耗时
 *   - 黑板各分区是否通过 schema 校验, 预算核算结果
 *   - 问题清单
 */
import "dotenv/config";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Value } from "typebox/value";
import { buildSpecialists, ORCHESTRATOR_TOOL_PATTERNS } from "../agents/index.js";
import { resolveModel } from "../config.js";
import { bus, type TravelEvent } from "../core/events.js";
import { TravelOrchestrator } from "../core/orchestrator.js";
import { SECTION_SCHEMAS } from "../core/schemas.js";
import { SessionStore } from "../core/session.js";
import type { SectionKey } from "../core/trip-state.js";
import { ToolRegistry } from "../integrations/registry.js";
import { LOCAL_TOOLS } from "../tools/local.js";
import { renderTokenTable, summarizeSession } from "./token-usage.js";

const argv = process.argv.slice(2);
const arg = (flag: string) => {
	const i = argv.indexOf(flag);
	return i >= 0 ? argv[i + 1] : undefined;
};
const TOTAL_TIMEOUT_S = Number(arg("--timeout") ?? process.env.E2E_TIMEOUT_S ?? 1800);
const QUERY =
	arg("--query") ??
	"12月20日到22日, 2个人从上海去南京玩3天, 预算4000元, 喜欢历史和美食。信息已经齐全, 请按系统逐步规划流程完成, 不要跳过 plan_step, 不要再问我。";

const t0 = Date.now();
const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const log = (s: string) => console.log(`[${sec(Date.now() - t0).padStart(7)}] ${s}`);

// ---------------- 事件采集 ----------------
interface AgentRun {
	agent: string;
	task: string;
	start: number;
	end?: number;
	toolCalls: number;
	errors: string[];
}
const runs: AgentRun[] = [];
const orchestratorTools: string[] = [];
let finalText = "";

bus.onEvent((e: TravelEvent) => {
	const open = (agent: string) => [...runs].reverse().find((r) => r.agent === agent && r.end === undefined);
	switch (e.type) {
		case "agent_start":
			runs.push({ agent: e.agent, task: e.task, start: Date.now(), toolCalls: 0, errors: [] });
			log(`▶ ${e.agent} 开始`);
			break;
		case "agent_end": {
			const r = open(e.agent);
			if (r) r.end = Date.now();
			log(`✔ ${e.agent} 完成 (${r ? sec(r.end! - r.start) : "?"})`);
			break;
		}
		case "tool_call":
			if (e.agent === "orchestrator") orchestratorTools.push(e.tool);
			else if (e.tool !== "submit_result") {
				const r = open(e.agent);
				if (r) r.toolCalls++;
			}
			break;
		case "tool_result":
			if (e.isError) {
				open(e.agent)?.errors.push(`${e.tool}: ${(e.error ?? "").split("\n")[0]}`);
				log(`✖ ${e.agent} → ${e.tool}: ${(e.error ?? "").split("\n")[0]?.slice(0, 100)}`);
			}
			break;
		case "text_delta":
			if (e.agent === "orchestrator") finalText += e.delta;
			break;
	}
});

// ---------------- 运行 ----------------
log(`E2E 测试开始, 总时长上限 ${TOTAL_TIMEOUT_S}s`);
const registry = new ToolRegistry().add(...LOCAL_TOOLS);
await registry.loadConfig();
for (const s of registry.status) log(`provider ${s.id}: ${s.status}${s.reason ? ` (${s.reason})` : ` ${s.tools.length} 个工具`}`);

const model = resolveModel();
const store = new SessionStore();
const orchestrator = new TravelOrchestrator(model, buildSpecialists(registry), registry.select(ORCHESTRATOR_TOOL_PATTERNS), store);

type Outcome = "completed" | "timeout" | "error";
let outcome: Outcome = "completed";
let errorMessage: string | undefined;
let deadlineTimer: NodeJS.Timeout | undefined;

const deadline = new Promise<"timeout">((r) => {
	deadlineTimer = setTimeout(() => r("timeout"), TOTAL_TIMEOUT_S * 1000);
});
const chat = orchestrator.chat(QUERY).then(
	() => "done" as const,
	(err: Error) => {
		errorMessage = err.message;
		return "error" as const;
	},
);

const first = await Promise.race([chat, deadline]);
clearTimeout(deadlineTimer);
if (first === "timeout") {
	outcome = "timeout";
	log(`⏱ 超过 ${TOTAL_TIMEOUT_S}s 总时长上限, 中止运行`);
	orchestrator.abort();
	// 等待中止落定 (最多 15s), 保证会话被保存
	await Promise.race([chat, new Promise((r) => setTimeout(r, 15_000))]);
} else if (first === "error") {
	outcome = "error";
}
const elapsed = Date.now() - t0;
await orchestrator.save().catch(() => {});

// ---------------- 报告 ----------------
const issues: string[] = [];
const lines: string[] = [];
const push = (...s: string[]) => lines.push(...s);

const icon = { completed: "✅ 完成", timeout: "⏱ 超时中止", error: "❌ 出错" }[outcome];
push(
	`# E2E 测试报告`,
	"",
	`- 结果: **${icon}**${errorMessage ? ` — ${errorMessage}` : ""}`,
	`- 总耗时: ${sec(elapsed)} (上限 ${TOTAL_TIMEOUT_S}s)`,
	`- 模型: ${model.provider}/${model.id}`,
	`- 会话: sessions/${orchestrator.sessionId}.json`,
	`- 请求: ${QUERY}`,
	"",
	"## 外部服务",
	"| provider | 状态 | 说明 |",
	"|---|---|---|",
	...registry.status.map((s) => `| ${s.id} | ${s.status} | ${s.reason ?? `${s.tools.length} 个工具`} |`),
	"",
	"## Agent 运行",
	`编排者工具调用: ${orchestratorTools.join(" → ") || "(无)"}`,
	"",
	"| agent | 开始 | 耗时 | 工具调用 | 错误 | 状态 |",
	"|---|---|---|---|---|---|",
);
for (const r of runs) {
	const status = r.end ? "完成" : outcome === "timeout" ? "被中止" : "未完成";
	push(`| ${r.agent} | +${sec(r.start - t0)} | ${r.end ? sec(r.end - r.start) : "-"} | ${r.toolCalls} | ${r.errors.length} | ${status} |`);
	if (!r.end) issues.push(`${r.agent} 未完成 (${status})`);
	if (r.toolCalls >= 12) issues.push(`${r.agent} 工具调用 ${r.toolCalls} 次, 偏多`);
}
// 分区作者 (住宿由目的地研究员写, 行程/预算由状态机写)
const SECTION_AUTHORS: Record<SectionKey, string[]> = {
	destination: ["destination"],
	transport: ["transport"],
	accommodation: ["destination"],
	itinerary: ["route-planner"],
	budget: ["budget", "route-planner"],
	review: ["review"],
};

push("", "## 工具统计", "| 工具 | 调用 | 成功 | 失败 | 超时 | 重试 | 平均耗时 | 最大耗时 | 最近错误 |", "|---|---|---|---|---|---|---|---|---|");
for (const [name, s] of [...registry.stats].filter(([, s]) => s.calls > 0).sort((a, b) => b[1].calls - a[1].calls)) {
	push(
		`| ${name} | ${s.calls} | ${s.ok} | ${s.errors} | ${s.timeouts} | ${s.retries} | ${sec(s.totalMs / s.calls)} | ${sec(s.maxMs)} | ${(s.lastError ?? "").split("\n")[0]!.slice(0, 60)} |`,
	);
	if (s.timeouts) issues.push(`${name} 超时 ${s.timeouts} 次`);
	if (s.errors) issues.push(`${name} 失败 ${s.errors} 次: ${(s.lastError ?? "").split("\n")[0]!.slice(0, 80)}`);
}

push("", "## 黑板 / 结构化数据", "| 分区 | 作者 | schema 校验 |", "|---|---|---|");
const req = orchestrator.state.request;
const sameDayTrip = req.startDate && req.endDate && req.startDate === req.endDate;
// 需要用户补充信息 (例如漫展日期) 时, 只调用搜索/确认、尚未 plan_step 是预期行为
const askedForInfo =
	!orchestratorTools.includes("plan_step") && /请提供|请告诉|需要你|确认一下|是否|哪场|活动名称|没查到/.test(finalText);
for (const key of Object.keys(SECTION_SCHEMAS) as SectionKey[]) {
	const sec_ = orchestrator.state.get(key);
	if (!sec_) {
		// 当日往返不需要住宿; 等待用户补充信息时缺失分区也属预期
		const optional = (key === "accommodation" && sameDayTrip) || askedForInfo;
		push(`| ${key} | - | ${optional ? (askedForInfo ? "缺失 (等待用户补充信息)" : "缺失 (当日往返)") : "缺失"} |`);
		if (!optional) issues.push(`${key} 缺失`);
		continue;
	}
	const ok = Value.Check(SECTION_SCHEMAS[key], sec_.data);
	push(`| ${key} | ${sec_.author} | ${ok ? "✅ 通过" : "❌ 不通过"} |`);
	if (!ok) issues.push(`${key} 数据不符合 schema`);
	const allowed = SECTION_AUTHORS[key];
	if (allowed && !allowed.includes(sec_.author)) issues.push(`${key} 作者是 ${sec_.author}, 预期 ${allowed.join("/")}`);
}
if (askedForInfo) push("", "> 本次回复在向用户询问/补充信息, 尚未进入 plan_step; 缺失分区属于预期, 不计为失败。");

// 逐步路线 / 评审
const plan = orchestrator.state.plan;
push("", "## 逐步路线", plan ? `- 阶段: ${plan.phase}` : "- 无 plan (可能没有走 plan_step)");
if (plan) {
	for (const d of plan.days) {
		push(`- 第${d.day}天 ${d.date} (${d.weekday}) ${d.closed ? "已完成" : "未完成"}: ${d.stops.map((s) => `${s.start} ${s.place}`).join(" → ") || "(空)"}`);
	}
	const sightings = plan.days.reduce((n, d) => n + d.stops.filter((s) => s.kind === "sight").length, 0);
	push(`- 景点数: ${sightings}; 已选酒店: ${plan.hotelName ?? "无"}`);
	if (plan.phase !== "done") issues.push(`逐步路线未完成 (phase=${plan.phase})`);
}
const reviewFindings = orchestrator.state.reviewFindings();
push("", "## 评审告警", ...(reviewFindings.length ? reviewFindings.map((f) => `- [${f.severity}] ${f.day ? `第${f.day}天 ` : ""}${f.place ? `${f.place}: ` : ""}${f.issue} — ${f.suggestion}`) : ["- 无"]));
const budget = orchestrator.state.get("budget")?.data.report;
if (budget) {
	push(
		"",
		"## 预算核算 (系统计算)",
		`合计 **${budget.total} ${budget.currency}**${budget.perPerson !== undefined ? `, 人均 ${budget.perPerson}` : ""}` +
			(budget.budget !== undefined ? `, 预算 ${budget.budget}, 剩余 ${budget.remaining}, **${budget.status}**` : ""),
		"",
		Object.entries(budget.byCategory)
			.map(([k, v]) => `${k} ${v}`)
			.join(" · "),
	);
}

let tokenSection = "";
try {
	const sessionPath = resolve(process.cwd(), "sessions", `${orchestrator.sessionId}.json`);
	if (existsSync(sessionPath)) tokenSection = renderTokenTable(summarizeSession(sessionPath));
} catch {
	/* token 统计失败不影响测试报告 */
}
push("", "## Token 消耗", tokenSection || "(无数据)");

push("", "## 最终回复", finalText ? `${finalText.length} 字` : "(无)", "");
if (outcome === "completed" && finalText.length < 200) issues.push("最终回复过短");
if (finalText) push("<details><summary>展开</summary>", "", finalText, "", "</details>");

push("", "## 问题清单", ...(issues.length ? issues.map((i) => `- ${i}`) : ["- 无"]));

const report = lines.join("\n");
const dir = resolve(process.cwd(), "output");
await mkdir(dir, { recursive: true });
const file = join(dir, `e2e-report-${new Date(t0).toISOString().replace(/[-:T]/g, "").slice(0, 14)}.md`);
await writeFile(file, report, "utf-8");

console.log(`\n${report.replace(/<details>[\s\S]*<\/details>/, "(最终回复见报告文件)")}\n`);
console.log(`报告已写入: ${file}`);

// 关闭外部连接; 若有残留句柄 5s 后强制退出
setTimeout(() => process.exit(outcome === "completed" ? 0 : 1), 5000).unref();
await registry.close();
process.exit(outcome === "completed" && issues.length === 0 ? 0 : 1);
