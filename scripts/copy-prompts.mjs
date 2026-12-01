// 把提示词 Markdown 复制到 dist/prompts, 供打包后的 core 在运行时读取。
import { cpSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(root, "src", "prompts");
const target = resolve(root, "dist", "prompts");
if (!existsSync(source)) throw new Error(`提示词目录不存在: ${source}`);
cpSync(source, target, { recursive: true });
console.log(`prompts copied: ${target}`);
