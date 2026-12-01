/** 访问门禁验收: 设置 Basic Auth 后, /api/health 豁免, 其余接口与页面都要求凭据。 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const TSX = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const SERVER = join(ROOT, "src", "web", "server.ts");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("Basic Auth: /api/health 豁免, 其他接口与页面返回 401", { timeout: 60_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "tp-web-auth-"));
	const port = 5900 + Math.floor(Math.random() * 90);
	const base = `http://127.0.0.1:${port}`;
	const auth = `Basic ${Buffer.from("tester:p@ss:word").toString("base64")}`;
	let child: ChildProcess | undefined;
	let logs = "";

	try {
		child = spawn(process.execPath, [TSX, SERVER, "--mock"], {
			cwd: dir,
			env: {
				...process.env,
				WEB_PORT: String(port),
				WEB_HOST: "127.0.0.1",
				WEB_AUTH_USER: "tester",
				WEB_AUTH_PASS: "p@ss:word",
				FEEDBACK_URL: "https://feedback.example.com/form?id=travel",
				WEB_ACCESS_LOG: "0",
				LOG_LEVEL: "error",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stdout?.on("data", (d) => (logs += String(d)));
		child.stderr?.on("data", (d) => (logs += String(d)));

		for (let i = 0; ; i++) {
			if (i > 100) throw new Error(`服务启动超时\n${logs}`);
			try {
				const res = await fetch(`${base}/api/health`);
				if (res.ok) break;
			} catch {
				/* 尚未监听 */
			}
			await sleep(200);
		}

		// 健康检查豁免, 且所有响应带安全头
		const health = await fetch(`${base}/api/health`);
		assert.equal(health.status, 200);
		const csp = health.headers.get("content-security-policy") ?? "";
		assert.match(csp, /default-src 'self'/);
		assert.match(csp, /https:\/\/\*\.amap\.com/);
		assert.match(csp, /frame-ancestors 'none'/);
		assert.equal(health.headers.get("x-content-type-options"), "nosniff");
		assert.equal(health.headers.get("x-frame-options"), "DENY");
		assert.match(health.headers.get("referrer-policy") ?? "", /strict-origin-when-cross-origin/);
		assert.match(health.headers.get("permissions-policy") ?? "", /camera=\(\)/);

		// 无凭据: 接口与页面都要 401
		for (const path of ["/api/snapshot", "/api/sessions", "/"]) {
			const res = await fetch(`${base}${path}`);
			assert.equal(res.status, 401, path);
			assert.match(res.headers.get("www-authenticate") ?? "", /^Basic /, path);
		}

		// 错误凭据
		const bad = await fetch(`${base}/api/snapshot`, { headers: { authorization: `Basic ${Buffer.from("tester:wrong").toString("base64")}` } });
		assert.equal(bad.status, 401);

		// 正确凭据
		const ok = await fetch(`${base}/api/snapshot`, { headers: { authorization: auth } });
		assert.equal(ok.status, 200);
		const snap = (await ok.json()) as { session: { id: string } };
		assert.ok(snap.session.id);

		// 反馈入口由服务端配置下发
		const cfgRes = await fetch(`${base}/api/config`, { headers: { authorization: auth } });
		assert.equal(cfgRes.status, 200);
		const cfg = (await cfgRes.json()) as { feedbackUrl?: string };
		assert.equal(cfg.feedbackUrl, "https://feedback.example.com/form?id=travel");
	} catch (err) {
		throw new Error(`${(err as Error).message}\n--- server logs ---\n${logs}`);
	} finally {
		if (child && child.exitCode === null) {
			child.kill();
			await sleep(300);
			if (child.exitCode === null) child.kill("SIGKILL");
		}
		await rm(dir, { recursive: true, force: true });
	}
});
