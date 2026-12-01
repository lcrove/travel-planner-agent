/**
 * Web 多访客会话容器。
 *
 * 每个访客 (HttpOnly Cookie) 拥有独立的 orchestrator、行程版本 tracker 与事件总线;
 * SSE 客户端只挂在自己的访客会话上, 因此不同访客看不到彼此的事件、快照与会话列表。
 *
 * - 懒创建: 首次访问时创建
 * - 空闲淘汰: 默认 30 分钟无活动且不在规划中
 * - 实例上限: 达到上限时先淘汰空闲会话, 仍满则拒绝新访客
 */
import type { ServerResponse } from "node:http";
import type { TravelEventBus } from "../core/events.js";
import type { TravelOrchestrator } from "../core/orchestrator.js";
import type { ItineraryTracker } from "./itinerary-tracker.js";

export interface VisitorSession {
	readonly visitorId: string;
	readonly bus: TravelEventBus;
	readonly orchestrator: TravelOrchestrator;
	readonly tracker: ItineraryTracker;
	/** 该访客当前打开的 SSE 连接 */
	readonly clients: Set<ServerResponse>;
	lastActiveAt: number;
	/** 取消事件订阅并结束剩余 SSE 连接 */
	dispose(): void;
}

export type VisitorSessionFactory = (visitorId: string) => VisitorSession;

/**
 * 会话归属校验。旧会话没有 ownerId: 仅允许本机直接访问时兼容;
 * 经反向代理的访客一律视为无归属旧会话不可见, 避免代理后 IP 被误判为本机。
 */
export function canAccessSession(ownerId: string | undefined, visitorId: string, directLocal: boolean): boolean {
	if (!ownerId) return directLocal;
	return ownerId === visitorId;
}

export class WebSessionManager {
	private readonly sessions = new Map<string, VisitorSession>();

	constructor(
		private readonly factory: VisitorSessionFactory,
		private readonly options: {
			idleMs: number;
			maxSessions: number;
			/** 额外判定会话是否忙 (例如正在排队); 忙时不回收 */
			isBusy?: (session: VisitorSession) => boolean;
			/** 回收前回调 (例如从调度队列中移除) */
			onRemove?: (session: VisitorSession) => void;
		},
	) {}

	get size(): number {
		return this.sessions.size;
	}

	/** 读取并续期; 不存在时返回 undefined */
	get(visitorId: string): VisitorSession | undefined {
		const session = this.sessions.get(visitorId);
		if (session) session.lastActiveAt = Date.now();
		return session;
	}

	/** 懒创建; 达到实例上限且无法淘汰时返回 undefined (调用方应返回 503) */
	getOrCreate(visitorId: string): VisitorSession | undefined {
		const existing = this.get(visitorId);
		if (existing) return existing;

		const now = Date.now();
		this.sweep(now);
		if (this.sessions.size >= this.options.maxSessions) return undefined;

		const session = this.factory(visitorId);
		session.lastActiveAt = now;
		this.sessions.set(visitorId, session);
		return session;
	}

	/** 仅供心跳/关停遍历; 不续期 */
	all(): IterableIterator<VisitorSession> {
		return this.sessions.values();
	}

	/** 淘汰空闲会话; 正在规划中的会话不会被回收 */
	sweep(now = Date.now()): number {
		let removed = 0;
		for (const [id, session] of this.sessions) {
			if (session.orchestrator.running || this.options.isBusy?.(session)) continue;
			if (now - session.lastActiveAt < this.options.idleMs) continue;
			this.remove(id);
			removed++;
		}
		return removed;
	}

	remove(visitorId: string): boolean {
		const session = this.sessions.get(visitorId);
		if (!session) return false;
		this.sessions.delete(visitorId);
		this.options.onRemove?.(session);
		void session.orchestrator.save().catch(() => {});
		for (const client of session.clients) {
			try {
				client.end();
			} catch {
				/* 连接可能已断开 */
			}
		}
		session.clients.clear();
		session.dispose();
		return true;
	}

	disposeAll(): void {
		for (const id of [...this.sessions.keys()]) this.remove(id);
	}
}
