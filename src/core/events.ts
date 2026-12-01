import { EventEmitter } from "node:events";
import type { SectionKey } from "./trip-state.js";

/** 行程的一个版本 (每次 itinerary 分区更新产生一个), 前端据此在高德地图上绘制每日路线并对比变化 */
export interface ItineraryVersion {
	version: number;
	at: number;
	city?: string;
	days: {
		day: number;
		date: string;
		places: string[];
		added: string[];
		removed: string[];
	}[];
}

/** 跨 agent 的统一事件, 方便 CLI / Web UI 订阅展示 */
export type TravelEvent =
	| { type: "agent_start"; agent: string; task: string }
	| { type: "agent_end"; agent: string; summary: string }
	| { type: "tool_call"; agent: string; tool: string; args: unknown; id?: string }
	| { type: "tool_result"; agent: string; tool: string; isError: boolean; error?: string; id?: string }
	| { type: "text_delta"; agent: string; delta: string }
	| { type: "state_update"; key: SectionKey | "request" }
	| { type: "run_status"; status: "running" | "idle" | "error" | "aborted"; error?: string }
	| { type: "plan"; versions: ItineraryVersion[] };

export class TravelEventBus extends EventEmitter {
	constructor() {
		super();
		this.setMaxListeners(100);
	}
	emitEvent(e: TravelEvent) {
		this.emit("event", e);
	}
	onEvent(fn: (e: TravelEvent) => void) {
		this.on("event", fn);
		return () => this.off("event", fn);
	}
}

/**
 * 进程级默认总线 (CLI / e2e 使用)。
 * Web 服务为每个访客创建独立的 TravelEventBus 并注入 orchestrator / TripState,
 * 避免不同访客的 SSE 收到彼此的事件。
 */
export const bus = new TravelEventBus();
