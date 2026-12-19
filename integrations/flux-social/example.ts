import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  dispatchApprovedDocumentBrief,
  evaluateFluxSocialIntegrationSuite,
  verifyOAuthSessionWithFlux,
} from "./adapter.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(path.join(HERE, "fixtures", "dispatch-cases.json"), "utf8"));

const server = http.createServer((req, res) => {
  if (req.url?.startsWith("/api/oauth/linkedin/callback")) {
    res.statusCode = 302;
    res.setHeader("Location", "/?platform=linkedin&connected=true");
    res.end();
    return;
  }
  if (req.url === "/api/webhooks/document-publish" && req.method === "POST") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ accepted: true, dispatchId: "flx-demo-1" }));
    return;
  }
  res.statusCode = 404;
  res.end();
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;
  const identity = await verifyOAuthSessionWithFlux(fixture.validSession, { baseUrl, nowEpochSec: 1797000000 });
  const receipt = await dispatchApprovedDocumentBrief(fixture.validBrief, identity, { baseUrl, nowEpochSec: 1797000000 });
  const evalOut = await evaluateFluxSocialIntegrationSuite();
  console.log(`allowed=${receipt.allowed} dispatch=${receipt.remoteDispatchId} eval=${evalOut.naiveCorrect}/${evalOut.total}->${evalOut.adapterCorrect}/${evalOut.total}`);
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
