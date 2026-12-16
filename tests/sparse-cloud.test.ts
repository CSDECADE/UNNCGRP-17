import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSparseCloud } from "../src/core/capture/sparseCloud.ts";

const cloud = {
  format: "aero-sparse-cloud", version: 1, coordinates: "aero-y-up-m",
  registeredImages: 2, totalImages: 3, points: [[1, 2, 3, 55, 66, 77]],
};
const quality = {
  reference: "simulated-truth", thresholdM: 5,
  images: [{ file: "images/1.jpg", errorM: 5 }, { file: "images/3.jpg", errorM: 12 }],
  unregistered: ["images/2.jpg"],
};
const read = (poseQuality: unknown) => parseSparseCloud(JSON.stringify({ ...cloud, poseQuality }));

test("sparse preview reports registered errors separately from missing images", () => {
  const q = read(quality).poseQuality!;
  assert.equal(q.reference, "simulated-truth");
  assert.equal(q.rmseM, Math.sqrt((25 + 144) / 2));
  assert.equal(q.medianM, 8.5);
  assert.equal(q.maxM, 12);
  assert.deepEqual(q.outliers, [quality.images[1]]);
  assert.deepEqual(q.unregistered, ["images/2.jpg"]);
  const exact = read({ ...quality, reference: "position-prior", images: quality.images.map(row => ({ ...row, errorM: 0 })) });
  assert.equal(exact.poseQuality?.reference, "position-prior");
  assert.equal(exact.poseQuality?.rmseM, 0);
});

test("legacy sparse and dense previews load without pose measurements", () => {
  assert.equal(read(quality).poseQuality?.registrationReview, undefined);
  assert.equal(read(undefined).poseQuality, undefined);
  const dense = parseSparseCloud(JSON.stringify({ ...cloud, format: "aero-dense-cloud", sourcePointCount: 10 }));
  assert.equal(dense.sourcePointCount, 10);
  assert.equal(dense.poseQuality, undefined);
});

test("automatic registration flags are separate from evaluation errors and missing cameras", () => {
  const evidence = { priorDistanceM: 12, normalizedDistance: 6, trackedPoints: 30, threeViewPoints: 15, reason: "large-prior-residual" };
  const images = [
    { ...quality.images[0], registrationReview: evidence },
    { ...quality.images[1], registrationReview: { ...evidence, normalizedDistance: null, reason: null } },
  ];
  const result = read({ ...quality, images }).poseQuality!;
  assert.deepEqual(result.registrationReview, { assessed: 1, flagged: [{ ...evidence, file: quality.images[0].file }] });
  assert.deepEqual(result.outliers, [quality.images[1]]);
  assert.deepEqual(result.unregistered, quality.unregistered);
  for (const change of [{ reason: "incorrect" }, { normalizedDistance: null }, { threeViewPoints: 31 }]) {
    assert.throws(() => read({ ...quality, images: [{ ...images[0], registrationReview: { ...evidence, ...change } }, images[1]] }));
  }
});

test("inconsistent photo counts, duplicate names and invalid errors are rejected", () => {
  for (const change of [
    { images: [] }, { unregistered: ["images/1.jpg"] }, { thresholdM: 0 },
    { reference: "unknown" }, { images: [quality.images[0], { file: "images/3.jpg", errorM: -1 }] },
  ]) assert.throws(() => read({ ...quality, ...change }), /机位误差/);
});
