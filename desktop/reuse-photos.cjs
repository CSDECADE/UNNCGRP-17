const fs = require("node:fs/promises");
const path = require("node:path");
const { isDeepStrictEqual: equal } = require("node:util");

const imageFile = /^images\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}\.jpg$/;
const mismatch = () => Object.assign(new Error("Capture package mismatch"), { code: "CAPTURE_MISMATCH" });
const vector = (v, n) => Array.isArray(v) && v.length === n && v.every(Number.isFinite);
const sameVector = (a, b, n) => vector(a, n) && vector(b, n) && a.every((v,i) => Math.abs(v-b[i]) <= 1e-8);
async function readPackageJson(folder, name) {
  const file = await fs.realpath(path.join(folder, name));
  if (!file.startsWith(folder + path.sep) || (await fs.stat(file)).size > 16_000_000) throw mismatch();
  return JSON.parse(await fs.readFile(file, "utf8"));
}

async function reusePhotos(source, output, request) {
  const root = await fs.realpath(source);
  const [capture, poses, reference] = await Promise.all(
    ["capture.json", "ground_truth/poses.json", "ground_truth/reference_frame.json"].map(f => readPackageJson(root, f)));
  if (capture.format !== "aero-capture" || capture.version !== 1 || capture.source !== "simulated" ||
      !equal(capture.crs, request.crs) || !Array.isArray(request.frames) || !request.frames.length ||
      request.frames.length > 2000 || capture.frames.length !== request.frames.length ||
      ["sha256","upAxis","offset","partOffsets","partTransforms"].some(k => !equal(reference[k], request.reference[k]))) throw mismatch();
  const oldById = new Map(capture.frames.map(f => [f.viewpointId, f]));
  const posesByFile = new Map(poses.frames.map(f => [f.file, f]));
  const cameras = new Map(capture.cameras.map(c => [c.id, c]));
  const outputs = new Set();
  const copies = [];
  for (const f of request.frames) {
    const old = oldById.get(f.viewpointId);
    const pose = old && posesByFile.get(old.file);
    const camera = old && cameras.get(old.camera);
    if (!old || !pose || !camera || old.droneId !== f.droneId ||
        !sameVector(pose.center, f.center, 3) || !sameVector(pose.qvec, f.qvec, 4) ||
        !vector(old.position, 3) || !vector(old.positionSigma, 3) || ![old.gps?.lat, old.gps?.lon, old.gps?.alt].every(Number.isFinite) ||
        !equal({ ...camera, id: f.camera.id }, f.camera) ||
        !imageFile.test(old.file) || !imageFile.test(f.file) || outputs.has(f.file)) throw mismatch();
    oldById.delete(f.viewpointId);
    outputs.add(f.file);
    const file = await fs.realpath(path.join(root, old.file));
    if (!file.startsWith(root + path.sep) || !(await fs.stat(file)).isFile()) throw mismatch();
    copies.push({ file, dest: path.join(output, f.file), old });
  }
  await fs.mkdir(path.join(output, "images"), {recursive:true});
  for (const copy of copies) await fs.copyFile(copy.file, copy.dest, fs.constants.COPYFILE_EXCL);
  return copies.map(({ old }) => ({ viewpointId: old.viewpointId, position: old.position, gps: old.gps, positionSigma: old.positionSigma }));
}
module.exports = { reusePhotos };
