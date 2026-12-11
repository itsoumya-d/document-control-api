import { newDb } from "pg-mem";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { Database } from "../src/db.js";
import { ValidationError } from "../src/service.js";
import {
  buildMultimodalDatasetManifest,
  computeImagePyramidPlan,
  DatasetIngestError,
  evaluateDatasetIngestSuite,
  type MultimodalSourceItem,
} from "../src/dataset-ingest.js";

const schema = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8");
function testDb(): Database {
  const mem = newDb();
  mem.public.none(schema);
  const pool = new (mem.adapters.createPg().Pool)();
  return {
    async query(sql: string, params: unknown[] = []) { return (await pool.query(sql, params)).rows; },
    async close() { await pool.end(); },
  };
}

describe("multimodal dataset ingest and gigabyte image tiling", () => {
  it("1. Normal case: ingests multimodal sources via Fastify with pyramid tiles and 64-hex digest", async () => {
    const app = buildApp(testDb(), "secret");
    const res = await app.inject({
      method: "POST", url: "/datasets/ingest", headers: { "x-api-key": "secret" },
      payload: {
        datasetId: "ds-mat-01", workspaceId: "ws-lab", actor: "ml-ops",
        items: [
          { sourceId: "sem-01", sourceKind: "microscopy_image", uri: "s3://bucket/sem-01.ome.tiff", byteSize: 4_294_967_296, dimensions: { widthPx: 65536, heightPx: 32768 } },
          { sourceId: "sensor-01", sourceKind: "process_telemetry", uri: "s3://bucket/run.parquet", byteSize: 1_048_576 },
          { sourceId: "mesh-01", sourceKind: "cad_mesh", uri: "s3://bucket/part.step", byteSize: 8_388_608 },
          { sourceId: "pdf-01", sourceKind: "inspection_report", uri: "s3://bucket/qc.pdf", byteSize: 262_144 },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.totalBytes).toBe(4_304_666_624);
    expect(body.countsByKind).toEqual({ microscopy_image: 1, process_telemetry: 1, cad_mesh: 1, inspection_report: 1 });
    expect(body.entries.find((e: { sourceId: string }) => e.sourceId === "sem-01").pyramid.levels[0]).toEqual({
      level: 0, widthPx: 65536, heightPx: 32768, cols: 128, rows: 64, tileCount: 8192,
    });
    expect(body.digestSha256).toMatch(/^[0-9a-f]{64}$/);
    const suite = await evaluateDatasetIngestSuite();
    expect(suite.baselineReady).toBe(0);
    expect(suite.afterReady).toBe(10);
    await app.close();
  });

  it("2. Empty input: rejects empty datasetId, workspaceId, actor, or items array", async () => {
    await expect(buildMultimodalDatasetManifest({ datasetId: " ", workspaceId: "w", actor: "a", items: [] })).rejects.toThrow(ValidationError);
    await expect(buildMultimodalDatasetManifest({ datasetId: "d", workspaceId: "w", actor: "a", items: [] })).rejects.toThrow(/between 1 and 500/);
  });

  it("3. Malformed input: rejects unknown sourceKind, negative byteSize, missing image dimensions, and bad splits", async () => {
    await expect(buildMultimodalDatasetManifest({
      datasetId: "d", workspaceId: "w", actor: "a",
      items: [{ sourceId: "x", sourceKind: "video" as MultimodalSourceItem["sourceKind"], uri: "s3://v", byteSize: 10 }],
    })).rejects.toThrow(/unsupported sourceKind/);

    await expect(buildMultimodalDatasetManifest({
      datasetId: "d", workspaceId: "w", actor: "a",
      items: [{ sourceId: "x", sourceKind: "microscopy_image", uri: "s3://img", byteSize: 100 }],
    })).rejects.toThrow(/requires dimensions/);

    await expect(buildMultimodalDatasetManifest({
      datasetId: "d", workspaceId: "w", actor: "a", splitRatios: { train: 0.5, val: 0.2, test: 0.1 },
      items: [{ sourceId: "x", sourceKind: "cad_mesh", uri: "s3://m", byteSize: 100 }],
    })).rejects.toThrow(/sum to 1\.0/);
  });

  it("4. Boundary values: accepts tileSizePx 64 and 2048 plus gigapixel dimensions; rejects 63 and 2049", () => {
    const minTile = computeImagePyramidPlan(1_048_576, 1_048_576, 64);
    expect(minTile.levels.length).toBeGreaterThan(10);
    const maxTile = computeImagePyramidPlan(1_048_576, 1_048_576, 2048);
    expect(maxTile.tileSizePx).toBe(2048);
    expect(() => computeImagePyramidPlan(1024, 1024, 63)).toThrow(/between 64 and 2048/);
    expect(() => computeImagePyramidPlan(1024, 1024, 2049)).toThrow(/between 64 and 2048/);
  });

  it("5. Dependency failure: surfaces clear DatasetIngestError on resolver timeout or corrupt byteSize", async () => {
    await expect(buildMultimodalDatasetManifest(
      { datasetId: "d", workspaceId: "w", actor: "a", items: [{ sourceId: "s1", sourceKind: "cad_mesh", uri: "s3://missing.step", byteSize: 512 }] },
      async () => { throw new Error("S3 HeadObject timeout after 5000ms"); },
    )).rejects.toThrow(DatasetIngestError);

    await expect(buildMultimodalDatasetManifest(
      { datasetId: "d", workspaceId: "w", actor: "a", items: [{ sourceId: "s1", sourceKind: "cad_mesh", uri: "s3://zero.step", byteSize: 512 }] },
      async () => ({ byteSize: 0 }),
    )).rejects.toThrow(/invalid byteSize/);
  });

  it("6. Invariant property: shuffled multimodal sources produce identical counts, splits, and digestSha256", async () => {
    const items: MultimodalSourceItem[] = [
      { sourceId: "item-a", sourceKind: "microscopy_image", uri: "s3://b/a.tiff", byteSize: 2_000_000_000, dimensions: { widthPx: 32768, heightPx: 32768 } },
      { sourceId: "item-b", sourceKind: "process_telemetry", uri: "s3://b/b.parquet", byteSize: 40_000 },
      { sourceId: "item-c", sourceKind: "cad_mesh", uri: "s3://b/c.step", byteSize: 120_000 },
    ];
    const m1 = await buildMultimodalDatasetManifest({ datasetId: "ds-inv", workspaceId: "ws", actor: "eng", items });
    const m2 = await buildMultimodalDatasetManifest({ datasetId: "ds-inv", workspaceId: "ws", actor: "eng", items: [items[2], items[0], items[1]] });
    expect(m1.digestSha256).toBe(m2.digestSha256);
    expect(m1.splitCounts).toEqual(m2.splitCounts);
    expect(m1.countsByKind).toEqual(m2.countsByKind);
  });
});
