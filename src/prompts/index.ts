/**
 * 提示词模板加载器。
 * 所有 prompt 都放在 src/prompts 下的 .md 文件里, 使用 {{变量}} 占位符。
 *
 *   orchestrator.md        编排者 system prompt       变量: roster
 *   sub-agent-system.md    子 agent system prompt 外壳 变量: rolePrompt, agentId
 *   sub-agent-task.md      子 agent 每次任务的 user 消息 变量: tripState, task
 *   agents/<id>.md         各专家的角色 prompt
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROMPTS_DIR = dirname(fileURLToPath(import.meta.url));
const cache = new Map<string, string>();

/** 读取模板 (相对 src/prompts, 不含 .md 后缀), 带缓存 */
export function loadPrompt(name: string): string {
	let text = cache.get(name);
	if (text === undefined) {
		text = readFileSync(join(PROMPTS_DIR, `${name}.md`), "utf-8").trim();
		cache.set(name, text);
	}
	return text;
}

/** 读取模板并替换 {{var}}; 缺少变量时报错, 避免把占位符原样发给 LLM */
export function renderPrompt(name: string, vars: Record<string, string> = {}): string {
	return loadPrompt(name).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key: string) => {
		if (!(key in vars)) throw new Error(`prompt "${name}" 缺少变量: ${key}`);
		return vars[key]!;
	});
}

/** 专家角色 prompt: src/prompts/agents/<id>.md */
export const agentPrompt = (id: string) => loadPrompt(`agents/${id}`);
