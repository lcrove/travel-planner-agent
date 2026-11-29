/**
 * 高德 JS API 2.0 地图 (嵌入网页)。
 *  - live(action): 规划过程中实时绘制 agent 查询的路线 / 地点 (最新优先, 不积压)
 *  - showDay(version, day): 绘制某版本某天的行程路线 (驾车串联: 起点 → 途经点 → 终点)
 *  - calcDay(version, day): 只计算里程/耗时不绘制 (用于和上一版本对比)
 * 安全密钥通过服务端 /_AMapService 代理附加, 不出现在浏览器中。
 */
(function () {
	const L = window.MapLogic;
	const PLUGINS = ["AMap.Driving", "AMap.Walking", "AMap.Transfer", "AMap.Riding", "AMap.PlaceSearch", "AMap.Scale", "AMap.ToolBar"];

	class TravelMap {
		constructor(el, { onStatus, onLog }) {
			this.el = el;
			this.onStatus = onStatus;
			this.onLog = onLog;
			this.ready = false;
			this.routeCache = new Map(); // "v:day" -> { distance, time } | { error }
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

		/** 行程某天: 驾车串联所有地点 (地名检索), draw=false 时只计算 */
		dayRoute(versionObj, day, draw) {
			const d = versionObj.days.find((x) => x.day === day);
			const pts = d && L.dayRoutePoints(d.places, versionObj.city);
			if (!pts) return Promise.resolve({ error: "当天不足两个地点" });
			return new Promise((resolve) => {
				const svc = draw ? new AMap.Driving({ map: this.map, autoFitView: true, policy: AMap.DrivingPolicy.LEAST_TIME }) : this.calc;
				if (draw) this.layers.push(svc);
				svc.search(pts, (status, result) => {
					if (status !== "complete") return resolve({ error: typeof result === "string" ? result : result?.info || status });
					const r = result.routes?.[0];
					resolve(r ? { distance: r.distance, time: r.time } : { error: "NO_DATA" });
				});
			});
		}

		/** 计算 (并缓存) 某版本某天的里程/耗时 */
		async calcDay(versionObj, day) {
			const key = `${versionObj.version}:${day}`;
			if (!this.routeCache.has(key) && this.ready) this.routeCache.set(key, await this.dayRoute(versionObj, day, false));
			return this.routeCache.get(key);
		}

		/** 在地图上展示某版本某天的路线 */
		async showDay(versionObj, day) {
			if (!this.ready) return;
			this.pending = null;
			this.clear();
			this.mode = "day";
			const r = await this.dayRoute(versionObj, day, true);
			this.routeCache.set(`${versionObj.version}:${day}`, r);
			const d = versionObj.days.find((x) => x.day === day);
			this.log({
				source: `行程 v${versionObj.version} · Day ${day}`,
				what: d ? d.places.join(" → ") : "",
				ok: !r.error,
				result: r.error ? L.explainError(r.error) : `${L.fmtDist(r.distance)} · ${L.fmtTime(r.time)}`,
			});
			return r;
		}

		log(entry) {
			this.onLog({ id: ++this.logSeq, at: Date.now(), ...entry });
		}
	}

	window.TravelMap = TravelMap;
})();
