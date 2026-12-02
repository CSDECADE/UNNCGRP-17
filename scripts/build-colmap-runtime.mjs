// Builds the COLMAP runtime that ships with the desktop app: a self-contained conda-forge
// environment (Python + PyCOLMAP + COLMAP CLI + CUDA 12.9 runtime libraries) in
// build/colmap-runtime/. electron-builder copies it to resources/colmap-runtime/.
//
// Needs micromamba, mamba or conda (set MAMBA_EXE to pick one). Build on the platform you
// ship (linux-64 or win-64): the environment is not cross-platform.
//
//   npm run build:colmap-runtime
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const spec = path.join(root, "tools/colmap/runtime/environment.yml");
const target = path.join(root, "build/colmap-runtime");
const windows = process.platform === "win32";
const platform = { "linux-x64": "linux-64", "win32-x64": "win-64" }[`${process.platform}-${process.arch}`];
if (!platform) fail(`不支持在 ${process.platform}-${process.arch} 上构建；只支持 linux-64 和 win-64。`);

function fail(message) {
  console.error(message);
  process.exit(1);
}

function solver() {
  const candidates = [process.env.MAMBA_EXE, "micromamba", "mamba", "conda"].filter(Boolean);
  for (const exe of candidates) {
    const probe = spawnSync(exe, ["--version"], { encoding: "utf8", shell: windows && !path.isAbsolute(exe) });
    if (probe.status === 0) return exe;
  }
  fail("找不到 micromamba / mamba / conda。安装其中一个，或用 MAMBA_EXE 指定其路径。");
}

function run(exe, args, options = {}) {
  console.log(`> ${exe} ${args.join(" ")}`);
  const result = spawnSync(exe, args, { stdio: "inherit", shell: windows && !path.isAbsolute(exe), ...options });
  if (result.status !== 0) fail(`命令失败（退出码 ${result.status}）。`);
}

function size(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) total += size(file);
    else if (entry.isFile()) total += statSync(file).size;
  }
  return total;
}

const exe = solver();
rmSync(target, { recursive: true, force: true });
mkdirSync(path.dirname(target), { recursive: true });
run(exe, ["create", "--yes", "--prefix", target, "--file", spec], {
  env: { ...process.env, CONDA_SUBDIR: platform, CONDA_PKGS_DIRS: process.env.CONDA_PKGS_DIRS ?? path.join(root, "build/conda-pkgs") },
});

// Package list and licence files (required to redistribute, including NVIDIA's CUDA EULA),
// read from conda-meta before it is removed: it records paths of the build machine.
const meta = path.join(target, "conda-meta");
const packages = [];
for (const file of readdirSync(meta).filter((f) => f.endsWith(".json"))) {
  const record = JSON.parse(readFileSync(path.join(meta, file), "utf8"));
  packages.push({ name: record.name, version: record.version, build: record.build, license: record.license ?? "" });
  const licences = record.extracted_package_dir && path.join(record.extracted_package_dir, "info/licenses");
  if (licences && existsSync(licences)) cpSync(licences, path.join(target, "licenses", record.name), { recursive: true });
}
packages.sort((a, b) => a.name.localeCompare(b.name));

// Drop what is only needed to compile against the environment.
const prune = windows
  ? ["conda-meta", "include", "Library/include", "Library/share/doc", "Library/cmake", "Library/lib/cmake", "Library/lib/pkgconfig"]
  : ["conda-meta", "include", "share/doc", "share/man", "share/info", "share/gtk-doc", "lib/cmake", "lib/pkgconfig"];
for (const rel of prune) rmSync(path.join(target, rel), { recursive: true, force: true });
(function dropStatic(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) dropStatic(file);
    else if (entry.name.endsWith(".a")) rmSync(file);
  }
})(path.join(target, windows ? "Library/lib" : "lib"));

const python = path.join(target, windows ? "python.exe" : "bin/python3");
const probe = spawnSync(python, ["-s", "-E", "-c",
  "import json, pycolmap; print(json.dumps({'pycolmap': pycolmap.__version__, 'cuda': getattr(pycolmap, 'has_cuda', None)}))"],
  { encoding: "utf8" });
if (probe.status !== 0) fail(`运行时自检失败：\n${probe.stderr}`);
const check = JSON.parse(probe.stdout.trim());
if (check.cuda === false) fail(`PyCOLMAP ${check.pycolmap} 不带 CUDA，请检查 environment.yml 的 build 约束。`);

const cuda = packages.find((p) => p.name === "cuda-cudart")?.version ?? "";
writeFileSync(path.join(target, "aero-runtime.json"), JSON.stringify({
  format: "aero-colmap-runtime", version: 1, platform, python: path.relative(target, python).split(path.sep).join("/"),
  pycolmap: check.pycolmap, cudaRuntime: cuda, packages,
}, null, 2));
console.log(`COLMAP 运行时已生成：${target}`);
console.log(`PyCOLMAP ${check.pycolmap}，CUDA 运行时 ${cuda}，${packages.length} 个包，${(size(target) / 2 ** 20).toFixed(0)} MB。`);
