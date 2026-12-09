const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { existsSync } = require("node:fs");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const run = promisify(execFile);

function configured(name) {
  const value = process.env[name];
  return value && path.isAbsolute(value) ? value : null;
}

function capabilities() {
  const jobs = configured("AERO_CAPTURE_JOBS");
  return {
    plan: !!plannerExecutable(),
    sparse: !!(jobs && configured("AERO_COLMAP_PYTHON")),
  };
}

function plannerExecutable() {
  const local = path.join(__dirname, "../tools/nuav/bin", process.platform === "win32" ? "planner.exe" : "planner");
  return configured("AERO_NUAV_EXE") || (existsSync(local) ? local : null);
}

async function runJob(executable, args) {
  try {
    await run(executable, args, { timeout: 10 * 60_000, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) {
    console.error("Capture job failed:", error.stderr || error.message);
    if (error.killed) return { error: "计算超时。请缩小场景或减少照片后重试。" };
    if (error.code === "ENOENT" || error.code === "EACCES") {
      return { error: "本机计算程序无法启动，请检查安装路径和执行权限。" };
    }
    if (/选项 --fixed-shots/.test(error.stderr || "")) return { error: "规划器版本过旧，请运行 npm run build:planner 后重试。" };
    const fixed = /(?:覆盖规划：)?([12] 号机(?:第 [0-9]+ (?:个拍摄点|段)|拼接路径|固定拍摄点|最终净空)[^\n；]{1,110})/.exec(error.stderr || "");
    if (fixed) return { error: fixed[1] };
    const endpoint = /([12]) 号机(起点|终点)(超出规划域|不满足净空\/高度约束)/.exec(error.stderr || "");
    if (endpoint) return { error: `${endpoint[1]} 号机的${endpoint[2]}${endpoint[3]}，请调整场景坐标后重试。` };
    return { error: "计算未生成可用结果，请检查输入与航线设置。" };
  }
}

async function inJob(operation) {
  const root = configured("AERO_CAPTURE_JOBS");
  if (!root) throw new Error("No capture jobs directory configured");
  await fs.mkdir(root, { recursive: true });
  const folder = await fs.mkdtemp(path.join(root, "job-"));
  return operation(folder);
}

async function plan({ obj, flights, start, coverage, demoLimits, fixedShots } = {}) {
  const executable = plannerExecutable();
  flights ??= [{ start, goal: start }]; // Legacy single-aircraft desktop requests.
  const validPoint = (point) => Array.isArray(point) && point.length === 3 &&
    point.every((n) => Number.isFinite(n) && Math.abs(n) <= 10_000);
  if (!executable || typeof obj !== "string" || Buffer.byteLength(obj) > 8_000_000 ||
      !Array.isArray(flights) || flights.length < 1 || flights.length > 2 ||
      !flights.every((flight) => validPoint(flight?.start) && validPoint(flight?.goal)) ||
      !Number.isFinite(coverage) || coverage < 0.01 || coverage > 1) {
    return { error: "规划参数无效，或本机规划器未配置。" };
  }
  if (fixedShots !== undefined && (!Array.isArray(fixedShots) || fixedShots.length !== flights.length ||
      !fixedShots.every(shots => Array.isArray(shots) && shots.length <= 400 && shots.every(s =>
        validPoint(s?.position) && validPoint(s?.target) && Number.isFinite(s.fov) && s.fov >= 10 && s.fov <= 120))))
    return { error: "固定拍摄点无效，每架无人机最多支持 400 个拍摄点。" };
  async function execute(job) {
    const input = path.join(job, "proxy.obj");
    const output = path.join(job, "route.json");
    await fs.writeFile(input, obj);
    const fixedArgs = [];
    if (fixedShots) {
      const filename = path.join(job, "fixed-shots.txt");
      const rows = fixedShots.flatMap((shots, i) => shots.map(s => [i + 1, ...s.position, ...s.target, s.fov].join(" ")));
      await fs.writeFile(filename, rows.join("\n"));
      fixedArgs.push("--fixed-shots", filename);
      const fovs = fixedShots.flat().map(s => s.fov);
      if (fovs.length) fixedArgs.push("--fov", String(Math.max(...fovs)));
    }
    const error = await runJob(executable, [
      input, "--drones", String(flights.length),
      ...flights.flatMap(({ start, goal }, i) => [`--start${i+1}`, start.join(","), `--goal${i+1}`, goal.join(",")]),
      "--coverage", String(coverage), "--output", output,
      ...fixedArgs,
      ...(demoLimits === true ? ["--turn-radius", "0", "--climb-angle", "90"] : []),
    ]);
    return error ?? { text: await fs.readFile(output, "utf8") };
  }
  if (configured("AERO_CAPTURE_JOBS")) return inJob(execute);
  const job = await fs.mkdtemp(path.join(os.tmpdir(), "aero-plan-"));
  try { return await execute(job); }
  finally { await fs.rm(job, { recursive: true, force: true }); }
}

async function reconstruct(folder) {
  const python = configured("AERO_COLMAP_PYTHON");
  if (!python || !folder) return { error: "请先生成照片包，并配置本机 COLMAP。" };
  return inJob(async (job) => {
    const output = path.join(job, "sparse");
    const script = path.join(__dirname, "../tools/colmap/reconstruct-sparse.py");
    const error = await runJob(python, [script, folder, output]);
    return error ?? { text: await fs.readFile(path.join(output, "aero-sparse-cloud.json"), "utf8") };
  });
}

module.exports = { capabilities, plan, reconstruct };
