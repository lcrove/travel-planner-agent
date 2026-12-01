/**
 * 会话持久化: 把编排者的对话记录 (agent.state.messages) 与共享黑板 (TripState) 存为 JSON。
 * 子 agent 每次委派都是临时上下文, 其产出已写入黑板, 因此无需单独保存。
 *
 * 文件: sessions/<id>.json   (id = 时间戳 + 随机后缀, 按字典序即时间序)
 */
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { TripStateJSON } from "./trip-state.js";

export const SESSION_VERSION = 1;

export type RunStatus = "idle" | "running" | "completed" | "aborted" | "error" | "interrupted";

/** 最近一次规划的运行状态; 持久化后用于识别进程重启导致的中断 */
export interface RunState {
	status: RunStatus;
	startedAt?: number;
	endedAt?: number;
	error?: string;
}

export interface SessionSnapshot {
	version: number;
	id: string;
	title: string;
	createdAt: number;
	updatedAt: number;
	model: { provider: string; id: string };
	/** 会话归属 (Web 访客 id); 旧版本会话没有此字段 */
	ownerId?: string;
	/** 最近一次规划状态; 旧版本会话没有此字段 */
	runtime?: RunState;
	messages: AgentMessage[];
	trip: TripStateJSON;
}

export interface SessionInfo {
	id: string;
	title: string;
	updatedAt: number;
	turns: number;
	ownerId?: string;
}

/**
 * Orchestrator 需要的会话存储能力。
 * 开源版用文件 SessionStore; 落地项目用 PostgreSQL 实现, 不需要继承该类。
 */
export interface SessionStoreLike {
	save(snapshot: SessionSnapshot): Promise<void>;
	load(id: string): Promise<SessionSnapshot>;
	list(filter?: { ownerId?: string; includeUnowned?: boolean }): Promise<SessionInfo[]>;
	latest(): Promise<SessionInfo | undefined>;
	remove(id: string): Promise<void>;
}

export function newSessionId(): string {
	const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14); // yyyyMMddHHmmss
	return `${ts}-${randomBytes(3).toString("hex")}`;
}

export class SessionStore {
	readonly dir: string;

	constructor(dir = resolve(process.cwd(), "sessions")) {
		this.dir = dir;
	}

	private file(id: string) {
		if (!/^[\w-]+$/.test(id)) throw new Error(`非法会话 id: ${id}`);
		return join(this.dir, `${id}.json`);
	}

	/** 原子写入: 先写临时文件再 rename, 避免中途崩溃损坏会话 */
	async save(snapshot: SessionSnapshot): Promise<void> {
		await mkdir(this.dir, { recursive: true });
		const target = this.file(snapshot.id);
		const tmp = `${target}.tmp`;
		await writeFile(tmp, JSON.stringify(snapshot), "utf-8");
		await rename(tmp, target);
	}

	async load(id: string): Promise<SessionSnapshot> {
		const raw = JSON.parse(await readFile(this.file(id), "utf-8")) as SessionSnapshot;
		if (raw.version !== SESSION_VERSION) throw new Error(`不支持的会话版本: ${raw.version}`);
		return raw;
	}

	/**
	 * 列出会话。Web 多会话模式下传 ownerId 只返回该访客的会话;
	 * includeUnowned 仅用于本机直接访问时兼容阶段 B 之前产生的旧会话。
	 */
	async list(filter?: { ownerId?: string; includeUnowned?: boolean }): Promise<SessionInfo[]> {
		let files: string[];
		try {
			files = (await readdir(this.dir)).filter((f) => f.endsWith(".json"));
		} catch {
			return [];
		}
		const infos = await Promise.all(
			files.map(async (f): Promise<SessionInfo | undefined> => {
				try {
					const s = await this.load(f.slice(0, -5));
					return {
						id: s.id,
						title: s.title,
						updatedAt: s.updatedAt,
						turns: s.messages.filter((m) => m.role === "user").length,
						ownerId: s.ownerId,
					};
				} catch {
					return undefined;
				}
			}),
		);
		let out = infos.filter((x): x is SessionInfo => !!x);
		if (filter?.ownerId) {
			out = out.filter((s) => s.ownerId === filter.ownerId || (filter.includeUnowned === true && !s.ownerId));
		}
		return out.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	async latest(): Promise<SessionInfo | undefined> {
		return (await this.list())[0];
	}

	async remove(id: string) {
		await rm(this.file(id), { force: true });
	}
}
