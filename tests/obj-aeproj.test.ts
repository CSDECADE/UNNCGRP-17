import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { packSession, unpackSession } from "../src/core/aeproj/package.ts";
import { readZip } from "../src/core/aeproj/zip.ts";
import { HISTORY_LIMIT, startHistory, pushHistory, undoHistory, redoHistory, jumpHistory } from "../src/core/history.ts";
import { emptyProject, serializeProject, parseProject } from "../src/core/project.ts";
import { defaultReconstruction, meshAsset } from "../src/core/reconstruction.ts";
import { beginMeshTransformSession, commitTransformHistory, updateTransformSession } from "../src/core/transform.ts";
import { prepareObjImport } from "../src/features/obj-import/obj.ts";

test("an OBJ scene, 60 labeled edits, checkpoints and GLB capture assets round-trip in one .aeproj", async () => {
  const legacy = emptyProject();
  const { project, model } = prepareObjImport(legacy, "v 0 0 0\nv 3 0 0\nv 0 2 0\nf 1 2 3\n", "wall.obj");
  const mesh = project.objResources![0].meshes[0];
  let history = startHistory(project, "Imported wall", 1);
  for (let i = 0; i < HISTORY_LIMIT; i++) {
    const session = beginMeshTransformSession(history.present.project, {
      modelId: model.id, meshId: mesh.id, vertexId: "v1",
    })!;
    history = commitTransformHistory(history, updateTransformSession(session, { elementDelta: [0, 0, .01] }), "Move wall vertex");
  }
  assert.equal(history.past.length, 60);
  const capture = defaultReconstruction();
  const bytes = readFileSync(new URL("../public/models/building.glb", import.meta.url));
  capture.reference = await meshAsset("reference.glb", bytes);
  capture.proxy = await meshAsset("proxy.glb", bytes);
  const checkpoints = [
    { id: "legacy", name: "Initial v1 scene", createdAt: 1, project: legacy },
    { id: "mesh", name: "Original wall geometry", createdAt: 2, project },
  ];
  const savedHistory = undoHistory(history);
  const packed = await packSession({ history: savedHistory, checkpoints, reconstruction: capture }, {
    generator: { name: "Aero", version: "test" },
  });
  const zip = await readZip(packed, { maxEntries: 12, maxEntryBytes: 10_000_000, maxTotalBytes: 20_000_000 });
  assert.equal(JSON.parse(new TextDecoder().decode(zip.get("manifest.json"))).projectVersion, 2);
  assert.equal([...zip.keys()].filter(name => name.endsWith(".glb")).length, 1);
  const { session: restored } = await unpackSession(packed);
  assert.deepEqual(restored.history, savedHistory);
  assert.deepEqual(restored.checkpoints, checkpoints);
  assert.equal(restored.reconstruction?.reference?.sha256, capture.reference.sha256);
  assert.deepEqual(Buffer.from(restored.reconstruction!.proxy!.bytes), bytes);
  assert.deepEqual(jumpHistory(restored.history, 0).present.project, project);
  assert.deepEqual(redoHistory(restored.history).present.project, history.present.project);
  assert.deepEqual(parseProject(serializeProject(project)), project);
});

test("the .aeproj saver rejects invalid OBJ scenes in history and checkpoints", async () => {
  const legacy = emptyProject();
  const { project } = prepareObjImport(legacy, "v 0 0 0\nv 3 0 0\nv 0 2 0\nf 1 2 3\n", "wall.obj");
  const invalid = { ...project, version: 2 as const, objResources: [] };
  const history = startHistory(legacy);
  const options = { generator: { name: "Aero", version: "test" } };
  await assert.rejects(packSession({
    history: undoHistory(pushHistory(history, invalid, "Invalid OBJ scene")),
    checkpoints: [],
  }, options), /OBJ/);
  await assert.rejects(packSession({
    history,
    checkpoints: [{ id: "bad", name: "Missing geometry", createdAt: 1, project: invalid }],
  }, options), /OBJ/);
});
