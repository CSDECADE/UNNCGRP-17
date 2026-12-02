const fs = require("node:fs/promises");
const { existsSync } = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const run = promisify(execFile);

function configured(name) {
  const value = process.env[name];
  return value && path.isAbsolute(value) ? value : null;
}

// Defaults used when the AERO_* variables are not set: the COLMAP runtime built by
// scripts/build-colmap-runtime.mjs (resources/colmap-runtime when packaged) and a jobs
// folder in the user's profile. See docs/colmap-runtime.md.
let defaults = {
  runtime: path.join(__dirname, "../build/colmap-runtime"),
  scripts: path.join(__dirname, "../tools/colmap"),
  jobs: null,
};

function configure({ packaged, resources, userData }) {
  defaults = {
    runtime: packaged ? path.join(resources, "colmap-runtime") : path.join(__dirname, "../build/colmap-runtime"),
    scripts: packaged ? path.join(resources, "colmap") : path.join(__dirname, "../tools/colmap"),
    jobs: userData ? path.join(userData, "capture-jobs") : null,
  };
}

function jobsRoot() {
  return configured("AERO_CAPTURE_JOBS") ?? defaults.jobs;
}

// The configured Python wins; otherwise the bundled runtime, if it was built / shipped.
function colmapPython() {
  const python = configured("AERO_COLMAP_PYTHON");
  if (python) return { python, bundled: false };
  const bundled = path.join(defaults.runtime, process.platform === "win32" ? "python.exe" : "bin/python3");
  return existsSync(bundled) ? { python: bundled, bundled: true } : null;
}

// Bundled runtime: ignore the user's PYTHON* variables and site-packages, and put the
// runtime's own binaries (COLMAP CLI, CUDA / Qt DLLs on Windows) first on PATH.
function bundledEnv() {
  const dirs = process.platform === "win32"
    ? ["", "Library/mingw-w64/bin", "Library/usr/bin", "Library/bin", "Scripts"]
    : ["bin"];
  const extra = dirs.map((d) => path.join(defaults.runtime, d));
  return { ...process.env, PATH: [...extra, process.env.PATH].filter(Boolean).join(path.delimiter), PYTHONNOUSERSITE: "1" };
}

function capabilities() {
  const jobs = jobsRoot();
  return {
    plan: !!(jobs && configured("AERO_NUAV_EXE")),
    sparse: !!(jobs && colmapPython()),
  };
}

async function runJob(executable, args, env) {
  try {
    await run(executable, args, { timeout: 10 * 60_000, maxBuffer: 8 * 1024 * 1024, ...(env ? { env } : {}) });
  } catch (error) {
    console.error("Capture job failed:", error.stderr || error.message);
    if (error.killed) return { error: "计算超时。请缩小场景或减少照片后重试。" };
    if (error.code === "ENOENT" || error.code === "EACCES") {
      return { error: "本机计算程序无法启动，请检查安装路径和执行权限。" };
    }
    return { error: "计算未生成可用结果，请检查输入与航线设置。" };
  }
}

async function inJob(operation) {
  const root = jobsRoot();
  if (!root) throw new Error("No capture jobs directory configured");
  await fs.mkdir(root, { recursive: true });
  const folder = await fs.mkdtemp(path.join(root, "job-"));
  return operation(folder);
}

async function plan({ obj, start, coverage, demoLimits } = {}) {
  const executable = configured("AERO_NUAV_EXE");
  if (!executable || typeof obj !== "string" || Buffer.byteLength(obj) > 8_000_000 ||
      !Array.isArray(start) || start.length !== 3 ||
      !start.every((n) => Number.isFinite(n) && Math.abs(n) <= 10_000) ||
      !Number.isFinite(coverage) || coverage < 0.01 || coverage > 1) {
    return { error: "规划参数无效，或本机规划器未配置。" };
  }
  return inJob(async (job) => {
    const input = path.join(job, "proxy.obj");
    const output = path.join(job, "route.json");
    await fs.writeFile(input, obj);
    const error = await runJob(executable, [
      input, "--drones", "1", "--start1", start.join(","), "--goal1", start.join(","),
      "--coverage", String(coverage), "--output", output,
      ...(demoLimits === true ? ["--turn-radius", "0", "--climb-angle", "90"] : []),
    ]);
    return error ?? { text: await fs.readFile(output, "utf8") };
  });
}

async function reconstruct(folder) {
  const runtime = colmapPython();
  if (!runtime || !folder) return { error: "请先生成照片包，并配置本机 COLMAP。" };
  return inJob(async (job) => {
    const output = path.join(job, "sparse");
    const script = path.join(defaults.scripts, "reconstruct-sparse.py");
    const error = runtime.bundled
      ? await runJob(runtime.python, ["-s", "-E", script, folder, output], bundledEnv())
      : await runJob(runtime.python, [script, folder, output]);
    return error ?? { text: await fs.readFile(path.join(output, "aero-sparse-cloud.json"), "utf8") };
  });
}

module.exports = { configure, capabilities, plan, reconstruct };
