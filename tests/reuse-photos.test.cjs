const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { reusePhotos } = require("../desktop/reuse-photos.cjs");

test("reuse matches stable viewpoint IDs after route insertion and rejects changed geometry before copying", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aero-photo-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const output = path.join(root, "result");
  await fs.mkdir(path.join(root, "ground_truth"));
  await fs.mkdir(path.join(root, "images"));
  const camera = { id: 1, width: 2048, height: 1536, params: [1,1,1,1], model: "PINHOLE" };
  const reference = { sha256: "a".repeat(64), upAxis: "z", offset: [0,0,0] };
  const crs = { type: "local-enu", units: "m", origin: {lat:0, lon:0, alt:0} };
  const frames = ["left","right"].map((viewpointId,i) => ({
    file: `images/${i}.jpg`, viewpointId, droneId: "drone", camera: 1,
    position: [i,0,0], gps: {lat:0, lon:0, alt:i}, positionSigma: [1,1,1],
  }));
  const poses = frames.map(f => ({file:f.file, center:f.position, qvec:[1,0,0,0]}));
  for (const f of frames) await fs.writeFile(path.join(root,f.file),f.viewpointId);
  await Promise.all([
    ["capture.json",{format:"aero-capture",version:1,source:"simulated",frames,cameras:[camera],crs}],
    ["ground_truth/poses.json",{frames:poses}], ["ground_truth/reference_frame.json",reference],
  ].map(([name,value]) => fs.writeFile(path.join(root,name),JSON.stringify(value))));
  const request = {reference, crs, frames: frames.map((f,i) => ({
    viewpointId:f.viewpointId, droneId:f.droneId, file:`images/new${i}.jpg`, center:poses[i].center, qvec:[1,-0,0,0], camera,
  })).reverse()};
  const invalid = structuredClone(request);
  invalid.frames[1].center[0] += 1;
  await assert.rejects(reusePhotos(root,output,invalid), {code:"CAPTURE_MISMATCH"});
  await assert.rejects(fs.stat(output), {code:"ENOENT"});
  const priors = await reusePhotos(root,output,request);
  assert.deepEqual(priors.map(f=>f.gps.alt), [1,0]);
  assert.equal(await fs.readFile(path.join(output,"images/new0.jpg"),"utf8"),"left");
});
