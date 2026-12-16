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
    gapPlan: !!(plannerExecutable() && configured("AERO_COLMAP_PYTHON")),
    sparse: !!(jobs && configured("AERO_COLMAP_PYTHON")),
  };
}

function plannerExecutable() {
  const local = path.join(__dirname, "../tools/nuav/bin", process.platform === "win32" ? "planner.exe" : "planner");
  return configured("AERO_NUAV_EXE") || (existsSync(local) ? local : null);
}

async function runJob(executable, args, task) {
  try {
    await run(executable, args, { timeout: 10 * 60_000, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) {
    console.error("Capture job failed:", error.stderr || error.message);
    if (error.killed) return { error: "计算超时。请缩小场景或减少照片后重试。" };
    if (error.code === "ENOENT" || error.code === "EACCES") {
      return { error: "本机计算程序无法启动，请检查安装路径和执行权限。" };
    }
    if (task === "gaps") {
      if (error.stderr?.includes("Reference cameras do not belong"))
        return { error: "稀疏参考机位与固定航线不一致，请核对原照片组及 ENU 对齐变换。" };
      if (error.stderr?.includes("No overlap between")) return { error: "点云与规划白模没有重合，请检查 ENU 坐标和模型位置。" };
      return { error: "缺格分析失败。请检查完整稠密 PLY、规划白模和 Python 环境，详见启动终端。" };
    }
    if (task === "sparse") {
      const stderr = error.stderr || "";
      if (stderr.includes("Could not align the reconstruction to the position priors"))
        return { error: "稀疏点云已生成，但机位无法与定位先验对齐。原始模型已保存在本次任务的 sparse/sparse 目录。" };
      if (stderr.includes("Expected one PINHOLE camera"))
        return { error: "本次重建需要一组相同的相机内参。请检查照片尺寸和无人机相机视场角。" };
      if (stderr.includes("Expected at least four photos"))
        return { error: "稀疏重建需要至少四张带有效定位先验的照片。" };
      if (stderr.includes("No candidate photo pairs"))
        return { error: "没有可配对的照片。请检查每架无人机的拍摄序列及航线之间的重叠。" };
      if (/COLMAP did not reconstruct a model|Too few registered images or no sparse points/.test(stderr))
        return { error: "照片匹配后未得到足够的已注册机位和三维点。请检查相邻照片是否拍到共同的建筑细节。" };
      return { error: "稀疏重建未完成，请查看 Aero 启动终端中的 COLMAP 错误。" };
    }
    if (/选项 --(?:fixed-shots|infill-seconds|infill-fov)/.test(error.stderr || "")) return { error: "规划器版本过旧，请运行 npm run build:planner 后重试。" };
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

async function plan({ obj, flights, start, coverage, demoLimits, fixedShots, infillSeconds = 0, fleetFovFloor, gapCapture } = {}, cloudPath) {
  const executable = plannerExecutable();
  flights ??= [{ start, goal: start }]; // Legacy single-aircraft desktop requests.
  const validPoint = (point) => Array.isArray(point) && point.length === 3 &&
    point.every((n) => Number.isFinite(n) && Math.abs(n) <= 10_000);
  if (!executable || typeof obj !== "string" || Buffer.byteLength(obj) > 8_000_000 ||
      !Array.isArray(flights) || flights.length < 1 || flights.length > 2 ||
      !flights.every((flight) => validPoint(flight?.start) && validPoint(flight?.goal)) ||
      !Number.isFinite(infillSeconds) || infillSeconds < 0 ||
      (fleetFovFloor !== undefined && (!Number.isFinite(fleetFovFloor) || fleetFovFloor < 10 || fleetFovFloor > 120)) ||
      !Number.isFinite(coverage) || coverage < 0.01 || coverage > 1) {
    return { error: "规划参数无效，或本机规划器未配置。" };
  }
  if (fixedShots !== undefined && (!Array.isArray(fixedShots) || fixedShots.length !== flights.length ||
      !fixedShots.every(shots => Array.isArray(shots) && shots.length <= 400 && shots.every(s =>
        validPoint(s?.position) && validPoint(s?.target) && Number.isFinite(s.fov) && s.fov >= 10 && s.fov <= 120))))
    return { error: "固定拍摄点无效，每架无人机最多支持 400 个拍摄点。" };
  if (cloudPath && (!configured("AERO_COLMAP_PYTHON") || !fixedShots?.flat().length || infillSeconds <= 0 ||
      !Number.isInteger(gapCapture?.maxShots) || gapCapture.maxShots < 1 || gapCapture.maxShots > 400 ||
      ![gapCapture.width,gapCapture.height].every(n => Number.isInteger(n) && n >= 64 && n <= 8192)))
    return { error: "缺格补拍需要有效的固定航线、照片尺寸、张数上限和额外时间预算。" };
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
    let gaps;
    if (cloudPath) {
      const targetFile = path.join(job, "infill-targets.txt"), report = path.join(job, "surface-report.json");
      const reference = cloudPath + ".infill.json", tracks = path.join(job, "stable-tracks.txt");
      const useTracks = existsSync(reference);
      const error = await runJob(configured("AERO_COLMAP_PYTHON"), [
        path.join(__dirname, "../tools/colmap/surface_gaps.py"), input, cloudPath, targetFile, report,
        ...(useTracks && process.env.AERO_COMPLEMENTARY_INFILL === "1" ? ["--include-occupancy"] : []),
        ...(useTracks ? ["--reference", reference, "--fixed-shots", path.join(job, "fixed-shots.txt"), "--tracks-out", tracks] : [])
      ], "gaps");
      if (error) return error;
      gaps = JSON.parse(await fs.readFile(report, "utf8"));
      if (!gaps.submitted) return { gaps };
      if (useTracks) fixedArgs.push("--infill-tracks", tracks);
      fixedArgs.push("--infill-targets", targetFile, "--infill-max-shots", String(gapCapture.maxShots),
        "--infill-width", String(gapCapture.width), "--infill-height", String(gapCapture.height));
    }
    const error = await runJob(executable, [
      input, "--drones", String(flights.length),
      ...flights.flatMap(({ start, goal }, i) => [`--start${i+1}`, start.join(","), `--goal${i+1}`, goal.join(",")]),
      "--coverage", String(coverage), "--output", output,
      ...fixedArgs,
      ...(infillSeconds > 0 ? ["--infill-seconds", String(infillSeconds)] : []),
      ...(fixedShots && infillSeconds > 0 && fleetFovFloor !== undefined ? ["--infill-fov", String(fleetFovFloor)] : []),
      ...(demoLimits === true ? ["--turn-radius", "0", "--climb-angle", "90"] : []),
    ]);
    return error ?? { ...(gaps && { gaps }), text: await fs.readFile(output, "utf8") };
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
    const error = await runJob(python, [script, folder, output], "sparse");
    return error ?? { text: await fs.readFile(path.join(output, "aero-sparse-cloud.json"), "utf8") };
  });
}

module.exports = { capabilities, plan, reconstruct };
