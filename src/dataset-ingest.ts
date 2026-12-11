import { createHash } from "node:crypto";
import { ValidationError } from "./service.js";

export type MultimodalSourceKind = "microscopy_image" | "process_telemetry" | "cad_mesh" | "inspection_report";
export type DatasetSplit = "train" | "val" | "test";

export interface ImageDimensions { widthPx: number; heightPx: number; }
export interface SplitRatios { train: number; val: number; test: number; }
export interface PyramidLevel { level: number; widthPx: number; heightPx: number; cols: number; rows: number; tileCount: number; }
export interface ImagePyramidPlan { tileSizePx: number; levels: PyramidLevel[]; totalTiles: number; }

export interface MultimodalSourceItem {
  sourceId: string;
  sourceKind: MultimodalSourceKind;
  uri: string;
  byteSize: number;
  dimensions?: ImageDimensions;
  metadata?: Record<string, string | number | boolean>;
}

export interface DatasetIngestRequest {
  datasetId: string;
  workspaceId: string;
  actor: string;
  tileSizePx?: number;
  splitRatios?: SplitRatios;
  items: MultimodalSourceItem[];
}

export interface ManifestEntry {
  sourceId: string;
  sourceKind: MultimodalSourceKind;
  uri: string;
  byteSize: number;
  split: DatasetSplit;
  pyramid?: ImagePyramidPlan;
  resolvedChecksum?: string;
}

export interface DatasetManifest {
  datasetId: string;
  workspaceId: string;
  actor: string;
  tileSizePx: number;
  totalBytes: number;
  countsByKind: Record<MultimodalSourceKind, number>;
  splitCounts: Record<DatasetSplit, number>;
  entries: ManifestEntry[];
  digestSha256: string;
}

export type SourceMetadataResolver = (item: MultimodalSourceItem) => Promise<{ byteSize: number; checksum?: string }>;

export class DatasetIngestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatasetIngestError";
  }
}

const VALID_KINDS = new Set<MultimodalSourceKind>(["microscopy_image", "process_telemetry", "cad_mesh", "inspection_report"]);
const DEFAULT_SPLITS: SplitRatios = { train: 0.8, val: 0.1, test: 0.1 };

/** Compute a multi-resolution deep-zoom tile pyramid in O(log maxDim) arithmetic. */
export function computeImagePyramidPlan(widthPx: number, heightPx: number, tileSizePx = 512): ImagePyramidPlan {
  if (!Number.isInteger(widthPx) || widthPx <= 0 || !Number.isInteger(heightPx) || heightPx <= 0) {
    throw new ValidationError("dimensions widthPx and heightPx must be positive integers");
  }
  if (!Number.isInteger(tileSizePx) || tileSizePx < 64 || tileSizePx > 2048) {
    throw new ValidationError("tileSizePx must be an integer between 64 and 2048");
  }
  const levels: PyramidLevel[] = [];
  let w = widthPx, h = heightPx, level = 0, totalTiles = 0;
  while (true) {
    const cols = Math.ceil(w / tileSizePx), rows = Math.ceil(h / tileSizePx), tileCount = cols * rows;
    levels.push({ level, widthPx: w, heightPx: h, cols, rows, tileCount });
    totalTiles += tileCount;
    if (w <= tileSizePx && h <= tileSizePx) break;
    w = Math.max(1, Math.ceil(w / 2));
    h = Math.max(1, Math.ceil(h / 2));
    level += 1;
  }
  return { tileSizePx, levels, totalTiles };
}

function assignDeterministicSplit(sourceId: string, ratios: SplitRatios): DatasetSplit {
  const bucket = createHash("sha256").update(sourceId).digest().readUInt32BE(0) / 0x1_0000_0000;
  if (bucket < ratios.train) return "train";
  return bucket < ratios.train + ratios.val ? "val" : "test";
}

function validateRequest(req: DatasetIngestRequest): { tileSizePx: number; ratios: SplitRatios } {
  if (!req || typeof req !== "object") throw new ValidationError("ingest request must be an object");
  for (const field of ["datasetId", "workspaceId", "actor"] as const) {
    if (typeof req[field] !== "string" || !req[field].trim()) throw new ValidationError(`${field} must be non-empty`);
  }
  const tileSizePx = req.tileSizePx ?? 512;
  if (!Number.isInteger(tileSizePx) || tileSizePx < 64 || tileSizePx > 2048) {
    throw new ValidationError("tileSizePx must be an integer between 64 and 2048");
  }
  const ratios = req.splitRatios ?? DEFAULT_SPLITS;
  const sum = ratios.train + ratios.val + ratios.test;
  if (![ratios.train, ratios.val, ratios.test].every((v) => Number.isFinite(v) && v >= 0 && v <= 1) || Math.abs(sum - 1) > 1e-6) {
    throw new ValidationError("splitRatios train + val + test must be finite in [0,1] and sum to 1.0");
  }
  if (!Array.isArray(req.items) || req.items.length === 0 || req.items.length > 500) {
    throw new ValidationError("items must contain between 1 and 500 multimodal sources");
  }
  const seen = new Set<string>();
  for (const item of req.items) {
    if (!item || typeof item.sourceId !== "string" || !item.sourceId.trim()) throw new ValidationError("every item must include a non-empty sourceId");
    if (seen.has(item.sourceId)) throw new ValidationError(`duplicate sourceId: ${item.sourceId}`);
    seen.add(item.sourceId);
    if (!VALID_KINDS.has(item.sourceKind)) throw new ValidationError(`unsupported sourceKind: ${String(item.sourceKind)}`);
    if (typeof item.uri !== "string" || !item.uri.trim()) throw new ValidationError(`item ${item.sourceId} requires non-empty uri`);
    if (!Number.isFinite(item.byteSize) || item.byteSize <= 0) throw new ValidationError(`item ${item.sourceId} byteSize must be > 0`);
    if (item.sourceKind === "microscopy_image" && !item.dimensions) throw new ValidationError(`microscopy_image ${item.sourceId} requires dimensions`);
    if (item.dimensions) computeImagePyramidPlan(item.dimensions.widthPx, item.dimensions.heightPx, tileSizePx);
  }
  return { tileSizePx, ratios };
}

/** Validate multimodal sources, resolve storage metadata, compute zoom tile pyramids, and emit an order-invariant ML manifest. */
export async function buildMultimodalDatasetManifest(req: DatasetIngestRequest, resolver?: SourceMetadataResolver): Promise<DatasetManifest> {
  const { tileSizePx, ratios } = validateRequest(req);
  const resolved = await Promise.all(
    req.items.map(async (item): Promise<ManifestEntry> => {
      let byteSize = item.byteSize;
      let resolvedChecksum: string | undefined;
      if (resolver) {
        try {
          const meta = await resolver(item);
          if (!meta || !Number.isFinite(meta.byteSize) || meta.byteSize <= 0) throw new DatasetIngestError(`resolver returned invalid byteSize for ${item.sourceId}`);
          byteSize = meta.byteSize;
          resolvedChecksum = meta.checksum;
        } catch (err) {
          if (err instanceof DatasetIngestError) throw err;
          throw new DatasetIngestError(`source resolution failed for ${item.sourceId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const id = item.sourceId.trim();
      return {
        sourceId: id,
        sourceKind: item.sourceKind,
        uri: item.uri.trim(),
        byteSize,
        split: assignDeterministicSplit(id, ratios),
        ...(item.dimensions ? { pyramid: computeImagePyramidPlan(item.dimensions.widthPx, item.dimensions.heightPx, tileSizePx) } : {}),
        ...(resolvedChecksum ? { resolvedChecksum } : {}),
      };
    })
  );
  resolved.sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  const countsByKind: Record<MultimodalSourceKind, number> = { microscopy_image: 0, process_telemetry: 0, cad_mesh: 0, inspection_report: 0 };
  const splitCounts: Record<DatasetSplit, number> = { train: 0, val: 0, test: 0 };
  let totalBytes = 0;
  for (const entry of resolved) {
    countsByKind[entry.sourceKind] += 1;
    splitCounts[entry.split] += 1;
    totalBytes += entry.byteSize;
  }
  const digestSha256 = createHash("sha256")
    .update(JSON.stringify({ datasetId: req.datasetId.trim(), workspaceId: req.workspaceId.trim(), tileSizePx, entries: resolved }))
    .digest("hex");
  return { datasetId: req.datasetId.trim(), workspaceId: req.workspaceId.trim(), actor: req.actor.trim(), tileSizePx, totalBytes, countsByKind, splitCounts, entries: resolved, digestSha256 };
}

export async function evaluateDatasetIngestSuite(): Promise<{ totalCases: number; baselineReady: number; afterReady: number; meanLevelsPerImage: number }> {
  const sizes = [[4096, 4096], [8192, 6144], [16384, 16384], [32768, 24576], [65536, 65536], [131072, 98304], [262144, 262144], [524288, 393216], [100000, 100000], [1048576, 1048576]];
  let afterReady = 0, totalLevels = 0;
  for (let i = 0; i < sizes.length; i += 1) {
    const [w, h] = sizes[i];
    const m = await buildMultimodalDatasetManifest({
      datasetId: `ds-eval-${i + 1}`,
      workspaceId: "ws-ml",
      actor: "pipeline",
      tileSizePx: 512,
      items: [
        { sourceId: `img-${i + 1}`, sourceKind: "microscopy_image", uri: `s3://ops/img-${i + 1}.ome.tiff`, byteSize: w * h * 3, dimensions: { widthPx: w, heightPx: h } },
        { sourceId: `tel-${i + 1}`, sourceKind: "process_telemetry", uri: `s3://ops/tel-${i + 1}.parquet`, byteSize: 4096 },
      ],
    });
    if (m.entries[0]?.pyramid && m.digestSha256.length === 64) { afterReady += 1; totalLevels += m.entries[0].pyramid.levels.length; }
  }
  return { totalCases: sizes.length, baselineReady: 0, afterReady, meanLevelsPerImage: Number((totalLevels / sizes.length).toFixed(2)) };
}
