/**
 * 各专家 submit_result.data 的严格 schema。
 * pi 会在工具执行前按 schema 校验参数, 不合法时把错误回传给 LLM 让其修正重试,
 * 因此下游 (行程编排、预算计算) 可以放心依赖这些字段。
 */
import { Type, type Static } from "@mariozechner/pi-ai";

const Money = (description: string) => Type.Number({ minimum: 0, description: `${description} (CNY)` });
const LngLat = Type.String({ pattern: "^-?\\d+(\\.\\d+)?,-?\\d+(\\.\\d+)?$", description: "坐标 '经度,纬度'" });
const DateStr = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "YYYY-MM-DD" });
const DateTime = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$", description: "YYYY-MM-DD HH:mm" });
const Time = Type.String({ pattern: "^\\d{2}:\\d{2}$", description: "HH:mm" });

// ---------- destination ----------
export const Attraction = Type.Object({
	name: Type.String(),
	category: Type.Optional(Type.String({ description: "如 历史古迹/博物馆/自然风光" })),
	location: Type.Optional(LngLat),
	suggestedHours: Type.Number({ minimum: 0, description: "建议游玩时长 (小时)" }),
	ticketPrice: Money("每人门票, 免费填 0"),
	openHours: Type.Optional(Type.String({ description: "开放时间, 如 09:00-17:00" })),
	closedOn: Type.Optional(Type.Array(Type.String(), { description: "闭馆日, 如 ['周一']" })),
	reservation: Type.Optional(Type.String({ description: "预约要求" })),
	priority: Type.Union([Type.Literal("must"), Type.Literal("recommended"), Type.Literal("optional")]),
	entrances: Type.Optional(Type.Array(LngLat, { description: "系统填写: 大景区的多个出入口坐标, 无需提供" })),
});

export const Food = Type.Object({
	name: Type.String({ description: "菜品或餐厅" }),
	area: Type.Optional(Type.String()),
	avgCostPerPerson: Type.Optional(Money("人均")),
});

export const WeatherInfo = Type.Object({
	source: Type.Union([Type.Literal("forecast"), Type.Literal("climate"), Type.Literal("knowledge")]),
	summary: Type.String(),
	avgHighC: Type.Optional(Type.Number()),
	avgLowC: Type.Optional(Type.Number()),
	rainyDayRatio: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
});

export const DestinationData = Type.Object({
	attractions: Type.Array(Attraction, { minItems: 1 }),
	foods: Type.Array(Food),
	weather: WeatherInfo,
	tips: Type.Optional(Type.Array(Type.String())),
});

/**
 * 逐步路线的 destination 模式:
 *  - stop-first: 整个行程的第一站，同时补齐天气/美食 (destination 分区需要它们才能通过 schema)
 *  - stop:       后续选下一站；endDay=true 表示今天不再安排景点
 *  - day-end:    日终选酒店或车站 (酒店信息可选，首次选酒店时必须给)
 */
export const StopFirstData = Type.Object({
	attraction: Attraction,
	weather: WeatherInfo,
	foods: Type.Array(Food),
	tips: Type.Optional(Type.Array(Type.String())),
	reason: Type.String({ description: "为什么把它作为第一站 (从车站出发的动线考虑)" }),
});

export const StopPickData = Type.Object({
	attraction: Type.Optional(Attraction),
	endDay: Type.Optional(Type.Boolean({ description: "今天剩下的时间不够再安排一个景点时为 true" })),
	reason: Type.String(),
});

/**
 * batch 模式: 一次性给出整个行程的候选景点池 (+ 天气/美食), 由代码按坐标/时间排程。
 * 坐标可以不填, 代码会批量地理编码。
 */
export const CandidatesData = Type.Object({
	attractions: Type.Array(Attraction, { minItems: 2, description: "候选景点池, 按推荐度从高到低" }),
	weather: WeatherInfo,
	foods: Type.Array(Food),
	tips: Type.Optional(Type.Array(Type.String())),
});

// ---------- transport ----------
export const Segment = Type.Object({
	mode: Type.Union([Type.Literal("train"), Type.Literal("flight"), Type.Literal("bus"), Type.Literal("car"), Type.Literal("other")]),
	number: Type.String({ description: "车次/航班号" }),
	from: Type.String({ description: "出发站/机场" }),
	to: Type.String({ description: "到达站/机场" }),
	departAt: DateTime,
	arriveAt: DateTime,
	pricePerPerson: Money("每人票价"),
	seatClass: Type.Optional(Type.String()),
	availability: Type.Optional(Type.String({ description: "余票情况" })),
	bookingUrl: Type.Optional(Type.String()),
});

export const TransportData = Type.Object({
	outbound: Segment,
	return: Type.Optional(Segment),
	alternatives: Type.Optional(Type.Array(Segment)),
});

// ---------- accommodation ----------
export const Hotel = Type.Object({
	name: Type.String(),
	pricePerNight: Money("每间每晚"),
	type: Type.Optional(Type.String({ description: "酒店/民宿/客栈, 档次" })),
	address: Type.Optional(Type.String()),
	location: Type.Optional(LngLat),
	bookingUrl: Type.Optional(Type.String()),
});

export const AccommodationData = Type.Object({
	area: Type.String({ description: "推荐住宿区域" }),
	checkIn: DateStr,
	checkOut: DateStr,
	nights: Type.Integer({ minimum: 0 }),
	rooms: Type.Integer({ minimum: 1, description: "房间数" }),
	recommended: Hotel,
	alternatives: Type.Optional(Type.Array(Hotel)),
});

/** 日终选择: 酒店或车站；首次选酒店时给 hotel，后续复用已有住宿 */
export const HotelChoice = Type.Object({
	area: Type.String({ description: "推荐住宿区域" }),
	recommended: Hotel,
	alternatives: Type.Optional(Type.Array(Hotel)),
});

export const DayEndData = Type.Object({
	endAt: Type.Union([Type.Literal("hotel"), Type.Literal("station")]),
	hotel: Type.Optional(HotelChoice),
	reason: Type.String(),
});

// ---------- itinerary ----------
export const ItineraryItem = Type.Object({
	start: Time,
	end: Type.Optional(Time),
	place: Type.String(),
	activity: Type.String(),
	kind: Type.Union([
		Type.Literal("sight"),
		Type.Literal("meal"),
		Type.Literal("transit"),
		Type.Literal("hotel"),
		Type.Literal("free"),
	]),
	transport: Type.Optional(Type.String({ description: "到达该地点的交通方式与耗时" })),
	costPerPerson: Type.Optional(Money("该项人均花费 (门票/餐费/市内交通)")),
});

export const ItineraryData = Type.Object({
	days: Type.Array(
		Type.Object({
			day: Type.Integer({ minimum: 1 }),
			date: DateStr,
			theme: Type.Optional(Type.String()),
			items: Type.Array(ItineraryItem, { minItems: 1 }),
		}),
		{ minItems: 1 },
	),
});

// ---------- route leg ----------
/** 行程规划师每次只提交一段 A→B 的通行，可附带途中餐食 */
export const MealStop = Type.Object({
	place: Type.String(),
	location: Type.Optional(LngLat),
	start: Time,
	end: Time,
	costPerPerson: Money("人均餐费"),
	note: Type.Optional(Type.String()),
});

export const LegData = Type.Object({
	mode: Type.Union([Type.Literal("walk"), Type.Literal("transit"), Type.Literal("driving"), Type.Literal("train"), Type.Literal("other")]),
	minutes: Type.Integer({ minimum: 0, description: "从当前地点到目标地点的总时间 (含用餐)" }),
	transitMinutes: Type.Optional(Type.Integer({ minimum: 0, description: "纯通行时间, 不含用餐; 有 meal 时用它把通行和用餐拆开" })),
	distanceKm: Type.Optional(Type.Number({ minimum: 0 })),
	costPerPerson: Type.Optional(Money("人均市内交通费, 免费填 0")),
	detail: Type.Optional(Type.String({ description: "路线摘要, 如 '地铁1号线 3站 + 步行 400m'" })),
	arriveAt: Time,
	meal: Type.Optional(MealStop),
});

// ---------- budget ----------
export const CostLine = Type.Object({
	category: Type.Union([
		Type.Literal("交通"),
		Type.Literal("住宿"),
		Type.Literal("门票"),
		Type.Literal("餐饮"),
		Type.Literal("市内交通"),
		Type.Literal("购物"),
		Type.Literal("其他"),
	]),
	name: Type.String(),
	unitPrice: Money("单价"),
	quantity: Type.Number({ minimum: 0 }),
	estimated: Type.Optional(Type.Boolean({ description: "是否为估算 (非查询所得价格)" })),
});

/** 大模型对可支配预算 (总预算 − 大交通 − 住宿 − 应急金) 的分配建议 */
export const BudgetAllocation = Type.Object({
	category: Type.Union([Type.Literal("门票"), Type.Literal("餐饮"), Type.Literal("市内交通"), Type.Literal("购物"), Type.Literal("其他")]),
	amount: Money("该类别建议总额 (全部人数、全部天数合计)"),
	note: Type.String({ description: "怎么花, 如 '正餐人均 60~80, 小吃另计'" }),
});

export const BudgetData = Type.Object({
	allocation: Type.Optional(Type.Array(BudgetAllocation)),
	suggestions: Type.Optional(Type.Array(Type.String())),
});

/** 最终预算审计: 固定支出由代码核算, 模型分配剩余可支配预算并给建议 */
export const BudgetAuditData = Type.Object({
	allocation: Type.Array(BudgetAllocation, { description: "可支配预算的分配, 合计不得超过可支配金额" }),
	suggestions: Type.Array(Type.String()),
});

// ---------- review ----------
export const ReviewFinding = Type.Object({
	severity: Type.Union([Type.Literal("info"), Type.Literal("warning"), Type.Literal("critical")]),
	day: Type.Optional(Type.Integer({ minimum: 1 })),
	place: Type.Optional(Type.String()),
	issue: Type.String({ description: "问题 (简短)" }),
	suggestion: Type.String({ description: "建议 (不自动执行)" }),
});

export const ReviewData = Type.Object({
	findings: Type.Array(ReviewFinding),
});

export type DestinationData = Static<typeof DestinationData>;
export type TransportData = Static<typeof TransportData>;
export type AccommodationData = Static<typeof AccommodationData>;
export type ItineraryData = Static<typeof ItineraryData>;
export type BudgetData = Static<typeof BudgetData>;
export type CostLine = Static<typeof CostLine>;
export type StopFirstData = Static<typeof StopFirstData>;
export type StopPickData = Static<typeof StopPickData>;
export type DayEndData = Static<typeof DayEndData>;
export type CandidatesData = Static<typeof CandidatesData>;
export type HotelChoice = Static<typeof HotelChoice>;
export type LegData = Static<typeof LegData>;
export type BudgetAuditData = Static<typeof BudgetAuditData>;
export type BudgetAllocation = Static<typeof BudgetAllocation>;
export type ReviewFinding = Static<typeof ReviewFinding>;
export type ReviewData = Static<typeof ReviewData>;
export type Attraction = Static<typeof Attraction>;
export type Segment = Static<typeof Segment>;

export const SECTION_SCHEMAS = {
	destination: DestinationData,
	transport: TransportData,
	accommodation: AccommodationData,
	itinerary: ItineraryData,
	budget: BudgetData,
	review: ReviewData,
} as const;
