import assert from "node:assert/strict";
import { test } from "node:test";
import {
	clientIp,
	isOriginAllowed,
	normalizeOrigin,
	requestOrigin,
	requestOriginHeader,
	resolveAmapProxyPath,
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
		"/v3/config/district",
		"/v3/log/init",
		"/v5/geocode/geo",
		"/v3/ip",
		"/v3/weather/weatherInfo",
		"/v3/bus/linename",
	]) {
		assert.deepEqual(resolveAmapProxyPath(path), { ok: true, host: "https://restapi.amap.com" }, path);
	}
});

test("高德代理: 白名单外的路径被拒绝", () => {
	for (const path of ["/", "/v3/staticmap", "/v3/place", "/v3/placeX", "/v3/vectormapx", "/v3/ipx", "/../etc/passwd", "/v1/foo"]) {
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
