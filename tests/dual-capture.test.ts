import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Box3, Quaternion, Vector3 } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { buildingPivotOffset, canSelectBuildingParts, instantiate, placedModelBounds, plannerObj } from "../src/scene/meshLoader.ts";
import { activePartOffsets, activePartTransforms, buildingPartPrefix, partRotation, wholeBuilding } from "../src/core/capture/buildingPlacement.ts";
import { eulerFromDegrees, rotationDegrees } from "../src/scene/dragMath.ts";
import { applyNuavCaptureRoute, fixedShotRequest, plannerWorld } from "../src/core/capture/nuav.ts";
import { capturePlanStatus, queueFixedShotCheck, recordCapturePlanEdit, routeCoverage, routeOverviewMetrics } from "../src/core/capture/planStatus.ts";
import { applyRoute } from "../src/core/capture/orbit.ts";
import { appToEnu, buildCapturePackage } from "../src/core/capture/format.ts";
import { emptyProject, importPlan, makeDrone, makeModel, poseAt, timing, validateProject } from "../src/core/project.ts";
import { objectRotation, unitScale } from "../src/core/objectPose.ts";
import { defaultReconstruction, DEFAULT_CAPTURE, meshAsset } from "../src/core/reconstruction.ts";
import { packSession, unpackSession } from "../src/core/aeproj/package.ts";
import { sessionWithBuildingPlacement, pushHistory, redoHistory, startHistory, undoHistory } from "../src/core/history.ts";
import { analyzeRoutes } from "../src/features/analysis/route-analysis.ts";

import { beginTransformSession, updateTransformSession, commitTransformHistory, supportsTransform, syncMovedFlightPoint } from "../src/core/transform.ts";
import type { PartOffsets, Project, Vec3 } from "../src/core/types.ts";

const point = (x: number, y: number, z: number) => ({ x, y, z });
const a = point(0, 0, 6), bend = point(0, 4, 6), photo = point(3, 4, 6), goal = point(3, 4, 10);
const b = point(10, 0, 6), bGoal = point(12, 0, 6);
const plan = {
  format: "drone-coverage-path-nuav/v2", droneCount: 2,
  params: { maxSpeed: 1, climbSpeed: 2 }, coverageParams: { fovDeg: 70 },
  drones: [
    { id: 2, start: b, goal: bGoal, path: [{ ...b, shot: 0 }, { ...bGoal, shot: 0 }], shots: [] },
    { id: 1, start: a, goal, path: [{ ...a, shot: 0 }, { ...bend, shot: 0 }, { ...photo, shot: 1 }, { ...goal, shot: 0 }],
      shots: [{ ...photo, pathIndex: 2, axis: point(0, 1, 0), dist_m: 8, shotTime_s: 3 }] },
  ],
};

test("coverage overlay uses reported ratios, including zero, and suppresses missing or stale results", async () => {
  const raw = { ...plan, coverage: { achievedRatio: 0, effectiveCoverageRatio: 0.25, targetMet: false } };
  const imported = applyNuavCaptureRoute(emptyProject(), raw, plannerWorld);
  const expected = { overall: 0, effective: 0.25, targetMet: false };
  assert.deepEqual(routeCoverage(imported, "unverified"), expected);
  const withMetric = applyNuavCaptureRoute(emptyProject(), { ...raw, coverage: {
    ...raw.coverage, multiViewCoverageRatio: 0, multiViewMinAngleDeg: 15 } }, plannerWorld);
  const saved = await packSession({ history: startHistory(withMetric), checkpoints: [] }, { generator: { name: "test", version: "1" } });
  const reopened = (await unpackSession(saved)).session.history.present.project;
  assert.deepEqual(routeCoverage(reopened, "unverified"), { ...expected, multiView: { ratio: 0, minAngleDeg: 15 } });
  assert.equal(routeCoverage(reopened, "edited"), undefined);
  const bytes = await packSession({ history: startHistory(imported), checkpoints: [] }, { generator: { name: "test", version: "1" } });
  const restored = (await unpackSession(bytes)).session.history.present.project;
  assert.deepEqual(routeCoverage(restored, "computed"), expected);
  assert.equal(routeCoverage(restored, "edited"), undefined);
  assert.equal(routeCoverage(restored, "scene-changed"), undefined);
  const replaced = applyNuavCaptureRoute(restored, plan, plannerWorld);
  assert.equal(routeCoverage(replaced, "unverified"), undefined);
  assert.equal(applyRoute(restored, [restored.viewpoints[0]]).reportedCoverage, undefined);
  const fixed = { overall: 0.63, effective: 1, multiView: { ratio: 0.31, minAngleDeg: 15 }, targetMet: true };
  assert.deepEqual(routeCoverage({ ...restored, capturePlan: {
    proxySha256: "a".repeat(64), ...plannerWorld, fixedCheck: fixed } }, "computed"), fixed);
});

test("route overview counts only shots and includes a later finish by an aircraft with no shots", () => {
  const scene = applyNuavCaptureRoute(emptyProject(), plan, plannerWorld);
  const [first, second] = scene.drones;
  second.flightPath!.at(-1)!.time = 19.75;
  const metrics = routeOverviewMetrics(scene);
  assert.deepEqual(scene.drones.map(d => metrics.shotCounts.get(d.id) ?? 0), [1, 0]);
  assert.equal(metrics.completionTime, 19.75);
  const shot = scene.viewpoints[0];
  const untimed = { ...scene, viewpoints: [{ ...shot, time: undefined }], drones: [{ ...first, flightPath: undefined }, second] };
  assert.equal(routeOverviewMetrics(untimed).completionTime, undefined);
  assert.equal(routeOverviewMetrics(emptyProject()).completionTime, undefined);
  const instant = { ...untimed, drones: [untimed.drones[0]], viewpoints: [{ ...shot, time: 0 }] };
  assert.equal(routeOverviewMetrics(instant).completionTime, 0);
});

test("dual v2 maps aircraft by id, replays bends, dwell and separate endpoints, and exports only shots", async () => {
  const base = { ...emptyProject(), drones: [makeDrone(1), makeDrone(2)] };
  const scene = applyNuavCaptureRoute(base, plan, plannerWorld);
  assert.deepEqual(scene.drones.map(d => d.id), base.drones.map(d => d.id));
  const [first, second] = scene.drones;
  assert.deepEqual(timing(scene), { timed: true, duration: 12 });
  assert.deepEqual(poseAt(scene, first, 0).position, [0, 6, 0]);
  assert.deepEqual(poseAt(scene, first, 4/12).position, [0, 6, -4]);
  assert.deepEqual(poseAt(scene, first, 8/12), { position: [3, 6, -4], target: [3, 6, -12] });
  assert.deepEqual(poseAt(scene, first, 1).position, [3, 10, -4]);
  assert.deepEqual(poseAt(scene, second, 0).position, [10, 6, 0]);
  assert.deepEqual(poseAt(scene, second, 1).position, [12, 6, 0]);
  assert.deepEqual(analyzeRoutes(scene).routes.map(r => [r.count, r.distance, r.duration]), [[1, 11, 12], [0, 2, 2]]);
  const { capture, frames } = buildCapturePackage(scene, DEFAULT_CAPTURE, {
    generator: { name: "test", version: "1" }, createdAt: "", attribution: "", hasReferenceModel: true,
  });
  assert.equal(capture.frames.length, 1);
  assert.equal(frames[0].drone.id, first.id);
  assert.deepEqual(frames[0].viewpoint.position, [3, 6, -4]);
  const history = pushHistory(startHistory(base), scene);
  assert.deepEqual(undoHistory(history).present.project, base);
  assert.deepEqual(redoHistory(undoHistory(history)).present.project, scene);
  const bytes = await packSession({ history, checkpoints: [] }, { generator: { name: "test", version: "1" } });
  const restored = await unpackSession(bytes);
  assert.deepEqual(restored.session.history.present.project, scene);
});

test("dual planner refuses mismatched endpoints, IDs and shot indices without replacing the project", () => {
  const base = emptyProject();
  const broken = structuredClone(plan);
  broken.drones[1].shots[0].pathIndex = 1;
  assert.throws(() => applyNuavCaptureRoute(base, broken, plannerWorld));
  const duplicate = structuredClone(plan);
  duplicate.drones[0].id = 1;
  assert.throws(() => applyNuavCaptureRoute(base, duplicate, plannerWorld));
  assert.throws(() => applyNuavCaptureRoute(base, plan, plannerWorld, [
    { start: [0, 0, 6], goal: [0, 0, 6] }, { start: [10, 0, 6], goal: [12, 0, 6] },
  ]));
  assert.deepEqual(base, emptyProject());
});

test("the Z-up campus has its placed world bounds before the first render", async () => {
  const bytes = await readFile(new URL("./fixtures/campus.glb", import.meta.url));
  const gltf = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "");
  for (const style of ["reference", "proxy"] as const) {
    const building = instantiate(gltf, { upAxis: "z", offset: [12, 0, -1.5] }, style);
    const bounds = new Box3().setFromObject(building);
    assert.ok(bounds.min.distanceTo(new Vector3(-2, 0, -26.5)) < 1e-6);
    assert.ok(bounds.max.distanceTo(new Vector3(46, 23, 26.5)) < 1e-6);
  }
});

test("move handles stay at the visible center of each building and of the translated assembly", async () => {
  const bytes = await readFile(new URL("./fixtures/campus.glb", import.meta.url));
  const gltf = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "");
  const offset: Vec3 = [12, 4, -1.5];
  const placements: PartOffsets[] = [{}, { "node:Building_A": [4, 2, -3], "node:Building_B": [-3, 1, 5] }];
  for (const upAxis of ["y", "z"] as const) {
    const frame = { upAxis, offset };
    for (const parts of placements) {
      const model = instantiate(gltf, frame, "proxy", parts);
      for (const [key, group] of model.parts) {
        const expected = new Box3().setFromObject(group).getCenter(new Vector3());
        const center = buildingPivotOffset(gltf, frame, key)!.add(new Vector3(...(parts[key] ?? [0, 0, 0])));
        assert.ok(center.distanceTo(expected) < 1e-6, key);
      }
      const expected = new Box3().setFromObject(model).getCenter(new Vector3());
      const center = buildingPivotOffset(gltf, frame, undefined, parts)!.add(new Vector3(...offset));
      assert.ok(center.distanceTo(expected) < 1e-6);
      assert.equal(buildingPivotOffset(gltf, frame, "node:absent"), undefined);
    }
  }
});

test("an individual building move survives undo and project restore and matches the geometry used for photos and planning", async () => {
  const bytes = await readFile(new URL("./fixtures/campus.glb", import.meta.url));
  const asset = await meshAsset("campus.glb", bytes);
  const setup = { ...defaultReconstruction(), reference: asset, proxy: asset, frame: plannerWorld };
  const gltf = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "");
  const original = applyNuavCaptureRoute(emptyProject(), plan, plannerWorld);
  const base = { ...original, capturePlan: { ...plannerWorld, proxySha256: asset.sha256 } };
  const selection = { type: "captureBuilding", id: buildingPartPrefix(setup) + "node:Building_A" } as const;
  const initial = startHistory(base);
  const drag = beginTransformSession(base, selection, { target: "position", lockHeight: false, snap: 0 }, setup.frame.offset)!;
  assert.deepEqual(commitTransformHistory(initial, drag), initial);
  const moved = commitTransformHistory(initial, updateTransformSession(drag, { position: [4, 2, -3] }));
  const packed = await packSession({ reconstruction: setup, history: moved, checkpoints: [] }, { generator: { name: "test", version: "1" } });
  const reopened = (await unpackSession(packed)).session;
  assert.deepEqual(reopened.history, moved);
  const p = moved.present.project;
  assert.equal(p.buildingOffset, base.buildingOffset);
  assert.deepEqual(undoHistory(reopened.history).present.project, base);
  assert.deepEqual(redoHistory(undoHistory(reopened.history)).present.project, p);
  assert.equal(capturePlanStatus(p, setup), "edited");
  const offsets = activePartOffsets(p, setup);
  assert.deepEqual(offsets, { "node:Building_A": [4, 2, -3] });
  assert.equal(activePartOffsets(p, { ...setup, reference: { ...asset, sha256: "0".repeat(64) } }), undefined);
  const pending = queueFixedShotCheck(p, { ...p, viewpoints: p.viewpoints.slice(1) }, setup);
  assert.deepEqual(typeof pending.capturePlan === "object" && pending.capturePlan.partOffsets, offsets);
  for (const style of ["reference", "proxy"] as const) {
    const before = instantiate(gltf, setup.frame, style), after = instantiate(gltf, setup.frame, style, offsets);
    for (const [key, group] of after.parts) {
      const prev = new Box3().setFromObject(before.parts.get(key)!);
      if (key === "node:Building_A") prev.translate(new Vector3(4, 2, -3));
      const now = new Box3().setFromObject(group);
      assert.ok(now.min.distanceTo(prev.min) < 1e-6 && now.max.distanceTo(prev.max) < 1e-6);
    }
    const whole = new Box3().setFromObject(after);
    const bounds = placedModelBounds(gltf, setup.frame, offsets);
    assert.ok(whole.max.distanceTo(new Vector3(...bounds.max)) < 1e-6);
    assert.ok(whole.min.distanceTo(new Vector3(...bounds.min)) < 1e-6);
  }
  const oldObj = plannerObj(gltf, setup.frame).split("\n"), newObj = plannerObj(gltf, setup.frame, offsets).split("\n");
  let name = "";
  assert.equal(oldObj.length, newObj.length);
  oldObj.forEach((line, i) => {
    if (line.startsWith("o ")) name = line.slice(2);
    if (!line.startsWith("v ") || name !== "Building_A") assert.equal(newObj[i], line);
    else {
      const point = (s: string) => new Vector3().fromArray(s.split(" ").slice(1).map(Number));
      assert.ok(point(newObj[i]).sub(point(line)).distanceTo(new Vector3(4, 3, 2)) < 1e-6);
    }
  });
  const peer = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "");
  peer.scene.children.reverse();
  assert.equal(canSelectBuildingParts(gltf, peer), true);
  const incompatible = { ...peer, scene: peer.scene.clone(true) };
  incompatible.scene.children[0].userData.name = "different";
  assert.equal(canSelectBuildingParts(gltf, incompatible), false);
});

test("a named building's rotation and scale survive history, package restore and planner invalidation", async () => {
  const asset = await meshAsset("campus.glb", await readFile(new URL("./fixtures/campus.glb", import.meta.url)));
  const setup = { ...defaultReconstruction(), proxy: asset, reference: asset, frame: plannerWorld };
  const selected = { type: "captureBuilding", id: buildingPartPrefix(setup) + "node:Building_A" } as const;
  const assembly = { ...selected, id: wholeBuilding };
  for (const tool of ["rotate", "scale"] as const) {
    assert.equal(supportsTransform(selected, tool), true);
    assert.equal(supportsTransform(assembly, tool), true);
    assert.equal(supportsTransform({ type: "viewpoint", id: "shot" }, tool), false);
  }
  const base = { ...applyNuavCaptureRoute(emptyProject(), plan, plannerWorld),
    capturePlan: { ...plannerWorld, proxySha256: asset.sha256 } };
  const initial = startHistory(base), pivot: Vec3 = [-4, -19, 8];
  const options = { target: "position" as const, lockHeight: false, snap: 0 };
  const drag = beginTransformSession(base, selected, options, setup.frame.offset, pivot)!;
  const rotated = updateTransformSession(drag, { rotation: 90 });
  assert.equal(commitTransformHistory(initial, updateTransformSession(rotated, { rotation: 0 })), initial);
  assert.equal(commitTransformHistory(initial, null), initial);
  const turned = commitTransformHistory(initial, rotated);
  const resize = beginTransformSession(turned.present.project, selected, options, setup.frame.offset)!;
  const resized = commitTransformHistory(turned, updateTransformSession(resize, { size: [1.5, 1, 0.8] }));
  const project = resized.present.project, poses = activePartTransforms(project, setup);
  assert.deepEqual(poses, { "node:Building_A": { pivot, rotation: 90, scale: [1.5, 1, 0.8] } });
  assert.equal(activePartTransforms(project, { ...setup, proxy: { ...asset, sha256: "0".repeat(64) } }), undefined);
  assert.equal(capturePlanStatus(project, setup), "edited");
  const pending = queueFixedShotCheck(project, { ...project, viewpoints: [] }, setup);
  assert.deepEqual(typeof pending.capturePlan === "object" && pending.capturePlan.partTransforms, poses);
  const computed = { ...project, capturePlan: { ...base.capturePlan, partTransforms: poses } };
  assert.equal(capturePlanStatus(validateProject(computed), setup), "computed");
  assert.equal(capturePlanStatus({ ...computed, buildingPartTransforms: undefined }, setup), "scene-changed");
  const packed = await packSession({ history: resized, reconstruction: setup, checkpoints: [] }, { generator: { name: "test", version: "1" } });
  const { history } = (await unpackSession(packed)).session;
  assert.deepEqual(history.present.project, project);
  assert.deepEqual(undoHistory(history).present.project, turned.present.project);
  assert.deepEqual(redoHistory(undoHistory(history)).present.project, project);
});

test("the planner, reference and proxy apply scale then yaw about one pivot, independently of other nodes", async () => {
  const bytes = await readFile(new URL("./fixtures/campus.glb", import.meta.url));
  const load = () => new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "");
  const proxy = await load(), reference = await load();
  // Different geometry centers in matching assets must not introduce different rotation centers.
  reference.scene.children[0].position.x += 2;
  reference.scene.position.z += 3;
  const key = "node:Building_A", pivot: Vec3 = [-4, -19, 8], frameOffset: Vec3 = [12, 4, -1.5];
  const offsets: PartOffsets = { [key]: [3, 1, -2] }, scale: Vec3 = [1.5, 1.2, 0.75];
  const transforms = { [key]: { rotation: 90, scale, pivot } };
  for (const upAxis of ["z", "y"] as const) {
    const frame = { upAxis, offset: frameOffset };
    const center = new Vector3(...(upAxis === "z" ? [-4, 8, 19] as Vec3 : pivot)).add(new Vector3(...frameOffset));
    const expected = (v: Vector3) => {
      const d = v.clone().sub(center);
      return new Vector3(d.z * scale[2], d.y * scale[1], -d.x * scale[0]).add(center).add(new Vector3(...offsets[key]));
    };
    for (const [mesh, style] of [[proxy, "proxy"], [reference, "reference"]] as const) {
      const before = instantiate(mesh, frame, style), after = instantiate(mesh, frame, style, offsets, transforms);
      assert.ok(buildingPivotOffset(mesh, frame, key, offsets, transforms)!.distanceTo(center) < 1e-6);
      for (const [name, group] of after.parts) {
        const oldBox = new Box3().setFromObject(before.parts.get(name)!);
        const want = name === key ? new Box3().setFromPoints([expected(oldBox.min), expected(oldBox.max)]) : oldBox;
        const actual = new Box3().setFromObject(group);
        assert.ok(actual.min.distanceTo(want.min) < 1e-6 && actual.max.distanceTo(want.max) < 1e-6, style + name);
      }
      const box = new Box3().setFromObject(after), bounds = placedModelBounds(mesh, frame, offsets, transforms);
      assert.ok(box.min.distanceTo(new Vector3(...bounds.min)) < 1e-6 && box.max.distanceTo(new Vector3(...bounds.max)) < 1e-6);
    }
    const original = plannerObj(proxy, frame).split("\n"), changed = plannerObj(proxy, frame, offsets, transforms).split("\n");
    let node = "";
    for (const [i, line] of original.entries()) {
      if (line.startsWith("o ")) node = line.slice(2);
      if (!line.startsWith("v ")) continue;
      if (node !== "Building_A") { assert.equal(changed[i], line); continue; }
      const vertex = (s: string) => {
        const [x, north, up] = s.slice(2).split(" ").map(Number);
        return new Vector3(x, up, -north);
      };
      assert.ok(vertex(changed[i]).distanceTo(expected(vertex(line))) < 1e-6);
    }
  }
});

test("tilting a previously yaw-only building preserves its center, history and placement in all capture outputs", async () => {
  const bytes = await readFile(new URL("./fixtures/campus.glb", import.meta.url));
  const gltf = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "");
  const asset = await meshAsset("campus.glb", bytes);
  const setup = { ...defaultReconstruction(), proxy: asset, reference: asset, frame: plannerWorld };
  const key = "node:Building_A", id = buildingPartPrefix(setup) + key;
  const pivot: Vec3 = [-4, -19, 8], scale: Vec3 = [2, 1, 0.5];
  const old = { rotation: 90, scale, pivot };
  const base = validateProject({ ...applyNuavCaptureRoute(emptyProject(), plan, plannerWorld), buildingPartTransforms: { [id]: old },
    capturePlan: { proxySha256: asset.sha256, ...setup.frame, partTransforms: { [key]: old } } });
  assert.equal(capturePlanStatus(base, setup), "computed");
  assert.deepEqual(partRotation(base.buildingPartTransforms![id]), [0, 90, 0]);
  const session = beginTransformSession(base, { type: "captureBuilding", id },
    { target: "position", lockHeight: false, snap: 0 }, setup.frame.offset)!;
  const angles: Vec3 = [30, 90, -15];
  const draft = updateTransformSession(session, { rotationXYZ: angles });
  const history = commitTransformHistory(startHistory(base), draft);
  assert.equal(history.present.label, "旋转采集建筑");
  assert.equal(commitTransformHistory(history, draft), history);
  const packed = await packSession({ history, reconstruction: setup, checkpoints: [] }, { generator: { name: "test", version: "1" } });
  const restored = (await unpackSession(packed)).session.history;
  assert.deepEqual(undoHistory(restored).present.project, base);
  const project = redoHistory(undoHistory(restored)).present.project;
  assert.deepEqual(partRotation(project.buildingPartTransforms![id]), angles);
  assert.equal(capturePlanStatus(project, setup), "edited");
  assert.equal(capturePlanStatus({ ...project, capturePlan: base.capturePlan }, setup), "scene-changed");
  const poses = activePartTransforms(project, setup);
  for (const style of ["proxy", "reference"] as const) {
    const model = instantiate(gltf, setup.frame, style, undefined, poses);
    assert.ok(new Box3().setFromObject(model.parts.get(key)!).getCenter(new Vector3())
      .distanceTo(buildingPivotOffset(gltf, setup.frame, key)!) < 1e-6);
  }
  const enuVertex = (line: string) => {
    const [x, north, up] = line.slice(2).split(" ").map(Number);
    return new Vector3(x, up, -north);
  };
  const center = buildingPivotOffset(gltf, setup.frame, key)!;
  const before = plannerObj(gltf, setup.frame).split("\n"), after = plannerObj(gltf, setup.frame, undefined, poses).split("\n");
  let node = "";
  before.forEach((line, i) => {
    if (line.startsWith("o ")) node = line.slice(2);
    if (!line.startsWith("v ")) return;
    if (node !== "Building_A") { assert.equal(after[i], line); return; }
    const expected = enuVertex(line).sub(center).multiply(new Vector3(...scale))
      .applyAxisAngle(new Vector3(0, 0, 1), -Math.PI / 12)
      .applyAxisAngle(new Vector3(0, 1, 0), Math.PI / 2)
      .applyAxisAngle(new Vector3(1, 0, 0), Math.PI / 6).add(center);
    assert.ok(enuVertex(after[i]).distanceTo(expected) < 1e-6);
  });
});

test("local rotation rings retain continuous inspector angles across quadrant boundaries", () => {
  for (const angles of [[12, 91, -5], [0, 181, 0], [365, 20, -190], [35, 90, -15], [-10, -90, 45]] as Vec3[]) {
    const q = new Quaternion().setFromEuler(eulerFromDegrees(angles));
    const previous: Vec3 = [angles[0], angles[1] - 2, angles[2]];
    assert.ok(new Vector3(...rotationDegrees(q, previous)).distanceTo(new Vector3(...angles)) < 2e-6);
  }
});

test("every editable solid has rotation and scale after creation, path import, and project restore", () => {
  const original = { ...emptyProject(), models: (["building", "box", "cylinder"] as const).map((k, i) => makeModel(k, i)),
    drones: [makeDrone(1)] };
  const path = JSON.stringify([{ id: 1, x: 1, y: 15, z: 2, normal: { x: 0, y: -1, z: 0 } }]);
  for (const base of [original, importPlan(path, emptyProject()), validateProject(original)]) {
    for (const item of [...base.models, ...base.drones]) {
      const selection = { type: "kind" in item ? "model" : "drone", id: item.id } as const;
      const options = { target: "position" as const, snap: 0, lockHeight: true };
      assert.ok(supportsTransform(selection, "rotate", base) && supportsTransform(selection, "scale", base));
      const drag = beginTransformSession(base, selection, options)!;
      const changed = updateTransformSession(drag, { rotationXYZ: [30, 20, -10], size: [2, 3, 4] });
      const committed = commitTransformHistory(startHistory(base), changed);
      const restored = validateProject(committed.present.project);
      const shape = [...restored.models, ...restored.drones].find(x => x.id === item.id)!;
      assert.deepEqual(objectRotation(shape), [30, 20, -10]);
      assert.deepEqual("kind" in shape ? shape.size : shape.scale, [2, 3, 4]);
      assert.deepEqual(shape.position, item.position);
      assert.deepEqual(undoHistory(committed).present.project, base);
    }
  }
  const hidden = { ...original, drones: [{ ...original.drones[0], visible: false }] };
  assert.equal(supportsTransform({ type: "drone", id: hidden.drones[0].id }, "scale", hidden), false);
  const locked = { ...original, models: [{ ...original.models[0], locked: true }] };
  assert.equal(supportsTransform({ type: "model", id: locked.models[0].id }, "rotate", locked), false);
});

test("v2 aircraft body edits preserve both routes, camera poses and planning status through reimport and .aeproj", async () => {
  const setup = defaultReconstruction();
  setup.proxy = await meshAsset("campus.glb", await readFile(new URL("./fixtures/campus.glb", import.meta.url)));
  const imported = applyNuavCaptureRoute(emptyProject(), plan, plannerWorld);
  const base = { ...imported, capturePlan: { proxySha256: setup.proxy.sha256, ...setup.frame } };
  const [drone, peer] = base.drones;
  const options = { target: "position" as const, snap: 0, lockHeight: false };
  const session = beginTransformSession(base, { type: "drone", id: drone.id }, options)!;
  const draft = updateTransformSession(session, { rotationXYZ: [12, 33, -7], size: [1, 2, 3] });
  assert.equal(updateTransformSession(draft, { rotationXYZ: [0, 0, 0], size: unitScale }).draft, base);
  const history = commitTransformHistory(startHistory(base), draft);
  const file = await packSession({ history, checkpoints: [], reconstruction: setup }, { generator: { name: "test", version: "1" } });
  const reopened = (await unpackSession(file)).session.history;
  const project = reopened.present.project, body = project.drones[0];
  assert.deepEqual(body.scale, [1, 2, 3]);
  assert.deepEqual(objectRotation(body), [12, 33, -7]);
  assert.deepEqual(project.drones[1], peer);
  assert.deepEqual(body.flightPath, drone.flightPath);
  assert.deepEqual(project.viewpoints, base.viewpoints);
  for (const t of [0, 0.5, 1]) assert.deepEqual(poseAt(project, body, t), poseAt(base, drone, t));
  assert.equal(capturePlanStatus(project, setup), "computed");
  assert.equal(project.source, base.source);
  const meta = { createdAt: "test", generator: { name: "test", version: "1" }, attribution: "", hasReferenceModel: false };
  assert.deepEqual(buildCapturePackage(project, DEFAULT_CAPTURE, meta).groundTruth, buildCapturePackage(base, DEFAULT_CAPTURE, meta).groundTruth);
  const reimported = applyNuavCaptureRoute(project, plan, plannerWorld).drones[0];
  assert.deepEqual(objectRotation(reimported), objectRotation(body));
  assert.deepEqual(reimported.scale, body.scale);
  assert.deepEqual(redoHistory(undoHistory(reopened)).present.project, project);
});

test("single or mismatched GLB hierarchies share one scoped transform in the planner, reference and proxy", async () => {
  const campus = await readFile(new URL("./fixtures/campus.glb", import.meta.url));
  const load = () => new GLTFLoader().parseAsync(Uint8Array.from(campus).buffer, "");
  const proxy = await load(), reference = await load();
  reference.scene.children[0].userData.name = "";
  assert.equal(canSelectBuildingParts(proxy, reference), false);
  const setup = { ...defaultReconstruction(), proxy: await meshAsset("campus.glb", campus) };
  const pivot: Vec3 = [10, -2, 7], offset: Vec3 = [9, 3, 15];
  const selection = { type: "captureBuilding" as const, id: buildingPartPrefix(setup) + wholeBuilding };
  const draft = beginTransformSession(emptyProject(), selection, { target: "position", lockHeight: false, snap: 0 }, offset, pivot)!;
  const rotationXYZ: Vec3 = [35, -20, 10], scale: Vec3 = [1.4, 0.8, 2];
  const placed = updateTransformSession(updateTransformSession(draft, { rotationXYZ }), { rotationXYZ, size: scale }).draft;
  const poses = activePartTransforms(validateProject(placed), setup)!;
  assert.deepEqual(Object.keys(poses), [wholeBuilding]);
  assert.equal(activePartTransforms(placed, { ...setup, proxy: { ...setup.proxy, sha256: "a".repeat(64) } }), undefined);
  for (const upAxis of ["y", "z"] as const) {
    const frame = { upAxis, offset };
    const origin = upAxis === "y" ? new Vector3(...pivot) : new Vector3(pivot[0], pivot[2], -pivot[1]);
    const center = origin.clone().add(new Vector3(...offset));
    const expected = (v: Vector3) => v.clone().sub(center).multiply(new Vector3(...scale)).applyEuler(eulerFromDegrees(rotationXYZ)).add(center);
    for (const [asset, style] of [[reference, "reference"], [proxy, "proxy"]] as const) {
      const before = instantiate(asset, frame, style), after = instantiate(asset, frame, style, undefined, poses);
      const sample = new Vector3(2, 3, 4);
      assert.ok(after.localToWorld(sample.clone()).distanceTo(expected(before.localToWorld(sample.clone()))) < 1e-6);
      assert.ok(buildingPivotOffset(asset, frame, undefined, undefined, poses)!.distanceTo(origin) < 1e-6);
    }
    const vertices = (obj: string) => obj.split("\n").filter(l => l.startsWith("v ")).map(l => {
      const [x, north, up] = l.slice(2).split(" ").map(Number);
      return new Vector3(x, up, -north);
    });
    const after = vertices(plannerObj(proxy, frame, undefined, poses));
    vertices(plannerObj(proxy, frame)).forEach((v, i) => assert.ok(after[i].distanceTo(expected(v)) < 1e-6));
  }
});

test("moving the capture building changes both asset frames and survives save, undo and redo", async () => {
  const project = emptyProject(), history = startHistory(project);
  const setup = defaultReconstruction();
  setup.frame.offset = [-4, -10, 3];
  const drag = beginTransformSession(project, { type: "captureBuilding", id: "capture-building" },
    { target: "position", lockHeight: false, snap: 0 }, setup.frame.offset)!;
  assert.equal(commitTransformHistory(history, drag), history);
  const moved = commitTransformHistory(history, updateTransformSession(drag, { position: [2, -7, 10] }));
  assert.deepEqual(moved.present.project.buildingOffset, [2, -7, 10]);
  const exported = sessionWithBuildingPlacement({ history: moved, reconstruction: setup, checkpoints: [] });
  const bytes = await packSession(exported, { generator: { name: "test", version: "1" } });
  const restored = (await unpackSession(bytes)).session;
  assert.deepEqual(restored.reconstruction!.frame.offset, [2, -7, 10]);
  const previous = undoHistory(restored.history);
  assert.deepEqual(previous.present.project.buildingOffset, [-4, -10, 3]);
  assert.deepEqual(redoHistory(previous).present.project.buildingOffset, [2, -7, 10]);
});

test("dragging an aircraft or shot keeps transit nodes, the shot dwell, other aircraft and undo", () => {
  const p = applyNuavCaptureRoute(emptyProject(), plan, plannerWorld);
  const [drone, other] = p.drones, shot = p.viewpoints[0];
  const h = startHistory(p);
  const options = { target: "position" as const, lockHeight: false, snap: 0 };
  for (const selection of [{ type: "drone" as const, id: drone.id }, { type: "viewpoint" as const, id: shot.id }]) {
    const gesture = beginTransformSession(p, selection, options)!;
    const moved = commitTransformHistory(h, updateTransformSession(gesture, { position: [12, 9, 3] }));
    const updated = validateProject(moved.present.project);
    const path = updated.drones[0].flightPath!;
    assert.deepEqual(path.map(n => n.time), drone.flightPath!.map(n => n.time));
    assert.deepEqual(updated.drones[1], other);
    assert.deepEqual(path[1], drone.flightPath![1]);
    assert.deepEqual(path.at(-1), drone.flightPath!.at(-1));
    if (selection.type === "viewpoint") {
      assert.deepEqual(path[2].position, [12, 9, 3]);
      assert.deepEqual(path[3].position, updated.viewpoints[0].position);
    } else {
      assert.deepEqual(path[0].position, [12, 9, 3]);
      assert.deepEqual(updated.viewpoints, p.viewpoints);
    }
    assert.deepEqual(undoHistory(moved).present.project, p);
  }
});

test("planner status follows committed moves, cancellation, undo/redo and reopening a package", async () => {
  const setup = defaultReconstruction();
  setup.proxy = await meshAsset("campus.glb", await readFile(new URL("./fixtures/campus.glb", import.meta.url)));
  const imported = applyNuavCaptureRoute(emptyProject(), plan, plannerWorld);
  assert.equal(capturePlanStatus(imported, setup), "unverified");
  const project: Project = { ...imported, capturePlan: { proxySha256: setup.proxy.sha256, ...setup.frame } };
  assert.equal(capturePlanStatus(project, setup), "computed");
  const h = startHistory(project);
  for (const selection of [{ type: "captureBuilding", id: "capture-building" },
    { type: "drone", id: project.drones[0].id }, { type: "viewpoint", id: project.viewpoints[0].id }] as const) {
    const gesture = beginTransformSession(project, selection, { target: "position", snap: 0, lockHeight: false }, setup.frame.offset)!;
    const moved = updateTransformSession(gesture, { position: [7, 9, 5] });
    assert.equal(capturePlanStatus(commitTransformHistory(h, null).present.project, setup), "computed");
    const history = commitTransformHistory(h, moved);
    assert.equal(capturePlanStatus(history.present.project, setup), "edited");
    const saved = sessionWithBuildingPlacement({ history, reconstruction: setup, checkpoints: [] });
    const bytes = await packSession(saved, { generator: { name: "test", version: "1" } });
    const reopened = (await unpackSession(bytes)).session;
    assert.equal(capturePlanStatus(reopened.history.present.project, reopened.reconstruction), "edited");
    const undone = undoHistory(reopened.history);
    assert.equal(capturePlanStatus(undone.present.project, reopened.reconstruction), "computed");
    assert.equal(capturePlanStatus(redoHistory(undone).present.project, reopened.reconstruction), "edited");
  }
});

test("only planning geometry invalidates the local result and other route sources discard it", () => {
  const setup = defaultReconstruction();
  setup.proxy = { name: "proxy.glb", sha256: "a".repeat(64), bytes: new Uint8Array() };
  const imported = applyNuavCaptureRoute(emptyProject(), plan, plannerWorld);
  const project: Project = { ...imported, capturePlan: { proxySha256: setup.proxy.sha256, ...setup.frame } };
  const shot = project.viewpoints[0];
  assert.throws(() => validateProject({ ...project, capturePlan: { proxySha256: "", ...setup.frame } }));
  const renamed = { ...project, viewpoints: [{ ...shot, name: "东立面" }],
    drones: project.drones.map(d => ({ ...d, visible: false })) };
  assert.equal(capturePlanStatus(recordCapturePlanEdit(project, renamed), setup), "computed");
  const noop = syncMovedFlightPoint(project, shot.droneId, shot.time!, { position: [...shot.position] });
  assert.equal(capturePlanStatus(recordCapturePlanEdit(project, noop), setup), "computed");
  const aimed = syncMovedFlightPoint(imported, shot.droneId, shot.time!, { target: [7, 4, 2] });
  assert.equal(capturePlanStatus(recordCapturePlanEdit(imported, aimed), setup), "edited");
  assert.equal(capturePlanStatus(project, { ...setup, proxy: undefined }), "scene-changed");
  assert.equal(capturePlanStatus(project, { ...setup, frame: { ...setup.frame, upAxis: "z" } }), "scene-changed");
  assert.equal(capturePlanStatus(project, { ...setup, frame: { ...setup.frame, offset: [1, 2, 3] } }), "scene-changed");
  assert.equal(capturePlanStatus(applyNuavCaptureRoute(project, plan, plannerWorld), setup), "unverified");
  assert.notEqual(capturePlanStatus(applyRoute(project, [shot]), setup), "computed");
});

test("a second pending shot edit keeps both original endpoints and the local planning settings", () => {
  const setup = defaultReconstruction();
  setup.proxy = { name: "proxy", sha256: "a".repeat(64), bytes: new Uint8Array() };
  const scene = applyNuavCaptureRoute(emptyProject(), plan, plannerWorld);
  const base: Project = { ...scene, capturePlan: { ...setup.frame, proxySha256: setup.proxy.sha256,
    coverageGoal: 0.8, demoLimits: true } };
  const renamed = { ...base, viewpoints: base.viewpoints.map(v => ({ ...v, name: "新名字" })) };
  assert.equal(queueFixedShotCheck(base, renamed, setup), renamed);
  const edit = { ...base, viewpoints: base.viewpoints.map(v => ({ ...v, target: [2, 4, 6] as typeof v.target })),
    drones: base.drones.map(d => ({ ...d, position: [1, 2, 3] as typeof d.position, flightPath: undefined })) };
  const pending = queueFixedShotCheck(base, edit, setup);
  const second = queueFixedShotCheck(pending, { ...pending, viewpoints: [] }, setup);
  const request = fixedShotRequest(validateProject(second));
  assert.deepEqual(request.flights, base.drones.map(d => ({ start: appToEnu(d.position), goal: appToEnu(d.flightPath!.at(-1)!.position) })));
  assert.equal(request.coverage, 0.8);
  assert.equal(request.demoLimits, true);
  assert.deepEqual(request.fixedShots, [[], []]);
});
