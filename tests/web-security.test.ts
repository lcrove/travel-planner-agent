import assert from "node:assert/strict";
import { test } from "node:test";
import {
	basicAuthOk,
	clientIp,
	isDirectLocalRequest,
	isLoopbackAddress,
	isOriginAllowed,
	normalizeOrigin,
	parseCookies,
	requestOrigin,
	requestOriginHeader,
	resolveAmapProxyPath,
	serializeCookie,
	SlidingWindowRateLimiter,
} from "../src/web/security.js";

test("高德代理: 只放行地图实际使用的路径并映射到正确上游", () => {
	assert.deepEqual(resolveAmapProxyPath("/v4/map/styles"), { ok: true, host: "https://webapi.amap.com" });
	assert.deepEqual(resolveAmapProxyPath("/v4/map/styles/abc"), { ok: true, host: "https://webapi.amap.com" });
	assert.deepEqual(resolveAmapProxyPath("/v3/vectormap"), { ok: true, host: "https://fmap01.amap.com" });
	for (const path of [
		"/v3/place/text",
		"/v3/place/around",
		"/v5/place/around",
		"/v3/assistant/inputtips",
		"/v3/direction/driving",
		"/v5/direction/walking",
		"/v4/direction/bicycling",
		"/v3/distance",
		"/v3/geocode/regeo",
		"/v5/geocode/geo",
		"/v3/ip",
		"/v3/weather/weatherInfo",
		"/v3/bus/linename",
	]) {
		assert.deepEqual(resolveAmapProxyPath(path), { ok: true, host: "https://restapi.amap.com" }, path);
	}
});

test("高德代理: 白名单外的路径被拒绝", () => {
	for (const path of ["/", "/v3/config/district", "/v3/staticmap", "/v3/place", "/v3/placeX", "/v3/vectormapx", "/v3/ipx", "/../etc/passwd", "/v1/foo"]) {
		assert.deepEqual(resolveAmapProxyPath(path), { ok: false }, path);
	}
});

test("Origin 校验: 默认只允许本机, 配置后只允许精确来源", () => {
	assert.equal(isOriginAllowed("http://127.0.0.1:5180", []), true);
	assert.equal(isOriginAllowed("http://localhost:3000", []), true);
	assert.equal(isOriginAllowed("https://evil.example", []), false);
	assert.equal(isOriginAllowed(null, []), false);

	assert.equal(isOriginAllowed("https://travel.example.com", ["https://travel.example.com"]), true);
	assert.equal(isOriginAllowed("https://travel.example.com/", ["https://travel.example.com"]), true);
	assert.equal(isOriginAllowed("http://127.0.0.1:5180", ["https://travel.example.com"]), false);
	assert.equal(isOriginAllowed("https://evil.example", ["https://travel.example.com"]), false);
});

test("Origin 头解析: 优先 Origin, 回退 Referer, 非法值返回 null", () => {
	assert.equal(requestOriginHeader({ origin: "http://127.0.0.1:5180" }), "http://127.0.0.1:5180");
	assert.equal(requestOriginHeader({ referer: "https://travel.example.com/plan?id=1" }), "https://travel.example.com");
	assert.equal(requestOriginHeader({ origin: "null", referer: "https://travel.example.com/x" }), "https://travel.example.com");
	assert.equal(requestOriginHeader({ origin: "null" }), null);
	assert.equal(requestOriginHeader({ referer: "not a url" }), null);
	assert.equal(requestOriginHeader({}), null);
	assert.equal(normalizeOrigin("ftp://example.com"), null);
});

test("客户端 IP: 默认忽略伪造的 X-Forwarded-For, 仅在信任代理时读取", () => {
	const req = { headers: { "x-forwarded-for": "9.9.9.9, 10.0.0.1" }, socket: { remoteAddress: "::ffff:127.0.0.1" } };
	assert.equal(clientIp(req), "127.0.0.1");
	assert.equal(clientIp(req, true), "9.9.9.9");

	const real = { headers: { "x-real-ip": "8.8.8.8" }, socket: { remoteAddress: "10.0.0.2" } };
	assert.equal(clientIp(real, true), "8.8.8.8");
	assert.equal(clientIp({ headers: {}, socket: {} }), "unknown");
});

test("requestOrigin: 兼容反向代理头并提供回退", () => {
	const req = {
		headers: { "x-forwarded-proto": "https", "x-forwarded-host": "travel.example.com" },
	};
	assert.equal(requestOrigin(req, "127.0.0.1:5180"), "https://travel.example.com");
	assert.equal(requestOrigin({ headers: { host: "127.0.0.1:5180" } }, "127.0.0.1:5180"), "http://127.0.0.1:5180");
	assert.equal(requestOrigin({ headers: {} }, "127.0.0.1:5180"), "http://127.0.0.1:5180");
});

test("Basic Auth: 正确凭据通过, 缺失/错误/格式异常拒绝", () => {
	const basic = (s: string) => `Basic ${Buffer.from(s).toString("base64")}`;
	assert.equal(basicAuthOk(basic("alice:secret"), "alice", "secret"), true);
	assert.equal(basicAuthOk(basic("alice:secret:with:colon"), "alice", "secret:with:colon"), true);
	assert.equal(basicAuthOk(basic("alice:wrong"), "alice", "secret"), false);
	assert.equal(basicAuthOk(basic("bob:secret"), "alice", "secret"), false);
	assert.equal(basicAuthOk(undefined, "alice", "secret"), false);
	assert.equal(basicAuthOk("Bearer abc", "alice", "secret"), false);
	assert.equal(basicAuthOk(basic("no-colon"), "alice", "secret"), false);
	assert.equal(basicAuthOk(`Basic ${Buffer.from("alice:secret").toString("base64")}`, "alice", "secret"), true);
});

test("Cookie: 解析/序列化, 默认 HttpOnly + SameSite=Lax", () => {
	assert.deepEqual(parseCookies("a=1; b=hello%20world; broken"), { a: "1", b: "hello world" });
	assert.deepEqual(parseCookies(undefined), {});
	const cookie = serializeCookie("tp_visitor", "abc-123", { secure: true });
	assert.match(cookie, /tp_visitor=abc-123/);
	assert.match(cookie, /HttpOnly/);
	assert.match(cookie, /SameSite=Lax/);
	assert.match(cookie, /Secure/);
	assert.match(cookie, /Path=\//);
});

test("本机直连判定: 环回地址且没有代理头", () => {
	assert.equal(isLoopbackAddress("127.0.0.1"), true);
	assert.equal(isLoopbackAddress("::1"), true);
	assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
	assert.equal(isLoopbackAddress("10.0.0.1"), false);
	assert.equal(isLoopbackAddress(undefined), false);

	const direct = { headers: {}, socket: { remoteAddress: "127.0.0.1" } };
	const proxied = { headers: { "x-forwarded-for": "1.2.3.4" }, socket: { remoteAddress: "127.0.0.1" } };
	const remote = { headers: {}, socket: { remoteAddress: "10.0.0.8" } };
	assert.equal(isDirectLocalRequest(direct), true);
	assert.equal(isDirectLocalRequest(proxied), false);
	assert.equal(isDirectLocalRequest(remote), false);
});

test("滑动窗口限流: 超过上限拒绝, 窗口过去后恢复", () => {
	const limiter = new SlidingWindowRateLimiter(2, 1000);
	assert.equal(limiter.allow("a", 0), true);
	assert.equal(limiter.allow("a", 1), true);
	assert.equal(limiter.allow("a", 2), false);
	assert.equal(limiter.retryAfterMs("a", 2), 998);
	assert.equal(limiter.allow("b", 2), true, "不同 key 互不影响");
	assert.equal(limiter.allow("a", 1002), true);
	assert.equal(limiter.retryAfterMs("a", 1002), 1000);

	const blocked = new SlidingWindowRateLimiter(1, 1000);
	assert.equal(blocked.allow("x", 0), true);
	assert.equal(blocked.allow("x", 500), false);
	assert.equal(blocked.retryAfterMs("x", 500), 500);
	assert.throws(() => new SlidingWindowRateLimiter(0, 1000));
});
