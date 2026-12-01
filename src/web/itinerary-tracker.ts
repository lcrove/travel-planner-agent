/**
 * ItineraryTracker: 跟踪行程 (itinerary 分区) 的版本变化。
 *
 * itinerary 每次更新生成一个新版本, 与上一版本对比每天的地点增删,
 * 通过 bus 广播 { type: "plan" }。前端 (高德 JS API) 据此绘制每日路线并展示里程/耗时变化。
 */
import { bus as globalBus, type ItineraryVersion, type TravelEvent, type TravelEventBus } from "../core/events.js";
import type { ItineraryData } from "../core/schemas.js";
import type { TripState } from "../core/trip-state.js";

export class ItineraryTracker {
	versions: ItineraryVersion[] = [];
	private unsubscribe: () => void;

	constructor(
		private getState: () => TripState,
		private readonly bus: TravelEventBus = globalBus,
	) {
		this.unsubscribe = this.bus.onEvent((e: TravelEvent) => {
			if (e.type === "state_update" && e.key === "itinerary") this.record();
		});
	}

	/** 切换/新建会话时清空; 若当前黑板已有行程则作为 v1 */
	reset() {
		this.versions = [];
		if (this.getState().get("itinerary")) this.record();
		else this.emit();
	}

	dispose() {
		this.unsubscribe();
	}

	private record() {
		const state = this.getState();
		const data = state.get("itinerary")?.data;
		if (!data) return;
		this.versions.push(diffVersion(data, this.versions.at(-1), state.request.destination));
		this.emit();
	}

	private emit() {
		this.bus.emitEvent({ type: "plan", versions: this.versions });
	}
}

export function diffVersion(data: ItineraryData, prev: ItineraryVersion | undefined, city?: string): ItineraryVersion {
	return {
		version: (prev?.version ?? 0) + 1,
		at: Date.now(),
		city,
		days: data.days.map((d) => {
			const places = dayPlaces(d);
			const before = prev?.days.find((p) => p.day === d.day);
			return {
				day: d.day,
				date: d.date,
				places,
				added: before ? places.filter((p) => !before.places.includes(p)) : [],
				removed: before ? before.places.filter((p) => !places.includes(p)) : [],
			};
		}),
	};
}

/** 一天中需要上地图的地点 (景点/餐饮/酒店), 去掉括号注释与相邻重复 */
export function dayPlaces(d: ItineraryData["days"][number]): string[] {
	const out: string[] = [];
	for (const it of d.items) {
		if (it.kind === "transit" || it.kind === "free") continue;
		const name = it.place.split(/[（(]/)[0]!.trim();
		if (name && out.at(-1) !== name) out.push(name);
	}
	return out;
}
