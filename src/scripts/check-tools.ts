/**
 * 外部服务连通性自检: npm run tools [-- --call]
 * 列出每个 provider 的连接状态与工具; 加 --call 会对每个已连接 provider 做一次真实调用冒烟测试。
 */
import "dotenv/config";
import { ToolRegistry } from "../integrations/registry.js";
import { LOCAL_TOOLS } from "../tools/local.js";

const SMOKE: Record<string, Record<string, unknown>> = {
	"fliggy__search_train": { origin: "上海", destination: "杭州" },
	"rail12306__get-station-code-of-citys": { citys: "上海|杭州" },
	"amap__maps_weather": { city: "杭州" },
	"convert_currency": { amount: 100, from: "JPY", to: "CNY" },
	"get_current_date": {},
};

const registry = await new ToolRegistry().add(...LOCAL_TOOLS).loadConfig();
for (const s of registry.status) {
	console.log(`\n[${s.status}] ${s.id} — ${s.description}${s.reason ? `\n  原因: ${s.reason}` : ""}`);
	for (const t of s.tools) console.log(`  - ${t}`);
}

if (process.argv.includes("--call")) {
	console.log("\n=== 冒烟测试 ===");
	for (const [name, args] of Object.entries(SMOKE)) {
		const tool = registry.get(name);
		if (!tool) {
			console.log(`- ${name}: 跳过 (未连接)`);
			continue;
		}
		try {
			const r = await tool.execute("smoke", args as any);
			const text = r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
			console.log(`✔ ${name}: ${text.slice(0, 160).replace(/\s+/g, " ")}…`);
		} catch (err) {
			console.log(`✖ ${name}: ${(err as Error).message.slice(0, 200)}`);
		}
	}
}
await registry.close();
