/**
 * 可复现的随机数: 景点检索/候选顺序/排程打分加入噪声, 让同一目的地多次规划不总是同一批热门景点。
 *
 *   TRAVEL_PLAN_NOISE=0~1   噪声强度 (默认 0.3; 0 = 完全确定)
 *   TRAVEL_PLAN_SEED=<int>  固定种子, 复现某次规划 (默认每次随机; 实际使用的种子记录在 plan.seed)
 */

export type Rng = () => number;

/** mulberry32: 小而快的 32 位种子随机数, 结果在 [0, 1) */
export function createRng(seed: number): Rng {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** 从主种子派生子种子 (不同阶段/不同天用不同序列, 断点续跑也能复现) */
export function deriveSeed(seed: number, salt: string | number): number {
	let h = seed >>> 0;
	for (const ch of String(salt)) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
	return h;
}

export function newSeed(): number {
	const env = Number(process.env.TRAVEL_PLAN_SEED);
	return Number.isFinite(env) && process.env.TRAVEL_PLAN_SEED !== "" && process.env.TRAVEL_PLAN_SEED !== undefined ? env >>> 0 : (Math.random() * 2 ** 32) >>> 0;
}

/** Fisher-Yates, 返回新数组 */
export function shuffle<T>(items: readonly T[], rng: Rng): T[] {
	const a = [...items];
	for (let i = a.length - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1));
		[a[i], a[j]] = [a[j]!, a[i]!];
	}
	return a;
}

/** [-amount, amount] 的均匀抖动 */
export function jitter(rng: Rng, amount: number): number {
	return (rng() * 2 - 1) * amount;
}
