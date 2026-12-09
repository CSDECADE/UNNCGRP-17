import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const directory = new URL("./bin/", import.meta.url);
mkdirSync(directory, { recursive: true });
const compiler = process.env.CC || (process.platform === "win32" ? "gcc" : "cc");
const executable = fileURLToPath(new URL(process.platform === "win32" ? "planner.exe" : "planner", directory));
const source = fileURLToPath(new URL("./planner.c", import.meta.url));
const result = spawnSync(compiler, ["-std=c99", "-O2", source, "-lm", "-o", executable], { stdio: "inherit" });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
