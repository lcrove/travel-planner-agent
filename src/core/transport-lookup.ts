/**
 * 交通列表模式: 代码先查好两端车次/航班与余票, LLM 只从列表挑选。
 *
 * 和 candidates/hotel 分支一致: 检索交给代码 (可并行、无 LLM), 语义取舍交给模型 (1 轮、不调用工具)。
 * 这样 transport 的 LLM 上下文不再随每次工具结果累积, 也避免模型反复换时间窗查询。
 */

export interface TransportOption {
	mode: "train" | "flight";
	number: string;
	from: string;
	to: string;
	/** YYYY-MM-DD HH:mm */
	departAt: string;
	/** YYYY-MM-DD HH:mm */
	arriveAt: string;
	durationMin?: number;
	/** 每人价格 (CNY) */
	price?: number;
	availability?: string;
	seatClass?: string;
	direct?: boolean;
	bookingUrl?: string;
	source: "fliggy" | "12306";
}

interface FliggyTransportItem {
	mode?: unknown;
	number?: unknown;
	from?: unknown;
	to?: unknown;
	departAt?: unknown;
	arriveAt?: unknown;
	durationMin?: unknown;
	price?: unknown;
	availability?: unknown;
	seatClass?: unknown;
	direct?: unknown;
	bookingUrl?: unknown;
}

const DATE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const hhmm = (s: string) => s.slice(11, 16);
const minutesOf = (t: string) => {
	const [h, m] = t.split(":").map(Number);
	return (h ?? 0) * 60 + (m ?? 0);
};

function plusOneDay(date: string): string {
	const d = new Date(`${date}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + 1);
	return d.toISOString().slice(0, 10);
}

/** 飞猪 details.items → TransportOption[] (只接受单段直达) */
export function fromFliggyItems(items: unknown[] | undefined): TransportOption[] {
	if (!Array.isArray(items)) return [];
	const out: TransportOption[] = [];
	for (const raw of items) {
		const it = raw as FliggyTransportItem;
		const number = typeof it.number === "string" ? it.number.trim() : "";
		const departAt = typeof it.departAt === "string" ? it.departAt : "";
		const arriveAt = typeof it.arriveAt === "string" ? it.arriveAt : "";
		if (!number || !DATE_TIME.test(departAt) || !DATE_TIME.test(arriveAt)) continue;
		out.push({
			mode: it.mode === "flight" ? "flight" : "train",
			number,
			from: typeof it.from === "string" ? it.from : "",
			to: typeof it.to === "string" ? it.to : "",
			departAt,
			arriveAt,
			durationMin: typeof it.durationMin === "number" ? it.durationMin : undefined,
			price: typeof it.price === "number" ? it.price : undefined,
			seatClass: typeof it.seatClass === "string" ? it.seatClass : undefined,
			direct: it.direct !== false,
			bookingUrl: typeof it.bookingUrl === "string" ? it.bookingUrl : undefined,
			source: "fliggy",
		});
	}
	return out;
}

/** 12306 get-tickets 的文本 → TransportOption[] (二等座优先, 取可售座席的价格/余票) */
export function parseRailTickets(text: string | undefined, date: string | undefined): TransportOption[] {
	if (!text || !date) return [];
	const HEADER = /^([A-Z]\d+)\s+(.+?)\(telecode:\w+\)\s*->\s*(.+?)\(telecode:\w+\)\s+(\d{1,2}:\d{2})\s*->\s*(\d{1,2}:\d{2})\s+历时：(\d{1,2}):(\d{2})/;
	const SEAT = /^- (.+?):\s*(有票|无票|剩余\s*\d+\s*张票)\s+([\d.]+)\s*元/;
	const PREFERRED = ["二等座", "一等座", "硬卧", "软卧", "硬座", "无座", "商务座", "特等座", "优选一等座"];

	const out: TransportOption[] = [];
	let current: { number: string; from: string; to: string; dep: string; arr: string; durationMin: number; seats: { name: string; status: string; price: number }[] } | undefined;
	const flush = () => {
		if (!current) return;
		const { number, from, to, dep, arr, durationMin, seats } = current;
		const available = PREFERRED.map((n) => seats.find((s) => s.name === n)).find((s) => s && s.status !== "无票");
		const seat = available ?? seats.find((s) => s.name === "二等座") ?? seats[0];
		const dateOfArrival = minutesOf(arr) < minutesOf(dep) ? plusOneDay(date) : date;
		out.push({
			mode: "train",
			number,
			from,
			to,
			departAt: `${date} ${dep}`,
			arriveAt: `${dateOfArrival} ${arr}`,
			durationMin,
			price: seat?.price,
			availability: seat?.status,
			seatClass: seat?.name,
			direct: true,
			source: "12306",
		});
		current = undefined;
	};

	for (const line of text.split(/\r?\n/)) {
		const h = line.match(HEADER);
		if (h) {
			flush();
			current = { number: h[1]!, from: h[2]!, to: h[3]!, dep: h[4]!.padStart(5, "0"), arr: h[5]!.padStart(5, "0"), durationMin: Number(h[6]) * 60 + Number(h[7]), seats: [] };
			continue;
		}
		const s = line.match(SEAT);
		if (s && current) current.seats.push({ name: s[1]!, status: s[2]!.replace(/\s+/g, ""), price: Number(s[3]) });
	}
	flush();
	return out;
}

/** 12306 站码结果 → 两座城市的站码 */
export function parseStationCodes(text: string | undefined, fromCity: string, toCity: string): { from?: string; to?: string } {
	if (!text) return {};
	try {
		const obj = JSON.parse(text) as Record<string, { station_code?: string } | string>;
		const codeOf = (v: { station_code?: string } | string | undefined) => (typeof v === "string" ? v : v?.station_code);
		const find = (city: string) => {
			const direct = codeOf(obj[city]);
			if (direct) return direct;
			const hit = Object.entries(obj).find(([k]) => k.includes(city) || city.includes(k));
			return hit ? codeOf(hit[1]) : undefined;
		};
		return { from: find(fromCity), to: find(toCity) };
	} catch {
		return {};
	}
}

/** 合并飞猪/12306: 同一车次保留 12306 的余票和价格, 保留飞猪的预订链接 */
export function mergeTransportOptions(...groups: TransportOption[][]): TransportOption[] {
	const map = new Map<string, TransportOption>();
	for (const group of groups) {
		for (const o of group) {
			if (!o.number || !DATE_TIME.test(o.departAt) || !DATE_TIME.test(o.arriveAt)) continue;
			const key = `${o.mode}:${o.number.toUpperCase()}`;
			const prev = map.get(key);
			if (!prev) {
				map.set(key, { ...o });
				continue;
			}
			map.set(key, {
				...prev,
				...o,
				availability: o.availability ?? prev.availability,
				price: o.price ?? prev.price,
				bookingUrl: prev.bookingUrl ?? o.bookingUrl,
				seatClass: o.seatClass ?? prev.seatClass,
				source: o.availability ? o.source : prev.source,
			});
		}
	}
	return [...map.values()];
}

/**
 * 给 LLM 的选项: 去程按时刻 + 最快 + 最便宜混合; 返程优先 14:00 之后。
 * 不直接取前 N 个, 避免全部是清晨车次或漏掉最快的方案。
 */
export function selectOptionsForPrompt(options: TransportOption[], direction: "out" | "ret", maxTrains = 8, maxFlights = 4): TransportOption[] {
	let list = options.filter((o) => DATE_TIME.test(o.departAt));
	if (direction === "ret") {
		const afternoon = list.filter((o) => hhmm(o.departAt) >= "15:00");
		if (afternoon.length >= 2) list = afternoon;
	}
	// 有余票标记时优先可售选项; 只剩一两个可售时仍保留全部, 避免列表为空
	const available = list.filter((o) => o.availability !== "无票");
	if (available.length >= 2) list = available;
	const pick = (arr: TransportOption[], max: number) => {
		const chosen = new Map<string, TransportOption>();
		const key = (o: TransportOption) => `${o.mode}:${o.number}`;
		const byTime = [...arr].sort((a, b) => a.departAt.localeCompare(b.departAt));
		for (const o of byTime.slice(0, Math.ceil(max / 2))) chosen.set(key(o), o);
		const byFast = arr.filter((o) => o.durationMin !== undefined).sort((a, b) => a.durationMin! - b.durationMin!);
		for (const o of byFast.slice(0, Math.floor(max / 4))) chosen.set(key(o), o);
		const byPrice = arr.filter((o) => o.price !== undefined).sort((a, b) => a.price! - b.price!);
		for (const o of byPrice.slice(0, Math.floor(max / 4))) chosen.set(key(o), o);
		for (const o of byTime) {
			if (chosen.size >= max) break;
			chosen.set(key(o), o);
		}
		return [...chosen.values()].sort((a, b) => a.departAt.localeCompare(b.departAt));
	};
	const trains = list.filter((o) => o.mode === "train");
	const flights = list.filter((o) => o.mode === "flight");
	return [...pick(trains, maxTrains), ...pick(flights, maxFlights)];
}

export interface TransportLookupRequest {
	origin?: string;
	destination?: string;
	startDate?: string;
	endDate?: string;
	travelers?: number;
	budget?: number;
	currency?: string;
	preferences?: string[];
}

/** 生成列表模式的 transport 任务文本 (不含预订链接, 由代码在提交后补齐) */
export function renderTransportLookupTask(req: TransportLookupRequest, outbound: TransportOption[], ret: TransportOption[]): string {
	const line = (o: TransportOption) => {
		const kind = o.mode === "train" ? "火车" : "航班";
		const parts = [
			`- ${o.number} | ${kind} | ${o.from} ${o.departAt} → ${o.to} ${o.arriveAt}`,
			o.durationMin !== undefined ? `${o.durationMin}分` : undefined,
			o.direct === false ? "中转" : "直达",
			o.seatClass,
			o.price !== undefined ? `¥${o.price}/人` : "价格待确认",
			o.availability,
		].filter(Boolean);
		return parts.join(" | ");
	};
	const group = (opts: TransportOption[]) => {
		if (!opts.length) return ["(无可用选项)"];
		const trains = opts.filter((o) => o.mode === "train");
		const flights = opts.filter((o) => o.mode === "flight");
		return [
			...(trains.length ? ["火车:", ...trains.map(line)] : []),
			...(flights.length ? ["航班:", ...flights.map(line)] : []),
		];
	};
	return [
		"[mode:transport] [source:list]",
		`为下面行程选择往返大交通。系统已查好两端车次/航班, **只从列表挑选, 不要调用任何工具**; 编号、站点、时刻、价格原样照抄。`,
		`- 出发地: ${req.origin ?? "(未提供)"}; 目的地: ${req.destination ?? "(未提供)"}`,
		`- 日期: ${req.startDate ?? "?"} 至 ${req.endDate ?? "?"}; 人数: ${req.travelers ?? 1}; 预算: ${req.budget ?? "未设置"} ${req.currency ?? "CNY"}`,
		`- 偏好: ${(req.preferences ?? []).join("、") || "未指定"}`,
		`- 去程到达时间会作为第 1 天起点; 返程会用来倒推最后一天结束时间。`,
		`- 返程优先 15:00 之后发车 (尽量 16:00-19:00); 去程优先上午到达、直达、价格合适。`,
		`- outbound / return 各选 1 个, alternatives 给 1~2 个 (必须来自列表); 日期必须与行程一致。`,
		"",
		`## 去程 (${req.startDate ?? "?"})`,
		...group(outbound),
		"",
		`## 返程 (${req.endDate ?? "?"})`,
		...group(ret),
	].join("\n");
}
