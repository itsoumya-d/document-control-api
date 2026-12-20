import Fastify, { FastifyInstance } from "fastify";
import { z } from "zod";
import { Database } from "./db.js";
import { DocumentService, NotFoundError, ValidationError } from "./service.js";
import { ContentService } from "./content.js";
import { DiligenceService } from "./diligence.js";
import { studioPage } from "./studio.js";
import { classifyDocumentContent, calculateRetentionSchedule, evaluateBatchCompliance } from "./compliance.js";
import { auditResponseAction, evaluateSecurityPolicy } from "./security-policy.js";
import { CheckoutRailError, CheckoutSessionSdk, evaluateCheckoutSdkSuite, type CheckoutSessionInput } from "./checkout-sdk.js";
import { WorkflowConnectorEngine, evaluateWorkflowRollout } from "./workflow-connector.js";
import { evaluatePromptRetrieval, hybridRetrieve } from "./retrieval-eval.js";
import { ProviderAdapterError, evaluateProviderRagSuite, runProviderRagQuery, type AiProvider } from "./ai-provider-rag.js";
import { buildMultimodalDatasetManifest, DatasetIngestError, evaluateDatasetIngestSuite, type DatasetIngestRequest } from "./dataset-ingest.js";
import { verifyDocument, runVerifyRepairLoop, type DocumentControlOutput } from "./verify-repair.js";
import {
  LoopConfigError,
  LoopValidationError,
  evaluateIncidentLoopSuite,
  evaluateLoopSuiteFromFile,
  runIncidentLoop,
  type IncidentEvent,
  type LoopEvalCase,
  type LoopPolicyConfig,
} from "./incident-loop.js";
import {
  GOLDEN_ONCALL_EVAL_CASES,
  OncallTraceError,
  evaluateOncallTriageSuite,
  triageIncidentWithConnectors,
  type IncidentTraceInput,
} from "./oncall-triage.js";
import {
  PolicyProbeError,
  evaluateAgentGuardrailSuite,
  evaluateAssistantRun,
  type AssistantRunInput,
} from "./agent-guardrails.js";
import {
  TelemetrySourceError,
  TelemetryWatchdogService,
  evaluateTelemetryWatchdogSuite,
  type TelemetryFrameInput,
} from "./telemetry-watchdog.js";

const workspaceSchema = z.object({ code: z.string().min(1), name: z.string().min(1), client: z.string().min(1), retention_years: z.number().int().positive().default(7) });
const documentSchema = z.object({ workspace_id: z.number().int().positive(), document_number: z.string().min(1), title: z.string().min(1), filename: z.string().min(1), content: z.string().min(1), actor: z.string().min(1) });
const actorSchema = z.object({ actor: z.string().min(1) });
const checkinSchema = z.object({ actor: z.string().min(1), filename: z.string().min(1), content: z.string().min(1) });
const componentSchema = z.object({ code: z.string().min(1), title: z.string().min(1), content: z.string().min(1), actor: z.string().min(1) });
const versionSchema = z.object({ content: z.string().min(1), actor: z.string().min(1) });
const approveComponentSchema = z.object({ actor: z.string().min(1) });
const dependencySchema = z.object({ depends_on_id: z.number().int().positive(), actor: z.string().min(1) });
const referenceSchema = z.object({ component_id: z.number().int().positive(), component_version: z.number().int().positive(), actor: z.string().min(1) });
const diligenceProjectSchema = z.object({ workspace_id: z.number().int().positive(), name: z.string().min(1), actor: z.string().min(1) });
const ingestSchema = z.object({ name: z.string().min(1), kind: z.string().min(1), page_count: z.number().int().positive(), content_text: z.string().min(1), actor: z.string().min(1) });
const claimSchema = z.object({ clause_type: z.string().min(1), term: z.string().min(1), confidence: z.number().min(0).max(1), model: z.string().min(1), actor: z.string().min(1) });
const citationSchema = z.object({ document_id: z.number().int().positive(), page: z.number().int().positive(), quote: z.string().min(1), char_start: z.number().int().min(0), char_end: z.number().int().min(0) });
const reviewSchema = z.object({ reviewer: z.string().min(1), decision: z.string().min(1), correction: z.string().optional() });
const evaluateSchema = z.object({ gold: z.array(z.object({ clause_type: z.string(), term: z.string() })), predicted: z.array(z.object({ clause_type: z.string(), term: z.string() })) });
const complianceClassifySchema = z.object({ title: z.string().min(1), content: z.string().min(1), created_date: z.string().optional(), event_date: z.string().optional() });
const complianceBatchSchema = z.object({ records: z.array(z.object({ id: z.union([z.string(), z.number()]), title: z.string().min(1), content: z.string().min(1), created_date: z.string().optional(), event_date: z.string().optional() })).min(1) });

export function buildApp(db: Database, apiKey: string): FastifyInstance {
  const app = Fastify({ logger: false });
  const service = new DocumentService(db);
  const content = new ContentService(db);
  const diligence = new DiligenceService(db);
  const workflowEngine = new WorkflowConnectorEngine();
  const telemetryWatchdog = new TelemetryWatchdogService(db);
  const checkoutSdk = new CheckoutSessionSdk();

  app.addHook("preHandler", async (request, reply) => {
    if (request.url === "/health" || request.url === "/studio") return;
    if (request.headers["x-api-key"] !== apiKey) reply.code(401).send({ error: "missing or invalid API key" });
  });

  const handle = (error: unknown) => {
    if (error instanceof NotFoundError) return { status: 404, body: { error: error.message } };
    if (error instanceof ProviderAdapterError || error instanceof DatasetIngestError || error instanceof TelemetrySourceError || error instanceof CheckoutRailError) return { status: 502, body: { error: error.message } };
    if (error instanceof ValidationError || error instanceof LoopValidationError || error instanceof LoopConfigError) {
      return { status: 422, body: { error: error.message } };
    }
    if (error instanceof z.ZodError) return { status: 422, body: { error: error.issues } };
    return { status: 500, body: { error: "internal error" } };
  };

  app.get("/health", async () => ({ status: "ok" }));

  app.get("/studio", async (_request, reply) => reply.type("text/html").send(studioPage()));

  app.post("/workspaces", async (request, reply) => {
    try { const body = workspaceSchema.parse(request.body); return reply.code(201).send(await service.createWorkspace(body.code, body.name, body.client, body.retention_years)); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/documents", async (request, reply) => {
    try { const body = documentSchema.parse(request.body); return reply.code(201).send(await service.createDocument(body.workspace_id, body.document_number, body.title, body.filename, body.content, body.actor)); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/documents/:id/checkout", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); const body = actorSchema.parse(request.body); return await service.checkout(id, body.actor); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/documents/:id/checkin", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); const body = checkinSchema.parse(request.body); return await service.checkin(id, body.actor, body.filename, body.content); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/documents/:id/archive", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); const body = actorSchema.parse(request.body); return await service.archive(id, body.actor); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.get("/workspaces/:id/search", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); const q = z.object({ q: z.string().min(1) }).parse(request.query); return { results: await service.search(id, q.q) }; }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.get("/documents/:id/versions", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); return { versions: await service.versions(id) }; }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.get("/documents/:id/activities", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); return { activities: await service.activities(id) }; }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/workspaces/:id/components", async (request, reply) => {
    try {
      const workspaceId = z.coerce.number().int().positive().parse((request.params as { id: string }).id);
      const body = componentSchema.parse(request.body);
      return reply.code(201).send(await content.createComponent(workspaceId, body.code, body.title, body.content, body.actor));
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.get("/workspaces/:id/components", async (request, reply) => {
    try {
      const workspaceId = z.coerce.number().int().positive().parse((request.params as { id: string }).id);
      return { components: await content.listComponents(workspaceId) };
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/components/:id/versions", async (request, reply) => {
    try {
      const componentId = z.coerce.number().int().positive().parse((request.params as { id: string }).id);
      const body = versionSchema.parse(request.body);
      return reply.code(201).send(await content.addVersion(componentId, body.content, body.actor));
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/components/:id/versions/:version/approve", async (request, reply) => {
    try {
      const componentId = z.coerce.number().int().positive().parse((request.params as { id: string }).id);
      const version = z.coerce.number().int().positive().parse((request.params as { version: string }).version);
      const body = approveComponentSchema.parse(request.body);
      return await content.approveVersion(componentId, version, body.actor);
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/components/:id/deprecate", async (request, reply) => {
    try {
      const componentId = z.coerce.number().int().positive().parse((request.params as { id: string }).id);
      const body = approveComponentSchema.parse(request.body);
      return await content.deprecateComponent(componentId, body.actor);
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/components/:id/dependencies", async (request, reply) => {
    try {
      const componentId = z.coerce.number().int().positive().parse((request.params as { id: string }).id);
      const body = dependencySchema.parse(request.body);
      return await content.addDependency(componentId, body.depends_on_id, body.actor);
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/documents/:id/components", async (request, reply) => {
    try {
      const documentId = z.coerce.number().int().positive().parse((request.params as { id: string }).id);
      const body = referenceSchema.parse(request.body);
      return await content.referenceComponent(documentId, body.component_id, body.component_version, body.actor);
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/documents/:id/approve", async (request, reply) => {
    try {
      const documentId = z.coerce.number().int().positive().parse((request.params as { id: string }).id);
      const body = approveComponentSchema.parse(request.body);
      return await content.approveDocument(documentId, body.actor);
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.get("/documents/:id/approval", async (request, reply) => {
    try {
      const documentId = z.coerce.number().int().positive().parse((request.params as { id: string }).id);
      return await content.documentApproval(documentId);
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.get("/components/:id/impact", async (request, reply) => {
    try {
      const componentId = z.coerce.number().int().positive().parse((request.params as { id: string }).id);
      return await content.impact(componentId);
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.get("/workspaces/:id/reuse", async (request, reply) => {
    try {
      const workspaceId = z.coerce.number().int().positive().parse((request.params as { id: string }).id);
      return await content.reuse(workspaceId);
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/diligence/projects", async (request, reply) => {
    try { const body = diligenceProjectSchema.parse(request.body); return reply.code(201).send(await diligence.createProject(body.workspace_id, body.name, body.actor)); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/diligence/projects/:id/documents", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); const body = ingestSchema.parse(request.body); return reply.code(201).send(await diligence.ingestDocument(id, body.name, body.kind, body.page_count, body.content_text, body.actor)); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/diligence/projects/:id/claims", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); const body = claimSchema.parse(request.body); return reply.code(201).send(await diligence.createClaim(id, body.clause_type, body.term, body.confidence, body.model, body.actor)); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/diligence/claims/:id/citations", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); const body = citationSchema.parse(request.body); return reply.code(201).send(await diligence.addCitation(id, body.document_id, body.page, body.quote, body.char_start, body.char_end)); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/diligence/claims/:id/mark-not-found", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); const body = z.object({ actor: z.string().min(1) }).parse(request.body); return await diligence.markNotFound(id, body.actor); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/diligence/claims/:id/review", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); const body = reviewSchema.parse(request.body); return await diligence.review(id, body.reviewer, body.decision, body.correction); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.get("/diligence/projects/:id/queue", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); return await diligence.expertQueue(id); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.get("/diligence/projects/:id/summary", async (request, reply) => {
    try { const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id); return await diligence.summary(id); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/diligence/evaluate", async (request, reply) => {
    try { const body = evaluateSchema.parse(request.body); return diligence.evaluate(body.gold, body.predicted); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/compliance/classify", async (request, reply) => {
    try {
      const body = complianceClassifySchema.parse(request.body);
      const classification = classifyDocumentContent(body.title, body.content);
      const schedule = calculateRetentionSchedule(classification, body.created_date, body.event_date);
      return reply.code(200).send(schedule);
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/compliance/evaluate-batch", async (request, reply) => {
    try {
      const body = complianceBatchSchema.parse(request.body);
      const summary = evaluateBatchCompliance(body.records.map(r => ({
        id: r.id,
        title: r.title,
        content: r.content,
        createdDate: r.created_date,
        eventDate: r.event_date,
      })));
      return reply.code(200).send(summary);
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/security/policies/evaluate", async (request, reply) => {
    try {
      const body = z.object({
        policyId: z.string(),
        enforcementMode: z.enum(["ENFORCE", "AUDIT_ONLY"]),
        maxIsolationMinutes: z.number(),
        retentionDays: z.number(),
        rules: z.array(z.object({
          ruleId: z.string(),
          enabled: z.boolean(),
          target: z.string(),
          action: z.enum(["BLOCK", "ALERT"]),
          exceptionReason: z.string().optional(),
        })),
      }).parse(request.body);
      return reply.code(200).send(evaluateSecurityPolicy(body));
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/security/response-actions/audit", async (request, reply) => {
    try {
      const body = z.object({
        actionType: z.enum(["ISOLATE_HOST", "TERMINATE_PROCESS", "QUARANTINE_FILE", "COLLECT_FORENSICS"]),
        hostId: z.string(),
        actor: z.string(),
        justification: z.string(),
        evidenceSha256: z.string().optional(),
        forensicsQuery: z.string().optional(),
      }).parse(request.body);
      return reply.code(200).send(await auditResponseAction(body));
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/integrations/workflows/run", async (request, reply) => {
    try {
      const body = z.object({
        workspaceId: z.string(),
        workflowId: z.string(),
        idempotencyKey: z.string(),
        actor: z.string(),
        steps: z.array(z.object({
          stepId: z.string(),
          connector: z.enum(["DOCUMENT_SYNC", "CRM_UPSERT", "TICKET_DISPATCH", "WEBHOOK_NOTIFY"]),
          dependsOn: z.array(z.string()).optional(),
          timeoutMs: z.number(),
          required: z.boolean(),
          payload: z.record(z.unknown()),
        })),
      }).parse(request.body);
      return reply.code(200).send(await workflowEngine.execute(body));
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/integrations/workflows/evaluate", async (request, reply) => {
    try {
      const body = z.object({
        cases: z.array(z.object({
          caseId: z.string(),
          validSchema: z.boolean(),
          expectedStatus: z.enum(["COMPLETED", "FAILED"]),
          actualStatus: z.enum(["COMPLETED", "FAILED"]),
          duplicateDispatches: z.number().int().min(0),
          uncontainedFailures: z.number().int().min(0),
        })),
      }).parse(request.body);
      return reply.code(200).send(evaluateWorkflowRollout(body.cases));
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/documents/verify", async (request, reply) => {
    try {
      const body = z.object({ record: z.record(z.unknown()) }).parse(request.body);
      return reply.code(200).send(verifyDocument(body.record as DocumentControlOutput));
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/documents/repair-loop", async (request, reply) => {
    try {
      const body = z.object({ record: z.record(z.unknown()), maxRounds: z.number().int().min(1).max(3).optional() }).parse(request.body);
      return reply.code(200).send(runVerifyRepairLoop(body.record as DocumentControlOutput, { maxRounds: body.maxRounds }));
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/retrieval/search", async (request, reply) => {
    try {
      const body = z.object({
        documents: z.array(z.object({ docId: z.string(), title: z.string(), text: z.string() })),
        query: z.string(),
        topK: z.number().int().min(1).max(50).optional(),
        lexicalWeight: z.number().min(0).optional(),
        semanticWeight: z.number().min(0).optional(),
      }).parse(request.body);
      return reply.code(200).send({ hits: hybridRetrieve(body.documents, body.query, body) });
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/retrieval/evaluate", async (request, reply) => {
    try {
      const body = z.object({
        promptVersion: z.string(),
        documents: z.array(z.object({ docId: z.string(), title: z.string(), text: z.string() })),
        cases: z.array(z.object({ caseId: z.string(), query: z.string(), expectedDocIds: z.array(z.string()) })),
        topK: z.number().int().min(1).max(50).optional(),
        minRecall: z.number().min(0).max(1).optional(),
      }).parse(request.body);
      return reply.code(200).send(await evaluatePromptRetrieval(body));
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/loops/run", async (request, reply) => {
    try {
      const body = z.object({ event: z.record(z.unknown()), policy: z.record(z.unknown()) }).parse(request.body);
      return reply.code(200).send(runIncidentLoop(body.event as unknown as IncidentEvent, body.policy as unknown as LoopPolicyConfig));
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/loops/evaluate", async (request, reply) => {
    try {
      const body = z.object({ cases: z.array(z.record(z.unknown())).optional(), filePath: z.string().optional() }).parse(request.body ?? {});
      const report = body.cases
        ? evaluateIncidentLoopSuite(body.cases as unknown as LoopEvalCase[])
        : evaluateLoopSuiteFromFile(body.filePath ?? "data/loop_eval_cases.json");
      return reply.code(200).send(report);
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/oncall/triage", async (request, reply) => {
    try {
      const body = z.record(z.unknown()).parse(request.body ?? {});
      const out = await triageIncidentWithConnectors(body as unknown as IncidentTraceInput);
      return reply.code(200).send(out);
    } catch (error) {
      if (error instanceof OncallTraceError) return reply.code(502).send({ error: error.message });
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/oncall/evaluate", async (_request, reply) => {
    try {
      return reply.code(200).send(await evaluateOncallTriageSuite(GOLDEN_ONCALL_EVAL_CASES));
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/ai/rag/query", async (request, reply) => {
    try {
      const body = z.object({
        provider: z.enum(["openai", "vertex-ai", "azure-ai", "langchain"]),
        query: z.string(),
        documents: z.array(z.object({ docId: z.string(), title: z.string(), text: z.string() })),
        topK: z.number().int().min(1).max(50).optional(),
        maxCostUsd: z.number().positive().optional(),
      }).parse(request.body);
      return reply.code(200).send(await runProviderRagQuery({ ...body, provider: body.provider as AiProvider }));
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/ai/rag/evaluate", async (request, reply) => {
    try {
      const body = z.object({
        documents: z.array(z.object({ docId: z.string(), title: z.string(), text: z.string() })),
        cases: z.array(z.object({ caseId: z.string(), query: z.string(), expectedDocIds: z.array(z.string()) })).optional(),
        topK: z.number().int().min(1).max(50).optional(),
      }).parse(request.body);
      return reply.code(200).send(await evaluateProviderRagSuite(body.documents, body.cases, body.topK ?? 2));
    } catch (error) {
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/datasets/ingest", async (request, reply) => {
    try { return reply.code(200).send(await buildMultimodalDatasetManifest(request.body as DatasetIngestRequest)); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/datasets/evaluate", async (_request, reply) => {
    try { return reply.code(200).send(await evaluateDatasetIngestSuite()); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/agents/guardrails/run", async (request, reply) => {
    try {
      const body = z.record(z.unknown()).parse(request.body ?? {});
      return reply.code(200).send(await evaluateAssistantRun(body as unknown as AssistantRunInput));
    } catch (error) {
      if (error instanceof PolicyProbeError) return reply.code(502).send({ error: error.message });
      const r = handle(error);
      return reply.code(r.status).send(r.body);
    }
  });

  app.post("/agents/guardrails/evaluate", async (_request, reply) => {
    try { return reply.code(200).send(await evaluateAgentGuardrailSuite()); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/telemetry/ingest", async (request, reply) => {
    try {
      const body = z.object({ workspace_id: z.number().int().positive(), frame: z.record(z.unknown()) }).parse(request.body ?? {});
      return reply.code(201).send(await telemetryWatchdog.ingestAndPersist(body.workspace_id, body.frame as unknown as TelemetryFrameInput));
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.get("/telemetry/workspaces/:id/alerts", async (request, reply) => {
    try {
      const id = z.coerce.number().int().positive().parse((request.params as { id: string }).id);
      return reply.code(200).send({ alerts: await telemetryWatchdog.listAlerts(id) });
    } catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/telemetry/evaluate", async (_request, reply) => {
    try { return reply.code(200).send(evaluateTelemetryWatchdogSuite()); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/checkout/sessions", async (request, reply) => {
    try { return reply.code(201).send(await checkoutSdk.createSession(request.body as CheckoutSessionInput)); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  app.post("/checkout/evaluate", async (_request, reply) => {
    try { return reply.code(200).send(await evaluateCheckoutSdkSuite()); }
    catch (error) { const r = handle(error); return reply.code(r.status).send(r.body); }
  });

  return app;
}
