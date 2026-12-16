const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  net,
  protocol,
  session,
  shell,
} = require("electron");
const fs = require("node:fs");
const { mkdirSync } = fs;
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { randomUUID } = require("node:crypto");
const {
  readTextFile,
  writeTextFile,
  validateText,
  assetPath,
  readBinaryFile,
  writeFileAtomic,
  validatePackage,
} = require("./files.cjs");
const captureWorkflow = require("./capture-workflow.cjs");
const { createRecentStore } = require("./recent.cjs");
const { fileError, publicErrorCode } = require("./errors.cjs");

const { productName, version } = require("../package.json");
app.setName(productName);
if (process.platform === "win32")
  app.setAppUserModelId("edu.unnc.p15.flightstudio");
let initializationError;
let renderer;
let recent;
try {
  const profile = path.join(app.getPath("appData"), "Aero P15 Team");
  mkdirSync(profile, { recursive: true });
  app.setPath("userData", profile);
  recent = createRecentStore(profile);
  protocol.registerSchemesAsPrivileged([
    {
      scheme: "p15",
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    },
  ]);
  renderer = path.join(__dirname, app.isPackaged ? "../renderer" : "../dist");
} catch (error) {
  initializationError = error;
}
let win;
let documentPath = null;
let pendingOpen = null;
let fileOperation = false;

function authorize(event) {
  if (
    !win ||
    event.sender !== win.webContents ||
    event.senderFrame !== win.webContents.mainFrame ||
    event.senderFrame.url !== "p15://app/"
  )
    throw new Error("不允许的应用请求");
}
function handle(channel, callback) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      authorize(event);
      return { ok: true, value: await callback(...args) };
    } catch (error) {
      console.error(channel, error);
      return { ok: false, code: publicErrorCode(error) };
    }
  });
}
handle("p15:open", async (kind) => {
  if (!["project", "plan"].includes(kind)) throw new Error("未知文件类型");
  if (fileOperation) return null;
  fileOperation = true;
  try {
    pendingOpen = null;
    const result = await dialog.showOpenDialog(win, {
      title: kind === "project" ? `打开 ${productName} 项目` : "导入方案",
      properties: ["openFile"],
      filters: [{ name: kind === "project" ? `${productName} 项目` : "航拍方案（JSON）", extensions: ["json"] }],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const filename = result.filePaths[0];
    const text = await readTextFile(filename);
    const token = randomUUID();
    if (kind === "project") pendingOpen = { token, filename };
    return { text, token };
  } finally {
    fileOperation = false;
  }
});
handle("p15:accept-open", (token) => {
  if (!pendingOpen || pendingOpen.token !== token)
    throw fileError("EXPIRED");
  documentPath = pendingOpen.filename;
  pendingOpen = null;
  app.addRecentDocument(documentPath);
  if (process.platform === "darwin") win.setRepresentedFilename(documentPath);
});
handle("p15:reset-document", () => {
  documentPath = null;
  pendingOpen = null;
  if (process.platform === "darwin") win.setRepresentedFilename("");
});
handle("p15:save", async (request) => {
  if (
    !request ||
    !["project", "export"].includes(request.kind) ||
    typeof request.name !== "string" ||
    request.name.length > 200
  )
    throw new Error("无效的保存请求");
  validateText(request.text);
  if (fileOperation) return null;
  fileOperation = true;
  try {
    let filename =
      request.kind === "project" && !request.saveAs ? documentPath : null;
    if (!filename) {
      const result = await dialog.showSaveDialog(win, {
        title:
          request.kind === "project" ? `保存 ${productName} 项目` : "导出方案",
        defaultPath:
          documentPath && request.kind === "project"
            ? documentPath
            : request.name.replace(/[\\/:*?"<>|]/g, "-"),
        filters: [{ name: request.kind === "project" ? `${productName} 项目` : "场景与方案（JSON）", extensions: ["json"] }],
      });
      if (result.canceled || !result.filePath) return null;
      filename = result.filePath;
    }
    await writeTextFile(filename, request.text);
    if (request.kind === "project") {
      documentPath = filename;
      app.addRecentDocument(filename);
      if (process.platform === "darwin") win.setRepresentedFilename(filename);
    }
    return { name: path.basename(filename) };
  } finally {
    fileOperation = false;
  }
});
// ---- .aeproj documents ------------------------------------------------------
const PACKAGE_EXTENSION = "aeproj";
async function readDocument(filename) {
  const legacy = path.extname(filename).toLowerCase() === ".json";
  const token = randomUUID();
  pendingOpen = { token, filename, legacy };
  if (legacy) return { kind: "json", text: await readTextFile(filename), fileName: path.basename(filename), token };
  return { kind: "package", bytes: validatePackage(await readBinaryFile(filename)), fileName: path.basename(filename), token };
}
handle("p15:open-project", async () => {
  if (fileOperation) return null;
  fileOperation = true;
  try {
    pendingOpen = null;
    const result = await dialog.showOpenDialog(win, {
      title: `打开 ${productName} 项目`,
      properties: ["openFile"],
      filters: [
        { name: `${productName} 项目`, extensions: [PACKAGE_EXTENSION, "json"] },
      ],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return await readDocument(result.filePaths[0]);
  } finally {
    fileOperation = false;
  }
});
handle("p15:open-recent", async (id) => {
  if (typeof id !== "string") throw new Error("无效的最近项目");
  const entry = await recent.find(id);
  if (!entry) throw fileError("NOT_FOUND");
  pendingOpen = null;
  return readDocument(entry.path);
});
// Called after the renderer validated the content; only then does the file become the document.
handle("p15:accept-project", async (token, name) => {
  if (!pendingOpen || pendingOpen.token !== token) throw fileError("EXPIRED");
  const { filename, legacy } = pendingOpen;
  pendingOpen = null;
  // Legacy JSON projects are upgraded on the next save, which asks for an .aeproj location.
  documentPath = legacy ? null : filename;
  if (process.platform === "darwin") win.setRepresentedFilename(documentPath ?? "");
  if (!legacy) {
    app.addRecentDocument(filename);
    await recent.touch(filename, typeof name === "string" ? name : "");
  }
  return { fileName: legacy ? null : path.basename(filename) };
});
handle("p15:save-package", async (request) => {
  if (!request || typeof request.name !== "string" || request.name.length > 200)
    throw new Error("无效的保存请求");
  validatePackage(request.bytes);
  if (fileOperation) return null;
  fileOperation = true;
  try {
    let filename = request.saveAs ? null : documentPath;
    if (!filename) {
      const base = request.name.replace(/[\\/:*?"<>|]/g, "-") || "未命名项目";
      const result = await dialog.showSaveDialog(win, {
        title: `保存 ${productName} 项目`,
        defaultPath: documentPath ?? `${base}.${PACKAGE_EXTENSION}`,
        filters: [{ name: `${productName} 项目`, extensions: [PACKAGE_EXTENSION] }],
      });
      if (result.canceled || !result.filePath) return null;
      filename = result.filePath;
      if (path.extname(filename).toLowerCase() !== `.${PACKAGE_EXTENSION}`) filename += `.${PACKAGE_EXTENSION}`;
    }
    await writeFileAtomic(filename, request.bytes);
    documentPath = filename;
    app.addRecentDocument(filename);
    await recent.touch(filename, request.name);
    if (process.platform === "darwin") win.setRepresentedFilename(filename);
    return { fileName: path.basename(filename) };
  } finally {
    fileOperation = false;
  }
});
// ---- photo packages (aero-capture) -------------------------------------------
// The renderer streams files into a new folder chosen by the user; paths are whitelisted.
const captures = new Map();
let lastCapture = null;
let captureJobRunning = false;
async function captureJob(operation) {
  if (captureJobRunning) return { error: "已有计算任务正在运行。" };
  captureJobRunning = true;
  try { return await operation(); }
  finally { captureJobRunning = false; }
}
handle("p15:capture-capabilities", () => captureWorkflow.capabilities());
handle("p15:capture-plan", (request) => captureJob(() => captureWorkflow.plan(request)));
handle("p15:capture-gap-plan", (request) => captureJob(async () => {
  const chosen = await dialog.showOpenDialog(win, { title: "选择与白模对齐的完整 ENU 稠密点云",
    properties: ["openFile"], filters: [{ name: "稠密点云 PLY", extensions: ["ply"] }] });
  if (chosen.canceled || !chosen.filePaths.length) return { canceled: true };
  return captureWorkflow.plan(request, chosen.filePaths[0]);
}));
handle("p15:capture-reconstruct", (token) => captureJob(() => {
  const folder = lastCapture?.token === token ? lastCapture.folder : null;
  return captureWorkflow.reconstruct(folder);
}));
const CAPTURE_PATH = /^(capture\.json|planning\/proxy\.obj|images\/[A-Za-z0-9_.-]{1,80}\.(jpg|jpeg|png)|ground_truth\/(poses\.json|reference\.glb|reference_frame\.json|colmap\/(cameras|images|points3D)\.txt))$/;
handle("p15:capture-begin", async (name) => {
  if (typeof name !== "string" || name.length > 120) throw new Error("无效的照片包名称");
  const result = await dialog.showOpenDialog(win, {
    title: "选择照片包的保存位置",
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const base = name.replace(/[\\/:*?"<>|]/g, "-").trim() || "capture";
  let folder = path.join(result.filePaths[0], base);
  for (let i = 2; fs.existsSync(folder); i++) folder = path.join(result.filePaths[0], `${base}-${i}`);
  mkdirSync(folder, { recursive: true });
  const token = randomUUID();
  captures.set(token, folder);
  return { token, folderName: path.basename(folder) };
});
handle("p15:capture-reuse", async (token, request) => {
  const folder = captures.get(token);
  if (!folder) throw fileError("EXPIRED");
  const chosen = await dialog.showOpenDialog(win, { title: "选择原照片包（含 capture.json）", properties: ["openDirectory"] });
  if (chosen.canceled || !chosen.filePaths.length) return null;
  return require("./reuse-photos.cjs").reusePhotos(chosen.filePaths[0], folder, request);
});
handle("p15:capture-write", async (token, relative, bytes) => {
  const folder = captures.get(token);
  if (!folder) throw fileError("EXPIRED");
  if (typeof relative !== "string" || !CAPTURE_PATH.test(relative)) throw new Error("不允许的照片包文件");
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > 256 * 1024 * 1024) throw fileError("TOO_LARGE");
  const filename = path.join(folder, ...relative.split("/"));
  mkdirSync(path.dirname(filename), { recursive: true });
  await writeFileAtomic(filename, bytes);
});
handle("p15:capture-end", async (token, reveal, completed) => {
  const folder = captures.get(token);
  captures.delete(token);
  if (folder && completed === true && fs.existsSync(path.join(folder, "capture.json"))) lastCapture = { token, folder };
  if (folder && !completed && !reveal) {
    // An early cancellation can leave an empty folder. An incomplete package with files is retained.
    await fs.promises.rmdir(folder).catch(err => { if (err.code !== "ENOTEMPTY" && err.code !== "ENOENT") throw err; });
  }
  if (folder && reveal) shell.showItemInFolder(path.join(folder, "capture.json"));
});
handle("p15:recent-list", () => recent.list());
handle("p15:recent-remove", async (id) => {
  if (typeof id !== "string") throw new Error("无效的最近项目");
  await recent.remove(id);
});
function command(name) {
  win?.webContents.send("p15:command", name);
}
function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 640,
    title: productName,
    icon: path.join(renderer, "brand/flightform.png"),
    backgroundColor: "#1e1e1e",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  documentPath = null;
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.once("ready-to-show", () => win.show());
  win.on("closed", () => {
    lastCapture = null;
    captures.clear();
    win = null;
  });
  void win.loadURL("p15://app/");
}
app
  .whenReady()
  .then(() => {
    if (initializationError) throw initializationError;
    nativeTheme.themeSource = "dark";
    app.setAboutPanelOptions({
      applicationName: productName,
      applicationVersion: version,
      iconPath: path.join(renderer, "brand/flightform.png"),
    });
    session.defaultSession.setPermissionRequestHandler(
      (_contents, _permission, callback) => callback(false),
    );
    session.defaultSession.setPermissionCheckHandler(() => false);
    protocol.handle("p15", async (request) => {
      try {
        const response = await net.fetch(
          pathToFileURL(assetPath(renderer, request.url)).href,
        );
        const headers = new Headers(response.headers);
        headers.set(
          "Content-Security-Policy",
          "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob:; worker-src 'self' blob:; font-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'",
        );
        return new Response(response.body, {
          status: response.status,
          headers,
        });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    });
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
        {
          label: "文件",
          submenu: [
            {
              label: "新建项目",
              accelerator: "CmdOrCtrl+N",
              click: () => command("new"),
            },
            {
              label: "打开项目…",
              accelerator: "CmdOrCtrl+O",
              click: () => command("open"),
            },
            { type: "separator" },
            {
              label: "保存",
              accelerator: "CmdOrCtrl+S",
              click: () => command("save"),
            },
            {
              label: "另存为…",
              accelerator: "CmdOrCtrl+Shift+S",
              click: () => command("saveAs"),
            },
            { type: "separator" },
            { role: process.platform === "darwin" ? "close" : "quit" },
          ],
        },
        {
          label: "编辑",
          submenu: [
            {
              label: "撤销",
              accelerator: "CmdOrCtrl+Z",
              click: () => command("undo"),
            },
            {
              label: "重做",
              accelerator: "CmdOrCtrl+Shift+Z",
              click: () => command("redo"),
            },
            { type: "separator" },
            { role: "cut" },
            { role: "copy" },
            { role: "paste" },
            { role: "selectAll" },
          ],
        },
        {
          label: "视图",
          submenu: [
            { role: "resetZoom" },
            { role: "zoomIn" },
            { role: "zoomOut" },
            { type: "separator" },
            { role: "togglefullscreen" },
          ],
        },
        { role: "windowMenu", label: "窗口" },
        {
          label: "帮助",
          submenu: [{ label: "操作说明", click: () => command("help") }],
        },
      ]),
    );
    createWindow();
    app.on("activate", () => {
      if (!BrowserWindow.getAllWindows().length) createWindow();
    });
  })
  .catch((error) => {
    console.error("Application startup failed", error);
    dialog.showErrorBox(`无法打开 ${productName}`, "请关闭应用后重试。若仍无法打开，请重新安装应用；已保存的项目文件不受影响。");
    app.quit();
  });
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
