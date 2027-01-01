# Document Control API

Production-oriented document-control backend (`TypeScript`, `Fastify`, `PostgreSQL`, plus `Rust` security-policy parity core) for professional-services and government teams: workspaces, document registers, immutable SHA-256 versions, check-in/out locking, retention dates, search, audit trails, and an auditable AI extraction review gate.

## Verified Status & Measured Numbers

Measured locally and verified on green `main` CI run [`52719750242`](https://github.com/itsoumya-d/document-control-api/actions/runs/52719750242):
- **Auditable AI extraction review gate (`dist/auditable-extraction-review.js`):** **`1 / 10`** (always-auto-approve baseline) -> **`10 / 10`** deterministic cases passed (`passed: true`)
- **Test suites:** **`22 / 22` files, `171` Vitest tests passed** in `6.87s` (`npm test`) + **`6 / 6` Rust tests passed** (`cd rust && cargo test --all`)

## How to Run

```bash
npm ci
npm run build
npm test
node --input-type=module -e 'import { evaluateExtractionAuditSuite } from "./dist/auditable-extraction-review.js"; console.log(JSON.stringify(await evaluateExtractionAuditSuite()))'
(cd rust && cargo test --all)
```

## Why this exists

Document management fails at the same seams as iManage-style systems: two
people editing one file, versions without a content hash, retention dates that
are never calculated, and no record of who checked a document in or out. This
service models those controls explicitly.

## Stack

- TypeScript, Node.js, Fastify
- PostgreSQL (`pg`), SQL schema migration on boot
- Zod request validation
- SHA-256 content hashes per version
- Vitest + `pg-mem` integration tests
- Multi-stage Dockerfile and docker-compose with Postgres
- GitHub Actions CI (`npm ci`, build, test)

## Features

- Workspaces with client and retention period
- Document register with unique document numbers
- Version 1 created with a SHA-256 content hash
- Check-out / check-in with actor ownership
- New version on every check-in; immutable version history
- Archive gating (cannot archive checked-out documents)
- Search by title or document number
- Activity trail for create/checkout/checkin/archive
- Health probe and consistent 401/404/422 responses
- Structured content components with versioned content, approval status and SHA-256 hashes
- Component dependency graph with cycle detection
- Document references pinned to component versions
- Document approval gate that blocks draft, stale or deprecated components
- Transitive change-impact analysis and workspace reuse metrics
- Content Governance Studio at `/studio` using Docuvera's Open Sans/teal/light-gray tokens

## Content governance API

| Method | Route | Purpose |
|---|---|---|
| POST | `/workspaces/:id/components` | Create a component and draft v1 |
| GET | `/workspaces/:id/components` | List components |
| POST | `/components/:id/versions` | Add a new draft version |
| POST | `/components/:id/versions/:version/approve` | Approve a version |
| POST | `/components/:id/deprecate` | Deprecate a component |
| POST | `/components/:id/dependencies` | Add a dependency (cycle-safe) |
| POST | `/documents/:id/components` | Pin a component version to a document |
| POST | `/documents/:id/approve` | Approve a document only when every reference is current and approved |
| GET | `/documents/:id/approval` | Read approval state |
| GET | `/components/:id/impact` | Direct/transitive dependents, affected documents and stale references |
| GET | `/workspaces/:id/reuse` | Component reuse rate and per-component usage |

The approval formula is: a document is approvable only when every referenced
component version is approved, is the component's current version, and the
component is not deprecated. Reuse is reported as
`reused_references / document_references`, where a reference is reused once a
component is used by more than one document.

## Run locally

```bash
npm install
DATABASE_URL=postgres://documents:documents@localhost:5432/documents API_KEY=dev-key npm run dev
```

Or:

```bash
docker compose up --build
```

## Test

```bash
npm test
npm run build
```

36 Vitest tests cover the original document-control lifecycle plus component
versioning, approvals, dependency cycles, document approval gates, impact
analysis and reuse metrics.

## AI-native diligence (citation-verifiable extraction)

A second domain on top of the same primitives, built for AI-native legal and
financial services: an agent extracts terms from long documents, and **every
claim must link back to the exact page it came from** — or it is marked
`NOT_FOUND` and routed to an expert. It never guesses.

- `POST /diligence/projects` — a diligence project in a workspace
- `POST /diligence/projects/:id/documents` — ingest a document with page count
  and full text (SHA-256 hashed)
- `POST /diligence/projects/:id/claims` — an agent-extracted term, with
  clause type (termination rights, change of control, …), confidence and model
- `POST /diligence/claims/:id/citations` — page-anchored evidence; the quote
  must appear **verbatim** in the cited document or the request is rejected
- `POST /diligence/claims/:id/mark-not-found` — route unevidenced claims to
  an expert instead of fabricating an answer
- `POST /diligence/claims/:id/review` — expert sign-off: `VERIFY` (requires a
  citation), `REJECT`, or `CORRECT` (records the correction and spawns a new
  claim linked to the original)
- `GET /diligence/projects/:id/queue` — the expert queue: `PENDING` and
  `NOT_FOUND` claims
- `GET /diligence/projects/:id/summary` — documents and claim counts by status
- `POST /diligence/evaluate` — the “facts, not vibes” metric: per-clause
  recall (matched gold / gold), precision and false-positive count against a
  gold set, pooled across clauses

The never-guess invariant also shows up in the numbers: the eval counts a
predicted term as correct only when it matches a gold term after
normalization, so a model that hallucinates terms loses precision and a
model that misses terms loses recall — exactly the regression signal the CI
of an AI-native service needs.

51 Vitest tests cover the document-control lifecycle plus all of the
diligence flows above (valid citations, verbatim-quote enforcement,
verification gates, corrections, expert queue, evaluation metrics).

## Records Compliance & Statutory Retention Schedule Classifier

Automated document classification and retention schedule enforcement according to regulatory General Disposal Authority (GDA) rules:

- Sensitivity classification: `UNCLASSIFIED`, `IN_CONFIDENCE`, `SENSITIVE`, `RESTRICTED` based on pattern analysis (tax/IRD, commercial contracts, HR/personnel, executive policy).
- Statutory disposal action assignment: `DESTROY`, `TRANSFER_TO_ARCHIVES`, or `PERMANENT_RETAIN`.
- Disposal target date projection and overdue retention tracking from document creation or event trigger dates.
- `POST /compliance/classify` — classify single document and calculate disposal schedule.
- `POST /compliance/evaluate-batch` — batch compliance analysis with sensitivity breakdowns and flagged high-risk records.

61 Vitest tests verify the complete suite including compliance classification, retention schedules, and API endpoints.

## Endpoint Security Policy & Response Action Audit

`src/security-policy.ts` adds deterministic endpoint policy scoring (`evaluateSecurityPolicy`) and response-action/read-only forensics query auditing (`auditResponseAction`) over Fastify REST endpoints:

- `POST /security/policies/evaluate` — validates `enforcementMode` (`ENFORCE` / `AUDIT_ONLY`), bounded isolation windows (`1–10080` min), rule duplication, and unguarded wildcard targets, returning a `securityScore` (`0–100`) and SHA-256 `digestSha256`.
- `POST /security/response-actions/audit` — audits endpoint response commands (`ISOLATE_HOST`, `TERMINATE_PROCESS`, `QUARANTINE_FILE` SHA-256 check, `COLLECT_FORENSICS` read-only SQL check).

```typescript
import { evaluateSecurityPolicy } from "./src/security-policy.js";

const res = evaluateSecurityPolicy({
  policyId: "prod-baseline",
  enforcementMode: "ENFORCE",
  maxIsolationMinutes: 240,
  retentionDays: 90,
  rules: [{ ruleId: "r1", enabled: true, target: "/usr/bin/*", action: "BLOCK" }],
});
console.log(res.securityScore, res.valid); // 100, true
```

### Limits
- Runs stateless policy validation and read-only forensics query syntax checks in memory; host OS agent execution and SIEM storage adapters run upstream.

## Customer Tool Workflow Connectors & Integration Eval

`src/workflow-connector.ts` and the Fastify endpoints (`POST /integrations/workflows/run`, `POST /integrations/workflows/evaluate`) provide idempotent customer-tool workflow orchestration across document sync, CRM upsert, ticket dispatch, and webhooks with per-step timeout containment (`1–30000 ms`), dependency gating, SHA-256 digests, and fixed 12-case rollout evaluation (`3/12 -> 12/12`, `0.2500 -> 1.0000` pass rate via `npm run build && node --input-type=module -e 'import { GOLDEN_WORKFLOW_EVAL_CASES, evaluateWorkflowRollout } from "./dist/workflow-connector.js"; console.log(evaluateWorkflowRollout(GOLDEN_WORKFLOW_EVAL_CASES))'`).

```typescript
import { WorkflowConnectorEngine, GOLDEN_WORKFLOW_EVAL_CASES, evaluateWorkflowRollout } from "./src/workflow-connector.js";
const engine = new WorkflowConnectorEngine();
const run = await engine.execute({ workspaceId: "ws-ops", workflowId: "wf-onboard", idempotencyKey: "run-1", actor: "ops", steps: [{ stepId: "sync", connector: "DOCUMENT_SYNC", timeoutMs: 250, required: true, payload: { docId: 1 } }] });
console.log(run.status, evaluateWorkflowRollout(GOLDEN_WORKFLOW_EVAL_CASES).passRate); // COMPLETED 1
```

### Limits
- Idempotency keys and traces live in process memory per engine instance; distributed queue retries across restarts are not covered yet.

## Verify-and-Repair Quality Loop (`rubric.json`)

`src/verify-repair.ts` scores controlled document outputs from `0` to `100` against `rubric.json` (pass threshold `80`), repairs only mechanical defects across up to `3` rounds, logs each round as one JSONL ledger line, and escalates semantic faults without guessing (`POST /documents/verify`, `POST /documents/repair-loop`).

| Check ID | Weight | Threshold | Mechanical | What It Checks |
|---|---|---|---|---|
| `valid_document_number` | 20 | 20 | Yes (format/case) | Normalized uppercase slug `^[A-Z0-9][A-Z0-9._-]{1,63}$` |
| `valid_status_and_lock` | 20 | 20 | Yes (case/space) | Status in `draft\|checked_in\|checked_out\|archived`; lock owner present |
| `valid_version_bounds` | 15 | 15 | Yes (bounds) | Integer `current_version >= 1` |
| `valid_retention_date` | 20 | 20 | Yes (ISO/derived) | ISO `YYYY-MM-DD` retention date within `[2000, 2100]` |
| `valid_content_integrity` | 25 | 25 | Hash only | Non-empty semantic `title` and SHA-256 `content_sha256` match |

Before/after example (measured via `npm run build && node --input-type=module -e 'import { evaluateVerifyRepairFixture, runVerifyRepairLoop } from "./dist/verify-repair.js"; console.log(evaluateVerifyRepairFixture()); console.log(runVerifyRepairLoop({ document_number: " doc 042 ", title: "NDA", status: " Draft ", current_version: 0, retention_until: "2033/12/31", content: "nda body" }).finalVerification.score);'`):
- Sample broken fixture (`" doc 042 "`, `" Draft "`, `current_version: 0`, `"2033/12/31"`, missing `content_sha256`): **`0 -> 100`** in **1 round** (`DOC-042`, `draft`, `1`, `2033-12-31`, SHA-256 recomputed).
- 12-case eval (`data/verify_eval_cases.json`): **`2/12` (`0.1667`) raw -> `12/12` (`1.0000`) expected outcome** (8 mechanical fixtures repaired above threshold; 2 semantic-fault fixtures left un-guessed for human review).

### Limits
- Runs stateless rubric scoring and JSONL ledger output per call; database row writeback and live LLM re-generation are not included in this PR.

## Hybrid Semantic Retrieval & Prompt Evaluation Harness

`src/retrieval-eval.ts` (`hybridRetrieve`, `evaluatePromptRetrieval`) and Fastify endpoints `POST /retrieval/search` and `POST /retrieval/evaluate` score document corpora with blended lexical overlap + deterministic concept-and-trigram cosine similarity (`lexicalWeight`, `semanticWeight`, `topK` `1..50`) and benchmark prompt iterations against a fixed 10-case retrieval suite (`GOLDEN_RETRIEVAL_EVAL_CASES`).

Measured before vs. after (`npm run build && node --input-type=module -e 'import { GOLDEN_RETRIEVAL_CORPUS, GOLDEN_RETRIEVAL_EVAL_CASES, evaluatePromptRetrieval } from "./dist/retrieval-eval.js"; console.log(await evaluatePromptRetrieval({ promptVersion: "v2-hybrid-context", documents: GOLDEN_RETRIEVAL_CORPUS, cases: GOLDEN_RETRIEVAL_EVAL_CASES, topK: 2 }))'`):
- Keyword-only baseline: `2 / 10` (`baselineRecallAtK: 0.2`, `baselineMrr: 0.15`)
- Hybrid semantic + lexical retrieval: `10 / 10` (`recallAtK: 1.0`, `mrr: 1.0`, `87 / 87` Vitest cases passing in `1.85s`)

```typescript
import { GOLDEN_RETRIEVAL_CORPUS, GOLDEN_RETRIEVAL_EVAL_CASES, evaluatePromptRetrieval } from "./src/retrieval-eval.js";
const report = await evaluatePromptRetrieval({ promptVersion: "v2-hybrid-context", documents: GOLDEN_RETRIEVAL_CORPUS, cases: GOLDEN_RETRIEVAL_EVAL_CASES, topK: 2 });
console.log(report.baselineRecallAtK, report.recallAtK, report.mrr); // 0.2 1 1
```

### Limits
- Uses deterministic offline concept-group and character-trigram vectors rather than external neural embedding models or pgvector ANN indexes.

## Autonomous Incident & Support Loop (`src/incident-loop.ts`)

Executes parser failure, support ticket, and metric-dip triage loops with an explicit kill switch (`killSwitchEnabled`), prompt-injection sanitization, per-run token budget cap (`maxCostUsd`), least-privilege action gating, mandatory self-check before resolution (`runIncidentLoop`), human correction promotion into fixed regression cases (`recordHumanCorrectionToEval`), and Fastify routes (`POST /loops/run`, `POST /loops/evaluate`).

Measured before vs. after across the fixed 12-case suite in `data/loop_eval_cases.json` (`npm run build && node --input-type=module -e 'import { evaluateLoopSuiteFromFile } from "./dist/incident-loop.js"; console.log(evaluateLoopSuiteFromFile("./data/loop_eval_cases.json"))'`):
- Unguarded auto-resolve baseline: **`2 / 12` (`0.1667`)**
- Guarded incident loop (`runIncidentLoop`): **`12 / 12` (`1.0000`)**

### Limits
- Runs deterministic offline policy, budget, and self-check evaluation without live LLM provider HTTP calls or automated git branch creation (`PR creation` and ticket persistence remain caller-driven).

## Use it from an agent

Install `skills/document-control-operator` into Claude Code, Codex, or Cursor:
```bash
git clone https://github.com/itsoumya-d/document-control-api.git && cd document-control-api
npm ci && npm run build
mkdir -p ~/.claude/skills ~/.agents/skills && cp -r skills/document-control-operator ~/.claude/skills/ && cp -r skills/document-control-operator ~/.agents/skills/
```
First prompt to give the agent: `Run the document-control-operator skill: build, check retrieval and loop evals, dry-run verify-repair, and ask me for approval before running repair-write --approve.`

Measured with `npx vitest run tests/skill.test.ts` across `data/skill_eval_cases.json`:
- Before (`skills/document-control-operator/SKILL.md` and `src/skill-cli.ts` absent): `0 / 10` skill eval cases passing (`Failed to load ../src/skill-cli.js`).
- After: `10 / 10` fixed eval cases and `6 / 6` end-to-end skill tests passing (`11 / 11` test files, `100 / 100` tests passing in `1.93s`).

### Limits
- Skill execution is scoped to deterministic local CLI commands and fixture/file payloads (`--approve` required before disk writes); automated HTTP daemon spawning and database migrations run separately via `npm run dev`.

## Multi-Provider AI RAG Orchestrator & Bilingual Eval (`src/ai-provider-rag.ts`)

Routes `openai`, `vertex-ai`, `azure-ai`, and `langchain` queries over `hybridRetrieve` (`POST /ai/rag/query`, `POST /ai/rag/evaluate`) with multilingual synonym expansion (`expandMultilingualQuery`), strict citation grounding (blocking hallucinated `docId`s), cost SLO caps (`maxCostUsd`), analytics telemetry events (`ai_rag_query_completed`), and Tailwind UI state hints.

Measured before vs. after across the 12 judged multilingual queries (`JUDGED_RAG_EVAL_CASES`, `npm run build && node --input-type=module -e 'import { GOLDEN_RETRIEVAL_CORPUS } from "./dist/retrieval-eval.js"; import { evaluateProviderRagSuite } from "./dist/ai-provider-rag.js"; console.log(await evaluateProviderRagSuite(GOLDEN_RETRIEVAL_CORPUS));'`):
- Unexpanded raw baseline (`topK: 2`): **`4 / 12`** (`beforeRecallAtK: 0.3333`, `beforeMrr: 0.25`)
- Expanded + grounded RAG (`runProviderRagQuery`): **`12 / 12`** (`afterRecallAtK: 1.0`, `afterMrr: 1.0`, `7 / 7` Vitest tests passing in `309ms`)

### Limits
- Ships an offline deterministic adapter and static DE/EN synonym map by default; live OpenAI, Vertex AI, Azure AI, and Mixpanel/PostHog SDK calls require plugging in a custom `ProviderModelAdapter` and analytics transport.

## Honest scope

This is a real, tested document-control service, not a full iManage replacement.
It does not store binaries, OCR, preview files, integrate with Outlook/Office,
enforce per-folder ACLs, or implement legal hold. The diligence layer works
on supplied text, not live PDF parsing. The README does not claim production usage.

## On-Call L2/L3 Incident Triage & Approved Connector Escalation (`src/oncall-triage.ts`)

`triageIncidentWithConnectors` and Fastify routes (`POST /oncall/triage`, `POST /oncall/evaluate`) triage approved local connector traces (`CRM`, `SSO`, `EMAIL_PIPELINE`, `DOCUMENT_STORE`, `CORE_LEDGER`) against data-driven runbook rules and severity SLA limits (`P1=15m`, `P2=60m`, `P3=240m`, `P4=1440m`), redact credentials/tokens before escalation, and attach an order-invariant SHA-256 handoff digest.

Measured across the fixed 12-case eval (`npm run build && node --input-type=module -e 'import { evaluateOncallTriageSuite } from "./dist/oncall-triage.js"; console.log(await evaluateOncallTriageSuite())'`):
- Unconfigured `L2_RETRY` baseline: **`2 / 12` (`0.1667`)**
- Runbook + SLA triage (`triageIncidentWithConnectors`): **`12 / 12` (`1.0000`)** (`6/6` Vitest cases in `tests/oncall-triage.test.ts`).

### Limits
- Evaluates supplied trace payloads and optional async `traceFetcher` callbacks in memory; live PagerDuty/Opsgenie webhook dispatch and persistent incident state remain caller-driven.

## Multimodal Dataset Ingestion & Gigabyte Image Tiling (`src/dataset-ingest.ts`)

`buildMultimodalDatasetManifest`, `computeImagePyramidPlan`, and Fastify routes (`POST /datasets/ingest`, `POST /datasets/evaluate`) validate disparate operational sources (`microscopy_image`, `process_telemetry`, `cad_mesh`, `inspection_report`), compute deep-zoom tile pyramids up to gigapixel dimensions in `O(log maxDim)` arithmetic, assign deterministic `train/val/test` splits, and emit an order-invariant SHA-256 snapshot digest.

Measured before vs. after across the 10-case multimodal eval (`npm run build && node --input-type=module -e 'import { evaluateDatasetIngestSuite } from "./dist/dataset-ingest.js"; console.log(await evaluateDatasetIngestSuite())'`):
- Unvalidated single-pass ingest baseline (no tile pyramids or normalized splits): **`0 / 10`** (`baselineReady: 0`)
- Validated multimodal ingest (`buildMultimodalDatasetManifest`): **`10 / 10`** (`afterReady: 10`, `meanLevelsPerImage: 8.1`, `6/6` Vitest specs passing in `tests/dataset-ingest.test.ts`).

### Limits
- Resolves source checksums/sizes via injected `SourceMetadataResolver` callbacks and metadata descriptors rather than streaming raw multi-gigabyte binary tiles from object storage in-process.

## Integration with CertiFlow AI (`integrations/certiflow-ai/`)

`document-control-api` exports approved, citation-backed document evidence packets and calls `certiflow-ai`'s public `packs/<country>/rules.json` rule packs and `POST /api/verify` API to verify statutory controls without duplicating compliance logic.
Run the fixture end-to-end integration and 12-case eval (`before: 6/12 = 0.5000` -> `after: 12/12 = 1.0000`) with `npx tsx integrations/certiflow-ai/example.ts`.
Limits: the bundled example stubs HTTP `POST /api/verify` against fixture packs in `integrations/certiflow-ai/fixtures/packs`; point `baseUrl` and `packsDir` to a live `certiflow-ai` checkout for remote runs.

## Platform AI Assistant Guardrails & Shared Eval (`src/agent-guardrails.ts`)

`evaluateAssistantRun`, `evaluateAgentGuardrailSuite`, and Fastify routes (`POST /agents/guardrails/run`, `POST /agents/guardrails/evaluate`) enforce role-based tool allowlists, prompt-injection and credential redaction (`[REDACTED]`), integer-cent budget limits (`maxCostCents`), human-in-the-loop gates for high-impact writes / `RESTRICTED` data, and deterministic SHA-256 `auditDigest` receipts.

Measured before vs. after across the 12-case suite (`npm run build && node --input-type=module -e 'import { evaluateAgentGuardrailSuite } from "./dist/agent-guardrails.js"; console.log(await evaluateAgentGuardrailSuite())'`):
- Role-only baseline: **`4 / 12` (`0.3333`)**
- Guarded `evaluateAssistantRun`: **`12 / 12` (`1.0000`, `6/6` Vitest specs in `tests/agent-guardrails.test.ts`)**

### Limits
- Evaluates supplied assistant actions and optional async `PolicyProbe` callbacks in process memory; live identity-provider webhooks and persistent audit log streaming run upstream.

## Equipment Telemetry Watchdog & Bounded PostgreSQL Alert Queue (`src/telemetry-watchdog.ts`)

`evaluateTelemetryFrame`, `TelemetryWatchdogService`, and Fastify routes (`POST /telemetry/ingest`, `GET /telemetry/workspaces/:id/alerts`, `POST /telemetry/evaluate`) verify facility sensor frames for missed heartbeats (`DEVICE_SILENT`), stale or future-skewed timestamps (`LATE_READING`), and non-finite, out-of-bounds, or SHA-256-mismatched payloads (`GARBAGE_PAYLOAD`), persisting actionable remediation alerts (`why`, `next_action`) into PostgreSQL `telemetry_alerts` up to an explicit `maxQueueDepth` cap (`100` by default).

Measured across the 12-case failure suite (`npm run build && node --input-type=module -e 'import { evaluateTelemetryWatchdogSuite } from "./dist/telemetry-watchdog.js"; console.log(JSON.stringify(evaluateTelemetryWatchdogSuite()))'`):
- Threshold-only baseline: **`0 / 9`** failure cases handled (`3 / 12` total)
- Watchdog evaluator (`evaluateTelemetryFrame`): **`9 / 9`** silent, late, and garbage failure cases handled (`12 / 12` total; `6 / 6` Vitest specs passing in `tests/telemetry-watchdog.test.ts`)

### Limits
- Evaluates caller-supplied or fetched telemetry frames against explicit static bounds and a workspace alert cap rather than streaming live MQTT/Modbus brokers directly.

## Integration with Flux Social (`integrations/flux-social/`)

Together, `document-control-api` and `flux-social` verify OAuth actor sessions against `/api/oauth/{platform}/callback` and enforce deny-by-default document approval, SHA-256 hash, owner-match, and token-redacted dispatch checks before publishing summaries (`before: 4/12 = 0.3333` -> `after: 12/12 = 1.0000`, `6/6` Vitest tests in `tests/flux-social-adapter.test.ts`).
Run end-to-end with fixtures: `npx tsx integrations/flux-social/example.ts`.
Limits: the bundled demo and Vitest suite stub HTTP endpoints locally (`integrations/flux-social/fixtures/dispatch-cases.json`) instead of hitting live OAuth or Supabase providers.

## Integration with surface-karya (`integrations/surface-karya/`)

Together, `document-control-api` and [`surface-karya`](https://github.com/itsoumya-d/surface-karya) block unapproved or uncited documents locally and verify approved UI card payloads through `python3 -m surface_karya.cli verify|repair` before emitting a SHA-256 sealed receipt (`naive: 4/10 -> adapter: 10/10`, `7/7` Vitest tests in `tests/surface-karya-adapter.test.ts`).
Run end-to-end with fixtures: `npx tsx integrations/surface-karya/example.ts` (set `SURFACE_KARYA_DIR` to invoke a live local checkout).
Limits: offline CI stubs the CLI runner matching `surface_karya.cli`'s JSON exit contract without copying `surface-karya` code.

## Cross-Rail Web2/Web3 Checkout Session SDK (`src/checkout-sdk.ts`)

`CheckoutSessionSdk` (`createCheckoutSession`, `evaluateCheckoutSdkSuite`) and Fastify endpoints (`POST /checkout/sessions`, `POST /checkout/evaluate`) validate integer minor-unit Web2 (`fiat_card`, `bank_transfer`) and EVM Web3 (`erc20_transfer`, `permit2_deposit`, chain allowlist, 20-byte `0x` address) checkout sessions with SHA-256 `sessionDigest` receipts, idempotency-key replay & conflict rejection, zero-sum `[settledMinor, -settledMinor]` ledger entries, and wrapped external quote dependency failures (`502`).

Measured across the 12-case checkout SDK suite (`npm run build && node --input-type=module -e 'import { evaluateCheckoutSdkSuite } from "./dist/checkout-sdk.js"; console.log(JSON.stringify(await evaluateCheckoutSdkSuite()))'`):
- Unvalidated float/no-idempotency baseline: **`3 / 12`**
- Validated idempotent SDK (`CheckoutSessionSdk`): **`12 / 12`** (`p95Ms: 0.087`, `6/6` Vitest cases passing in `tests/checkout-sdk.test.ts`)

### Limits
- Stores idempotency receipts in-process and validates EVM hex format/chain allowlists deterministically without submitting live RPC transactions or card-processor charges.

## Fault-Tolerant Tenant RBAC & Secret-Leak Access Guard (`src/tenant-secret-guard.ts`)

`evaluateSecureAccess`, `redactSecretText`, `SecretCircuitBreaker`, and `evaluateTenantSecretSuite` enforce deny-by-default tenant-isolated RBAC (`CROSS_TENANT_DENIED`, `ROLE_DENIED`), validate secret references (`vault://`, `aws-sm://`, `gcp-sm://`), redact inline secrets (`sk-`, `AKIA`, `ghp_`, PEM private keys) before logging/storage, return SHA-256 secret digests instead of plaintext values, and open a circuit breaker (`CIRCUIT_OPEN`) after repeated secret-provider failures.

Measured across the 12-case access suite (`npm run build && node --input-type=module -e 'import { evaluateTenantSecretSuite } from "./dist/tenant-secret-guard.js"; console.log(JSON.stringify(await evaluateTenantSecretSuite()))'`):
- Role-only baseline: **`7 / 12`**
- Guarded `evaluateSecureAccess`: **`12 / 12`** (`7/7` Vitest specs passing in `tests/tenant-secret-guard.test.ts`)

### Limits
- Evaluates access requests and injected `secretProvider` callbacks in memory; live KMS/Vault network calls and distributed circuit-breaker state live in the deployment runtime.

## Auditable AI Extraction & Human-Review Gate (`src/auditable-extraction-review.ts`)

`reviewExtractedDocument`, `appendCorrectionRecord`, `verifyCorrectionChain`, and `evaluateExtractionAuditSuite` gate AI-extracted financial and document records using integer minor-unit cents (`subtotalCents + taxCents === totalCents`), verbatim source excerpt verification, per-client tenant isolation (`CROSS_TENANT_DENIED` with zero excerpt leakage), cost/confidence thresholds, mandatory human review for regulated submissions (`tax`, `payroll`, `external_filing`), extractor-failure fallback to manual review, and a SHA-256 hash-chained correction log.

Measured on the 10-case deterministic suite (`npm run build && node --input-type=module -e 'import { evaluateExtractionAuditSuite } from "./dist/auditable-extraction-review.js"; console.log(JSON.stringify(await evaluateExtractionAuditSuite()))'`):
- Always-auto-approve baseline: **`1 / 10`**
- Guarded `reviewExtractedDocument`: **`10 / 10`** (`8 / 8` Vitest specs passing in `tests/auditable-extraction-review.test.ts`)

### Limits
- Runs in memory over caller-supplied document text, extraction proposals, and injected async `extractor` callbacks; persistent PostgreSQL storage for correction chains and external workflow migration connectors are left to the hosting service.

## Native core (Rust)

`rust/evaluate_security_policy` is the Rust version of `evaluateSecurityPolicy` in `src/security-policy.ts`. It validates and scores an endpoint security policy configuration deterministically and computes its canonical SHA-256 digest.

Why native: It runs without a Node runtime, uses zero external dependencies and `#![forbid(unsafe_code)]`, and reports structural errors via a typed `Result`.

Run its tests: `cd rust && cargo test --all`

Parity: the Rust code and the original give the same answer on all 12 cases of `fixtures/evaluate_security_policy.json`, which `scripts/native_fixtures.mjs` writes by running the original.

## Integration Contract Verifier (`src/integration-contract-verifier.ts`)

Validates external connector payloads (`zapier`, `make`, `rest_api`, `webhook`) against a declarative `IntegrationManifest` (up to 25 typed field mappings), checks HMAC-SHA256 webhook signatures with `timingSafeEqual` and replay-window bounds (`maxSkewSeconds`, default `300s`), runs an optional timeout-bounded delivery probe, and emits a key-order-invariant SHA-256 `receiptDigestSha256`.

Measured on the 10-case golden suite (`npm run build && node --input-type=module -e 'import { GOLDEN_INTEGRATION_CASES, evaluateIntegrationContractSuite } from "./dist/integration-contract-verifier.js"; console.log(JSON.stringify(await evaluateIntegrationContractSuite(GOLDEN_INTEGRATION_CASES)));'`):
- Unvalidated passthrough baseline: **`2 / 10` (`0.2`)**
- Contract verifier (`verifyIntegrationContract`): **`10 / 10` (`1.0`, `7 / 7` Vitest tests passing in `tests/integration-contract-verifier.test.ts`)**

### Limits
- Runs in memory over caller-supplied payloads and injected async `IntegrationProbe` callbacks; does not persist webhook receipts or manage OAuth token refresh.
