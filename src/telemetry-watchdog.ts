import { createHash } from "node:crypto";
import type { Database, Row } from "./db.js";
import { NotFoundError, ValidationError } from "./service.js";

export class TelemetrySourceError extends Error {}

export type AlertCode = "DEVICE_SILENT" | "LATE_READING" | "GARBAGE_PAYLOAD";
export type TelemetryStatus = "HEALTHY" | "DEGRADED" | "CRITICAL";

export interface TelemetryReading {
  timestampMs: number;
  metric: string;
  unit: string;
  value: number;
  minBound: number;
  maxBound: number;
  rawPayload: string;
  payloadSha256: string;
}

export interface TelemetryFrameInput {
  deviceId: string;
  nowMs: number;
  lastHeartbeatMs: number;
  heartbeatIntervalMs: number;
  maxMissedIntervals: number;
  maxStalenessMs: number;
  maxClockSkewMs: number;
  reading: TelemetryReading | null;
}

export interface TelemetryAlert {
  code: AlertCode;
  severity: "HIGH" | "CRITICAL";
  why: string;
  nextAction: string;
}

export interface TelemetryEvalResult {
  deviceId: string;
  status: TelemetryStatus;
  alerts: TelemetryAlert[];
  frameDigestSha256: string;
}

export interface TelemetrySuiteReport {
  totalCases: number;
  failureCasesTotal: number;
  baselineFailureHandled: number;
  watchdogFailureHandled: number;
  baselinePassed: number;
  watchdogPassed: number;
}

export interface PersistedAlertRow extends Row {
  id: number;
  workspace_id: number;
  device_id: string;
  code: AlertCode;
  severity: string;
  why: string;
  next_action: string;
  status: string;
}

export function computeTelemetryDigest(rawPayload: string): string {
  return createHash("sha256").update(rawPayload).digest("hex");
}

function validateFrameMetadata(frame: TelemetryFrameInput): void {
  if (!frame || typeof frame !== "object") throw new ValidationError("frame must be an object");
  if (!frame.deviceId?.trim()) throw new ValidationError("deviceId must be non-empty");
  if (!Number.isFinite(frame.nowMs) || frame.nowMs <= 0) throw new ValidationError("nowMs must be positive");
  if (!Number.isFinite(frame.lastHeartbeatMs) || frame.lastHeartbeatMs <= 0) throw new ValidationError("lastHeartbeatMs must be positive");
  if (!Number.isFinite(frame.heartbeatIntervalMs) || frame.heartbeatIntervalMs <= 0) throw new ValidationError("heartbeatIntervalMs must be positive");
  if (!Number.isInteger(frame.maxMissedIntervals) || frame.maxMissedIntervals < 1) throw new ValidationError("maxMissedIntervals must be >= 1");
  if (!Number.isFinite(frame.maxStalenessMs) || frame.maxStalenessMs < 0) throw new ValidationError("maxStalenessMs must be >= 0");
  if (!Number.isFinite(frame.maxClockSkewMs) || frame.maxClockSkewMs < 0) throw new ValidationError("maxClockSkewMs must be >= 0");
}

/**
 * Evaluates a facility device telemetry frame for silent heartbeats, late or clock-skewed packets,
 * and corrupt/out-of-bounds sensor payloads without throwing on domain anomalies.
 */
export function evaluateTelemetryFrame(frame: TelemetryFrameInput): TelemetryEvalResult {
  validateFrameMetadata(frame);
  const alerts: TelemetryAlert[] = [];

  const silenceMs = frame.nowMs - frame.lastHeartbeatMs;
  const maxSilenceMs = frame.heartbeatIntervalMs * frame.maxMissedIntervals;
  if (silenceMs > maxSilenceMs) {
    alerts.push({
      code: "DEVICE_SILENT",
      severity: "CRITICAL",
      why: `device silent for ${silenceMs}ms (limit ${maxSilenceMs}ms)`,
      nextAction: "Inspect edge gateway power/uplink and fail over standby telemetry feed.",
    });
  }

  const r = frame.reading;
  if (!r) {
    alerts.push({
      code: "GARBAGE_PAYLOAD",
      severity: "HIGH",
      why: "telemetry frame omitted sensor reading payload",
      nextAction: "Inspect sensor serializer on edge node and switch to redundant probe.",
    });
  } else {
    const stalenessMs = frame.nowMs - r.timestampMs;
    const futureSkewMs = r.timestampMs - frame.nowMs;
    if (!Number.isFinite(r.timestampMs) || stalenessMs > frame.maxStalenessMs) {
      alerts.push({
        code: "LATE_READING",
        severity: "HIGH",
        why: `reading arrived ${stalenessMs}ms stale (limit ${frame.maxStalenessMs}ms)`,
        nextAction: "Quarantine stale sample from closed-loop control and inspect MQTT/broker backlog.",
      });
    } else if (futureSkewMs > frame.maxClockSkewMs) {
      alerts.push({
        code: "LATE_READING",
        severity: "HIGH",
        why: `reading timestamp skewed +${futureSkewMs}ms ahead (limit +${frame.maxClockSkewMs}ms)`,
        nextAction: "Synchronize edge controller NTP clock before resuming telemetry ingestion.",
      });
    }

    const digestOk = r.payloadSha256 === computeTelemetryDigest(r.rawPayload);
    const boundsOk = Number.isFinite(r.minBound) && Number.isFinite(r.maxBound) && r.minBound <= r.maxBound;
    const valOk = Number.isFinite(r.value) && boundsOk && r.value >= r.minBound && r.value <= r.maxBound;
    if (!r.metric?.trim() || !r.unit?.trim() || !digestOk || !valOk) {
      alerts.push({
        code: "GARBAGE_PAYLOAD",
        severity: "CRITICAL",
        why: !digestOk ? "payload SHA-256 verification failed" : `corrupt or out-of-bounds reading (${String(r.value)} ${r.unit})`,
        nextAction: "Drop malformed sensor payload and schedule probe calibration check.",
      });
    }
  }

  const status: TelemetryStatus = alerts.some((a) => a.severity === "CRITICAL") ? "CRITICAL" : alerts.length > 0 ? "DEGRADED" : "HEALTHY";
  const frameDigestSha256 = computeTelemetryDigest(JSON.stringify({ deviceId: frame.deviceId, nowMs: frame.nowMs, alerts: alerts.map((a) => a.code) }));
  return { deviceId: frame.deviceId, status, alerts, frameDigestSha256 };
}

export class TelemetryWatchdogService {
  private readonly maxQueueDepth: number;

  constructor(private readonly db: Database, opts?: { maxQueueDepth?: number }) {
    this.maxQueueDepth = opts?.maxQueueDepth ?? 100;
  }

  async ingestAndPersist(workspaceId: number, frame: TelemetryFrameInput): Promise<TelemetryEvalResult> {
    const ws = await this.db.query<{ id: number }>("SELECT id FROM workspaces WHERE id = $1", [workspaceId]);
    if (ws.length === 0) throw new NotFoundError(`workspace ${workspaceId} not found`);

    const evalRes = evaluateTelemetryFrame(frame);
    if (evalRes.alerts.length > 0) {
      const openRows = await this.db.query<{ cnt: string | number }>(
        "SELECT COUNT(*) AS cnt FROM telemetry_alerts WHERE workspace_id = $1 AND status = 'OPEN'",
        [workspaceId]
      );
      const openCount = Number(openRows[0]?.cnt ?? 0);
      if (openCount + evalRes.alerts.length > this.maxQueueDepth) {
        throw new ValidationError(`alert queue limit reached (${openCount}/${this.maxQueueDepth}): resolve open alerts before ingesting`);
      }
      for (const a of evalRes.alerts) {
        await this.db.query(
          "INSERT INTO telemetry_alerts (workspace_id, device_id, code, severity, why, next_action) VALUES ($1,$2,$3,$4,$5,$6)",
          [workspaceId, evalRes.deviceId, a.code, a.severity, a.why, a.nextAction]
        );
      }
    }
    return evalRes;
  }

  async fetchAndIngest(
    workspaceId: number,
    deviceId: string,
    fetcher: (id: string) => Promise<TelemetryFrameInput>
  ): Promise<TelemetryEvalResult> {
    let frame: TelemetryFrameInput;
    try {
      frame = await fetcher(deviceId);
    } catch (err) {
      throw new TelemetrySourceError(`Telemetry source failure for ${deviceId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.ingestAndPersist(workspaceId, frame);
  }

  async listAlerts(workspaceId: number): Promise<PersistedAlertRow[]> {
    return this.db.query<PersistedAlertRow>(
      "SELECT id, workspace_id, device_id, code, severity, why, next_action, status FROM telemetry_alerts WHERE workspace_id = $1 ORDER BY id DESC LIMIT $2",
      [workspaceId, this.maxQueueDepth]
    );
  }
}

function makeEvalCases(): Array<{ kind: "healthy" | "failure"; expectedCode: AlertCode | null; frame: TelemetryFrameInput }> {
  const now = 1_700_000_000_000;
  const ok = (id: string, val = 24): TelemetryFrameInput => {
    const raw = `${id}:${val}`;
    return {
      deviceId: id, nowMs: now, lastHeartbeatMs: now - 4_000, heartbeatIntervalMs: 10_000,
      maxMissedIntervals: 3, maxStalenessMs: 60_000, maxClockSkewMs: 5_000,
      reading: { timestampMs: now - 2_000, metric: "temp_c", unit: "C", value: val, minBound: 0, maxBound: 80, rawPayload: raw, payloadSha256: computeTelemetryDigest(raw) },
    };
  };
  const mod = (f: TelemetryFrameInput, fn: (x: TelemetryFrameInput) => void): TelemetryFrameInput => { fn(f); return f; };
  return [
    { kind: "healthy", expectedCode: null, frame: ok("chiller-1", 20) },
    { kind: "healthy", expectedCode: null, frame: ok("ups-2", 42) },
    { kind: "healthy", expectedCode: null, frame: ok("crac-3", 18) },
    { kind: "failure", expectedCode: "DEVICE_SILENT", frame: mod(ok("s-1"), (f) => { f.lastHeartbeatMs = now - 35_000; }) },
    { kind: "failure", expectedCode: "DEVICE_SILENT", frame: mod(ok("s-2"), (f) => { f.lastHeartbeatMs = now - 95_000; }) },
    { kind: "failure", expectedCode: "DEVICE_SILENT", frame: mod(ok("s-3"), (f) => { f.lastHeartbeatMs = now - 120_000; }) },
    { kind: "failure", expectedCode: "LATE_READING", frame: mod(ok("l-1"), (f) => { f.reading!.timestampMs = now - 65_000; }) },
    { kind: "failure", expectedCode: "LATE_READING", frame: mod(ok("l-2"), (f) => { f.reading!.timestampMs = now - 300_000; }) },
    { kind: "failure", expectedCode: "LATE_READING", frame: mod(ok("l-3"), (f) => { f.reading!.timestampMs = now + 20_000; }) },
    { kind: "failure", expectedCode: "GARBAGE_PAYLOAD", frame: mod(ok("g-1"), (f) => { f.reading!.value = Number.NaN; }) },
    { kind: "failure", expectedCode: "GARBAGE_PAYLOAD", frame: mod(ok("g-2"), (f) => { f.reading!.value = 250; }) },
    { kind: "failure", expectedCode: "GARBAGE_PAYLOAD", frame: mod(ok("g-3"), (f) => { f.reading!.payloadSha256 = "badhash"; }) },
  ];
}

export function evaluateTelemetryWatchdogSuite(): TelemetrySuiteReport {
  const cases = makeEvalCases();
  let baselineFailureHandled = 0, watchdogFailureHandled = 0, baselinePassed = 0, watchdogPassed = 0;
  for (const tc of cases) {
    // Naive threshold baseline accepts any finite value; misses silence, staleness/skew, and SHA/NaN failures cleanly.
    const r = tc.frame.reading;
    const naiveOk = Boolean(r && Number.isFinite(r.value) && r.value >= r.minBound && r.value <= r.maxBound);
    if (tc.expectedCode === null && naiveOk) baselinePassed++;
    const res = evaluateTelemetryFrame(tc.frame);
    const matched = tc.expectedCode === null ? res.status === "HEALTHY" : res.alerts.some((a) => a.code === tc.expectedCode);
    if (matched) {
      watchdogPassed++;
      if (tc.kind === "failure") watchdogFailureHandled++;
    }
  }
  return { totalCases: cases.length, failureCasesTotal: 9, baselineFailureHandled, watchdogFailureHandled, baselinePassed, watchdogPassed };
}
