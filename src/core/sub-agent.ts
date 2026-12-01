import { Agent, type AgentTool } from "@mariozechner/pi-agent-core";
import { Type, type Model, type TSchema } from "@mariozechner/pi-ai";
import { getApiKey, thinkingFor } from "../config.js";
import { renderPrompt } from "../prompts/index.js";
import { SECTION_SCHEMAS } from "./schemas.js";
import { defineTool } from "./tool.js";
import { renderBudgetTable, type SectionDataMap, type SectionKey, type TripState } from "./trip-state.js";
import { sumMessageUsage, type UsageTotals } from "./usage.js";

/** 一个专家子 agent 的静态定义 */
export interface SubAgentSpec {
	id: string;
	name: string;
	/** 给编排者看的能力描述, 决定何时委派给它 */
	description: string;
	/** 结果写入黑板的哪个分区 (同时决定 submit_result.data 的 schema) */
	section: SectionKey;
	/** 角色 prompt, 来自 src/prompts/agents/<id>.md */
	systemPrompt: string;
	tools: AgentTool<any>[];
	/** 该专家运行总时长上限 (ms), 默认 SUBAGENT_TIMEOUT_MS */
	timeoutMs?: number;
	/** 超过该轮数时要求立即提交 (默认 12) */
	softTurnLimit?: number;
	/** 超过该轮数仍未提交则中止 (默认 16) */
	hardTurnLimit?: number;
	/** 单次运行允许的外部工具调用次数 (不含 submit_result); 达到后强制要求提交 */
	maxToolCalls?: number;
	/** 需要读写黑板的工具, 每次运行时按当前 TripState 创建 */
	contextTools?: (state: TripState) => AgentTool<any>[];
}

export interface SubAgentRunResult {
	agent: string;
	summary: string;
	/** 运行指标: 用于区分耗时是 LLM 推理还是工具调用 */
	metrics: { turns: number; toolCalls: number; toolMs: number; durationMs: number; usage: UsageTotals };
}

/**
 * 单次调用的提交约定: 同一个专家在不同 mode 下可以提交不同 schema 并写入不同分区。
 * 例如目的地研究员选景点时写 destination, 日终选酒店时写 accommodation。
 */
export interface SubmissionSpec {
	section: SectionKey;
	schema: TSchema;
	finalize?: (state: TripState, summary: string, data: unknown) => string;
}

const MAX_SUBMIT_REMINDERS = 2;
/** 超过该轮数时通过 steer 要求子 agent 立即提交, 防止在无结果的查询上反复重试 */
const SOFT_TURN_LIMIT = 12;
/** 超过该轮数仍未提交则中止 */
const HARD_TURN_LIMIT = 16;
/** 单个子 agent 运行总时长上限 (ms), 超时中止 */
const SUBAGENT_TIMEOUT_MS = Number(process.env.SUBAGENT_TIMEOUT_MS) || 5 * 60_000;

/**
 * 每次委派都新建一个 pi Agent (上下文隔离, 不污染编排者的上下文),
 * 子 agent 通过 submit_result 工具把结构化结果写入共享黑板并结束运行。
 * submit_result.data 按 SECTION_SCHEMAS 严格校验, 不合法时 pi 会把校验错误回传给 LLM 重试。
 */
export async function runSubAgent(
	spec: SubAgentSpec,
	task: string,
	ctx: {
		model: Model<any>;
		state: TripState;
		signal?: AbortSignal;
		submission?: SubmissionSpec;
		/** 按 agent 裁剪后的上下文; 不传则用完整黑板 (delegate 场景) */
		contextText?: string;
		/** 完整对话/提交数据写到这里 (由 RoutePlanner 记录每一步) */
		transcriptPath?: string;
		/** 本次运行的外部工具预算, 覆盖 spec.maxToolCalls (例如数据已在任务里给出时设为 0) */
		maxToolCalls?: number;
	},
): Promise<SubAgentRunResult> {
	let submitted: string | undefined;
	const dataSchema = (ctx.submission?.schema ?? SECTION_SCHEMAS[spec.section]) as TSchema;

	const submitTool = defineTool({
		name: "submit_result",
		label: "提交结果",
		description:
			"完成任务后调用, 提交给编排者的最终结果。summary 只写要点 (不超过 300 字); data 必须是符合 schema 的对象 (不要只传数组/字符串)。调用成功后本次任务结束。",
		parameters: Type.Object({
			summary: Type.String({ description: "面向用户的中文结论摘要 (Markdown)" }),
			data: dataSchema,
		}),
		terminate: true,
		// 部分模型会把嵌套对象作为 JSON 字符串传入, 校验前先解析
		prepareArguments: (raw) => {
			const args = { ...(raw as Record<string, unknown>) };
			if (typeof args.data === "string") {
				try {
					args.data = JSON.parse(args.data);
				} catch {
					/* 保持原样, 交给 schema 校验报错 */
				}
			}
			return args as never;
		},
		run: ({ summary, data }) => {
			const finalize = ctx.submission?.finalize ?? ((state: TripState, s: string, d: unknown) => finalizeSection(spec, state, s, d));
			submitted = finalize(ctx.state, summary, data);
			return "已提交";
		},
	});

	let externalToolCalls = 0;
	const maxToolCalls = ctx.maxToolCalls ?? spec.maxToolCalls;
	const agent = new Agent({
		initialState: {
			systemPrompt: renderPrompt("sub-agent-system", {
				rolePrompt: spec.systemPrompt,
				agentId: spec.id,
				toolList: [...spec.tools, ...(spec.contextTools?.(ctx.state) ?? [])].map((t) => `- ${t.name}`).join("\n") || "(无外部工具)",
			}),
			model: ctx.model,
			thinkingLevel: thinkingFor(spec.id),
			tools: [...spec.tools, ...(spec.contextTools?.(ctx.state) ?? []), submitTool],
		},
		getApiKey,
		// 外部查询预算: 小模型容易反复查坐标/路线; 达到上限后强制回到 submit_result
		beforeToolCall: async ({ toolCall }) => {
			if (toolCall.name === "submit_result" || maxToolCalls === undefined) return undefined;
			if (externalToolCalls >= maxToolCalls) {
				return {
					block: true,
					reason: `外部工具调用已达 ${maxToolCalls} 次上限。请停止继续查询, 基于已有信息立即调用 submit_result; 缺失的数据合理估算并在 summary 中注明。`,
				};
			}
			externalToolCalls++;
			return undefined;
		},
	});

	const startedAt = Date.now();
	const softTurnLimit = spec.softTurnLimit ?? SOFT_TURN_LIMIT;
	const hardTurnLimit = spec.hardTurnLimit ?? HARD_TURN_LIMIT;
	let turns = 0;
	let truncations = 0;
	let toolCalls = 0;
	let toolMs = 0;
	const toolStarted = new Map<string, number>();
	agent.subscribe((e) => {
		// 输出达到 maxTokens 被截断 (常见于 summary 过长): 要求精简后重新提交
		if (e.type === "message_end" && e.message.role === "assistant" && e.message.stopReason === "length" && !submitted) {
			truncations++;
			agent.followUp({
				role: "user",
				content: "你上一次输出过长被截断了。请重新调用 submit_result: summary 精简到 800 字以内 (只写要点), 详细内容放在 data 中, data 必须完整。",
				timestamp: Date.now(),
			});
		}
		if (e.type === "turn_end") {
			turns++;
			if (!submitted) {
				if (turns === softTurnLimit) {
					agent.steer({
						role: "user",
						content: "已达到查询次数上限。请停止继续查询, 立即基于已获得的信息调用 submit_result; 缺失的数据请合理估算并在 summary 中注明。",
						timestamp: Date.now(),
					});
				}
				if (turns >= hardTurnLimit) agent.abort();
			}
		}
		if (e.type === "tool_execution_start" && e.toolName !== "submit_result") {
			toolCalls++;
			toolStarted.set(e.toolCallId, Date.now());
		}
		if (e.type === "tool_execution_start") {
			ctx.state.bus.emitEvent({ type: "tool_call", agent: spec.id, tool: e.toolName, args: e.args, id: e.toolCallId });
		}
		if (e.type === "tool_execution_end" && e.toolName !== "submit_result") {
			const started = toolStarted.get(e.toolCallId);
			if (started) toolMs += Date.now() - started;
		}
		if (e.type === "tool_execution_end") {
			const error = e.isError ? resultText(e.result) : undefined;
			ctx.state.bus.emitEvent({ type: "tool_result", agent: spec.id, tool: e.toolName, isError: e.isError, error, id: e.toolCallId });
		}
	});

	const onAbort = () => agent.abort();
	ctx.signal?.addEventListener("abort", onAbort);
	let timedOut = false;
	const timeoutMs = spec.timeoutMs ?? SUBAGENT_TIMEOUT_MS;
	const timer = setTimeout(() => {
		timedOut = true;
		agent.abort();
	}, timeoutMs);

	ctx.state.bus.emitEvent({ type: "agent_start", agent: spec.id, task });
	try {
		await agent.prompt(renderPrompt("sub-agent-task", { tripState: ctx.contextText ?? ctx.state.render(), task }));
		// 模型直接用文本作答而没提交时, 提醒它按 schema 提交
		for (let i = 0; !submitted && i < MAX_SUBMIT_REMINDERS && !agent.state.errorMessage && !ctx.signal?.aborted && !timedOut && turns < hardTurnLimit; i++) {
			await agent.prompt("你还没有调用 submit_result。请基于以上结果, 按 schema 调用 submit_result 提交 summary 和结构化 data。");
		}
	} finally {
		clearTimeout(timer);
		ctx.signal?.removeEventListener("abort", onAbort);
	}

	if (!submitted) {
		const reason = timedOut
			? `运行超过 ${Math.round(timeoutMs / 1000)}s 仍未提交, 已超时中止`
			: turns >= hardTurnLimit
				? `超过 ${hardTurnLimit} 轮仍未提交, 已中止`
				: truncations
					? `输出连续 ${truncations} 次超出 maxTokens 被截断`
					: agent.state.errorMessage;
		const message = reason ?? "未能提交符合 schema 的结构化结果";
		await dumpTranscript(spec.id, agent, ctx.transcriptPath, { task, error: message }).catch(() => {});
		ctx.state.bus.emitEvent({ type: "agent_end", agent: spec.id, summary: `❌ ${message}` });
		const failure = new Error(`[${spec.id}] ${message}`) as Error & { usage?: UsageTotals };
		failure.usage = sumMessageUsage(agent.state.messages);
		throw failure;
	}

	if (ctx.transcriptPath) await dumpTranscript(spec.id, agent, ctx.transcriptPath, { task, summary: submitted }).catch(() => {});
	ctx.state.bus.emitEvent({ type: "agent_end", agent: spec.id, summary: submitted });
	return {
		agent: spec.id,
		summary: submitted,
		metrics: { turns, toolCalls, toolMs, durationMs: Date.now() - startedAt, usage: sumMessageUsage(agent.state.messages) },
	};
}

/** 写入黑板; 预算分区的固定支出始终由代码核算, 模型只提供可支配预算的分配与建议 */
function finalizeSection(spec: SubAgentSpec, state: TripState, summary: string, data: unknown): string {
	if (spec.section === "budget") {
		const d = data as SectionDataMap["budget"];
		const report = state.budgetReport(d.allocation);
		const full = `${summary}

${renderBudgetTable(report)}`;
		state.write("budget", spec.id, full, { lines: state.draftCostLines(), report, allocation: report.allocation, suggestions: d.suggestions });
		return full;
	}
	state.write(spec.section, spec.id, summary, data as never);
	return summary;
}

function resultText(result: unknown): string {
	const content = (result as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
	return content.map((c) => c.text ?? "").join("").slice(0, 200);
}

/**
 * 导出完整对话。成功时由 RoutePlanner 指定 output/steps/<session>/... 路径;
 * 失败时若没指定则落到 output/agent-logs/<agent>-<time>.json, 便于排查。
 */
async function dumpTranscript(agentId: string, agent: Agent, file?: string, extra: Record<string, unknown> = {}) {
	const { mkdir, writeFile } = await import("node:fs/promises");
	const { dirname, join, resolve } = await import("node:path");
	const target = file ?? join(resolve(process.cwd(), "output", "agent-logs"), `${agentId}-${new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14)}.json`);
	await mkdir(dirname(target), { recursive: true });
	await writeFile(
		target,
		JSON.stringify(
			{ agent: agentId, at: Date.now(), systemPrompt: agent.state.systemPrompt, messages: agent.state.messages, ...extra },
			null,
			1,
		),
		"utf-8",
	);
}
