// Live reconstruction demo: starts the real desktop app and clicks through the capture flow with
// the demo building (white model on the canvas, photos of the textured model, COLMAP).
// Only the "where to save the photos" dialog is answered for you. See README.md.
const { app, dialog } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "../..");
const { AERO_DEMO_DATA, AERO_DEMO_OUT, AERO_DEMO_RECORD } = process.env;
const data = path.resolve(AERO_DEMO_DATA || path.join(root, "../GRP-data/drone-building-scans/flat-roof"));
const out = path.resolve(AERO_DEMO_OUT || path.join(root, "build/live-demo"));
const record = AERO_DEMO_RECORD ? path.resolve(AERO_DEMO_RECORD) : null;
const proxy = path.join(data, "proxy/proxy.glb"), reference = path.join(data, "flat-roof.glb");
const [width, height] = (process.env.AERO_DEMO_SIZE || "1024x768").split("x");

for (const file of [proxy, reference, path.join(root, "dist/index.html")]) {
  if (!fs.existsSync(file)) {
    console.error(`缺少文件：${file}（见 tools/live-demo/README.md）`);
    process.exit(1);
  }
}
for (const dir of [path.join(out, "profile"), path.join(out, "photos"), record].filter(Boolean)) fs.mkdirSync(dir, { recursive: true });

// A profile of its own: the demo never touches the user's autosave or recent projects.
app.setPath("appData", path.join(out, "profile"));
if (process.env.AERO_DEMO_SOFTWARE_GL) {
  app.commandLine.appendSwitch("ignore-gpu-blocklist");
  app.commandLine.appendSwitch("use-angle", "swiftshader");
  app.commandLine.appendSwitch("enable-unsafe-swiftshader");
}
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path.join(out, "photos")] });
require("../../desktop/main.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
app.once("browser-window-created", (_event, win) => {
  win.webContents.once("did-finish-load", () => run(win).catch((error) => {
    console.error("演示中断：", error);
    if (record) app.exit(1);
  }));
});

async function run(win) {
  const page = (code) => win.webContents.executeJavaScript(code);
  const until = async (what, code, timeout = 60_000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(250)) {
      const value = await page(code);
      if (value) return value;
      const alert = await page(`document.querySelector(".capture-body [role=alert]")?.textContent`);
      if (alert) throw new Error(alert);
    }
    throw new Error(`等待超时：${what}`);
  };
  const visible = (text) => `[...document.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith(${JSON.stringify(text)}) && b.offsetParent && !b.disabled)`;
  const click = async (text, timeout) => {
    await until(text, `!!${visible(text)}`, timeout);
    await page(`${visible(text)}.click()`);
    await sleep(400);
  };
  const { debugger: cdp } = win.webContents;
  cdp.attach("1.3");
  const load = async (index, file) => { // 0: textured reference, 1: white model
    const { root: doc } = await cdp.sendCommand("DOM.getDocument");
    const { nodeIds } = await cdp.sendCommand("DOM.querySelectorAll", { nodeId: doc.nodeId, selector: '.capture-scroll > input[accept=".glb"]' });
    await cdp.sendCommand("DOM.setFileInputFiles", { nodeId: nodeIds[index], files: [file] });
  };
  const field = async (label, value) => {
    await page(`(() => { const i = document.querySelector('.capture-scroll input[aria-label="${label}"]'); i.closest("details").open = true; i.focus(); i.select(); })()`);
    await win.webContents.insertText(String(value));
    await page("document.activeElement.blur()");
    await sleep(100);
  };
  const log = (text) => console.log(`[demo] ${text}`);

  await click("新建空白项目");
  await click("采集");
  log("加载白模和参考模型");
  await load(1, proxy);
  await until("白模", `document.querySelector(".capture-scroll").textContent.includes("proxy.glb")`);
  await load(0, reference);
  await click("生成航线");
  await field("宽", width);
  await field("高", height);
  await page(`document.querySelectorAll(".capture-scroll details").forEach((d) => { d.open = false; })`);
  log(`生成照片 ${width}×${height}`);
  await click("生成照片");
  let frame = 0, stopped = false;
  const shoot = async () => {
    if (record) fs.writeFileSync(path.join(record, `${String(frame++).padStart(5, "0")}.png`), (await win.webContents.capturePage()).toPNG());
  };
  await shoot();
  await click("生成点云", 60 * 60_000);
  const started = Date.now();
  const status = () => page(`document.querySelector(".capture-body section:not([hidden]) .capture-progress span")?.textContent ?? ""`);
  // Orbit slowly with real mouse drags on empty canvas, like a user looking around.
  const orbit = async () => {
    const box = await page(`(() => { const r = document.querySelector("canvas").getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; })()`);
    const x = Math.round(box[0] + box[2] * 0.12), y = Math.round(box[1] + box[3] * 0.82);
    const mouse = (type, dx) => win.webContents.sendInputEvent({ type, x: x + dx, y, button: "left", clickCount: 1, modifiers: type === "mouseMove" ? ["leftButtonDown"] : [] });
    mouse("mouseDown", 0);
    for (let dx = 2; dx <= 12; dx += 2) { mouse("mouseMove", dx); await sleep(16); }
    mouse("mouseUp", 12);
  };
  let last = "";
  while (!stopped) {
    const text = await status();
    if (text !== last) log(`${((Date.now() - started) / 1000).toFixed(0)} s  ${(last = text) || "完成"}`);
    const error = await page(`document.querySelector(".capture-body [role=alert]")?.textContent`);
    if (error) throw new Error(error);
    if (!text && Date.now() - started > 2000) stopped = true;
    if (text.startsWith("正在建图")) await orbit();
    if (!text || text.startsWith("正在建图") || frame < 2) await shoot();
    await sleep(150);
  }
  log(await page(`document.querySelector(".capture-cloud")?.innerText.replace(/\\n+/g, " | ")`));
  for (let i = 0; i < 40; i++) { await orbit(); await shoot(); }
  if (record) app.exit(0);
  else log("窗口保持打开，可以拖动画布查看点云。");
}
