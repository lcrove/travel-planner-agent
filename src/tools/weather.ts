/**
 * 天气 / 气候工具 (数据源 Open-Meteo, 免费无需 key)。
 * - 出行日期在 16 天内: 尝试实时预报 (api.open-meteo.com), 失败自动降级为气候统计
 * - 更远的日期: 用过去 N 年同期逐日历史数据 (archive-api.open-meteo.com) 计算气候常态
 */
import { Type } from "@mariozechner/pi-ai";
import { defineTool } from "../core/tool.js";

const GEO_URL = "https://geocoding-api.open-meteo.com/v1/search";
const ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive";
const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const DAILY = "temperature_2m_max,temperature_2m_min,precipitation_sum";
const DAY_MS = 86_400_000;

interface Daily {
	time: string[];
	temperature_2m_max: (number | null)[];
	temperature_2m_min: (number | null)[];
	precipitation_sum: (number | null)[];
}

async function getJson<T>(url: string, timeoutMs: number, signal?: AbortSignal): Promise<T> {
	const s = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
	const res = await fetch(url, { signal: s });
	if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
	return (await res.json()) as T;
}

const geoCache = new Map<string, { name: string; lat: number; lon: number; admin?: string }>();

async function geocode(city: string, signal?: AbortSignal) {
	const hit = geoCache.get(city);
	if (hit) return hit;
	const q = new URLSearchParams({ name: city, count: "1", language: "zh" });
	const json = await getJson<{ results?: Array<{ name: string; latitude: number; longitude: number; admin1?: string; country?: string }> }>(
		`${GEO_URL}?${q}`,
		10_000,
		signal,
	);
	const r = json.results?.[0];
	if (!r) throw new Error(`找不到城市: ${city}, 可改传 location 坐标`);
	const geo = { name: r.name, lat: r.latitude, lon: r.longitude, admin: [r.country, r.admin1].filter(Boolean).join(" ") };
	geoCache.set(city, geo);
	return geo;
}

const parse = (s: string) => new Date(`${s}T00:00:00Z`);
const fmt = (d: Date) => d.toISOString().slice(0, 10);
const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);
const nums = (xs: (number | null)[]) => xs.filter((x): x is number => typeof x === "number");

function clothingAdvice(low: number | null, high: number | null): string {
	if (low === null || high === null) return "";
	const mean = (low + high) / 2;
	if (mean < 0) return "严寒: 羽绒服、保暖内衣、帽子手套";
	if (mean < 8) return "寒冷: 羽绒服或厚大衣 + 毛衣";
	if (mean < 15) return "凉: 外套/风衣 + 薄毛衣, 早晚加衣";
	if (mean < 22) return "舒适: 长袖 + 薄外套";
	if (mean < 28) return "温暖: 短袖为主, 备薄外套";
	return "炎热: 轻薄透气衣物, 注意防晒补水";
}

function summarize(d: Daily) {
	const highs = nums(d.temperature_2m_max);
	const lows = nums(d.temperature_2m_min);
	const rain = nums(d.precipitation_sum);
	const avgHigh = avg(highs);
	const avgLow = avg(lows);
	return {
		avgHighC: avgHigh,
		avgLowC: avgLow,
		maxC: highs.length ? Math.max(...highs) : null,
		minC: lows.length ? Math.min(...lows) : null,
		rainyDayRatio: rain.length ? Math.round((rain.filter((x) => x >= 1).length / rain.length) * 100) / 100 : null,
		avgDailyPrecipMm: avg(rain),
		clothing: clothingAdvice(avgLow, avgHigh),
	};
}

async function forecast(lat: number, lon: number, start: string, end: string, signal?: AbortSignal) {
	const q = new URLSearchParams({ latitude: `${lat}`, longitude: `${lon}`, daily: DAILY, timezone: "Asia/Shanghai", start_date: start, end_date: end });
	const json = await getJson<{ daily: Daily }>(`${FORECAST_URL}?${q}`, 8_000, signal);
	const d = json.daily;
	return {
		source: "forecast" as const,
		summary: summarize(d),
		days: d.time.map((t, i) => ({ date: t, highC: d.temperature_2m_max[i], lowC: d.temperature_2m_min[i], precipMm: d.precipitation_sum[i] })),
	};
}

async function climate(lat: number, lon: number, start: string, end: string, years: number, signal?: AbortSignal) {
	const s = parse(start);
	const e = parse(end);
	const thisYear = new Date().getUTCFullYear();
	// 取最近 N 个 "同期已完整结束" 的年份
	const lastYear = parse(`${thisYear}${end.slice(4)}`).getTime() < Date.now() - 7 * DAY_MS ? thisYear : thisYear - 1;
	const yearShift = (d: Date, y: number) => {
		const c = new Date(d);
		c.setUTCFullYear(c.getUTCFullYear() - (s.getUTCFullYear() - y));
		return c;
	};
	const results = await Promise.all(
		Array.from({ length: years }, (_, i) => lastYear - i).map(async (y) => {
			const q = new URLSearchParams({
				latitude: `${lat}`,
				longitude: `${lon}`,
				start_date: fmt(yearShift(s, y)),
				end_date: fmt(yearShift(e, y)),
				daily: DAILY,
				timezone: "Asia/Shanghai",
			});
			const json = await getJson<{ daily: Daily }>(`${ARCHIVE_URL}?${q}`, 20_000, signal);
			return { year: y, daily: json.daily };
		}),
	);
	const merged: Daily = { time: [], temperature_2m_max: [], temperature_2m_min: [], precipitation_sum: [] };
	for (const r of results) {
		merged.time.push(...r.daily.time);
		merged.temperature_2m_max.push(...r.daily.temperature_2m_max);
		merged.temperature_2m_min.push(...r.daily.temperature_2m_min);
		merged.precipitation_sum.push(...r.daily.precipitation_sum);
	}
	return {
		source: "climate" as const,
		basis: `${results.at(-1)!.year}-${results[0]!.year} 年同期 (${start.slice(5)} ~ ${end.slice(5)}) 共 ${merged.time.length} 天历史观测`,
		summary: summarize(merged),
		byYear: results.map((r) => ({ year: r.year, ...summarize(r.daily) })).map(({ clothing, ...rest }) => rest),
	};
}

export const getWeatherOutlook = defineTool({
	name: "get_weather_outlook",
	label: "天气/气候",
	description:
		"查询出行期间的天气: 16 天内返回预报, 更远的日期基于过去多年同期历史数据给出气候常态 (平均高低温、降雨概率、穿衣建议)。适用于任何出行日期",
	parameters: Type.Object({
		city: Type.String({ description: "城市名, 如 杭州 / 京都" }),
		startDate: Type.String({ description: "YYYY-MM-DD" }),
		endDate: Type.Optional(Type.String({ description: "YYYY-MM-DD, 默认与 startDate 相同" })),
		location: Type.Optional(Type.String({ description: "可选坐标 '经度,纬度', 城市名有歧义时使用" })),
		years: Type.Optional(Type.Number({ description: "气候统计年数, 默认 5", minimum: 1, maximum: 10 })),
	}),
	run: async ({ city, startDate, endDate = startDate, location, years = 5 }, signal) => {
		if (parse(endDate) < parse(startDate)) throw new Error("endDate 早于 startDate");
		if ((parse(endDate).getTime() - parse(startDate).getTime()) / DAY_MS > 30) throw new Error("单次最多查询 31 天");

		let geo: { name: string; lat: number; lon: number; admin?: string };
		if (location) {
			const [lon, lat] = location.split(",").map(Number);
			if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error(`location 格式应为 '经度,纬度': ${location}`);
			geo = { name: city, lat: lat!, lon: lon! };
		} else geo = await geocode(city, signal);

		const daysAhead = (parse(endDate).getTime() - Date.now()) / DAY_MS;
		const place = { city: geo.name, region: geo.admin, lat: geo.lat, lon: geo.lon };
		let fallbackReason: string | undefined;
		if (daysAhead <= 15 && parse(startDate).getTime() >= Date.now() - DAY_MS) {
			try {
				return { place, ...(await forecast(geo.lat, geo.lon, startDate, endDate, signal)) };
			} catch (err) {
				fallbackReason = `预报接口不可用 (${(err as Error).message.slice(0, 60)}), 已改用气候统计`;
			}
		}
		return {
			place,
			...(await climate(geo.lat, geo.lon, startDate, endDate, years, signal)),
			note: fallbackReason ?? "出行日期超出预报范围, 以下为历史同期气候统计, 仅供参考, 临近出发请再查预报",
		};
	},
});
