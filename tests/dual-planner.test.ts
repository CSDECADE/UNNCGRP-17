import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  for (const [fixture, title] of [
    ["infill-pixel-score", "target pixel score tracks projected area, framing and clipping"],
    ["infill-track-score", "stable tracks must span the image, share a reference and accompany a visible gap"],
    ["infill-pair-score", "a missing cell can need a pair, one complementary observation or no additional shot"],
  ]) {
    await t.test(title, () => {
      const probe = join(dir, process.platform === "win32" ? fixture + ".exe" : fixture);
      const build = spawnSync(compiler, ["-std=c99", `tests/fixtures/${fixture}.c`, "-lm", "-o", probe], { encoding: "utf8" });
      assert.equal(build.status, 0, build.stderr);
      const run = spawnSync(probe, [], { cwd: dir, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
    });
  }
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
  await t.test("budgeted infill inserts only additional camera stops and preserves the validated baseline", async () => {
    const baseline = { ...pending, viewpoints: scene.viewpoints };
    const req = fixedShotRequest(baseline, "infill");
    const run = async (infillSeconds: number) => {
      const result = await workflow.plan({ ...req, obj, infillSeconds });
      assert.ok(result.text, result.error);
      return JSON.parse(result.text);
    };
    const unchanged = await run(0);
    assert.equal(unchanged.infill, undefined);
    const tiny = await run(0.001);
    assert.equal(tiny.infill.shots, 0);
    assert.deepEqual(tiny.drones, unchanged.drones);
    const enlarged = await run(45);
    assert.deepEqual(enlarged.params, unchanged.params);
    assert.deepEqual(enlarged.coverageParams, unchanged.coverageParams);
    assert.ok(enlarged.infill.shots > 0);
    assert.ok(enlarged.infill.added_s <= 45.000001);
    assert.ok(Math.abs(enlarged.metrics.timeSum_s - enlarged.infill.baseline_s - enlarged.infill.added_s) < 0.01);
    assert.equal(enlarged.coverage.targetMet, true);
    assert.ok(enlarged.coverage.multiViewCoveredSamples > unchanged.coverage.multiViewCoveredSamples);
    assert.throws(() => applyFixedShotResult(baseline, enlarged, req.flights));
    const next = applyFixedShotResult(baseline, enlarged, req.flights, "infill");
    const oldIds = new Set(baseline.viewpoints.map(v => v.id));
    const originals = next.viewpoints.filter(v => oldIds.has(v.id));
    const geometry = ({ time, ...v }: typeof originals[number]) => v;
    assert.deepEqual(originals.map(geometry), baseline.viewpoints.map(geometry));
    assert.equal(captureFrames(next).frames.length, baseline.viewpoints.length + enlarged.infill.shots);
    assert.deepEqual(next.drones.map(d => d.fov), baseline.drones.map(d => d.fov));
    assert.ok(Math.abs(timing(next).duration - enlarged.metrics.makespan_s) < 0.02);
    assert.deepEqual(validateProject(JSON.parse(JSON.stringify(next))), next);
    assert.ok((await workflow.plan({ ...req, obj, infillSeconds: -1 })).error);
  });

  await t.test("new route planning can opt into infill without changing its baseline or coverage target", async () => {
    const response = await workflow.plan({ obj, flights, coverage: 1, infillSeconds: 25 });
    assert.ok(response.text, response.error);
    const result = JSON.parse(response.text);
    assert.ok(result.infill.shots > 0);
    assert.ok(Math.abs(result.infill.baseline_s - raw.metrics.timeSum_s) < 0.01);
    assert.ok(result.infill.added_s <= 25.000001);
    assert.deepEqual(result.params, raw.params);
    assert.equal(result.coverage.targetMet, true);
    assert.ok(result.coverage.multiViewCoveredSamples > raw.coverage.multiViewCoveredSamples);
    for (const [i, drone] of result.drones.entries()) {
      const pose = (s: {x: number; y: number; z: number; axis: unknown}) => [s.x, s.y, s.z, s.axis];
      assert.deepEqual(drone.shots.filter((s: { supplemental?: boolean }) => !s.supplemental).map(pose), raw.drones[i].shots.map(pose));
    }
  });
  await t.test("targeted infill respects visibility, the extra photo cap and the time budget", async () => {
    const fixed = join(dir, "original-shots.txt"), targets = join(dir, "surface-targets.txt");
    const output = join(dir, "targeted-route.json");
    const baseline = { ...pending, viewpoints: scene.viewpoints };
    const req = fixedShotRequest(baseline, "infill");
    const rows = req.fixedShots.flatMap((shots, i) => shots.map(s =>
      [i + 1, ...s.position, ...s.target, s.fov].join(" ")));
    await writeFile(fixed, rows.join("\n") + "\n");
    const args = ["tests/fixtures/dual-buildings.obj", "--drones", "2", "--fixed-shots", fixed,
      "--infill-targets", targets, "--output", output, "--quiet",
      ...req.flights.flatMap((f,i) => [`--start${i+1}`, f.start.join(","), `--goal${i+1}`, f.goal.join(",")])];
    const run = (limit: string, seconds = "45") => spawnSync(executable,
      [...args, "--infill-max-shots", limit, "--infill-seconds", seconds], { encoding: "utf8" });
    await writeFile(targets, "16.5 25 2.5 0 1 0\n"); // Lower part of Building_B's north face.
    let result = run("1");
    assert.equal(result.status, 0, result.stderr);
    const route = JSON.parse(await readFile(output, "utf8"));
    assert.equal(route.infill.shots, 1);
    assert.equal(route.infill.pairActions, 0);
    await writeFile(targets, "16.5 25 2.5 0 1 0 19 100\n");
    assert.equal(run("1").status, 0);
    assert.deepEqual(JSON.parse(await readFile(output, "utf8")).drones, route.drones);
    for (const suffix of ["19", "-1 100", "14.5 100", "51 50", "1 101", "1 3 extra",
      "19 100\n16.5 25 3.5 0 1 0", "\n16.5 25 3.5 0 1 0 19 100"]) {
      await writeFile(targets, `16.5 25 2.5 0 1 0 ${suffix}\n`);
      assert.notEqual(run("1").status, 0, suffix);
    }
    await writeFile(targets, "16.5 25 2.5 0 1 0\n");
    const explicitSize = spawnSync(executable, [...args, "--infill-max-shots", "1", "--infill-seconds", "45",
      "--infill-width", "2048", "--infill-height", "1536"], { encoding: "utf8" });
    assert.equal(explicitSize.status, 0, explicitSize.stderr);
    assert.deepEqual(JSON.parse(await readFile(output, "utf8")).drones, route.drones);
    for (const [flag,value] of [["--infill-width","0"],["--infill-height","300.5"]])
      assert.notEqual(spawnSync(executable, [...args, "--infill-seconds", "45", flag, value]).status, 0);
    assert.ok(route.infill.added_s <= 45);
    assert.deepEqual(route.params, raw.params);
    const fixedScene = applyFixedShotResult(baseline, route, req.flights, "infill");
    assert.equal(fixedScene.viewpoints.length, scene.viewpoints.length + 1);
    const originalIds = new Set(scene.viewpoints.map(v => v.id));
    const added = fixedScene.viewpoints.find(v => !originalIds.has(v.id))!;
    assert.ok(-added.position[2] > 25); // Camera observes the exposed side.
    result = run("3", "0.001");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(await readFile(output, "utf8")).infill.shots, 0);
    await writeFile(targets, "10000 10000 2.5 0 1 0\n");
    result = run("3");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(await readFile(output, "utf8")).infill.shots, 0);
    await writeFile(targets, "1 2 3 0 0 0\n");
    assert.notEqual(run("1").status, 0);
    assert.notEqual(run("1.5").status, 0);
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
    const infill = await workflow.plan({ ...req, obj, infillSeconds: 30 });
    assert.ok(infill.text, infill.error);
    const incomplete = JSON.parse(infill.text);
    assert.equal(incomplete.coverage.targetMet, false);
    assert.equal(incomplete.infill, undefined);
    assert.deepEqual(incomplete.drones, raw.drones);
  });
});
