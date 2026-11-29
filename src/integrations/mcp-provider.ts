import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { compactText } from "./result.js";
import { toolName, type HttpProviderConfig, type StdioProviderConfig, type ToolProvider } from "./types.js";

const require = createRequire(import.meta.url);

/** 把本地 npm 包的 bin 解析为绝对路径 */
function resolvePackageBin(pkg: string): string {
	const pkgJsonPath = require.resolve(`${pkg}/package.json`);
	const pkgJson = require(pkgJsonPath) as { bin?: string | Record<string, string> };
	const bin = typeof pkgJson.bin === "string" ? pkgJson.bin : Object.values(pkgJson.bin ?? {})[0];
	if (!bin) throw new Error(`包 ${pkg} 没有声明 bin`);
	return join(dirname(pkgJsonPath), bin);
}

/** 通用 MCP 客户端: 连接 stdio / streamable-http server, 把其工具包装成 pi AgentTool */
export class McpProvider implements ToolProvider {
	private client?: Client;

	constructor(
		readonly id: string,
		private config: StdioProviderConfig | HttpProviderConfig,
		private maxResultChars: number,
	) {}

	get description() {
		return this.config.description ?? this.id;
	}

	private createTransport(): Transport {
		const c = this.config;
		if (c.type === "http") {
			return new StreamableHTTPClientTransport(new URL(c.url), { requestInit: { headers: c.headers } });
		}
		const command = c.package ? process.execPath : c.command;
		const args = c.package ? [resolvePackageBin(c.package), ...(c.args ?? [])] : (c.args ?? []);
		if (!command) throw new Error(`stdio provider ${this.id} 需要 package 或 command`);
		return new StdioClientTransport({
			command,
			args,
			env: { ...(process.env as Record<string, string>), ...c.env },
			stderr: "ignore",
		});
	}

	async connect(): Promise<AgentTool<any>[]> {
		this.client = new Client({ name: "travel-planner-agent", version: "0.1.0" });
		await this.client.connect(this.createTransport());
		const { tools } = await this.client.listTools();
		const prefix = this.config.toolPrefix ?? this.id;
		return tools.map((t) => this.wrap(prefix, t));
	}

	private wrap(prefix: string, t: { name: string; description?: string; inputSchema: Record<string, unknown> }): AgentTool<any> {
		const client = this.client!;
		const maxChars = this.maxResultChars;
		return {
			name: toolName(prefix, t.name),
			label: `${prefix}:${t.name}`,
			description: `[${this.description}] ${t.description ?? ""}`.trim(),
			// pi-ai 的校验器支持原始 JSON Schema, 直接透传 MCP 的 inputSchema
			parameters: { type: "object", properties: {}, ...t.inputSchema } as any,
			async execute(_id, params, signal) {
				const res = await client.callTool({ name: t.name, arguments: params as Record<string, unknown> }, undefined, {
					signal,
				});
				const blocks = (res.content as Array<{ type: string; text?: string }>) ?? [];
				const text = blocks
					.filter((b) => b.type === "text" && b.text)
					.map((b) => compactText(b.text!, { maxChars }))
					.join("\n");
				if (res.isError) throw new Error(text || `${t.name} 调用失败`);
				return { content: [{ type: "text", text: text || "(无结果)" }], details: { provider: prefix, tool: t.name } };
			},
		};
	}

	async close() {
		await this.client?.close().catch(() => {});
	}
}
