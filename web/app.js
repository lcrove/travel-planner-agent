/* 旅游规划 Web UI —— 订阅 /api/events (SSE), 实时渲染规划过程、黑板、地图路线变化 */
const $ = (s) => document.querySelector(s);
const esc = (s) => window.escapeHtml(String(s ?? ""));
const md = (s) => window.renderMarkdown(s);

const AGENT_NAMES = { orchestrator: "总调度", destination: "目的地与住宿研究员", transport: "交通规划师", itinerary: "行程规划师", review: "行程评审师", budget: "预算审计师", planner: "路线规划器" };
const SECTIONS = [
	["request", "需求"],
	["destination", "目的地"],
	["transport", "交通"],
	["accommodation", "住宿"],
	["itinerary", "行程"],
	["budget", "预算"],
	["review", "评审"],
	["steps", "步骤"],
];

const ui = {
	snap: null,
	trip: { request: {}, sections: {} },
	running: false,
	runStart: 0,
	streaming: "",
	agents: new Map(), // agent -> { status, task, start, end, tools: Map(id -> call) }
	toolStarts: new Map(),
	mapLog: [],
	versions: [],
	selVersion: null,
	selDay: 1,
	boardTab: "request",
	mapStatus: "loading",
};

// ---------------- 高德地图 (JS API 2.0, 嵌入页面) ----------------
const ML = window.MapLogic;
const tmap = new window.TravelMap(document.getElementById("map"), {
	onStatus(status, message) {
		ui.mapStatus = status;
		renderMapStatus(message);
		renderRoutes();
	},
	onLog(entry) {
		ui.mapLog.push(entry);
		if (ui.mapLog.length > 200) ui.mapLog.shift();
		renderMapLog();
		renderMapMode();
	},
});

// ---------------- 工具函数 ----------------
const fmtDist = (m) => window.MapLogic.fmtDist(m);
const fmtTime = (s) => window.MapLogic.fmtTime(s);
const fmtSec = (ms) => `${(ms / 1000).toFixed(1)}s`;
const delta = (cur, prev, fmt) => {
	if (prev == null || cur == null) return "";
	const d = cur - prev;
	if (Math.abs(d) < 1) return `<span class="muted">(无变化)</span>`;
	return `<span class="${d > 0 ? "up" : "down"}">${d > 0 ? "+" : "−"}${fmt(Math.abs(d))}</span>`;
};
function shortArgs(args) {
	if (!args || typeof args !== "object") return "";
	const parts = Object.entries(args)
		.filter(([, v]) => v !== undefined && v !== "" && typeof v !== "object")
		.slice(0, 4)
		.map(([k, v]) => `${k}=${String(v).slice(0, 24)}`);
	return parts.join(" ");
}
async function api(path, body) {
	const res = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(data.error || res.statusText);
	return data;
}
function toast(msg) {
	const el = document.createElement("div");
	el.className = "toast";
	el.textContent = msg;
	document.body.appendChild(el);
	setTimeout(() => el.remove(), 4000);
}

// ---------------- 对话 ----------------
function renderMessages() {
	const list = ui.snap?.transcript ?? [];
	const html = list.map((m) => `<div class="msg ${m.role}"><div class="bubble md">${m.role === "user" ? esc(m.text) : md(m.text)}</div></div>`);
	if (ui.running && ui.streaming) html.push(`<div class="msg assistant"><div class="bubble md streaming">${md(ui.streaming)}</div></div>`);
	if (!list.length && !ui.streaming) html.push(`<div class="empty">描述你的旅行需求, 多个专家 agent 会协作规划, 并在高德地图上实时展示路线。</div>`);
	const box = $("#messages");
	const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
	box.innerHTML = html.join("");
	if (atBottom) box.scrollTop = box.scrollHeight;
}

// ---------------- 规划过程 ----------------
function agentEntry(name) {
	if (!ui.agents.has(name)) ui.agents.set(name, { status: "waiting", tools: new Map(), runs: 0 });
	return ui.agents.get(name);
}
function renderAgents() {
	const now = Date.now();
	const order = ["orchestrator", ...Object.keys(AGENT_NAMES).filter((k) => k !== "orchestrator")];
	const html = order
		.filter((name) => ui.agents.has(name) || name === "orchestrator")
		.map((name) => {
			const a = agentEntry(name);
			const dur = a.start ? fmtSec((a.end ?? now) - a.start) : "";
			const tools = [...a.tools.values()]
				.slice(-12)
				.map((t) => {
					const st = t.end ? (t.ok ? "ok" : "err") : "run";
					const time = t.end ? fmtSec(t.end - t.start) : fmtSec(now - t.start);
					return `<div class="tool ${st}" title="${esc(t.error ?? JSON.stringify(t.args ?? {}))}">
						<span class="dot"></span><span class="tname">${esc(t.name)}</span>
						<span class="targs">${esc(shortArgs(t.args))}</span><span class="ttime">${time}</span></div>`;
				})
				.join("");
			const more = a.tools.size > 12 ? `<div class="muted small">… 共 ${a.tools.size} 次调用</div>` : "";
			return `<div class="agent ${a.status}">
				<div class="agent-head"><span class="status-dot"></span><strong>${AGENT_NAMES[name] ?? name}</strong>
				<span class="muted small">${esc(name)}</span><span class="agent-time">${dur}${a.runs > 1 ? ` · 第${a.runs}次` : ""}</span></div>
				${a.task ? `<div class="task">${esc(a.task.slice(0, 140))}${a.task.length > 140 ? "…" : ""}</div>` : ""}
				${a.error ? `<div class="err small">${esc(a.error)}</div>` : ""}
				<div class="tools">${more}${tools}</div></div>`;
		});
	$("#agents").innerHTML = html.join("");
	$("#elapsed").textContent = ui.runStart ? (ui.running ? `进行中 ${fmtSec(now - ui.runStart)}` : `用时 ${fmtSec((ui.runEnd ?? now) - ui.runStart)}`) : "";
}
function renderProviders() {
	const ps = ui.snap?.providers ?? [];
	const specs = ui.snap?.specialists ?? [];
	$("#providers").innerHTML =
		ps.map((p) => `<div class="prov ${p.status}"><b>${esc(p.id)}</b> ${esc(p.status)} <span class="muted">${esc(p.reason ?? `${p.tools.length} 个工具`)}</span></div>`).join("") +
		specs.map((s) => `<div class="small"><b>${esc(s.name)}</b>: <span class="muted">${esc(s.tools.join(", ") || "(无)")}</span></div>`).join("");
}

// ---------------- 地图面板 ----------------
const MAP_STATUS_TEXT = { disabled: "未配置", loading: "加载中…", ready: "已就绪", error: "出错" };
function renderMapStatus(message) {
	$("#map-status").textContent = MAP_STATUS_TEXT[ui.mapStatus] ?? ui.mapStatus;
	$("#map-status").className = `pill map-${ui.mapStatus}`;
	const overlay = {
		disabled: "未配置高德 JS API Key<br/><span class=small>在 .env 中设置 AMAP_JS_KEY 与 AMAP_SECURITY_KEY 后重启服务</span>",
		loading: "正在加载高德地图…",
		error: esc(message),
	};
	$("#map-overlay").innerHTML = overlay[ui.mapStatus] ?? "";
	if (message !== undefined) $("#map-message").textContent = ui.mapStatus === "ready" ? message ?? "" : "";
}
function renderMapMode() {
	const el = $("#map-mode");
	el.textContent = tmap.mode === "live" ? "实时: 规划过程" : tmap.mode === "day" ? `行程 v${ui.selVersion} · Day ${ui.selDay}` : "";
	el.style.display = tmap.mode ? "" : "none";
}
function renderMapLog() {
	const items = ui.mapLog.slice(-30).reverse();
	$("#map-log-count").textContent = ui.mapLog.length ? `(${ui.mapLog.length})` : "";
	$("#map-log").innerHTML = items.length
		? items
				.map((c) => `<div class="log ${c.ok ? "ok" : "err"}"><span class="src">${esc(c.source)}</span><span class="what">${esc(c.what)}</span><span class="res">${esc(c.result)}</span></div>`)
				.join("")
		: `<div class="muted small">规划过程中 agent 查询的路线与地点会实时绘制到地图, 并记录在这里</div>`;
}

const currentVersion = () => ui.versions.find((v) => v.version === ui.selVersion);
const prevVersion = (v) => ui.versions.find((x) => x.version === v.version - 1);

function renderRoutes() {
	const sel = $("#version-select");
	sel.innerHTML = ui.versions.map((v) => `<option value="${v.version}">v${v.version} · ${new Date(v.at).toLocaleTimeString()}</option>`).join("");
	if (!ui.versions.length) {
		$("#day-tabs").innerHTML = "";
		$("#day-detail").innerHTML = `<span class="muted">行程生成后在此展示每日路线及其变化</span>`;
		return;
	}
	if (!ui.versions.some((v) => v.version === ui.selVersion)) ui.selVersion = ui.versions.at(-1).version;
	sel.value = ui.selVersion;
	const v = currentVersion();
	if (!v.days.some((d) => d.day === ui.selDay)) ui.selDay = v.days[0]?.day ?? 1;
	$("#day-tabs").innerHTML = v.days
		.map((d) => {
			const changed = d.added.length || d.removed.length;
			return `<button class="tab ${d.day === ui.selDay ? "active" : ""}" data-day="${d.day}">Day ${d.day}${changed ? '<span class="badge">变</span>' : ""}</button>`;
		})
		.join("");
	const d = v.days.find((x) => x.day === ui.selDay);
	if (!d) return;
	const places = d.places
		.map((p, i) => `<li class="${d.added.includes(p) ? "added" : ""}"><span class="idx">${i === 0 ? "起" : i === d.places.length - 1 ? "终" : i}</span>${esc(p)}</li>`)
		.join("");
	const removed = d.removed.map((p) => `<li class="removed"><span class="idx">−</span>${esc(p)}</li>`).join("");
	const r = tmap.routeCache.get(`${v.version}:${d.day}`);
	const pv = prevVersion(v);
	const pr = pv && tmap.routeCache.get(`${pv.version}:${d.day}`);
	const prevOk = pr && !pr.error ? pr : undefined;
	let routeLine;
	if (ui.mapStatus !== "ready") routeLine = `<div class="muted small">地图可用后计算每日路线里程与耗时</div>`;
	else if (!r) routeLine = `<div class="muted small">路线计算中…</div>`;
	else if (r.error) routeLine = `<div class="err small">路线规划失败: ${esc(ML.explainError(r.error))}</div>`;
	else
		routeLine = `<div class="route-sum"><b>${fmtDist(r.distance)}</b> ${delta(r.distance, prevOk?.distance, fmtDist)} · <b>${fmtTime(r.time)}</b> ${delta(r.time, prevOk?.time, fmtTime)} <span class="muted small">(驾车串联估算${pv ? `, 对比 v${pv.version}` : ""})</span></div>`;
	$("#day-detail").innerHTML = `
		<div class="day-date">${esc(d.date)} ${d.added.length || d.removed.length ? `<span class="changed">较上一版: +${d.added.length} / −${d.removed.length}</span>` : ""}</div>
		<ol class="places">${places}${removed}</ol>
		${routeLine}
		<button id="btn-draw-day" ${ui.mapStatus === "ready" ? "" : "disabled"}>在地图上显示 Day ${d.day}</button>`;
}

/** 在地图上显示选中的天, 并计算上一版本同一天用于对比 */
async function showSelectedDay() {
	const v = currentVersion();
	if (!v || ui.mapStatus !== "ready") return;
	await tmap.showDay(v, ui.selDay);
	const pv = prevVersion(v);
	if (pv && pv.days.some((d) => d.day === ui.selDay)) await tmap.calcDay(pv, ui.selDay);
	renderRoutes();
	renderMapMode();
}

/** 新版本到达: 地图切到第 1 天, 后台计算各天里程 (含上一版本同一天, 用于对比) */
async function onNewVersion(v) {
	if (ui.mapStatus !== "ready") return;
	ui.selVersion = v.version;
	ui.selDay = v.days[0]?.day ?? 1;
	await showSelectedDay();
	for (const d of v.days) {
		await tmap.calcDay(v, d.day);
		const pv = prevVersion(v);
		if (pv && pv.days.some((x) => x.day === d.day)) await tmap.calcDay(pv, d.day);
		renderRoutes();
	}
}

// 逐步规划每完成一段就产生一个行程版本; 合并 500ms 内的更新, 只处理最新版本, 避免地图重算请求堆积
let versionTimer = null;
let pendingVersion = null;
function scheduleNewVersion(v) {
	pendingVersion = v;
	if (versionTimer) return;
	versionTimer = setTimeout(async () => {
		versionTimer = null;
		const latest = pendingVersion;
		pendingVersion = null;
		if (latest) await onNewVersion(latest);
	}, 500);
}

// ---------------- 黑板 ----------------
function renderBoard() {
	const s = ui.trip.sections ?? {};
	$("#board-tabs").innerHTML = SECTIONS.map(([k, label]) => {
		const has = k === "request" ? Object.keys(ui.trip.request ?? {}).length : k === "steps" ? (ui.trip.steps ?? []).length : s[k];
		return `<button class="tab ${ui.boardTab === k ? "active" : ""} ${has ? "has" : ""}" data-tab="${k}">${label}</button>`;
	}).join("");
	const body = $("#board-body");
	if (ui.boardTab === "steps") {
		const steps = ui.trip.steps ?? [];
		body.innerHTML = steps.length
			? `<div class="muted small">共 ${steps.length} 步 · 完整对话/提交数据见 output/steps/&lt;会话id&gt;/ · 会话 ${esc(ui.snap?.session?.id ?? "")}</div>` +
				steps
					.slice()
					.reverse()
					.map((st) => {
						const metric =
							st.durationMs != null
								? ` · ${(st.durationMs / 1000).toFixed(1)}s${st.llmTurns != null ? ` / ${st.llmTurns}轮` : ""}${st.toolCalls != null ? ` · ${st.toolCalls}工具` : ""}${st.toolMs != null ? ` ${(st.toolMs / 1000).toFixed(1)}s` : ""}`
								: "";
						return `<details class="step-log" ${st.error ? "open" : ""}>
						<summary>${esc(new Date(st.at).toLocaleTimeString())} · ${esc(AGENT_NAMES[st.agent] ?? st.agent)} · ${esc(st.action)}${metric}${st.error ? " · ❌" : ""}</summary>
						<div class="muted small">阶段: ${esc(st.phase)}${st.day ? ` · 第${st.day}天` : ""}</div>
						<div class="small">任务: ${esc((st.task ?? "").slice(0, 500))}</div>
						<div class="small">结果: ${esc((st.summary ?? "").slice(0, 800))}</div>
						${st.error ? `<div class="err small">${esc(st.error)}</div>` : ""}
						<div class="muted small">${esc(st.transcriptPath ?? "")}</div>
					</details>`;
					})
					.join("")
			: `<div class="muted">还没有步骤日志</div>`;
		return;
	}
	if (ui.boardTab === "request") {
		const r = ui.trip.request ?? {};
		const assumed = new Set(ui.trip.assumed ?? []);
		const rows = [
			["出发地", r.origin, ["origin"]],
			["目的地", r.destination, ["destination"]],
			["日期", r.startDate && `${r.startDate} ~ ${r.endDate ?? ""}`, ["startDate", "endDate"]],
			["人数", r.travelers, ["travelers"]],
			["预算", r.budget && `${r.budget} ${r.currency ?? "CNY"}`, ["budget"]],
			["偏好", r.preferences?.join("、"), ["preferences"]],
			["想去景点", r.customAttractions?.join("、"), ["customAttractions"]],
		].filter(([, v]) => v);
		const tag = (fields) => (fields.some((f) => assumed.has(f)) ? ` <span class="assumed" title="用户未明确给出, 需确认后才会开始规划">待确认</span>` : "");
		body.innerHTML = rows.length
			? `<table>${rows.map(([k, v, f]) => `<tr><th>${k}</th><td>${esc(v)}${tag(f)}</td></tr>`).join("")}</table>` +
				(assumed.size ? `<div class="small warn-text">标记 "待确认" 的信息是推测的, 确认后才会开始规划</div>` : "")
			: `<div class="muted">尚未提取需求</div>`;
		return;
	}
	const sec = s[ui.boardTab];
	if (!sec) return void (body.innerHTML = `<div class="muted">该专家尚未提交结果</div>`);
	body.innerHTML = `<div class="muted small">by ${esc(sec.author)} · ${new Date(sec.updatedAt).toLocaleTimeString()}</div>${md(sec.summary)}
		<details><summary>结构化数据</summary><pre><code>${esc(JSON.stringify(sec.data, null, 2))}</code></pre></details>`;
}

// ---------------- 顶栏 ----------------
function renderTop() {
	$("#session-title").textContent = ui.snap?.session.title ?? "";
	$("#model").textContent = ui.snap ? `${ui.snap.model}${ui.snap.mock ? " (mock)" : ""}` : "";
	const st = $("#run-status");
	st.textContent = ui.running ? "规划中…" : "空闲";
	st.className = `pill ${ui.running ? "running" : ""}`;
	$("#btn-abort").disabled = !ui.running;
	$("#btn-send").disabled = ui.running;
	$("#btn-new").disabled = ui.running;
}

function renderAll() {
	renderTop();
	renderMessages();
	renderAgents();
	renderProviders();
	renderMapStatus();
	renderMapMode();
	renderMapLog();
	renderRoutes();
	renderBoard();
}

// ---------------- 事件流 ----------------
function applySnapshot(s) {
	ui.snap = s;
	ui.trip = s.trip;
	ui.running = s.running;
	ui.versions = s.versions;
	ui.streaming = "";
	if (s.trip.request.destination) tmap.centerOn(s.trip.request.destination);
	renderAll();
	if (ui.versions.length) onNewVersion(ui.versions.at(-1));
}

function onTravel(e) {
	switch (e.type) {
		case "run_status":
			if (e.status === "running") {
				ui.running = true;
				ui.runStart = Date.now();
				ui.runEnd = undefined;
				ui.agents = new Map();
				ui.streaming = "";
				const o = agentEntry("orchestrator");
				Object.assign(o, { status: "running", start: Date.now(), runs: 1 });
			} else {
				ui.running = false;
				ui.runEnd = Date.now();
				const o = agentEntry("orchestrator");
				o.status = e.status === "idle" ? "done" : "error";
				o.end = Date.now();
				if (e.error) o.error = e.error;
				if (e.status === "error") toast(`规划出错: ${e.error}`);
				if (e.status === "aborted") toast("已中止");
				api("/api/snapshot").then(applySnapshot);
			}
			renderTop();
			renderAgents();
			break;
		case "agent_start": {
			const a = agentEntry(e.agent);
			Object.assign(a, { status: "running", task: e.task, start: Date.now(), end: undefined, error: undefined, runs: a.runs + 1 });
			renderAgents();
			break;
		}
		case "agent_end": {
			const a = agentEntry(e.agent);
			Object.assign(a, { status: "done", end: Date.now() });
			renderAgents();
			break;
		}
		case "tool_call": {
			// 实时镜像到地图: agent 查询的路线 / 地点
			tmap.live(ML.toLiveAction(e, ui.trip.request?.destination));
			const a = agentEntry(e.agent);
			const id = e.id ?? `${e.tool}-${Date.now()}`;
			a.tools.set(id, { name: e.tool, args: e.args, start: Date.now() });
			renderAgents();
			break;
		}
		case "tool_result": {
			const a = agentEntry(e.agent);
			const t = a.tools.get(e.id) ?? [...a.tools.values()].reverse().find((x) => x.name === e.tool && !x.end);
			if (t) Object.assign(t, { end: Date.now(), ok: !e.isError, error: e.error });
			if (e.isError && e.tool === "delegate") {
				const sub = (e.error ?? "").match(/^\[(\w+)\]/)?.[1];
				if (sub) Object.assign(agentEntry(sub), { status: "error", end: Date.now(), error: e.error });
			}
			renderAgents();
			break;
		}
		case "text_delta":
			if (e.agent === "orchestrator") {
				ui.streaming += e.delta;
				renderMessages();
			}
			break;
		case "plan": {
			const isNew = e.versions.length > ui.versions.length;
			ui.versions = e.versions;
			renderRoutes();
			if (isNew && e.versions.length) scheduleNewVersion(e.versions.at(-1));
			break;
		}
	}
}

function connect() {
	const es = new EventSource("/api/events");
	es.addEventListener("snapshot", (ev) => applySnapshot(JSON.parse(ev.data)));
	es.addEventListener("travel", (ev) => onTravel(JSON.parse(ev.data)));
	es.addEventListener("trip", (ev) => {
		ui.trip = JSON.parse(ev.data);
		if (ui.trip.request.destination) tmap.centerOn(ui.trip.request.destination);
		if (ui.snap) ui.snap.session.title = ui.trip.request.destination ? `${ui.trip.request.origin ? `${ui.trip.request.origin}→` : ""}${ui.trip.request.destination}` : ui.snap.session.title;
		renderBoard();
		renderTop();
	});
	es.onerror = () => {
		$("#run-status").textContent = "连接中断, 重连中…";
	};
}

// ---------------- 交互 ----------------
$("#chat-form").addEventListener("submit", async (ev) => {
	ev.preventDefault();
	const text = $("#chat-input").value.trim();
	if (!text) return;
	try {
		ui.snap.transcript.push({ role: "user", text });
		renderMessages();
		$("#chat-input").value = "";
		await api("/api/chat", { text });
	} catch (err) {
		toast(err.message);
	}
});
$("#chat-input").addEventListener("keydown", (ev) => {
	if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) $("#chat-form").requestSubmit();
});
$("#btn-abort").addEventListener("click", () => api("/api/abort", {}).catch((e) => toast(e.message)));
$("#btn-new").addEventListener("click", () => api("/api/new", {}).catch((e) => toast(e.message)));
$("#btn-sessions").addEventListener("click", async (ev) => {
	ev.stopPropagation();
	const menu = $("#sessions-menu");
	if (!menu.classList.contains("hidden")) return menu.classList.add("hidden");
	const list = await api("/api/sessions");
	menu.innerHTML = list.length
		? list
				.slice(0, 20)
				.map((s) => `<div class="menu-item" data-id="${esc(s.id)}"><b>${esc(s.title)}</b><span class="muted small">${s.turns} 轮 · ${new Date(s.updatedAt).toLocaleString()}</span></div>`)
				.join("")
		: `<div class="muted small menu-item">暂无会话</div>`;
	menu.classList.remove("hidden");
});
$("#sessions-menu").addEventListener("click", async (ev) => {
	const item = ev.target.closest("[data-id]");
	if (!item) return;
	$("#sessions-menu").classList.add("hidden");
	try {
		await api("/api/load", { id: item.dataset.id });
		ui.agents = new Map();
		ui.runStart = 0;
	} catch (err) {
		toast(err.message);
	}
});
document.addEventListener("click", () => $("#sessions-menu").classList.add("hidden"));
$("#version-select").addEventListener("change", (ev) => {
	ui.selVersion = Number(ev.target.value);
	renderRoutes();
	showSelectedDay();
});
$("#day-tabs").addEventListener("click", (ev) => {
	const b = ev.target.closest("[data-day]");
	if (!b) return;
	ui.selDay = Number(b.dataset.day);
	renderRoutes();
	showSelectedDay();
});
$("#day-detail").addEventListener("click", (ev) => {
	if (ev.target.id === "btn-draw-day") showSelectedDay();
});
$("#board-tabs").addEventListener("click", (ev) => {
	const b = ev.target.closest("[data-tab]");
	if (!b) return;
	ui.boardTab = b.dataset.tab;
	renderBoard();
});

// 运行中每秒刷新计时
setInterval(() => {
	if (ui.running) renderAgents();
}, 1000);

connect();
// 地图初始化完成后, 若已有行程则绘制
api("/api/config").then(async (cfg) => {
	await tmap.init(cfg);
	if (ui.trip.request?.destination) tmap.centerOn(ui.trip.request.destination);
	if (ui.versions.length) onNewVersion(ui.versions.at(-1));
});
