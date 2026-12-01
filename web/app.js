/* 旅游规划 Web UI —— 订阅 /api/events (SSE), 实时渲染规划过程、结构化黑板、地图路线变化 */
const $ = (s) => document.querySelector(s);
const esc = (s) => window.escapeHtml(String(s ?? ""));
const md = (s) => window.renderMarkdown(s);
/** 只允许 http(s) 链接, 防止模型/外部数据注入 javascript: 等危险 scheme */
const safeUrl = (u) => {
	try {
		const x = new URL(String(u ?? ""), location.origin);
		return x.protocol === "http:" || x.protocol === "https:" ? x.href : "";
	} catch {
		return "";
	}
};

const AGENT_NAMES = { orchestrator: "总调度", destination: "目的地与住宿研究员", transport: "交通规划师", itinerary: "行程规划师", review: "行程评审师", budget: "预算审计师", planner: "路线规划器", accommodation: "住宿研究员", "route-planner": "路线规划器" };
const AGENT_ICONS = { orchestrator: "🧭", destination: "🏛️", transport: "🚄", itinerary: "🗓️", review: "🔍", budget: "💰", planner: "📍" };
const TABS = [
	["overview", "总览"],
	["process", "规划过程"],
	["stay", "交通住宿"],
	["destination", "景点美食"],
	["budget", "预算"],
	["review", "评审"],
	["steps", "日志"],
];
/** 规划流水线: 阶段 → 产出分区 / 负责 agent */
const STAGES = [
	{ key: "request", label: "需求" },
	{ key: "transport", label: "交通", agent: "transport" },
	{ key: "destination", label: "景点", agent: "destination" },
	{ key: "accommodation", label: "住宿", agent: "destination" },
	{ key: "itinerary", label: "行程", agent: "itinerary" },
	{ key: "budget", label: "预算", agent: "budget" },
	{ key: "review", label: "评审", agent: "review" },
];
const KIND_LABEL = { sight: "景点", meal: "餐饮", hotel: "住宿", transit: "交通", free: "自由活动" };
const MODE_ICON = { train: "🚄", flight: "✈️", bus: "🚌", car: "🚗", other: "🧭" };
const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const EXAMPLES = [
	"12月20日到22日，2人从上海去南京，预算4000，喜欢历史和美食",
	"元旦假期一个人从广州去厦门玩3天，预算2500，想去鼓浪屿",
	"下周末带父母从北京去西安两日游，三个人，预算6000，节奏慢一点",
];

const ui = {
	snap: null,
	trip: { request: {}, sections: {} },
	running: false,
	queued: 0, // 排队位置 (0 = 未排队)
	interrupted: false, // 上次规划因服务重启中断
	failure: null, // { message, retry } 规划失败兜底
	lastUserText: "", // 最近一条用户消息, 用于重试
	runStart: 0,
	streaming: "",
	agents: new Map(), // agent -> { status, task, start, end, tools: Map(id -> call) }
	mapLog: [],
	versions: [],
	selVersion: null,
	selDay: 1,
	boardTab: "overview",
	stepFilter: "steps",
	mapStatus: "loading",
	mapMessage: "",
	connected: true,
};

// ---------------- 高德地图 (JS API 2.0, 嵌入页面) ----------------
const ML = window.MapLogic;
const tmap = new window.TravelMap(document.getElementById("map"), {
	onStatus(status, message) {
		ui.mapStatus = status;
		ui.mapMessage = message ?? "";
		renderMapStatus();
		renderDays();
	},
	onLog(entry) {
		ui.mapLog.push(entry);
		if (ui.mapLog.length > 200) ui.mapLog.shift();
		renderTicker();
		renderMapMode();
		if (ui.boardTab === "process") renderBoard();
	},
});

// ---------------- 工具函数 ----------------
const fmtDist = (m) => ML.fmtDist(m);
const fmtTime = (s) => ML.fmtTime(s);
const fmtSec = (ms) => `${(ms / 1000).toFixed(1)}s`;
const money = (n, cur = "CNY") => (n == null ? "—" : `${cur === "CNY" ? "¥" : ""}${Number(n).toLocaleString("zh-CN", { maximumFractionDigits: 0 })}${cur !== "CNY" ? ` ${cur}` : ""}`);
const clock = (t) => new Date(t).toLocaleTimeString("zh-CN", { hour12: false });
const hhmm = (dt) => (dt ? String(dt).slice(-5) : "");
const mmdd = (d) => (d ? `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日` : "");
const weekday = (d) => (d ? WEEK[new Date(`${d}T00:00:00`).getDay()] : "");
const baseName = (p) => String(p ?? "").split(/[（(]/)[0].trim();
const delta = (cur, prev, fmt) => {
	if (prev == null || cur == null) return "";
	const d = cur - prev;
	if (Math.abs(d) < 1) return `<span class="d muted">持平</span>`;
	return `<span class="d ${d > 0 ? "up" : "down"}">${d > 0 ? "+" : "−"}${fmt(Math.abs(d))}</span>`;
};
function minutesBetween(a, b) {
	if (!a || !b) return null;
	const ms = new Date(a.replace(" ", "T")) - new Date(b.replace(" ", "T"));
	return Number.isFinite(ms) ? Math.round(ms / 60000) : null;
}
const fmtMin = (m) => (m == null ? "" : m >= 60 ? `${Math.floor(m / 60)}小时${m % 60 ? `${m % 60}分` : ""}` : `${m}分钟`);
function shortArgs(args) {
	if (!args || typeof args !== "object") return "";
	return Object.entries(args)
		.filter(([, v]) => v !== undefined && v !== "" && typeof v !== "object")
		.slice(0, 4)
		.map(([k, v]) => `${k}=${String(v).slice(0, 24)}`)
		.join(" ");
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
const section = (k) => ui.trip.sections?.[k];
const sdata = (k) => section(k)?.data;
const empty = (icon, text) => `<div class="empty-state"><span class="icon">${icon}</span>${text}</div>`;

// ---------------- 浮层提示 ----------------
const tip = $("#tooltip");
document.addEventListener("mousemove", (ev) => {
	const t = ev.target.closest?.("[data-tip]");
	if (!t) return tip.classList.remove("show");
	tip.textContent = t.dataset.tip ?? "";
	tip.classList.add("show");
	const r = tip.getBoundingClientRect();
	let x = ev.clientX + 14;
	let y = ev.clientY + 14;
	if (x + r.width > innerWidth - 8) x = ev.clientX - r.width - 14;
	if (y + r.height > innerHeight - 8) y = ev.clientY - r.height - 14;
	tip.style.left = `${x}px`;
	tip.style.top = `${y}px`;
});

// ---------------- 顶栏 ----------------
function renderTop() {
	const r = ui.trip.request ?? {};
	const title = r.destination ? `${r.origin ? `${r.origin} → ` : ""}${r.destination}` : ui.snap?.session.title || "新的旅程";
	$("#session-title").textContent = title;
	const assumed = new Set(ui.trip.assumed ?? []);
	const chip = (icon, text, fields) => (text ? `<span class="chip ${fields.some((f) => assumed.has(f)) ? "assumed" : ""}">${icon} ${esc(text)}</span>` : "");
	const days = r.startDate && r.endDate ? Math.round((new Date(r.endDate) - new Date(r.startDate)) / 86400000) + 1 : null;
	$("#trip-chips").innerHTML = [
		chip("📅", r.startDate && `${mmdd(r.startDate)} – ${mmdd(r.endDate)}${days ? ` · ${days}天` : ""}`, ["startDate", "endDate"]),
		chip("👥", r.travelers && `${r.travelers}人`, ["travelers"]),
		chip("💳", r.budget && `预算 ${money(r.budget, r.currency)}`, ["budget"]),
		chip("❤️", r.preferences?.length && r.preferences.join("、"), ["preferences"]),
	].join("");
	$("#model").textContent = ui.snap ? `${ui.snap.model}${ui.snap.mock ? " · mock" : ""}` : "";
	$("#model").title = $("#model").textContent;
	const st = $("#run-status");
	st.className = `status-pill ${!ui.connected ? "offline" : ui.running ? "running" : ui.queued ? "queued" : ""}`;
	st.querySelector("span").textContent = !ui.connected
		? "连接中断，重连中…"
		: ui.running
			? `规划中 ${ui.runStart ? fmtSec(Date.now() - ui.runStart) : ""}`
			: ui.queued
				? `排队中，第 ${ui.queued} 位`
				: "空闲";
	$("#btn-abort").disabled = !ui.running && !ui.queued;
	$("#btn-send").disabled = ui.running || !!ui.queued;
	$("#btn-new").disabled = ui.running || !!ui.queued;
	$("#composer-hint").textContent = ui.running
		? "专家们正在规划，可在右侧查看进度"
		: ui.queued
			? `前面还有 ${ui.queued - 1} 个规划，轮到后自动开始`
			: "多位专家 agent 会协作完成规划";
}

// ---------------- 对话 ----------------
function renderMessages() {
	const list = ui.snap?.transcript ?? [];
	const bubble = (role, inner, cls = "") =>
		`<div class="msg ${role}"><div class="avatar">${role === "user" ? "我" : "🧭"}</div><div class="bubble md ${cls}">${inner}</div></div>`;
	const html = list.map((m) => bubble(m.role, m.role === "user" ? esc(m.text) : md(m.text)));
	if (ui.interrupted && !ui.running && !ui.queued)
		html.unshift(`<div class="interrupt-notice">⚠️ 上次规划因服务重启中断，已完成的部分已保存。<button class="btn sm" type="button" data-resume="1">继续规划</button>或新建会话重新开始。</div>`);
	if (ui.failure && !ui.running && !ui.queued)
		html.push(`<div class="failure-card"><div class="ftitle">⚠️ 这次规划没有完成</div>
			<div class="fmsg">${esc(String(ui.failure.message ?? "").slice(0, 300))}</div>
			<div class="factions">${ui.failure.retry ? '<button class="btn sm primary" type="button" data-retry="1">重试</button>' : ""}
			<span class="muted small">可以补充日期、预算或偏好后再试；若持续失败请稍后再来。</span></div></div>`);
	if (ui.running && ui.streaming) html.push(bubble("assistant", md(ui.streaming), "streaming"));
	if (!list.length && !ui.streaming)
		html.push(`<div class="welcome"><div class="hero">🗺️</div><h3>想去哪里？</h3>
			<p>描述你的旅行需求，交通、景点、住宿、行程、预算、评审<br/>多位专家 agent 协作规划，并在地图上实时展示路线</p>
			<div class="examples">${EXAMPLES.map((e) => `<button class="example" type="button" data-example="${esc(e)}">${esc(e)}</button>`).join("")}</div></div>`);
	const box = $("#messages");
	const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
	box.innerHTML = html.join("");
	if (atBottom) box.scrollTop = box.scrollHeight;
}

// ---------------- 地图面板 ----------------
const MAP_STATUS_TEXT = { disabled: "地图未配置", loading: "地图加载中…", ready: "● 地图就绪", error: "地图出错" };
function renderMapStatus() {
	const el = $("#map-status");
	el.textContent = MAP_STATUS_TEXT[ui.mapStatus] ?? ui.mapStatus;
	el.className = `glass map-status ${ui.mapStatus}`;
	el.title = ui.mapMessage;
	const overlay = {
		disabled: `<div class="big">🗺️</div><b>未配置高德 JS API Key</b><span class="small muted">在 .env 中设置 AMAP_JS_KEY 与 AMAP_SECURITY_KEY 后重启服务<br/>行程、预算等其余功能不受影响</span>`,
		loading: `<div class="big">🧭</div>正在加载高德地图…`,
		error: `<div class="big">⚠️</div>${esc(ui.mapMessage)}`,
	};
	$("#map-overlay").innerHTML = overlay[ui.mapStatus] ?? "";
}
function renderMapMode() {
	$("#map-mode").textContent = tmap.mode === "live" ? "📡 实时：规划过程" : tmap.mode === "day" ? `🗓️ v${ui.selVersion} · Day ${ui.selDay}` : "";
}
function renderTicker() {
	const c = ui.mapLog.at(-1);
	const el = $("#map-ticker");
	if (!c) return void (el.innerHTML = "");
	el.className = `map-ticker glass ${c.ok ? "" : "err"}`;
	el.innerHTML = `<span class="src">${esc(c.source)}</span><span class="what">${esc(c.what)}</span><span class="res">${esc(c.result)}</span>`;
}

// ---------------- 每日行程 ----------------
const currentVersion = () => ui.versions.find((v) => v.version === ui.selVersion);
const prevVersion = (v) => ui.versions.find((x) => x.version === v.version - 1);
const itinDay = (day) => sdata("itinerary")?.days?.find((d) => d.day === day);

function renderDays() {
	const sel = $("#version-select");
	sel.innerHTML = ui.versions.map((v) => `<option value="${v.version}">v${v.version} · ${clock(v.at).slice(0, 5)}</option>`).join("");
	sel.parentElement.style.display = ui.versions.length > 1 ? "" : "none";
	if (!ui.versions.length) {
		$("#day-tabs").innerHTML = `<h3 style="padding:6px 4px">每日行程</h3>`;
		$("#day-detail").innerHTML = empty("🗓️", ui.running ? "专家们正在规划，行程生成后会按天展示在这里" : "行程生成后在此按天展示时间线、路线里程与版本变化");
		return;
	}
	if (!ui.versions.some((v) => v.version === ui.selVersion)) ui.selVersion = ui.versions.at(-1).version;
	sel.value = ui.selVersion;
	const v = currentVersion();
	if (!v.days.some((d) => d.day === ui.selDay)) ui.selDay = v.days[0]?.day ?? 1;
	$("#day-tabs").innerHTML = v.days
		.map((d) => {
			const changed = d.added.length || d.removed.length;
			return `<button class="day-tab ${d.day === ui.selDay ? "active" : ""}" data-day="${d.day}">${changed ? '<i class="dot" title="较上一版有变化"></i>' : ""}<b>Day ${d.day}</b><span>${mmdd(d.date)} ${weekday(d.date)}</span></button>`;
		})
		.join("");
	const d = v.days.find((x) => x.day === ui.selDay);
	if (!d) return;
	const isLatest = v.version === ui.versions.at(-1).version;
	const it = isLatest ? itinDay(d.day) : undefined;

	// 路线统计
	const r = tmap.getDay(v, d.day);
	const pv = prevVersion(v);
	const pr = pv && tmap.getDay(pv, d.day);
	const prevOk = pr && !pr.error ? pr : undefined;
	let distV = "—";
	let timeV = "—";
	let routeNote = "";
	if (ui.mapStatus !== "ready") routeNote = `<div class="muted small" style="margin:-4px 0 10px">地图可用后计算每日路线里程与耗时</div>`;
	else if (!r) distV = timeV = `<span class="muted small">计算中…</span>`;
	else if (r.error) routeNote = `<div class="err small" style="margin:-4px 0 10px">路线规划失败：${esc(ML.explainError(r.error))}</div>`;
	else {
		distV = `${fmtDist(r.distance)}${delta(r.distance, prevOk?.distance, fmtDist)}`;
		timeV = `${fmtTime(r.time)}${delta(r.time, prevOk?.time, fmtTime)}`;
	}
	const dayTickets = it ? it.items.filter((x) => x.kind === "sight").reduce((s, x) => s + (x.costPerPerson ?? 0), 0) : null;
	const stats = `<div class="route-stats">
		<div class="rstat"><div class="k">驾车串联里程</div><div class="v">${distV}</div></div>
		<div class="rstat"><div class="k">预计行车耗时</div><div class="v">${timeV}</div></div>
		<div class="rstat"><div class="k">${dayTickets != null ? "当日门票 (人均参考)" : "途经地点"}</div><div class="v">${dayTickets != null ? (dayTickets ? money(dayTickets) : "免费") : `${d.places.length} 个`}</div></div>
	</div>${routeNote}`;

	// 时间线
	const addedSet = new Set(d.added);
	let rows;
	if (it) {
		rows = it.items.map((x) => {
			const added = addedSet.has(baseName(x.place));
			return `<li class="tl k-${esc(x.kind)} ${x.kind === "transit" ? "transit" : ""} ${added ? "added" : ""}">
				<div class="time">${esc(x.start)}${x.end ? `<small>${esc(x.end)}</small>` : ""}</div>
				<div class="node"></div>
				<div class="body">
					<div class="title">${x.kind !== "transit" ? `<span class="kind">${KIND_LABEL[x.kind] ?? esc(x.kind)}</span>` : "🚇"}<span class="name">${esc(x.place)}</span>${added ? '<span class="tag new">新增</span>' : ""}${x.costPerPerson ? `<span class="cost">${money(x.costPerPerson)}</span>` : ""}</div>
					${x.kind !== "transit" && x.activity ? `<div class="act">${esc(x.activity)}</div>` : x.kind === "transit" && x.activity ? `<div class="via">${esc(x.activity)}</div>` : ""}
					${x.transport && x.kind !== "transit" ? `<div class="via">↳ ${esc(x.transport)}</div>` : ""}
				</div></li>`;
		});
	} else {
		rows = d.places.map(
			(p, i) => `<li class="tl k-sight ${addedSet.has(p) ? "added" : ""}">
				<div class="time">${i === 0 ? "起" : i === d.places.length - 1 ? "终" : i}</div><div class="node"></div>
				<div class="body"><div class="title"><span class="name">${esc(p)}</span>${addedSet.has(p) ? '<span class="tag new">新增</span>' : ""}</div></div></li>`,
		);
	}
	rows.push(
		...d.removed.map(
			(p) => `<li class="tl k-transit removed"><div class="time">—</div><div class="node"></div>
			<div class="body"><div class="title"><span class="name">${esc(p)}</span><span class="tag gone">已移除</span></div></div></li>`,
		),
	);
	$("#day-detail").innerHTML = `
		<div class="day-summary">
			<span class="theme">${esc(it?.theme || `第 ${d.day} 天`)}</span>
			<span class="meta">${mmdd(d.date)} ${weekday(d.date)}${pv ? ` · 对比 v${pv.version}` : ""}</span>
			<span class="spacer"></span>
			<button class="btn sm" id="btn-draw-day" ${ui.mapStatus === "ready" ? "" : "disabled"}>📍 在地图上显示</button>
		</div>
		${d.added.length || d.removed.length ? `<div class="diff-note">较上一版：新增 ${d.added.length} 处 · 移除 ${d.removed.length} 处</div>` : ""}
		${stats}
		<ol class="timeline">${rows.join("")}</ol>
		${!isLatest ? `<div class="muted small" style="margin-top:10px">历史版本仅保留地点顺序，详细时间线见最新版本</div>` : ""}`;
}

/** 在地图上显示选中的天, 并计算上一版本同一天用于对比 */
async function showSelectedDay() {
	const v = currentVersion();
	if (!v || ui.mapStatus !== "ready") return;
	await tmap.showDay(v, ui.selDay);
	const pv = prevVersion(v);
	if (pv && pv.days.some((d) => d.day === ui.selDay)) await tmap.calcDay(pv, ui.selDay);
	renderDays();
	renderMapMode();
}

/**
 * 新版本到达: 地图切到第 1 天, 后台预计算各天里程 (含上一版本同一天, 用于对比)。
 * 路线按地点序列缓存, 未变化的天直接命中; 同一版本重复到达 (快照刷新) 不会跳回第 1 天。
 */
let shownVersion = null;
async function onNewVersion(v) {
	if (ui.mapStatus !== "ready") return;
	const tag = `${ui.snap?.session?.id}:${v.version}`;
	const sameVersion = shownVersion === tag;
	shownVersion = tag;
	if (!sameVersion) {
		ui.selVersion = v.version;
		ui.selDay = v.days[0]?.day ?? 1;
	}
	await showSelectedDay();
	const pv = prevVersion(v);
	for (const d of v.days) {
		await tmap.calcDay(v, d.day);
		if (pv && pv.days.some((x) => x.day === d.day)) await tmap.calcDay(pv, d.day);
		renderDays();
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

// ---------------- 看板 ----------------
function agentEntry(name) {
	if (!ui.agents.has(name)) ui.agents.set(name, { status: "waiting", tools: new Map(), runs: 0 });
	return ui.agents.get(name);
}

function stageStatus(s) {
	if (s.key === "request") return Object.keys(ui.trip.request ?? {}).length ? "done" : ui.running ? "running" : "";
	const a = s.agent && ui.agents.get(s.agent);
	if (a?.status === "running" && !(s.key === "accommodation" && !section("destination"))) return section(s.key) && s.key !== "destination" ? "done" : "running";
	if (section(s.key)) return "done";
	if (a?.status === "error") return "error";
	return "";
}
function pipelineHtml() {
	const elapsed = ui.runStart ? (ui.running ? `进行中 ${fmtSec(Date.now() - ui.runStart)}` : `用时 ${fmtSec((ui.runEnd ?? Date.now()) - ui.runStart)}`) : "";
	return `<div class="pipeline">${STAGES.map((s, i) => {
		const st = stageStatus(s);
		return `<span class="stage ${st}"><i>${st === "done" ? "✓" : st === "error" ? "!" : i + 1}</i>${s.label}</span>`;
	}).join("")}<span class="elapsed">${elapsed}</span></div>`;
}

function card(title, inner, by) {
	return `<div class="card"><div class="card-head"><h3>${title}</h3>${by ? `<span class="by">${by}</span>` : ""}</div>${inner}</div>`;
}
const byLine = (k) => {
	const s = section(k);
	return s ? `${esc(AGENT_NAMES[s.author] ?? s.author)} · ${clock(s.updatedAt).slice(0, 5)}` : "";
};
const rawDetails = (k) => {
	const s = section(k);
	return s ? `<details class="raw"><summary>专家原始说明</summary><div class="md small" style="margin-top:6px">${md(s.summary)}</div></details>` : "";
};

// ---- 总览 ----
function renderOverview() {
	const r = ui.trip.request ?? {};
	const assumed = new Set(ui.trip.assumed ?? []);
	const cell = (k, v, fields, wide) => `<div class="req ${wide ? "wide" : ""} ${fields.some((f) => assumed.has(f)) ? "assumed" : ""}"><div class="k">${k}</div><div class="v" title="${esc(v ?? "")}">${v ? esc(v) : '<span class="muted">—</span>'}</div></div>`;
	const reqHtml = Object.keys(r).length
		? `<div class="req-grid">
			${cell("出发地", r.origin, ["origin"])}${cell("目的地", r.destination, ["destination"])}
			${cell("日期", r.startDate && `${r.startDate} ~ ${r.endDate ?? ""}`, ["startDate", "endDate"], true)}
			${cell("人数", r.travelers && `${r.travelers} 人`, ["travelers"])}${cell("预算", r.budget && money(r.budget, r.currency), ["budget"])}
			${r.preferences?.length ? cell("偏好", r.preferences.join("、"), ["preferences"], true) : ""}
			${r.customAttractions?.length ? cell("想去的景点", r.customAttractions.join("、"), ["customAttractions"], true) : ""}
			${r.events?.length ? cell("固定活动", r.events.map((e) => `${e.name}${e.date ? ` (${e.date})` : ""}`).join("、"), [], true) : ""}
		</div>${assumed.size ? `<div class="small" style="color:var(--warn);margin-top:8px">⚠ 标黄的信息是推测的，确认后才会开始规划</div>` : ""}`
		: empty("✍️", "在左侧描述你的旅行需求");

	const parts = [card("规划进度", pipelineHtml()), card("旅行需求", reqHtml)];

	// 关键数字
	const itin = sdata("itinerary");
	const rep = sdata("budget")?.report;
	const findings = sdata("review")?.findings ?? [];
	if (itin || rep) {
		const sights = itin ? itin.days.reduce((s, d) => s + d.items.filter((x) => x.kind === "sight").length, 0) : 0;
		parts.push(
			card(
				"行程速览",
				`<div class="req-grid">
				<div class="req"><div class="k">天数</div><div class="v">${itin ? `${itin.days.length} 天` : "—"}</div></div>
				<div class="req"><div class="k">景点</div><div class="v">${itin ? `${sights} 个` : "—"}</div></div>
				<div class="req"><div class="k">${rep?.discretionary != null ? "可支配预算" : "固定支出"}</div><div class="v">${rep ? money(rep.discretionary ?? rep.total, rep.currency) : "—"}</div></div>
				<div class="req"><div class="k">评审问题</div><div class="v">${findings.length ? `${findings.filter((f) => f.severity !== "info").length} 项需关注` : "—"}</div></div>
			</div>`,
			),
		);
	}
	const w = sdata("destination")?.weather;
	if (w) parts.push(card("天气", weatherHtml(w), byLine("destination")));
	return parts.join("");
}

function weatherHtml(w) {
	const s = w.summary ?? "";
	const t = s.replace(/无(降)?[雨雪]/g, "");
	const ico = /雪/.test(t) ? "❄️" : /雨/.test(t) ? "🌧️" : /阴/.test(t) ? "☁️" : /云/.test(t) ? "⛅" : "☀️";
	const src = { forecast: "实时预报", climate: "历史气候", knowledge: "经验估计" }[w.source] ?? w.source;
	const temp = w.avgLowC != null || w.avgHighC != null ? `${w.avgLowC ?? "?"}° ~ ${w.avgHighC ?? "?"}°` : "";
	return `<div class="weather"><span class="ico">${ico}</span><div>${temp ? `<div class="temp">${temp}</div>` : ""}<div class="desc">${esc(s)}${w.rainyDayRatio != null ? ` · 降雨概率约 ${Math.round(w.rainyDayRatio * 100)}%` : ""}<br/><span class="muted">来源：${esc(src)}</span></div></div></div>`;
}

// ---- 规划过程 ----
function renderProcess() {
	const now = Date.now();
	const order = ["orchestrator", ...Object.keys(AGENT_NAMES).filter((k) => k !== "orchestrator")];
	const agents = order
		.filter((name) => ui.agents.has(name) || name === "orchestrator")
		.map((name) => {
			const a = agentEntry(name);
			const dur = a.start ? fmtSec((a.end ?? now) - a.start) : "";
			const tools = [...a.tools.values()]
				.slice(-8)
				.map((t) => {
					const st = t.end ? (t.ok ? "ok" : "err") : "run";
					const time = t.end ? fmtSec(t.end - t.start) : fmtSec(now - t.start);
					return `<div class="tool ${st}" title="${esc(t.error ?? JSON.stringify(t.args ?? {}))}"><span class="d"></span><span class="tn">${esc(t.name)}</span><span class="ta">${esc(shortArgs(t.args))}</span><span class="tt">${time}</span></div>`;
				})
				.join("");
			const more = a.tools.size > 8 ? `<div class="muted small">… 共 ${a.tools.size} 次工具调用，显示最近 8 次</div>` : "";
			const stText = { running: "工作中", done: "完成", error: "出错", waiting: "等待" }[a.status];
			return `<div class="agent ${a.status}">
				<div class="agent-head"><span class="agent-ico">${AGENT_ICONS[name] ?? "🤖"}</span><div><div class="nm">${AGENT_NAMES[name] ?? esc(name)}</div><div class="id">${esc(name)} · ${stText}</div></div>
				<span class="tm">${dur}${a.runs > 1 ? `<br/>第 ${a.runs} 次` : ""}</span></div>
				${a.task ? `<div class="task">${esc(a.task.slice(0, 160))}${a.task.length > 160 ? "…" : ""}</div>` : ""}
				${a.error ? `<div class="err small" style="margin-top:4px">${esc(a.error)}</div>` : ""}
				${tools || more ? `<div class="tools">${more}${tools}</div>` : ""}</div>`;
		})
		.join("");
	const ps = ui.snap?.providers ?? [];
	const specs = ui.snap?.specialists ?? [];
	const prov = ps.length
		? `<div class="providers">${ps.map((p) => {
				const label = p.status === "connected" ? `${p.tools.length} 工具` : p.status === "degraded" ? "暂不可用" : p.status;
				return `<span class="prov ${esc(p.status)}" title="${esc(p.reason ?? "")}">${esc(p.id)} <span class="muted">${esc(label)}</span></span>`;
			}).join("")}</div>`
		: `<div class="muted small">无外部服务</div>`;
	const specHtml = specs.length
		? `<details class="raw" style="margin-top:10px"><summary>各专家可用工具</summary>${specs.map((s) => `<div class="small" style="margin-top:6px"><b>${esc(s.name)}</b>：<span class="muted">${esc(s.tools.join(", ") || "(无)")}</span></div>`).join("")}</details>`
		: "";
	const logs = ui.mapLog
		.slice(-20)
		.reverse()
		.map((c) => `<div class="log-item ${c.ok ? "ok" : "err"}"><span class="at">${clock(c.at)}</span><div><div class="src">${esc(c.source)}</div><div>${esc(c.what)}</div><div class="res">${esc(c.result)}</div></div></div>`)
		.join("");
	return [
		card("流水线", pipelineHtml()),
		`<div class="section-title">AGENT 协作</div><div class="agents">${agents}</div>`,
		card("地图实时操作", logs ? `<div class="log-list">${logs}</div>` : `<div class="muted small">规划过程中 agent 查询的路线与地点会实时绘制到地图，并记录在这里</div>`, ui.mapLog.length ? `${ui.mapLog.length} 条` : ""),
		card("外部服务", prov + specHtml),
	].join("");
}

// ---- 交通住宿 ----
function ticketHtml(seg, label) {
	const mins = minutesBetween(seg.arriveAt, seg.departAt);
	return `<div class="ticket">${label ? `<span class="label">${label}</span>` : ""}
		<div class="end"><div class="t">${esc(hhmm(seg.departAt))}</div><div class="s" title="${esc(seg.from)}">${esc(seg.from)}</div></div>
		<div class="mid"><div class="no">${MODE_ICON[seg.mode] ?? ""} ${esc(seg.number)}</div><div class="line"></div><div>${fmtMin(mins)}</div></div>
		<div class="end r"><div class="t">${esc(hhmm(seg.arriveAt))}</div><div class="s" title="${esc(seg.to)}">${esc(seg.to)}</div></div>
		<div class="foot"><span>${esc(String(seg.departAt).slice(0, 10))}</span>${seg.seatClass ? `<span>${esc(seg.seatClass)}</span>` : ""}${seg.availability ? `<span title="${esc(seg.availability)}">${esc(seg.availability.split(/[（(]/)[0])}</span>` : ""}<span class="price">${money(seg.pricePerPerson)}/人</span>${safeUrl(seg.bookingUrl) ? `<a href="${esc(safeUrl(seg.bookingUrl))}" target="_blank" rel="noopener noreferrer">预订</a>` : ""}</div>
	</div>`;
}
function hotelHtml(h, sub) {
	return `<div class="hotel"><span class="ico">🏨</span><div style="min-width:0"><div class="name">${esc(h.name)}</div><div class="sub">${[h.type, h.address].filter(Boolean).map(esc).join(" · ")}${sub ? `<br/>${sub}` : ""}</div>
		${safeUrl(h.bookingUrl) ? `<a class="small" href="${esc(safeUrl(h.bookingUrl))}" target="_blank" rel="noopener noreferrer">去预订 ↗</a>` : ""}</div>
		<div class="price"><b>${money(h.pricePerNight)}</b><span>每间每晚</span></div></div>`;
}
function renderStay() {
	const t = sdata("transport");
	const a = sdata("accommodation");
	const parts = [];
	if (t) {
		const alts = t.alternatives ?? [];
		parts.push(
			card(
				"往返交通",
				`<div style="display:flex;flex-direction:column;gap:14px;padding-top:6px">${ticketHtml(t.outbound, "去程")}${t.return ? ticketHtml(t.return, "返程") : ""}</div>
				${alts.length ? `<details class="alts"><summary>备选班次 (${alts.length})</summary>${alts.map((s) => `<div class="row"><span>${MODE_ICON[s.mode] ?? ""} ${esc(s.number)} ${esc(s.from)} → ${esc(s.to)}</span><span class="num">${esc(String(s.departAt).slice(5))} · ${money(s.pricePerPerson)}</span></div>`).join("")}</details>` : ""}
				${rawDetails("transport")}`,
				byLine("transport"),
			),
		);
	}
	if (a) {
		const alts = a.alternatives ?? [];
		parts.push(
			card(
				"住宿",
				`<div class="small muted" style="margin-bottom:10px">📍 ${esc(a.area)}<br/>${esc(a.checkIn)} 入住 → ${esc(a.checkOut)} 退房 · ${a.nights} 晚 · ${a.rooms} 间</div>
				${hotelHtml(a.recommended)}
				${alts.length ? `<details class="alts"><summary>备选酒店 (${alts.length})</summary>${alts.map((h) => `<div class="row"><span>${esc(h.name)}</span><span class="num">${money(h.pricePerNight)}/晚</span></div>`).join("")}</details>` : ""}
				${rawDetails("accommodation")}`,
				byLine("accommodation"),
			),
		);
	}
	return parts.join("") || empty("🚄", "交通规划师与住宿研究员提交结果后在此展示车次与酒店");
}

// ---- 景点美食 ----
function renderDestination() {
	const d = sdata("destination");
	if (!d) return empty("🏛️", "目的地研究员提交结果后在此展示景点、美食与天气");
	const PRIO = { must: "必去", recommended: "推荐", optional: "可选" };
	const attrs = (d.attractions ?? [])
		.map(
			(a) => `<div class="attr"><div class="name">${esc(a.name)}<span class="prio ${esc(a.priority)}">${PRIO[a.priority] ?? esc(a.priority)}</span></div>
			<div class="price">${a.ticketPrice ? money(a.ticketPrice) : '<span style="color:var(--good)">免费</span>'}</div>
			<div class="facts">${a.category ? `<span>🏷️ ${esc(a.category)}</span>` : ""}<span>⏱️ 约 ${a.suggestedHours} 小时</span>${a.openHours ? `<span>🕘 ${esc(a.openHours)}</span>` : ""}${a.closedOn?.length ? `<span style="color:var(--bad)">闭馆 ${esc(a.closedOn.join("、"))}</span>` : ""}</div>
			${a.reservation ? `<div class="note">🎫 ${esc(a.reservation)}</div>` : ""}</div>`,
		)
		.join("");
	const foods = (d.foods ?? []).map((f) => `<span class="food">${esc(f.name)}${f.avgCostPerPerson ? `<small>${money(f.avgCostPerPerson)}</small>` : ""}${f.area ? `<small>${esc(f.area)}</small>` : ""}</span>`).join("");
	return [
		d.weather ? card("天气", weatherHtml(d.weather)) : "",
		card(`景点 · ${d.attractions?.length ?? 0} 个`, `<div class="attractions">${attrs}</div>`, byLine("destination")),
		foods ? card("当地美食", `<div class="foods">${foods}</div>`) : "",
		d.tips?.length ? card("出行贴士", `<ul class="tips">${d.tips.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>`) : "",
		rawDetails("destination"),
	].join("");
}

// ---- 预算 ----
const BUDGET_STATUS = { 预算内: ["good", "✓"], 接近上限: ["warn", "!"], 超支: ["bad", "✕"], 无预算: ["none", "–"] };
/** 预算口径: 固定支出 (大交通+住宿, 系统核算) + 应急金 (15%) + 可支配 (模型分配到门票/餐饮/市内交通) */
function renderBudget() {
	const b = sdata("budget");
	const rep = b?.report;
	if (!rep) return empty("💰", "交通与住宿确定后，在此展示固定支出、应急金与可支配预算");
	const cur = rep.currency;
	const [cls, icon] = BUDGET_STATUS[rep.status] ?? ["none", "–"];
	const fixedTrans = rep.byCategory["交通"] ?? 0;
	const fixedHotel = rep.byCategory["住宿"] ?? 0;
	const hasBudget = rep.budget != null && rep.discretionary != null;
	const disc = rep.discretionary ?? 0;
	const alloc = rep.allocation ?? [];
	const travelers = ui.trip.request?.travelers ?? 1;

	// 总预算拆分条: 大交通 | 住宿 | 应急金 | 可支配 (单条堆叠, 段间 2px 间隙, 悬停看金额)
	let split = "";
	if (hasBudget) {
		const segs = [
			["大交通", fixedTrans, "var(--seg-1)", "往返车票/机票，按查询价格核算"],
			["住宿", fixedHotel, "var(--seg-2)", "推荐酒店 × 晚数 × 间数"],
			["应急金", rep.reserve, "var(--seg-3)", `总预算 × ${Math.round(rep.reserveRate * 100)}%，不参与分配`],
			["可支配", Math.max(0, disc), "var(--seg-4)", "门票、餐饮、市内交通等从这里出"],
		].filter(([, v]) => v > 0);
		const sum = Math.max(rep.budget, segs.reduce((n, [, v]) => n + v, 0));
		split = `<div class="split">${segs
			.map(([k, v, c, d]) => {
				const tipText = `${k}\n金额: ${money(v, cur)}\n占总预算: ${((v / rep.budget) * 100).toFixed(1)}%\n${d}`;
				return `<div class="seg" style="flex:${v / sum};background:${c}" data-tip="${esc(tipText)}"></div>`;
			})
			.join("")}</div>
		<div class="split-legend">${segs.map(([k, v, c]) => `<span><i style="background:${c}"></i>${k} <b>${money(v, cur)}</b></span>`).join("")}</div>`;
	}

	const warn =
		rep.status === "超支"
			? `<div class="budget-warn bad">✕ 固定支出已超过总预算 ${money(rep.total - rep.budget, cur)}，需要追加预算或换更便宜的交通/住宿</div>`
			: rep.status === "接近上限"
				? `<div class="budget-warn warn">! 固定支出已挤占应急金，门票、餐饮、市内交通没有可支配余量</div>`
				: "";
	const hero = hasBudget
		? `<div class="budget-hero"><div><div class="k-label">可支配预算</div><div class="total">${money(disc, cur)}</div>
			<div class="sub">总预算 ${money(rep.budget, cur)} − 固定支出 ${money(rep.total, cur)} − 应急金 ${money(rep.reserve, cur)}${travelers > 1 && disc > 0 ? ` · 人均 ${money(disc / travelers, cur)}` : ""}</div></div>
			<span class="status"><span class="status-badge ${cls}">${icon} ${esc(rep.status)}</span></span></div>${split}${warn}`
		: `<div class="budget-hero"><div><div class="k-label">固定支出</div><div class="total">${money(rep.total, cur)}</div><div class="sub">未设置总预算，无法计算可支配金额</div></div></div>`;

	// 可支配分配 (模型建议): 单系列条形, 以可支配金额为满刻度
	let allocHtml;
	if (alloc.length) {
		const scale = Math.max(disc, rep.allocatedTotal ?? 0, 1);
		allocHtml = `<div class="bars">${alloc
			.map((a) => {
				const share = disc > 0 ? `${((a.amount / disc) * 100).toFixed(1)}%` : "—";
				const tipText = `${a.category}\n建议金额: ${money(a.amount, cur)}${travelers > 1 ? `\n人均: ${money(a.amount / travelers, cur)}` : ""}\n占可支配: ${share}`;
				return `<div class="alloc" data-tip="${esc(tipText)}"><div class="bar-row"><span class="lab">${esc(a.category)}</span><div class="track"><div class="bar" style="width:${((a.amount / scale) * 100).toFixed(1)}%"></div></div><span class="val">${money(a.amount, cur)}</span></div>${a.note ? `<div class="alloc-note">${esc(a.note)}</div>` : ""}</div>`;
			})
			.join("")}</div>
			<div class="alloc-foot"><span>分配合计 <b>${money(rep.allocatedTotal, cur)}</b></span>${hasBudget ? `<span>未分配 <b>${money(Math.max(0, disc - (rep.allocatedTotal ?? 0)), cur)}</b></span>` : ""}</div>`;
	} else {
		allocHtml = `<div class="muted small">${ui.running ? "全部路线完成后，预算审计师会把可支配预算分配到门票、餐饮、市内交通" : "尚无分配建议"}</div>`;
	}

	const lines = rep.lines
		.map((l) => `<tr><td>${esc(l.category)}</td><td>${esc(l.name)}</td><td class="r">${money(l.unitPrice)}×${l.quantity}</td><td class="r">${money(l.subtotal)}</td></tr>`)
		.join("");
	const sugg = b.suggestions ?? [];
	return [
		card("预算", hero, byLine("budget")),
		card("可支配预算分配", `${allocHtml}<div class="muted small" style="margin-top:8px">预算审计师根据行程给出的建议额度；门票、餐饮、市内交通不逐笔核算</div>`),
		sugg.length ? card("省钱 / 升级建议", `<ul class="suggestions">${sugg.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>`) : "",
		card(
			"固定支出明细",
			lines
				? `<table class="lines-table"><thead><tr><th>类别</th><th>项目</th><th class="r">单价×数量</th><th class="r">小计</th></tr></thead><tbody>${lines}</tbody><tfoot><tr><td colspan="3">合计</td><td class="r"><b>${money(rep.total, cur)}</b></td></tr></tfoot></table><div class="muted small" style="margin-top:6px">按查询时的车票与酒店价格核算</div>`
				: `<div class="muted small">交通与住宿确定后在此核算</div>`,
		),
	].join("");
}

// ---- 评审 ----
function renderReview() {
	const f = sdata("review")?.findings;
	if (!f) return empty("🔍", "行程评审师检查完行程后在此展示问题与建议");
	if (!f.length) return card("评审结果", empty("✅", "评审未发现问题，行程可以出发！"), byLine("review"));
	const SEV = { critical: "严重", warning: "注意", info: "提示" };
	const order = { critical: 0, warning: 1, info: 2 };
	const counts = Object.keys(SEV)
		.map((k) => [k, f.filter((x) => x.severity === k).length])
		.filter(([, n]) => n);
	const items = f
		.slice()
		.sort((a, b) => order[a.severity] - order[b.severity])
		.map(
			(x) => `<div class="finding ${esc(x.severity)}"><div class="head"><span class="sev ${esc(x.severity)}">${SEV[x.severity] ?? esc(x.severity)}</span><span>${esc(x.issue)}</span>
			<span class="where">${x.day ? `Day ${x.day}` : ""}${x.place ? ` · ${esc(x.place)}` : ""}</span></div><div class="sug">💡 ${esc(x.suggestion)}</div></div>`,
		)
		.join("");
	return card(
		"评审结果",
		`<div class="sev-summary" style="margin-bottom:10px">${counts.map(([k, n]) => `<span class="sev ${k}">${SEV[k]} ${n}</span>`).join("")}</div><div class="findings">${items}</div><div class="muted small" style="margin-top:8px">建议不会自动执行，可在对话中让总调度按建议调整</div>`,
		byLine("review"),
	);
}

// ---- 日志 ----
function renderSteps() {
	const steps = ui.trip.steps ?? [];
	if (!steps.length) return empty("📜", "还没有步骤日志");
	const items = steps
		.slice()
		.reverse()
		.map((st) => {
			const metric =
				st.durationMs != null
					? `${(st.durationMs / 1000).toFixed(1)}s${st.llmTurns != null ? ` · ${st.llmTurns}轮` : ""}${st.toolCalls != null ? ` · ${st.toolCalls}工具` : ""}`
					: "";
			return `<details class="step-log ${st.error ? "error" : ""}" ${st.error ? "open" : ""}>
				<summary><span class="muted num">${clock(st.at)}</span><span>${AGENT_ICONS[st.agent] ?? "🤖"}</span><span class="act">${esc(st.action)}</span>${st.day ? `<span class="muted">Day ${st.day}</span>` : ""}<span class="m">${metric}${st.error ? " · ❌" : ""}</span></summary>
				<div class="row"><span class="muted">${esc(AGENT_NAMES[st.agent] ?? st.agent)} · 阶段 ${esc(st.phase)}</span></div>
				<div class="row"><b>任务</b> ${esc((st.task ?? "").slice(0, 500))}</div>
				<div class="row"><b>结果</b> ${esc((st.summary ?? "").slice(0, 800))}</div>
				${st.error ? `<div class="row err">${esc(st.error)}</div>` : ""}
				${st.transcriptPath ? `<div class="row muted">${esc(st.transcriptPath)}</div>` : ""}
			</details>`;
		})
		.join("");
	return `<div class="muted small">共 ${steps.length} 步 · 会话 ${esc(ui.snap?.session?.id ?? "")} · 完整对话见 output/steps/</div><div>${items}</div>`;
}

const BOARD_RENDER = { overview: renderOverview, process: renderProcess, stay: renderStay, destination: renderDestination, budget: renderBudget, review: renderReview, steps: renderSteps };
function tabBadge(k) {
	const s = ui.trip.sections ?? {};
	if (k === "process") return ui.running ? '<span class="live"></span>' : "";
	if (k === "review") {
		const n = (s.review?.data.findings ?? []).filter((f) => f.severity !== "info").length;
		return n ? `<span class="n">${n}</span>` : "";
	}
	if (k === "steps") return (ui.trip.steps ?? []).length ? `<span class="n">${ui.trip.steps.length}</span>` : "";
	return "";
}
function renderBoard() {
	$("#board-tabs").innerHTML = TABS.map(([k, label]) => `<button class="btab ${ui.boardTab === k ? "active" : ""}" data-tab="${k}">${label}${tabBadge(k)}</button>`).join("");
	const body = $("#board-body");
	const top = body.scrollTop;
	body.innerHTML = BOARD_RENDER[ui.boardTab]();
	body.scrollTop = top;
}

function renderAll() {
	renderTop();
	renderMessages();
	renderMapStatus();
	renderMapMode();
	renderTicker();
	renderDays();
	renderBoard();
}

// ---------------- 事件流 ----------------
function applySnapshot(s) {
	ui.snap = s;
	ui.trip = s.trip;
	ui.running = s.running;
	ui.queued = s.queue?.position ?? 0;
	ui.interrupted = s.runtime?.status === "interrupted";
	const lastUser = [...(s.transcript ?? [])].reverse().find((m) => m.role === "user");
	if (lastUser?.text) ui.lastUserText = lastUser.text;
	if (!s.running) {
		ui.failure = s.runtime?.status === "error" ? { message: s.runtime.error || "上一次规划失败", retry: Boolean(ui.lastUserText) } : null;
	}
	ui.versions = s.versions;
	ui.streaming = "";
	if (s.trip.request.destination) tmap.centerOn(s.trip.request.destination);
	renderAll();
	if (ui.versions.length) onNewVersion(ui.versions.at(-1));
}

function onTravel(e) {
	switch (e.type) {
		case "queue":
			ui.queued = e.position || 0;
			renderTop();
			break;
		case "run_status":
			if (e.status === "running") {
				ui.running = true;
				ui.queued = 0;
				ui.interrupted = false;
				ui.failure = null;
				renderMessages();
				ui.runStart = Date.now();
				ui.runEnd = undefined;
				ui.agents = new Map();
				ui.streaming = "";
				Object.assign(agentEntry("orchestrator"), { status: "running", start: Date.now(), runs: 1 });
				if (ui.boardTab === "overview") ui.boardTab = "process";
			} else {
				ui.running = false;
				ui.runEnd = Date.now();
				const o = agentEntry("orchestrator");
				o.status = e.status === "idle" ? "done" : "error";
				o.end = Date.now();
				if (e.error) o.error = e.error;
				if (e.status === "error") {
					ui.failure = { message: e.error || "规划失败", retry: Boolean(ui.lastUserText) };
					toast(`规划出错：${e.error}`);
				} else if (e.status === "idle") {
					ui.failure = null;
				}
				if (e.status === "aborted") toast("已中止");
				renderMessages();
				api("/api/snapshot").then(applySnapshot);
			}
			renderTop();
			renderBoard();
			renderDays();
			break;
		case "agent_start": {
			const a = agentEntry(e.agent);
			Object.assign(a, { status: "running", task: e.task, start: Date.now(), end: undefined, error: undefined, runs: a.runs + 1 });
			renderBoardIfLive();
			break;
		}
		case "agent_end":
			Object.assign(agentEntry(e.agent), { status: "done", end: Date.now() });
			renderBoardIfLive();
			break;
		case "tool_call": {
			// 实时镜像到地图: agent 查询的路线 / 地点
			tmap.live(ML.toLiveAction(e, ui.trip.request?.destination));
			const a = agentEntry(e.agent);
			a.tools.set(e.id ?? `${e.tool}-${Date.now()}`, { name: e.tool, args: e.args, start: Date.now() });
			renderBoardIfLive();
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
			renderBoardIfLive();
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
			renderDays();
			if (isNew && e.versions.length) scheduleNewVersion(e.versions.at(-1));
			break;
		}
	}
}
/** 进度类事件频繁: 只在当前展示进度相关的标签时重绘看板 */
function renderBoardIfLive() {
	if (ui.boardTab === "process" || ui.boardTab === "overview") renderBoard();
}

function connect() {
	const es = new EventSource("/api/events");
	es.addEventListener("snapshot", (ev) => {
		ui.connected = true;
		applySnapshot(JSON.parse(ev.data));
	});
	es.addEventListener("travel", (ev) => onTravel(JSON.parse(ev.data)));
	es.addEventListener("trip", (ev) => {
		ui.trip = JSON.parse(ev.data);
		if (ui.trip.request.destination) tmap.centerOn(ui.trip.request.destination);
		renderBoard();
		renderTop();
		renderDays();
	});
	es.onopen = () => {
		ui.connected = true;
		renderTop();
	};
	es.onerror = () => {
		ui.connected = false;
		renderTop();
	};
}

// ---------------- 交互 ----------------
$("#chat-form").addEventListener("submit", async (ev) => {
	ev.preventDefault();
	const text = $("#chat-input").value.trim();
	if (!text || ui.running || ui.queued) return;
	ui.lastUserText = text;
	ui.failure = null;
	try {
		ui.snap?.transcript.push({ role: "user", text });
		renderMessages();
		$("#chat-input").value = "";
		$("#messages").scrollTop = $("#messages").scrollHeight;
		await api("/api/chat", { text });
	} catch (err) {
		toast(err.message);
	}
});
$("#chat-input").addEventListener("keydown", (ev) => {
	if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) $("#chat-form").requestSubmit();
});
$("#messages").addEventListener("click", (ev) => {
	const retry = ev.target.closest("[data-retry]");
	if (retry && ui.lastUserText) {
		$("#chat-input").value = ui.lastUserText;
		$("#chat-form").requestSubmit();
		return;
	}
	const resume = ev.target.closest("[data-resume]");
	if (resume) {
		$("#chat-input").value = "继续";
		$("#chat-form").requestSubmit();
		return;
	}
	const b = ev.target.closest("[data-example]");
	if (!b) return;
	$("#chat-input").value = b.dataset.example;
	$("#chat-input").focus();
});
$("#btn-abort").addEventListener("click", () => api("/api/abort", {}).catch((e) => toast(e.message)));
$("#btn-new").addEventListener("click", () => {
	ui.boardTab = "overview";
	api("/api/new", {}).catch((e) => toast(e.message));
});
$("#btn-sessions").addEventListener("click", async (ev) => {
	ev.stopPropagation();
	const menu = $("#sessions-menu");
	if (!menu.classList.contains("hidden")) return menu.classList.add("hidden");
	try {
		const list = await api("/api/sessions");
		menu.innerHTML = list.length
			? list
					.slice(0, 20)
					.map((s) => `<div class="menu-item" data-id="${esc(s.id)}"><b>${esc(s.title)}</b><span class="muted small">${s.turns} 轮对话 · ${new Date(s.updatedAt).toLocaleString("zh-CN", { hour12: false })}</span></div>`)
					.join("")
			: `<div class="muted small menu-item">暂无历史会话</div>`;
		menu.classList.remove("hidden");
	} catch (err) {
		toast(err.message);
	}
});
$("#sessions-menu").addEventListener("click", async (ev) => {
	const item = ev.target.closest("[data-id]");
	if (!item) return;
	$("#sessions-menu").classList.add("hidden");
	try {
		await api("/api/load", { id: item.dataset.id });
		ui.agents = new Map();
		ui.runStart = 0;
		ui.boardTab = "overview";
	} catch (err) {
		toast(err.message);
	}
});
document.addEventListener("click", (ev) => {
	if (!ev.target.closest("#sessions-menu")) $("#sessions-menu").classList.add("hidden");
});
$("#version-select").addEventListener("change", (ev) => {
	ui.selVersion = Number(ev.target.value);
	renderDays();
	showSelectedDay();
});
$("#day-tabs").addEventListener("click", (ev) => {
	const b = ev.target.closest("[data-day]");
	if (!b) return;
	ui.selDay = Number(b.dataset.day);
	renderDays();
	showSelectedDay();
});
$("#day-detail").addEventListener("click", (ev) => {
	if (ev.target.closest("#btn-draw-day")) showSelectedDay();
});
$("#board-tabs").addEventListener("click", (ev) => {
	const b = ev.target.closest("[data-tab]");
	if (!b) return;
	ui.boardTab = b.dataset.tab;
	renderBoard();
	$("#board-body").scrollTop = 0;
});

// 运行中每秒刷新计时
setInterval(() => {
	if (!ui.running) return;
	renderTop();
	renderBoardIfLive();
}, 1000);

connect();
// 地图初始化完成后, 若已有行程则绘制
api("/api/config").then(async (cfg) => {
	const feedback = safeUrl(cfg.feedbackUrl);
	const link = $("#feedback-link");
	if (feedback && link) {
		link.href = feedback;
		link.classList.remove("hidden");
	}
	await tmap.init(cfg);
	if (ui.trip.request?.destination) tmap.centerOn(ui.trip.request.destination);
	if (ui.versions.length) onNewVersion(ui.versions.at(-1));
});
