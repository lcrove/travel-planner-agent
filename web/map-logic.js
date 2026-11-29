/**
 * 地图映射逻辑 (纯函数, 浏览器与 Node 测试共用):
 * 把 agent 的工具调用事件翻译为高德 JS API 上的地图动作。
 */
(function (root, factory) {
	const api = factory();
	if (typeof module === "object" && module.exports) module.exports = api;
	else root.MapLogic = api;
})(typeof self !== "undefined" ? self : this, function () {
	/** 高德 MCP 路线工具 → JS API 出行方式 */
	const DIRECTION_TYPES = {
		amap__maps_direction_walking: "walking",
		amap__maps_direction_driving: "driving",
		amap__maps_direction_transit_integrated: "transit",
		amap__maps_bicycling: "riding",
	};
	const TYPE_LABEL = { walking: "步行", driving: "驾车", transit: "公交/地铁", riding: "骑行" };

	/** 'lng,lat' → [lng, lat]; 非坐标返回 null */
	function parseLngLat(s) {
		if (typeof s !== "string") return null;
		const m = s.trim().match(/^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/);
		if (!m) return null;
		const lng = Number(m[1]);
		const lat = Number(m[2]);
		return Math.abs(lng) <= 180 && Math.abs(lat) <= 90 ? [lng, lat] : null;
	}

	/**
	 * 工具调用 → 地图动作
	 * @returns {null | {kind:"route", type, from, to, city?, source} | {kind:"poi", keyword, city?, center?, radius?, source}}
	 */
	function toLiveAction(ev, defaultCity) {
		if (!ev || ev.type !== "tool_call") return null;
		const args = ev.args || {};
		const source = `${ev.agent} → ${ev.tool}`;
		const type = DIRECTION_TYPES[ev.tool];
		if (type) {
			const from = parseLngLat(args.origin);
			const to = parseLngLat(args.destination);
			if (!from || !to) return null;
			const city = type === "transit" ? args.city || defaultCity || undefined : undefined;
			return { kind: "route", type, from, to, city, source };
		}
		if ((ev.tool === "amap__maps_text_search" || ev.tool === "amap__maps_around_search") && args.keywords) {
			const center = parseLngLat(args.location) || undefined;
			return {
				kind: "poi",
				keyword: String(args.keywords),
				city: args.city || (center ? undefined : defaultCity) || undefined,
				center,
				radius: args.radius ? Number(args.radius) : undefined,
				source,
			};
		}
		return null;
	}

	/** 每日路线的途经点: 地名补全城市前缀以提高匹配准确度, 最多 16 个途经点 (起终点另计) */
	function dayRoutePoints(places, city) {
		const pts = places.slice(0, 18).map((p) => ({ keyword: city && !p.includes(city) ? `${city}${p}` : p, city: city || undefined }));
		return pts.length >= 2 ? pts : null;
	}

	const fmtDist = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
	const fmtTime = (s) => (s >= 3600 ? `${Math.floor(s / 3600)} 小时 ${Math.round((s % 3600) / 60)} 分` : `${Math.max(1, Math.round(s / 60))} 分钟`);

	/** 高德 JS API 常见错误码 → 可操作的提示 */
	function explainError(info) {
		const s = String(info || "");
		if (/INVALID_USER_SCODE/.test(s)) return "安全密钥无效: 请检查 AMAP_SECURITY_KEY 是否与 AMAP_JS_KEY 配对";
		if (/USERKEY_PLAT_NOMATCH/.test(s)) return "Key 平台不匹配: 需要 \"Web端(JS API)\" 类型的 Key, 不是 Web服务 Key";
		if (/INVALID_USER_KEY/.test(s)) return "Key 无效: 请检查 AMAP_JS_KEY";
		if (/QUOTA|EXCEEDED/.test(s)) return "调用超出配额或频率限制";
		if (/NO_DATA|no_data/.test(s)) return "未找到可用路线/结果";
		return s || "未知错误";
	}

	return { DIRECTION_TYPES, TYPE_LABEL, parseLngLat, toLiveAction, dayRoutePoints, fmtDist, fmtTime, explainError };
});
