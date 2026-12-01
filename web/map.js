/**
 * 高德 JS API 2.0 地图 (嵌入网页)。
 *  - live(action): 规划过程中实时绘制 agent 查询的路线 / 地点 (最新优先, 不积压)
 *  - showDay(version, day): 绘制某版本某天的行程路线 (驾车串联: 起点 → 途经点 → 终点)
 *  - calcDay(version, day): 只计算里程/耗时不绘制 (用于和上一版本对比)
 * 每日路线按内容 (城市 + 地点序列) 缓存里程/耗时/路线几何, 并持久化到 localStorage:
 * 切换天数/版本、刷新页面、新版本中未变化的天都直接用缓存绘制, 不再重复调用高德服务。
 * 安全密钥通过服务端 /_AMapService 代理附加, 不出现在浏览器中。
 */
(function () {
	const L = window.MapLogic;
	const PLUGINS = ["AMap.Driving", "AMap.Walking", "AMap.Transfer", "AMap.Riding", "AMap.PlaceSearch", "AMap.Scale", "AMap.ToolBar"];

	const escapeHtml = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

	/** 路线点抽稀: 相邻点距离过近 (约 15m) 时跳过, 减小缓存体积 */
	function simplify(path) {
		const out = [];
		for (const p of path) {
			const last = out.at(-1);
			if (!last || Math.abs(p[0] - last[0]) + Math.abs(p[1] - last[1]) > 0.00015) out.push([+p[0].toFixed(6), +p[1].toFixed(6)]);
		}
		const tail = path.at(-1);
		if (tail && out.at(-1) !== tail) out.push([+tail[0].toFixed(6), +tail[1].toFixed(6)]);
		return out;
	}

	/**
	 * 每日路线缓存: 内存 Map + localStorage 持久化 (只持久化成功结果, 错误只留在内存, 刷新后可重试)。
	 * 按最近使用淘汰, 最多保留 MAX 条。
	 */
	class RouteCache {
		static STORE = "travel-route-cache-v1";
		static MAX = 120;
		constructor() {
			this.mem = new Map();
			try {
				for (const [k, v] of JSON.parse(localStorage.getItem(RouteCache.STORE) || "[]")) this.mem.set(k, v);
			} catch {}
		}
		get(key) {
			return this.mem.get(key);
		}
		has(key) {
			return this.mem.has(key);
		}
		set(key, value) {
			this.mem.delete(key);
			this.mem.set(key, value);
			while (this.mem.size > RouteCache.MAX) this.mem.delete(this.mem.keys().next().value);
			this.persist();
		}
		persist() {
			const ok = [...this.mem].filter(([, v]) => !v.error);
			try {
				localStorage.setItem(RouteCache.STORE, JSON.stringify(ok));
			} catch {
				// 配额不足: 丢掉较旧的一半再试
				try {
					localStorage.setItem(RouteCache.STORE, JSON.stringify(ok.slice(Math.floor(ok.length / 2))));
				} catch {}
			}
		}
	}

	class TravelMap {
		constructor(el, { onStatus, onLog }) {
			this.el = el;
			this.onStatus = onStatus;
			this.onLog = onLog;
			this.ready = false;
			this.routeCache = new RouteCache(); // 内容 key -> { distance, time, path, points } | { error }
			this.inflight = new Map(); // 内容 key -> Promise, 并发请求同一路线时只查一次
			this.pending = null;
			this.busy = false;
			this.layers = [];
			this.logSeq = 0;
		}

		/** 加载 JS API 并创建地图 */
		async init(config) {
			if (!config.amapKey) {
				this.onStatus("disabled", "未配置 AMAP_JS_KEY (高德 Web端 JS API Key), 地图不可用");
				return;
			}
			this.onStatus("loading", "正在加载高德地图…");
			if (config.amapServiceHost) window._AMapSecurityConfig = { serviceHost: config.amapServiceHost };
			try {
				await new Promise((resolve, reject) => {
					const s = document.createElement("script");
					s.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(config.amapKey)}&plugin=${PLUGINS.join(",")}`;
					s.onload = resolve;
					s.onerror = () => reject(new Error("JS API 脚本加载失败 (网络或 Key 问题)"));
					document.head.appendChild(s);
				});
				this.map = new AMap.Map(this.el, { zoom: 11, viewMode: "2D", resizeEnable: true });
				this.map.addControl(new AMap.Scale());
				this.map.addControl(new AMap.ToolBar({ position: "RT" }));
				this.calc = new AMap.Driving({ policy: AMap.DrivingPolicy.LEAST_TIME }); // 无 map: 只计算
				this.ready = true;
				this.onStatus("ready", config.amapServiceHost ? "" : "未配置 AMAP_SECURITY_KEY: 新版 Key 的路线/搜索服务可能无法使用");
			} catch (err) {
				this.onStatus("error", err.message);
			}
		}

		/** 清除当前绘制的路线/标记 */
		clear() {
			for (const l of this.layers) l.clear?.();
			this.layers = [];
		}

		centerOn(city) {
			if (!this.ready || !city || city === this.centeredCity) return;
			this.centeredCity = city;
			this.map.setCity(city);
			this.log({ source: "旅行需求", what: `定位到 ${city}`, ok: true, result: "✓" });
		}

		/** 实时动作: 地图忙时只保留最新一个 */
		live(action) {
			if (!this.ready || !action) return;
			this.pending = action;
			if (this.busy) return;
			this.busy = true;
			(async () => {
				while (this.pending) {
					const a = this.pending;
					this.pending = null;
					await this.runAction(a).catch(() => {});
				}
				this.busy = false;
			})();
		}

		async runAction(a) {
			this.clear();
			this.mode = "live";
			if (a.kind === "route") {
				const label = `${L.TYPE_LABEL[a.type]}: ${a.from.join(",")} → ${a.to.join(",")}`;
				const r = await this.route(a.type, a.from, a.to, a.city, true);
				this.log({ source: a.source, what: label, ok: !r.error, result: r.error ? L.explainError(r.error) : `${L.fmtDist(r.distance)} · ${L.fmtTime(r.time)}` });
			} else if (a.kind === "poi") {
				const r = await this.searchPOI(a);
				this.log({ source: a.source, what: `搜索 “${a.keyword}”${a.city ? ` (${a.city})` : ""}`, ok: !r.error, result: r.error ? L.explainError(r.error) : `${r.count} 个地点` });
			}
		}

		/** 点到点路线 (实时镜像) */
		route(type, from, to, city, draw) {
			return new Promise((resolve) => {
				const opts = draw ? { map: this.map, autoFitView: true } : {};
				let svc;
				if (type === "walking") svc = new AMap.Walking(opts);
				else if (type === "riding") svc = new AMap.Riding(opts);
				else if (type === "transit") svc = new AMap.Transfer({ ...opts, city: city || "全国", nightflag: true });
				else svc = new AMap.Driving(opts);
				if (draw) this.layers.push(svc);
				svc.search(new AMap.LngLat(from[0], from[1]), new AMap.LngLat(to[0], to[1]), (status, result) => {
					if (status !== "complete") return resolve({ error: typeof result === "string" ? result : result?.info || status });
					const r = result.routes?.[0] || result.plans?.[0];
					resolve(r ? { distance: r.distance, time: r.time } : { error: "NO_DATA" });
				});
			});
		}

		searchPOI(a) {
			return new Promise((resolve) => {
				const ps = new AMap.PlaceSearch({ map: this.map, city: a.city || "全国", citylimit: !!a.city, pageSize: 10, autoFitView: true });
				this.layers.push(ps);
				const cb = (status, result) => {
					if (status !== "complete") return resolve({ error: typeof result === "string" ? result : result?.info || status });
					resolve({ count: result.poiList?.pois?.length ?? 0 });
				};
				if (a.center) ps.searchNearBy(a.keyword, new AMap.LngLat(a.center[0], a.center[1]), a.radius || 3000, cb);
				else ps.search(a.keyword, cb);
			});
		}

		/** 版本中某天的缓存 key: 城市 + 地点序列 (与版本号无关, 地点不变即复用) */
		dayKey(versionObj, day) {
			const d = versionObj.days.find((x) => x.day === day);
			return d ? `${versionObj.city ?? ""}|${d.places.join(">")}` : null;
		}

		/** 已缓存的某版本某天结果 (不发起请求) */
		getDay(versionObj, day) {
			const key = this.dayKey(versionObj, day);
			return key ? this.routeCache.get(key) : undefined;
		}

		/** 行程某天: 驾车串联所有地点 (地名检索), 只计算不绘制, 返回里程/耗时与路线几何 */
		queryDay(versionObj, day) {
			const d = versionObj.days.find((x) => x.day === day);
			const pts = d && L.dayRoutePoints(d.places, versionObj.city);
			if (!pts) return Promise.resolve({ error: "当天不足两个地点" });
			return new Promise((resolve) => {
				this.calc.search(pts, (status, result) => {
					if (status !== "complete") return resolve({ error: typeof result === "string" ? result : result?.info || status });
					const r = result.routes?.[0];
					if (!r) return resolve({ error: "NO_DATA" });
					const ll = (p) => (p ? [p.lng ?? p.getLng?.(), p.lat ?? p.getLat?.()] : null);
					const path = (r.steps ?? []).flatMap((st) => (st.path ?? []).map(ll)).filter(Boolean);
					const pois = [result.start, ...(result.waypoints ?? []), result.end];
					const points = pois.map((p, i) => ({ name: d.places[i] ?? p?.name ?? "", loc: ll(p?.location) })).filter((p) => p.loc);
					resolve({ distance: r.distance, time: r.time, path: simplify(path), points });
				});
			});
		}

		/** 计算 (并缓存) 某版本某天的里程/耗时与路线; 命中缓存不发请求 */
		async calcDay(versionObj, day) {
			const key = this.dayKey(versionObj, day);
			if (!key || !this.ready) return undefined;
			const hit = this.routeCache.get(key);
			if (hit) return hit;
			if (!this.inflight.has(key)) {
				this.inflight.set(
					key,
					this.queryDay(versionObj, day).then((r) => {
						this.routeCache.set(key, r);
						this.inflight.delete(key);
						return r;
					}),
				);
			}
			return this.inflight.get(key);
		}

		/** 在地图上展示某版本某天的路线 (优先用缓存的几何自行绘制) */
		async showDay(versionObj, day) {
			if (!this.ready) return;
			this.pending = null;
			const key = this.dayKey(versionObj, day);
			const cached = !!(key && this.routeCache.get(key));
			const r = (await this.calcDay(versionObj, day)) ?? { error: "当天不足两个地点" };
			this.clear();
			this.mode = "day";
			if (!r.error) this.drawRoute(r);
			const d = versionObj.days.find((x) => x.day === day);
			this.log({
				source: `行程 v${versionObj.version} · Day ${day}${cached ? " · 缓存" : ""}`,
				what: d ? d.places.join(" → ") : "",
				ok: !r.error,
				result: r.error ? L.explainError(r.error) : `${L.fmtDist(r.distance)} · ${L.fmtTime(r.time)}`,
			});
			return r;
		}

		/** 用缓存的几何绘制: 路线折线 + 起/途经/终点标记 */
		drawRoute(r) {
			const overlays = [];
			if (r.path?.length > 1) {
				overlays.push(
					new AMap.Polyline({ path: r.path, strokeColor: "#ffffff", strokeWeight: 9, strokeOpacity: 0.9, lineJoin: "round", lineCap: "round", zIndex: 50 }),
					new AMap.Polyline({ path: r.path, strokeColor: "#257de0", strokeWeight: 5, strokeOpacity: 1, lineJoin: "round", lineCap: "round", showDir: true, zIndex: 51 }),
				);
			}
			const n = r.points?.length ?? 0;
			(r.points ?? []).forEach((p, i) => {
				const label = i === 0 ? "起" : i === n - 1 ? "终" : String(i);
				const cls = i === 0 ? "start" : i === n - 1 ? "end" : "via";
				overlays.push(
					new AMap.Marker({
						position: p.loc,
						anchor: "bottom-center",
						title: p.name,
						zIndex: 60 + i,
						content: `<div class="route-pin ${cls}"><b>${label}</b><span>${escapeHtml(p.name)}</span></div>`,
					}),
				);
			});
			if (!overlays.length) return;
			this.map.add(overlays);
			this.map.setFitView(overlays, false, [60, 60, 60, 60]);
			this.layers.push({ clear: () => this.map.remove(overlays) });
		}

		log(entry) {
			this.onLog({ id: ++this.logSeq, at: Date.now(), ...entry });
		}
	}

	window.TravelMap = TravelMap;
})();
