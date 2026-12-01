import assert from "node:assert/strict";
import { test } from "node:test";
import { ipForLog, levelEnabled, redact } from "../src/web/logger.js";

test("日志脱敏: 敏感字段递归替换, 统计字段保留", () => {
	const out = redact({
		authorization: "Bearer secret",
		cookie: "tp_visitor=abc",
		api_key: "k-123",
		"access-token": "t-123",
		password: "p",
		totalTokens: 1234,
		tokens: 12,
		nested: { secret: "s", jscode: "jc", token: "t", tokenCount: 3 },
		items: [{ apiKey: "camel" }, { ok: 1 }],
	}) as Record<string, unknown>;
	assert.equal(out.authorization, "[REDACTED]");
	assert.equal(out.cookie, "[REDACTED]");
	assert.equal(out.api_key, "[REDACTED]");
	assert.equal(out["access-token"], "[REDACTED]");
	assert.equal(out.password, "[REDACTED]");
	assert.equal(out.totalTokens, 1234, "totalTokens 不是敏感字段");
	assert.equal(out.tokens, 12, "token 数量不是敏感字段");
	const nested = out.nested as Record<string, unknown>;
	assert.equal(nested.secret, "[REDACTED]");
	assert.equal(nested.jscode, "[REDACTED]");
	assert.equal(nested.token, "[REDACTED]");
	assert.equal(nested.tokenCount, 3);
	const items = out.items as Record<string, unknown>[];
	assert.equal(items[0]!.apiKey, "[REDACTED]", "camelCase apiKey 也应脱敏");
	assert.equal(items[1]!.ok, 1);
});

test("日志脱敏: 长字符串截断, Error 保留 name/message/stack", () => {
	const out = redact({ long: "a".repeat(600), err: new Error("boom") }) as {
		long: string;
		err: { name: string; message: string; stack: string };
	};
	assert.equal(out.long.length, 501);
	assert.ok(out.long.endsWith("…"));
	assert.equal(out.err.name, "Error");
	assert.equal(out.err.message, "boom");
	assert.match(out.err.stack, /boom/);
});

test("日志 IP 打码", () => {
	assert.equal(ipForLog("1.2.3.4"), "1.2.3.x");
	assert.equal(ipForLog("::ffff:1.2.3.4"), "1.2.3.x");
	assert.equal(ipForLog(undefined), "");
});

test("LOG_LEVEL 过滤", () => {
	const old = process.env.LOG_LEVEL;
	try {
		process.env.LOG_LEVEL = "warn";
		assert.equal(levelEnabled("debug"), false);
		assert.equal(levelEnabled("info"), false);
		assert.equal(levelEnabled("warn"), true);
		assert.equal(levelEnabled("error"), true);
		process.env.LOG_LEVEL = "debug";
		assert.equal(levelEnabled("debug"), true);
	} finally {
		if (old === undefined) delete process.env.LOG_LEVEL;
		else process.env.LOG_LEVEL = old;
	}
});
