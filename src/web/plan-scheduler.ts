/**
 * 全局规划调度器: 控制同时运行的规划数量, 其余按 FIFO 排队。
 *
 * - 全局并发上限 (默认 2): 受 LLM 与高德限流约束
 * - 每个访客同一时间只能有 1 个规划 (运行中或排队中)
 * - 排队位置通过 SSE 推送给该访客
 * - 单次规划总超时 (默认 10 分钟), 超时自动 abort
 *
 * 调度器只负责排队与计时, 真正的执行由 server 传入 start 回调 (orchestrator.chat)。
 */
import type { VisitorSession } from "./session-manager.js";

export interface QueuedPlan {
	session: VisitorSession;
	text: string;
	/** 提交请求的客户端 IP, 用于按 IP 配额与用量台账 */
	ip: string;
}

export type EnqueueResult =
	| { ok: true; /** 0 表示立即开始, >0 表示排队位置 (1-based) */ position: number; waiting: number }
	| { ok: false; reason: "busy" | "full" };

export interface PlanSchedulerOptions {
	maxConcurrent: number;
	maxQueued: number;
	timeoutMs: number;
	/** 开始执行; 返回的 Promise 在规划结束 (含失败/中止) 后 resolve/reject */
	start: (plan: QueuedPlan) => Promise<void>;
	/** 推送排队位置: position=0 表示已开始 */
	notify: (session: VisitorSession, position: number, waiting: number) => void;
	/** 超时回调 (日志用); 调度器随后会调用 session.orchestrator.abort() */
	onTimeout?: (session: VisitorSession) => void;
	/** 规划结束 (成功/失败/中止/超时) 时回调, 用于记录用量 */
	onFinish?: (plan: QueuedPlan, info: { durationMs: number }) => void;
	onError?: (error: unknown, session: VisitorSession) => void;
}

interface ActivePlan {
	timer: NodeJS.Timeout;
	startedAt: number;
	plan: QueuedPlan;
}

export class PlanScheduler {
	private readonly active = new Map<string, ActivePlan>();
	private readonly queue: QueuedPlan[] = [];

	constructor(private readonly options: PlanSchedulerOptions) {
		if (options.maxConcurrent <= 0) throw new Error("maxConcurrent 必须为正数");
		if (options.maxQueued < 0) throw new Error("maxQueued 不能为负数");
	}

	get activeCount(): number {
		return this.active.size;
	}

	get queuedCount(): number {
		return this.queue.length;
	}

	/** 是否正在运行或排队 (每个访客只允许 1 个) */
	isBusy(visitorId: string): boolean {
		return this.active.has(visitorId) || this.queue.some((p) => p.session.visitorId === visitorId);
	}

	/** 排队信息; 运行中或空闲返回 null */
	queueInfo(visitorId: string): { position: number; waiting: number } | null {
		const index = this.queue.findIndex((p) => p.session.visitorId === visitorId);
		if (index < 0) return null;
		return { position: index + 1, waiting: this.queue.length };
	}

	enqueue(session: VisitorSession, text: string, ip = "unknown"): EnqueueResult {
		const visitorId = session.visitorId;
		if (this.isBusy(visitorId)) return { ok: false, reason: "busy" };

		const plan: QueuedPlan = { session, text, ip };
		if (this.active.size < this.options.maxConcurrent) {
			this.start(plan);
			return { ok: true, position: 0, waiting: this.queue.length };
		}
		if (this.queue.length >= this.options.maxQueued) return { ok: false, reason: "full" };

		this.queue.push(plan);
		this.notifyQueue();
		return { ok: true, position: this.queue.length, waiting: this.queue.length };
	}

	/** 取消排队或标记运行中的规划 (运行中需调用方再 abort orchestrator); 返回取消类型 */
	cancel(visitorId: string): "queued" | "active" | "none" {
		const index = this.queue.findIndex((p) => p.session.visitorId === visitorId);
		if (index >= 0) {
			const [removed] = this.queue.splice(index, 1);
			if (removed) this.options.notify(removed.session, 0, this.queue.length);
			this.notifyQueue();
			return "queued";
		}
		return this.active.has(visitorId) ? "active" : "none";
	}

	/** 清空定时器与队列 (进程退出时使用; 运行中的规划由调用方保存/中止) */
	dispose(): void {
		for (const { timer } of this.active.values()) clearTimeout(timer);
		this.active.clear();
		this.queue.length = 0;
	}

	private start(plan: QueuedPlan): void {
		const visitorId = plan.session.visitorId;
		const timer = setTimeout(() => {
			const current = this.active.get(visitorId);
			if (current?.timer !== timer) return;
			this.options.onTimeout?.(plan.session);
			plan.session.orchestrator.abort();
		}, this.options.timeoutMs);
		timer.unref?.();
		this.active.set(visitorId, { timer, startedAt: Date.now(), plan });

		// position=0 通知前端退出排队态
		this.options.notify(plan.session, 0, this.queue.length);
		Promise.resolve()
			.then(() => this.options.start(plan))
			.catch((err) => this.options.onError?.(err, plan.session))
			.finally(() => this.finish(visitorId));
	}

	private finish(visitorId: string): void {
		const current = this.active.get(visitorId);
		if (!current) return;
		clearTimeout(current.timer);
		this.active.delete(visitorId);
		try {
			this.options.onFinish?.(current.plan, { durationMs: Date.now() - current.startedAt });
		} catch (err) {
			this.options.onError?.(err, current.plan.session);
		}
		this.pump();
	}

	private pump(): void {
		while (this.active.size < this.options.maxConcurrent && this.queue.length > 0) {
			const next = this.queue.shift()!;
			this.start(next);
		}
		// 前面的人开始后, 剩余排队位置会前移
		if (this.queue.length > 0) this.notifyQueue();
	}

	private notifyQueue(): void {
		const waiting = this.queue.length;
		this.queue.forEach((plan, i) => this.options.notify(plan.session, i + 1, waiting));
	}
}
