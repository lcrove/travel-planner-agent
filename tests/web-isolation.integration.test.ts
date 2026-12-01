/**
 * 多会话隔离验收测试: 启动真实 Web 服务 (mock), 两个访客各自带 Cookie 并发规划, 断言:
 * - 快照/会话 id 独立
 * - SSE 事件互不可见
 * - 会话列表互不可见, 不能加载对方的会话
 * 使用临时目录作为 cwd, 不污染仓库内的 sessions/ output/。
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const TSX = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const SERVER = join(ROOT, "src", "web", "server.ts");
const DEMO = "12 月 5 日到 7 日和女朋友从上海去杭州, 12 月 6 日参加杭州漫展, 预算 4000, 喜欢历史和美食";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs: number, label: string): Promise<T> {
	const started = Date.now();
	let lastError: unknown;
	while (Date.now() - started < timeoutMs) {
		try {
			const value = await fn();
			if (value) return value;
		} catch (err) {
			lastError = err;
		}
		await sleep(300);
	}
	throw new Error(`等待超时: ${label}${lastError ? ` (${String(lastError)})` : ""}`);
}

function visitorCookie(res: Response): string {
	const cookies = res.headers.getSetCookie();
	const raw = cookies.find((c) => c.startsWith("tp_visitor="));
	assert.ok(raw, "响应应下发 tp_visitor Cookie");
	return raw.split(";")[0]!;
}

/** 从 SSE 文本里提取每条 travel 事件的 sessionId */
function travelSessionIds(text: string): string[] {
	const ids: string[] = [];
	for (const block of text.split("\n\n")) {
		if (!block.includes("event: travel")) continue;
		const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
		if (!dataLine) continue;
		try {
			const data = JSON.parse(dataLine.slice("data: ".length)) as { sessionId?: string };
			if (data.sessionId) ids.push(data.sessionId);
		} catch {
			/* 不完整的事件块, 忽略 */
		}
	}
	return ids;
}

async function openSSE(base: string, cookie: string): Promise<{ text: () => string; close: () => void }> {
	const controller = new AbortController();
	const res = await fetch(`${base}/api/events`, { headers: { cookie }, signal: controller.signal });
	assert.equal(res.status, 200);
	let text = "";
	const reader = res.body!.getReader();
	const decoder = new TextDecoder();
	void (async () => {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				text += decoder.decode(value, { stream: true });
			}
		} catch {
			/* abort 时正常结束 */
		}
	})();
	return { text: () => text, close: () => controller.abort() };
}

test("两个访客并发规划: 快照/SSE/会话列表互不可见", { timeout: 150_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "tp-web-isolation-"));
	const port = 5500 + Math.floor(Math.random() * 400);
	const base = `http://127.0.0.1:${port}`;
	let child: ChildProcess | undefined;
	let sseA: { close: () => void } | undefined;
	let sseB: { close: () => void } | undefined;
	let logs = "";

	try {
		child = spawn(process.execPath, [TSX, SERVER, "--mock"], {
			cwd: dir,
			env: {
				...process.env,
				WEB_PORT: String(port),
				WEB_HOST: "127.0.0.1",
				WEB_TRUST_PROXY: "0",
				WEB_ALLOWED_ORIGINS: "",
				// 强制串行, 以便断言排队位置 (默认并发 2)
				MAX_CONCURRENT_PLANS: "1",
				PLAN_TIMEOUT_MS: "60000",
				DAILY_PLANS_PER_VISITOR: "1",
				DAILY_PLANS_PER_IP: "10",
				WEB_ACCESS_LOG: "0",
				LOG_LEVEL: "error",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stdout?.on("data", (d) => (logs += String(d)));
		child.stderr?.on("data", (d) => (logs += String(d)));

		await waitFor(
			async () => {
				try {
					const res = await fetch(`${base}/api/health`);
					return res.ok ? true : undefined;
				} catch {
					return undefined;
				}
			},
			30_000,
			"Web 服务启动",
		);

		// 建立两个访客身份 (Cookie 由服务端下发)
		const initA = await fetch(`${base}/api/snapshot`);
		const initB = await fetch(`${base}/api/snapshot`);
		assert.equal(initA.status, 200);
		assert.equal(initB.status, 200);
		const cookieA = visitorCookie(initA);
		const cookieB = visitorCookie(initB);
		const snapA0 = (await initA.json()) as { session: { id: string } };
		const snapB0 = (await initB.json()) as { session: { id: string } };
		assert.notEqual(snapA0.session.id, snapB0.session.id, "两个访客应有独立会话");

		const streamA = await openSSE(base, cookieA);
		const streamB = await openSSE(base, cookieB);
		sseA = streamA;
		sseB = streamB;

		// 并发提交: 并发上限为 1, 应有一个立即开始、另一个排队第 1 位
		const chat = async (cookie: string) => {
			const res = await fetch(`${base}/api/chat`, {
				method: "POST",
				headers: { "content-type": "application/json", cookie },
				body: JSON.stringify({ text: DEMO }),
			});
			const data = (await res.json()) as { queued?: boolean; position?: number };
			assert.equal(res.status, 202, JSON.stringify(data));
			return data;
		};
		const [chatA, chatB] = await Promise.all([chat(cookieA), chat(cookieB)]);
		assert.deepEqual(
			[chatA.position ?? -1, chatB.position ?? -1].sort((a, b) => a - b),
			[0, 1],
			"应有一个立即开始, 另一个排队",
		);
		// 同一访客不能重复提交
		const duplicate = await fetch(`${base}/api/chat`, {
			method: "POST",
			headers: { "content-type": "application/json", cookie: cookieA },
			body: JSON.stringify({ text: "再来一次" }),
		});
		assert.equal(duplicate.status, 409, "运行/排队中的访客再次提交应返回 409");

		const snapshot = async (cookie: string) => {
			const res = await fetch(`${base}/api/snapshot`, { headers: { cookie } });
			assert.equal(res.status, 200);
			return (await res.json()) as {
				running: boolean;
				session: { id: string };
				runtime?: { status?: string };
				trip: { plan?: { phase?: string } };
				transcript: { role: string }[];
			};
		};
		const done = (s: Awaited<ReturnType<typeof snapshot>>) => !s.running && (s.trip.plan?.phase === "done" || s.transcript.length >= 2);

		const finalA = await waitFor(async () => {
			const s = await snapshot(cookieA);
			return done(s) ? s : undefined;
		}, 120_000, "访客 A 规划完成");
		const finalB = await waitFor(async () => {
			const s = await snapshot(cookieB);
			return done(s) ? s : undefined;
		}, 120_000, "访客 B 规划完成");
		assert.equal(finalA.runtime?.status, "completed", "正常结束后运行时状态应为 completed");

		// 事件隔离: 两个访客各自收到大量事件, 但每条都只属于自己
		const idsA = travelSessionIds(streamA.text());
		const idsB = travelSessionIds(streamB.text());
		assert.ok(idsA.length > 0, "A 应收到自己的规划事件");
		assert.ok(idsB.length > 0, "B 应收到自己的规划事件");
		assert.deepEqual([...new Set(idsA)], [finalA.session.id], "A 的事件不能来自其他会话");
		assert.deepEqual([...new Set(idsB)], [finalB.session.id], "B 的事件不能来自其他会话");
		assert.ok(!idsB.includes(finalA.session.id), "B 不应收到 A 的事件");
		assert.ok(!idsA.includes(finalB.session.id), "A 不应收到 B 的事件");
		assert.match(streamA.text() + streamB.text(), /"type":"queue","position":1/, "排队位置应通过 SSE 推送");

		// 会话列表隔离
		const [listA, listB] = await Promise.all([
			fetch(`${base}/api/sessions`, { headers: { cookie: cookieA } }).then((r) => r.json() as Promise<{ id: string }[]>),
			fetch(`${base}/api/sessions`, { headers: { cookie: cookieB } }).then((r) => r.json() as Promise<{ id: string }[]>),
		]);
		assert.ok(listA.some((s) => s.id === finalA.session.id), "A 的列表应包含自己的会话");
		assert.ok(!listB.some((s) => s.id === finalA.session.id), "B 的列表不应包含 A 的会话");
		assert.ok(listB.some((s) => s.id === finalB.session.id), "B 的列表应包含自己的会话");

		// 归属校验: B 不能加载 A 的会话
		const load = await fetch(`${base}/api/load`, {
			method: "POST",
			headers: { "content-type": "application/json", cookie: cookieB },
			body: JSON.stringify({ id: finalA.session.id }),
		});
		assert.equal(load.status, 403, "跨访客加载应被拒绝");

		// 配额: 每访客每日 1 次, 已完成后再提交应被拒绝
		const usageRes = await fetch(`${base}/api/usage`, { headers: { cookie: cookieA } });
		const usage = (await usageRes.json()) as { plans: { visitor: number }; limits: { plansPerVisitorPerDay: number } };
		assert.equal(usage.plans.visitor, 1);
		assert.equal(usage.limits.plansPerVisitorPerDay, 1);
		const overQuota = await fetch(`${base}/api/chat`, {
			method: "POST",
			headers: { "content-type": "application/json", cookie: cookieA },
			body: JSON.stringify({ text: "再来一次" }),
		});
		const overQuotaBody = (await overQuota.json()) as { code?: string };
		assert.equal(overQuota.status, 429, "超过每日次数应返回 429");
		assert.equal(overQuotaBody.code, "visitor_limit");

		// CSRF: 跨站 Origin 的写请求被拒绝
		const initC = await fetch(`${base}/api/snapshot`);
		const cookieC = visitorCookie(initC);
		const csrf = await fetch(`${base}/api/chat`, {
			method: "POST",
			headers: { "content-type": "application/json", cookie: cookieC, origin: "https://evil.example" },
			body: JSON.stringify({ text: "跨站请求" }),
		});
		assert.equal(csrf.status, 403, "跨站 Origin 应被拒绝");

		// 500 不泄露内部错误, 返回 requestId
		const badJson = await fetch(`${base}/api/chat`, {
			method: "POST",
			headers: { "content-type": "application/json", cookie: cookieA },
			body: "{",
		});
		const badBody = (await badJson.json()) as { error?: string; requestId?: string };
		assert.equal(badJson.status, 500);
		assert.equal(typeof badBody.requestId, "string");
		assert.doesNotMatch(badBody.error ?? "", /JSON|Unexpected|SyntaxError/i, "错误信息不应包含内部细节");

		// 用量台账: 两个规划各一行
		const usageDir = join(dir, "output", "usage");
		await waitFor(
			async () => {
				const files = await readdir(usageDir).catch(() => [] as string[]);
				if (!files.length) return undefined;
				const raw = await readFile(join(usageDir, files[0]!), "utf-8");
				const lines = raw.trim().split("\n").filter(Boolean);
				return lines.length >= 2 ? lines : undefined;
			},
			5_000,
			"写入用量台账",
		);
	} catch (err) {
		throw new Error(`${(err as Error).message}\n--- server logs ---\n${logs}`);
	} finally {
		sseA?.close();
		sseB?.close();
		if (child && child.exitCode === null) {
			child.kill();
			await sleep(300);
			if (child.exitCode === null) child.kill("SIGKILL");
		}
		await rm(dir, { recursive: true, force: true });
	}
});
