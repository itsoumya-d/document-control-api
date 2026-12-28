import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  defaultCliRunner,
  verifyDocumentSurfaceWithKarya,
  type DocumentSurfacePacket,
  type SurfaceKaryaCliRunner,
} from "./adapter.js";

const stubRunner: SurfaceKaryaCliRunner = async (args) => {
  const payload = JSON.parse(await readFile(args[1], "utf-8")) as { props?: Record<string, unknown>; title?: string };
  const bad = Object.hasOwn(payload.props ?? {}, "__proto__") || /[\x00-\x08]/.test(String(payload.title ?? ""));
  if (args[0] === "repair") {
    return { exitCode: 0, stdout: JSON.stringify({ passed: true, final_score: 100 }), stderr: "" };
  }
  return { exitCode: bad ? 1 : 0, stdout: JSON.stringify({ passed: !bad, score: bad ? 20 : 100 }), stderr: "" };
};

export async function runSurfaceKaryaExample(): Promise<unknown> {
  const fixturePath = path.resolve(process.cwd(), "integrations/surface-karya/fixtures/surface_payload.json");
  const packet = JSON.parse(await readFile(fixturePath, "utf-8")) as DocumentSurfacePacket;
  const liveDir = process.env.SURFACE_KARYA_DIR;
  return verifyDocumentSurfaceWithKarya(
    packet,
    { surfaceKaryaDir: liveDir, allowRepair: false, timeoutMs: 3000 },
    liveDir ? defaultCliRunner : stubRunner,
  );
}

if (process.argv[1] && process.argv[1].endsWith("example.ts")) {
  console.log(JSON.stringify(await runSurfaceKaryaExample(), null, 2));
}
