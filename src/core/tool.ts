import type { AgentTool, AgentToolResult } from "@mariozechner/pi-agent-core";
import type { Static, TSchema } from "@mariozechner/pi-ai";

/** 简化 AgentTool 定义: execute 只需返回 JSON 数据, 自动序列化给 LLM */
export function defineTool<P extends TSchema, D = unknown>(spec: {
	name: string;
	label: string;
	description: string;
	parameters: P;
	run: (params: Static<P>, signal?: AbortSignal) => Promise<D> | D;
	/** true 固定终止; 函数形式可按本次结果决定 (如 plan_step 在 done 时终止) */
	terminate?: boolean | ((data: D) => boolean);
	/** 校验前修正原始参数 (如模型把对象序列化成了字符串) */
	prepareArguments?: (args: unknown) => Static<P>;
}): AgentTool<P, D> {
	return {
		name: spec.name,
		label: spec.label,
		description: spec.description,
		parameters: spec.parameters,
		prepareArguments: spec.prepareArguments,
		async execute(_id, params, signal): Promise<AgentToolResult<D>> {
			const data = await spec.run(params, signal);
			const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
			const terminate = typeof spec.terminate === "function" ? spec.terminate(data) : spec.terminate;
			return { content: [{ type: "text", text }], details: data, terminate };
		},
	};
}
