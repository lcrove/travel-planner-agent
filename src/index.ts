import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { buildSpecialists, ORCHESTRATOR_TOOL_PATTERNS } from "./agents/index.js";
import { resolveModel } from "./config.js";
import { bus } from "./core/events.js";
import { TravelOrchestrator } from "./core/orchestrator.js";
import { SessionStore, type SessionSnapshot } from "./core/session.js";
import { ToolRegistry } from "./integrations/registry.js";
import { createMockModel } from "./mock/mock-llm.js";
import { LOCAL_TOOLS } from "./tools/local.js";
import { STUB_TOOLS } from "./tools/stubs.js";

const argv = process.argv.slice(2);
const mock = argv.includes("--mock");
const argValue = (flag: string) => {
	const i = argv.indexOf(flag);
	return i >= 0 ? argv[i + 1] : undefined;
};
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

// --- 工具 / MCP 接入 ---
const registry = new ToolRegistry().add(...LOCAL_TOOLS);
if (mock) registry.add(...STUB_TOOLS);
else {
	console.log(dim("正在连接外部服务 (mcp.config.json)…"));
	await registry.loadConfig();
}

function printProviders() {
	for (const s of registry.status) {
		const icon = s.status === "connected" ? "✔" : s.status === "skipped" ? "○" : "✖";
		const line = `${icon} ${s.id.padEnd(12)} ${s.status === "connected" ? `${s.tools.length} 个工具` : s.reason}`;
		console.log(s.status === "failed" ? red(line) : dim(line));
	}
}
printProviders();

const model = mock ? createMockModel() : resolveModel();
const specialists = buildSpecialists(registry);
const store = new SessionStore(mock ? "sessions/.mock" : undefined);
const orchestrator = new TravelOrchestrator(model, specialists, registry.select(ORCHESTRATOR_TOOL_PATTERNS), store);

// --- 简单的 CLI 渲染 ---
bus.onEvent((e) => {
	switch (e.type) {
		case "text_delta":
			output.write(e.delta);
			break;
		case "agent_start":
			console.log(cyan(`\n▶ [${e.agent}] ${e.task}`));
			break;
		case "agent_end":
			console.log(cyan(`✔ [${e.agent}] 完成`));
			break;
		case "tool_call":
			console.log(dim(`  · ${e.agent} → ${e.tool}(${JSON.stringify(e.args).slice(0, 100)})`));
			break;
		case "tool_result":
			if (e.isError) console.log(red(`  ✖ ${e.agent} → ${e.tool} 调用失败: ${e.error ?? ""}`));
			break;
	}
});

async function shutdown(code = 0) {
	await orchestrator.save().catch(() => {});
	await registry.close();
	process.exit(code);
}

const fmtTime = (t: number) => new Date(t).toLocaleString("zh-CN", { hour12: false });

async function printSessions() {
	const list = await store.list();
	if (!list.length) return console.log(dim("(暂无会话)"));
	list.slice(0, 20).forEach((s, i) => {
		const cur = s.id === orchestrator.sessionId ? cyan(" ← 当前") : "";
		console.log(`${String(i + 1).padStart(2)}. ${s.title}  ${dim(`${s.turns} 轮 · ${fmtTime(s.updatedAt)} · ${s.id}`)}${cur}`);
	});
}

/** 按 id 或 /sessions 列表中的序号加载 */
async function loadSession(ref: string) {
	let id = ref;
	if (/^\d{1,3}$/.test(ref)) {
		const s = (await store.list())[Number(ref) - 1];
		if (!s) throw new Error(`没有序号为 ${ref} 的会话`);
		id = s.id;
	}
	const snap = await store.load(id);
	orchestrator.restore(snap);
	printRestored(snap);
}

function printRestored(snap: SessionSnapshot) {
	const sections = Object.keys(snap.trip.sections);
	console.log(cyan(`↺ 已恢复会话「${snap.title}」`) + dim(` (${snap.id}, ${fmtTime(snap.updatedAt)})`));
	if (snap.model.id !== model.id) console.log(dim(`  原会话模型 ${snap.model.provider}/${snap.model.id}, 当前使用 ${model.provider}/${model.id}`));
	console.log(dim(`  需求: ${JSON.stringify(snap.trip.request)}`));
	console.log(dim(`  已完成: ${sections.join(", ") || "(无)"}`));
	const last = [...snap.messages].reverse().find((m) => m.role === "assistant" && m.content.some((c) => c.type === "text"));
	if (last?.role === "assistant") {
		const text = last.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
		console.log(dim(`  上次回复: ${text.slice(0, 120).replace(/\s+/g, " ")}${text.length > 120 ? "…" : ""}`));
	}
}

console.log(`\n🧳 旅游规划 multi-agent  (model: ${model.provider}/${model.id})`);
console.log(dim("输入旅行需求开始规划。/state 黑板 · /tools 工具 · /sessions 会话列表 · /load <序号|id> 恢复 · /new 新会话 · /exit 退出\n"));

if (mock) {
	const demo = "12 月 5 日到 7 日和女朋友从上海去杭州, 12 月 6 日参加杭州漫展, 预算 4000, 喜欢历史和美食";
	console.log(`> ${demo}`);
	await orchestrator.chat(demo);
	console.log(`\n\n${dim(JSON.stringify(orchestrator.state.toJSON(), null, 2))}`);
	console.log(dim(`\n会话已保存: ${store.dir}/${orchestrator.sessionId}.json`));
	await shutdown();
}

// --resume 恢复最近会话, --session <id> 恢复指定会话
try {
	const sid = argValue("--session") ?? (argv.includes("--resume") ? (await store.latest())?.id : undefined);
	if (argv.includes("--resume") && !sid) console.log(dim("(没有可恢复的会话, 已新建)"));
	if (sid) await loadSession(sid);
} catch (err) {
	console.error(red(`恢复会话失败: ${(err as Error).message}`));
}

const rl = createInterface({ input, output });
rl.on("close", () => void shutdown()); // Ctrl+D / stdin 结束
process.on("SIGINT", () => orchestrator.abort());
while (true) {
	const line = (await rl.question("\n> ")).trim();
	if (!line) continue;
	if (line === "/exit") break;
	try {
		if (line === "/state") {
			console.log(JSON.stringify(orchestrator.state.toJSON(), null, 2));
		} else if (line === "/tools") {
			printProviders();
			for (const s of specialists) console.log(`${cyan(s.id)}: ${s.tools.map((t) => t.name).join(", ") || "(无)"}`);
		} else if (line === "/sessions") {
			await printSessions();
		} else if (line.startsWith("/load")) {
			const ref = line.split(/\s+/)[1];
			if (!ref) console.log(dim("用法: /load <序号|会话id>, 先用 /sessions 查看"));
			else await loadSession(ref);
		} else if (line === "/new") {
			await orchestrator.save();
			orchestrator.reset();
			console.log(cyan(`已新建会话 ${orchestrator.sessionId}`));
		} else {
			await orchestrator.chat(line);
			console.log();
		}
	} catch (err) {
		console.error(`\n❌ ${(err as Error).message}`);
	}
}
rl.close();
await shutdown();
