// Builds the COLMAP runtime that ships with the desktop app: a self-contained conda-forge
// environment (Python + PyCOLMAP + COLMAP CLI + CUDA 12.9 runtime libraries) in
// build/colmap-runtime/. electron-builder copies it to resources/colmap-runtime/.
//
// Needs micromamba, mamba or conda (set MAMBA_EXE to pick one). The environment is not
// cross-platform, so each platform has its own folder: build/colmap-runtime (linux-64) and
// build/colmap-runtime-win (win-64). The Windows one can also be built on Linux; its self-check
// then runs under Wine.
//
//   npm run build:colmap-runtime
//   npm run build:colmap-runtime -- --platform win-64
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const spec = path.join(root, "tools/colmap/runtime/environment.yml");
const hostWindows = process.platform === "win32";
const host = { "linux-x64": "linux-64", "win32-x64": "win-64" }[`${process.platform}-${process.arch}`];
const option = process.argv.indexOf("--platform");
const platform = option < 0 ? host : process.argv[option + 1];
if (!host || !["linux-64", "win-64"].includes(platform) || (platform === "linux-64" && host !== platform)) {
  fail(`不支持在 ${process.platform}-${process.arch} 上构建 ${platform ?? "运行时"}；只支持 linux-64 和 win-64。`);
}
const windows = platform === "win-64";
const target = path.join(root, windows ? "build/colmap-runtime-win" : "build/colmap-runtime");

function fail(message) {
  console.error(message);
  process.exit(1);
}

function solver() {
  const candidates = [process.env.MAMBA_EXE, "micromamba", "mamba", "conda"].filter(Boolean);
  for (const exe of candidates) {
    const probe = spawnSync(exe, ["--version"], { encoding: "utf8", shell: hostWindows && !path.isAbsolute(exe) });
    if (probe.status === 0) return exe;
  }
  fail("找不到 micromamba / mamba / conda。安装其中一个，或用 MAMBA_EXE 指定其路径。");
}

function run(exe, args, options = {}) {
  console.log(`> ${exe} ${args.join(" ")}`);
  const result = spawnSync(exe, args, { stdio: "inherit", shell: hostWindows && !path.isAbsolute(exe), ...options });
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
run(exe, ["create", "--yes", "--platform", platform, "--prefix", target, "--file", spec], {
  // The solver checks the build machine's driver (__cuda); the runtime runs on users' machines,
  // so declare the CUDA version the packages are built for instead.
  env: {
    ...process.env, CONDA_SUBDIR: platform, CONDA_OVERRIDE_CUDA: process.env.CONDA_OVERRIDE_CUDA ?? "12.9",
    ...(windows && !hostWindows ? { CONDA_OVERRIDE_WIN: process.env.CONDA_OVERRIDE_WIN ?? "10.0.19045" } : {}),
    CONDA_PKGS_DIRS: process.env.CONDA_PKGS_DIRS ?? path.join(root, "build/conda-pkgs"),
  },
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

// On Linux, conda puts pure-Python packages of a win-64 environment in lib/, bin/ and share/. They
// are only pip, setuptools and the like, and lib/ would collide with Lib/ on Windows.
if (windows && !hostWindows) for (const d of ["lib", "bin", "share"]) rmSync(path.join(target, d), { recursive: true, force: true });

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
if (windows) trimWindows(); else trimLinux();

// Linux: keep only Python, the COLMAP CLI and the shared libraries they link (ldd closure).
// conda-forge's COLMAP pulls in FFmpeg, OpenVINO, Faiss, Qt plugins, Mesa drivers and so on
// that sparse / dense reconstruction never loads; this roughly halves the runtime.
function trimLinux() {
  const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const file = path.join(dir, e.name);
    return e.isDirectory() ? files(file) : [file];
  });
  const lib = path.join(target, "lib");
  // The real directory, not the python3.1 -> python3.12 symlink conda-forge also ships.
  const stdlib = readdirSync(lib, { withFileTypes: true }).find((e) => e.isDirectory() && /^python3\.\d+$/.test(e.name))?.name;
  if (!stdlib) fail("运行时里找不到 Python 标准库目录。");
  const py = path.join(lib, stdlib);
  for (const rel of ["test", "idlelib", "tkinter", "turtledemo", "ensurepip", "lib-dynload/_tkinter"]) {
    for (const f of readdirSync(path.dirname(path.join(py, rel)))) {
      if (f === path.basename(rel) || f.startsWith(`${path.basename(rel)}.`)) rmSync(path.join(path.dirname(path.join(py, rel)), f), { recursive: true, force: true });
    }
  }
  // setuptools also leaves a .pth that imports _distutils_hack; without it Python prints an error on start.
  for (const f of readdirSync(path.join(py, "site-packages"))) {
    if (/^(pip|setuptools|wheel|_distutils_hack|distutils-precedence\.pth)([-.]|$)/.test(f)) rmSync(path.join(py, "site-packages", f), { recursive: true, force: true });
  }
  for (const f of readdirSync(path.join(target, "bin"))) {
    if (!/^(python3(\.\d+)?|colmap)$/.test(f)) rmSync(path.join(target, "bin", f), { recursive: true, force: true });
  }
  for (const d of ["share", "man", "fonts", "libexec", "sbin", "var", "compiler_compat", "x86_64-conda-linux-gnu"]) {
    rmSync(path.join(target, d), { recursive: true, force: true });
  }
  const seeds = [path.join(target, "bin/colmap"), path.join(target, "bin/python3"),
    ...files(py).filter((f) => f.endsWith(".so"))];
  const keep = new Set();
  const stack = seeds.map((f) => realpathSync(f));
  while (stack.length) {
    const file = stack.pop();
    if (keep.has(file)) continue;
    keep.add(file);
    const out = spawnSync("ldd", [file], { encoding: "utf8" }).stdout ?? "";
    for (const [, dep] of out.matchAll(/=> (\/\S+)/g)) {
      const real = realpathSync(dep);
      if (real.startsWith(target + path.sep)) stack.push(real);
    }
  }
  const candidates = [...files(lib).filter((f) => !f.startsWith(py + path.sep)),
    ...(existsSync(path.join(target, "targets")) ? files(path.join(target, "targets")) : [])];
  for (const f of candidates) if (!lstatSync(f).isSymbolicLink() && !keep.has(f)) rmSync(f);
  for (const f of candidates) if (lstatSync(f, { throwIfNoEntry: false })?.isSymbolicLink() && !existsSync(f)) rmSync(f);
  (function dropEmpty(dir) {
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) dropEmpty(path.join(dir, e.name));
    if (dir !== target && readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
  })(target);
}

// DLL names a PE file needs: imported, delay-loaded or the target of a forwarded export.
function peImports(file) {
  const b = readFileSync(file);
  if (b.length < 0x40 || b.readUInt16LE(0) !== 0x5a4d) return [];
  const pe = b.readUInt32LE(0x3c), opt = pe + 24;
  if (b.readUInt16LE(opt) !== 0x20b) return []; // PE32+ only
  const sections = Array.from({ length: b.readUInt16LE(pe + 6) }, (_, i) => {
    const s = opt + b.readUInt16LE(pe + 20) + i * 40;
    return { va: b.readUInt32LE(s + 12), size: b.readUInt32LE(s + 16), raw: b.readUInt32LE(s + 20) };
  });
  const offset = (rva) => {
    const s = sections.find((x) => rva >= x.va && rva < x.va + x.size);
    return s ? rva - s.va + s.raw : -1;
  };
  const names = [];
  for (const [directory, step, field] of [[1, 20, 12], [13, 32, 4]]) {
    const rva = b.readUInt32LE(opt + 112 + directory * 8);
    for (let at = rva ? offset(rva) : -1; at >= 0; at += step) {
      const name = offset(b.readUInt32LE(at + field));
      if (b.readUInt32LE(at + field) === 0 || name < 0) break;
      names.push(b.toString("latin1", name, b.indexOf(0, name)).toLowerCase());
    }
  }
  // Exports forwarded to another DLL ("mkl_rt.3.dll.caxpy_" in conda-forge's libblas.dll).
  const start = b.readUInt32LE(opt + 112), end = start + b.readUInt32LE(opt + 116), table = start ? offset(start) : -1;
  if (table >= 0) {
    const functions = offset(b.readUInt32LE(table + 28));
    for (let i = 0; functions >= 0 && i < b.readUInt32LE(table + 20); i++) {
      const rva = b.readUInt32LE(functions + i * 4);
      if (rva < start || rva >= end) continue;
      const text = b.toString("latin1", offset(rva), b.indexOf(0, offset(rva))).toLowerCase();
      const dll = text.slice(0, text.lastIndexOf("."));
      names.push(dll.endsWith(".dll") ? dll : `${dll}.dll`);
    }
  }
  return [...new Set(names)];
}

// Windows: the same idea as trimLinux, following the DLL import tables. It also keeps the installer
// below the 2 GB that NSIS can handle.
function trimWindows() {
  const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const file = path.join(dir, e.name);
    return e.isDirectory() ? files(file) : [file];
  });
  const lib = path.join(target, "Lib"), bin = path.join(target, "Library/bin");
  for (const d of ["test", "idlelib", "tkinter", "turtledemo", "ensurepip"]) rmSync(path.join(lib, d), { recursive: true, force: true });
  for (const f of readdirSync(path.join(lib, "site-packages"))) {
    if (/^(pip|setuptools|wheel|_distutils_hack|distutils-precedence\.pth)([-.]|$)/.test(f)) rmSync(path.join(lib, "site-packages", f), { recursive: true, force: true });
  }
  for (const f of readdirSync(path.join(target, "DLLs"))) if (/^(_tkinter|_test|tcl|tk)/.test(f)) rmSync(path.join(target, "DLLs", f));
  for (const d of ["libs", "Tools", "Scripts", "fonts", "etc"]) rmSync(path.join(target, d), { recursive: true, force: true });
  for (const d of readdirSync(path.join(target, "Library"))) if (d !== "bin") rmSync(path.join(target, "Library", d), { recursive: true, force: true });

  const dlls = new Map([bin, target].flatMap((dir) => readdirSync(dir)
    .filter((f) => /\.dll$/i.test(f)).map((f) => [f.toLowerCase(), path.join(dir, f)])));
  // Loaded by name at run time, so in no import table: MKL's threading and CPU-specific kernels
  // behind mkl_rt, and the CUDA JIT libraries behind cuBLAS / cuSPARSE / cuSOLVER.
  const dynamic = /^(mkl_(core|intel_thread|sequential|def|mc3|avx2|avx512|avx10|vml_.*)\..*|libiomp5md|nvjitlink_.*|nvrtc(-builtins)?64_(?!.*\.alt).*|cublaslt64_.*)/;
  const stack = [path.join(bin, "colmap.exe"), path.join(target, "python.exe"),
    ...files(lib).filter((f) => /\.(pyd|dll)$/i.test(f)), ...files(path.join(target, "DLLs")).filter((f) => /\.(pyd|dll)$/i.test(f)),
    ...[...dlls].filter(([name]) => dynamic.test(name)).map(([, file]) => file)];
  const keep = new Set();
  while (stack.length) {
    const file = stack.pop();
    if (keep.has(file)) continue;
    keep.add(file);
    for (const name of peImports(file)) if (dlls.has(name)) stack.push(dlls.get(name));
  }
  // The C runtime and its api-ms-win-* forwarders in the root stay as they are.
  for (const f of files(bin)) if (!keep.has(f)) rmSync(f);
  for (const f of files(target)) if (/\.pdb$/i.test(f)) rmSync(f);
  for (const d of readdirSync(bin, { withFileTypes: true })) if (d.isDirectory()) rmSync(path.join(bin, d.name), { recursive: true });
}

const python = path.join(target, windows ? "python.exe" : "bin/python3");
const cross = windows && !hostWindows;
const probe = spawnSync(cross ? "wine" : python, [...(cross ? [python] : []), "-s", "-E", "-c",
  "import json, pycolmap; print(json.dumps({'pycolmap': pycolmap.__version__, 'cuda': getattr(pycolmap, 'has_cuda', None)}))"],
  { encoding: "utf8", env: windows
    ? { ...process.env, WINEPATH: path.join(target, "Library/bin"), WINEDEBUG: "-all", PATH: [path.join(target, "Library/bin"), process.env.PATH].join(path.delimiter) }
    : process.env });
if (probe.status !== 0) fail(`运行时自检失败${cross ? "（需要 Wine）" : ""}：\n${probe.stderr ?? probe.error}`);
const check = JSON.parse(probe.stdout.trim());
if (check.cuda === false) fail(`PyCOLMAP ${check.pycolmap} 不带 CUDA，请检查 environment.yml 的 build 约束。`);

const cuda = packages.find((p) => p.name === "cuda-cudart")?.version ?? "";
writeFileSync(path.join(target, "aero-runtime.json"), JSON.stringify({
  format: "aero-colmap-runtime", version: 1, platform, python: path.relative(target, python).split(path.sep).join("/"),
  pycolmap: check.pycolmap, cudaRuntime: cuda, packages,
}, null, 2));
console.log(`COLMAP 运行时已生成：${target}`);
console.log(`PyCOLMAP ${check.pycolmap}，CUDA 运行时 ${cuda}，${packages.length} 个包，${(size(target) / 2 ** 20).toFixed(0)} MB。`);
