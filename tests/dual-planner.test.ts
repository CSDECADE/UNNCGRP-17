import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { applyNuavCaptureRoute, applyFixedShotResult, fixedShotRequest, plannerWorld, type PlannerFlight } from "../src/core/capture/nuav.ts";
import { queueFixedShotCheck } from "../src/core/capture/planStatus.ts";
import { defaultReconstruction } from "../src/core/reconstruction.ts";
import { validateProject } from "../src/core/project.ts";
import { captureFrames, enuToApp } from "../src/core/capture/format.ts";
import { emptyProject, poseAt, timing } from "../src/core/project.ts";
import type { Vec3 } from "../src/core/types.ts";

const workflow = createRequire(import.meta.url)("../desktop/capture-workflow.cjs");
const compiler = process.env.CC || (process.platform === "win32" ? "gcc" : "cc");

test("desktop bridge runs the fixed native planner with independent endpoints and preserves every path position", async t => {
  const dir = await mkdtemp(join(tmpdir(), "aero-dual-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, process.platform === "win32" ? "planner.exe" : "planner");
  const build = spawnSync(compiler, ["-std=c99", "-O2", "tools/nuav/planner.c", "-lm", "-o", executable], { encoding: "utf8" });
  if ((build.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("C99 compiler unavailable");
  assert.equal(build.status, 0, build.stderr);
  const previous = { executable: process.env.AERO_NUAV_EXE, jobs: process.env.AERO_CAPTURE_JOBS };
  t.after(() => {
    if (previous.executable === undefined) delete process.env.AERO_NUAV_EXE;
    else process.env.AERO_NUAV_EXE = previous.executable;
    if (previous.jobs === undefined) delete process.env.AERO_CAPTURE_JOBS;
    else process.env.AERO_CAPTURE_JOBS = previous.jobs;
  });
  process.env.AERO_NUAV_EXE = executable;
  process.env.AERO_CAPTURE_JOBS = dir;
  const obj = await readFile(new URL("./fixtures/dual-buildings.obj", import.meta.url), "utf8");
  const flights: PlannerFlight[] = [{ start: [-44,-20,12], goal: [60,-20,12] }, { start: [-44,16,16], goal: [60,16,16] }];
  const result = await workflow.plan({ obj, flights, coverage: 1, demoLimits: false });
  assert.ok(result.text, result.error);
  const raw = JSON.parse(result.text);
  await t.test("oblique candidates cover both roofs within the original planning limits", () => {
    assert.equal(raw.coverageParams.cameraPitchLimitDeg, 30);
    assert.equal(raw.params.maxClimbAngle, 30);
    assert.equal(raw.params.minTurnRadius, 8);
    assert.ok(raw.metrics.minClearance_m >= raw.params.clearance);
    assert.equal(raw.coverage.sampleCount, 595);
    assert.equal(raw.coverage.unionCoveredSamples, 595);
    assert.equal(raw.coverage.multiViewMinAngleDeg, 15);
    assert.ok(raw.coverage.multiViewCoveredSamples > 0 && raw.coverage.multiViewCoveredSamples <= raw.coverage.unionCoveredSamples);
    assert.ok(Math.abs(raw.coverage.multiViewCoverageRatio - raw.coverage.multiViewCoveredSamples / 595) < 1e-8);
    for (const building of raw.coverage.buildings) assert.equal(building.coveredSamples, building.sampleCount);
    for (const drone of raw.drones) {
      for (const { axis } of drone.shots) {
        const pitch = Math.atan2(axis.z, Math.hypot(axis.x, axis.y)) * 180 / Math.PI;
        assert.ok(Math.abs(pitch) <= raw.coverageParams.cameraPitchLimitDeg + 1e-6);
      }
    }
  });
  const scene = applyNuavCaptureRoute(emptyProject(), raw, plannerWorld, flights);
  assert.deepEqual(scene.reportedCoverage?.multiView, { ratio: raw.coverage.multiViewCoverageRatio, minAngleDeg: 15 });
  const duration = timing(scene).duration;
  assert.ok(Math.abs(duration - raw.metrics.makespan_s) < 0.02);
  const { frames } = captureFrames(scene);
  for (const [i, drone] of scene.drones.entries()) {
    const route = raw.drones[i];
    const photos = frames.filter(f => f.drone.id === drone.id);
    assert.equal(photos.length, route.shots.length);
    assert.ok(route.path.length > photos.length);
    let time = 0, photo = 0;
    let prev: Vec3 | undefined;
    for (const node of route.path) {
      const position = enuToApp([node.x, node.y, node.z]);
      if (prev) time += Math.max(Math.hypot(prev[0]-position[0], prev[2]-position[2])/raw.params.maxSpeed,
        Math.abs(prev[1]-position[1])/raw.params.climbSpeed);
      const actual = poseAt(scene, drone, time/duration).position;
      assert.ok(actual.every((v,k) => Math.abs(v-position[k]) < 1e-6));
      if (node.shot) {
        assert.ok(photos[photo].viewpoint.position.every((v,k) => Math.abs(v-position[k]) < 1e-6));
        time += route.shots[photo++].shotTime_s;
      }
      prev = position;
    }
  }

  const setup = defaultReconstruction();
  setup.proxy = { name: "proxy", sha256: "f".repeat(64), bytes: new Uint8Array() };
  const edited = structuredClone(scene);
  // Move away from the target so even a shot at the pitch limit remains feasible.
  const moved = edited.viewpoints[1];
  moved.position[0] += moved.position[0] < moved.target[0] ? -0.5 : 0.5;
  moved.name = "东立面复拍";
  const pending = queueFixedShotCheck(scene, edited, setup);
  const request = fixedShotRequest(pending);
  const resultFor = (fixedShots: typeof request.fixedShots) => workflow.plan({ ...request, obj, fixedShots });

  await t.test("fixed shots preserve exact positions, targets, order and IDs and report actual coverage and time", async () => {
    const response = await resultFor(request.fixedShots);
    assert.ok(response.text, response.error);
    const raw = JSON.parse(response.text);
    const checked = applyFixedShotResult(pending, raw, request.flights);
    const withoutTime = ({ time, ...shot }: typeof scene.viewpoints[number]) => shot;
    assert.deepEqual(checked.viewpoints.map(withoutTime), edited.viewpoints.map(withoutTime));
    assert.deepEqual(checked.drones.map(d => d.flightPath?.at(-1)?.position), scene.drones.map(d => d.flightPath?.at(-1)?.position));
    assert.notEqual(checked.viewpoints[1].time, scene.viewpoints[1].time);
    assert.ok(Math.abs(timing(checked).duration - raw.metrics.makespan_s) < 0.02);
    assert.deepEqual(validateProject(JSON.parse(JSON.stringify(checked))), checked);
    assert.deepEqual(typeof checked.capturePlan === "object" && checked.capturePlan.fixedCheck, {
      overall: raw.coverage.achievedRatio, effective: raw.coverage.effectiveCoverageRatio, targetMet: raw.coverage.targetMet,
      multiView: { ratio: raw.coverage.multiViewCoverageRatio, minAngleDeg: 15 },
    });
    assert.equal(raw.coverage.targetMet, raw.coverage.buildings.every((b: { effectiveCoveredSamples: number; requiredSamples: number }) =>
      b.effectiveCoveredSamples >= b.requiredSamples));
    const wrong = structuredClone(raw);
    const axis = wrong.drones[0].shots[0].axis;
    wrong.drones[0].shots[0].axis = { x: -axis.x, y: -axis.y, z: -axis.z };
    assert.throws(() => applyFixedShotResult(pending, wrong, request.flights));
  });
  await t.test("fixed shots still reject a camera aimed straight down beyond the pitch limit", async () => {
    const invalid = structuredClone(request.fixedShots);
    const shot = invalid[0][1];
    shot.target = [shot.position[0], shot.position[1], shot.position[2] - 10];
    assert.match((await resultFor(invalid)).error, /1 号机第 2 个拍摄点镜头俯仰超限/);
  });
  await t.test("unreachable fixed shot identifies the aircraft and point", async () => {
    const invalid = structuredClone(request.fixedShots);
    invalid[0][1].position = [0, -20, 8]; // Inside Building_A.
    assert.match((await resultFor(invalid)).error, /1 号机第 2 个拍摄点.*净空/);
  });
  await t.test("multi-view coverage depends on separation at each sample, independently of aircraft and shot order", async () => {
    const shot = (x: number) => ({ position: [-4 + x, -46, 8], target: [-4, -28, 8], fov: 70 });
    const left = shot(-2.6), middle = shot(0), right = shot(2.6);
    const count = async (fixedShots: ReturnType<typeof shot>[][]) => {
      const response = await workflow.plan({ obj, coverage: 1, fixedShots,
        flights: fixedShots.map(() => ({ start: [-30, -46, 8], goal: [18, -46, 8] })) });
      assert.ok(response.text, response.error);
      const coverage = JSON.parse(response.text).coverage;
      assert.equal(coverage.sampleCount, 595);
      return coverage.multiViewCoveredSamples;
    };
    assert.equal(await count([[middle], [middle]]), 0);
    assert.equal(await count([[middle, left]]), 0);
    assert.equal(await count([[middle, left, right]]), 20); // Only the two outermost shots span 15°.
    assert.equal(await count([[right], [left]]), 20);
  });
  await t.test("removing all shots keeps both endpoint routes and reports zero coverage", async () => {
    const empty = queueFixedShotCheck(scene, { ...scene, viewpoints: [] }, setup);
    const req = fixedShotRequest(empty);
    const response = await resultFor(req.fixedShots);
    assert.ok(response.text, response.error);
    const raw = JSON.parse(response.text);
    const checked = applyFixedShotResult(empty, raw, req.flights);
    assert.equal(checked.viewpoints.length, 0);
    assert.equal(raw.coverage.achievedRatio, 0);
    assert.equal(raw.coverage.multiViewCoverageRatio, 0);
    assert.equal(raw.coverage.targetMet, false);
  });
});
