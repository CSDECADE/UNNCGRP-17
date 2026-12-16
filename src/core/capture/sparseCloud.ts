export const MAX_SPARSE_CLOUD_BYTES = 12_000_000;

type PoseError = { file: string; errorM: number };
type RegistrationReview = {
  priorDistanceM: number;
  normalizedDistance: number | null;
  trackedPoints: number;
  threeViewPoints: number;
  reason: "large-prior-residual" | "weak-multiview-and-prior" | null;
};
type PoseQuality = {
  reference: "simulated-truth" | "position-prior";
  thresholdM: number;
  rmseM: number;
  medianM: number;
  maxM: number;
  outliers: PoseError[];
  unregistered: string[];
  registrationReview?: { assessed: number; flagged: Array<RegistrationReview & { file: string }> };
};

export type SparseCloud = {
  kind: "sparse" | "dense";
  sourcePointCount: number;
  positions: Float32Array;
  colors: Float32Array;
  registeredImages: number;
  totalImages: number;
  poseQuality?: PoseQuality;
};

function readPoseQuality(value: unknown, registered: number, total: number): PoseQuality {
  const invalid = () => new Error("点云中的机位误差记录无效。");
  if (!value || typeof value !== "object") throw invalid();
  const q = value as Record<string, unknown>;
  if ((q.reference !== "simulated-truth" && q.reference !== "position-prior") ||
      typeof q.thresholdM !== "number" || !Number.isFinite(q.thresholdM) || q.thresholdM <= 0 ||
      !Array.isArray(q.images) || q.images.length !== registered ||
      !Array.isArray(q.unregistered) || q.unregistered.length !== total - registered) throw invalid();

  const seen = new Set<string>();
  const flagged: Array<RegistrationReview & { file: string }> = [];
  let hasReview = false;
  let assessed = 0;
  function readFile(file: unknown) {
    if (typeof file !== "string" || !file.trim() || seen.has(file)) throw invalid();
    seen.add(file);
    return file;
  }
  const images: PoseError[] = q.images.map(row => {
    if (!row || !Number.isFinite(row.errorM) || row.errorM < 0) throw invalid();
    const file = readFile(row.file);
    const review: RegistrationReview | undefined = row.registrationReview;
    if (review !== undefined) {
      if (!review || !Number.isFinite(review.priorDistanceM) || review.priorDistanceM < 0 ||
          (review.normalizedDistance !== null && (!Number.isFinite(review.normalizedDistance) || review.normalizedDistance < 0)) ||
          !Number.isSafeInteger(review.trackedPoints) || !Number.isSafeInteger(review.threeViewPoints) ||
          review.threeViewPoints < 0 || review.trackedPoints < review.threeViewPoints ||
          (review.reason !== null && (review.normalizedDistance === null ||
            (review.reason !== "large-prior-residual" && review.reason !== "weak-multiview-and-prior")))) throw invalid();
      hasReview = true;
      if (review.normalizedDistance !== null) assessed++;
      if (review.reason !== null) flagged.push({ ...review, file });
    }
    return { file, errorM: row.errorM };
  });
  images.sort((a, b) => b.errorM - a.errorM);
  const thresholdM = q.thresholdM;
  const middle = Math.floor(registered / 2);
  // Normalize first so even large finite errors in an imported report do not overflow.
  const maxM = images[0].errorM;
  const rmsRatio = maxM && Math.sqrt(images.reduce((sum, row) => sum + (row.errorM / maxM) ** 2, 0) / registered);
  return {
    reference: q.reference, thresholdM, maxM, rmseM: maxM * rmsRatio,
    medianM: registered % 2 ? images[middle].errorM : images[middle - 1].errorM / 2 + images[middle].errorM / 2,
    outliers: images.filter(row => row.errorM > thresholdM), unregistered: q.unregistered.map(readFile),
    registrationReview: hasReview ? { assessed, flagged } : undefined,
  };
}

export function parseSparseCloud(text: string): SparseCloud {
  const input = JSON.parse(text);
  const invalid = () => new Error("请选择有效的 Aero 点云 JSON。");
  const dense = input?.format === "aero-dense-cloud";
  if ((!dense && input?.format !== "aero-sparse-cloud") || input.version !== 1 ||
      input.coordinates !== "aero-y-up-m" || !Array.isArray(input.points) ||
      input.points.length < 1 || input.points.length > 200_000 ||
      !Number.isSafeInteger(input.registeredImages) || input.registeredImages < 1 ||
      !Number.isSafeInteger(input.totalImages) || input.totalImages < input.registeredImages) {
    throw invalid();
  }
  const sourcePointCount = dense ? input.sourcePointCount : input.points.length;
  if (!Number.isSafeInteger(sourcePointCount) || sourcePointCount < input.points.length) throw invalid();
  const positions = new Float32Array(input.points.length * 3);
  const colors = new Float32Array(positions.length);
  // Three vertex colors are linear, while COLMAP stores RGB bytes in sRGB.
  for (const [i, row] of input.points.entries()) {
    if (!Array.isArray(row) || row.length !== 6) throw invalid();
    for (let axis = 0; axis < 3; axis++) {
      const coordinate = row[axis], channel = row[axis + 3];
      if (!Number.isFinite(coordinate) || Math.abs(coordinate) > 100_000 ||
          !Number.isInteger(channel) || channel < 0 || channel > 255) throw invalid();
      positions[i * 3 + axis] = coordinate;
      const srgb = channel / 255;
      colors[i * 3 + axis] = srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    }
  }
  const poseQuality = !dense && input.poseQuality !== undefined
    ? readPoseQuality(input.poseQuality, input.registeredImages, input.totalImages) : undefined;
  return { kind: dense ? "dense" : "sparse", sourcePointCount, positions, colors,
    registeredImages: input.registeredImages, totalImages: input.totalImages, poseQuality };
}
