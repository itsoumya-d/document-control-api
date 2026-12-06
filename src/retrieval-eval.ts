import { createHash } from "node:crypto";
import { ValidationError } from "./service.js";

export interface RetrievalDocument {
  docId: string;
  title: string;
  text: string;
}

export interface RetrievalOptions {
  topK?: number;
  lexicalWeight?: number;
  semanticWeight?: number;
}

export interface RetrievalHit {
  docId: string;
  title: string;
  hybridScore: number;
  lexicalScore: number;
  semanticScore: number;
  matchedTerms: string[];
}

export interface RetrievalEvalCase {
  caseId: string;
  query: string;
  expectedDocIds: string[];
}

export type CustomRetriever = (
  documents: RetrievalDocument[],
  query: string,
  options: RetrievalOptions
) => Promise<RetrievalHit[]> | RetrievalHit[];

export interface PromptEvalInput {
  promptVersion: string;
  documents: RetrievalDocument[];
  cases: RetrievalEvalCase[];
  topK?: number;
  minRecall?: number;
  retriever?: CustomRetriever;
}

export interface RetrievalEvalReport {
  promptVersion: string;
  topK: number;
  totalCases: number;
  passedCases: number;
  recallAtK: number;
  mrr: number;
  baselinePassedCases: number;
  baselineRecallAtK: number;
  baselineMrr: number;
  digestSha256: string;
}

const CONCEPT_GROUPS: Record<string, string[]> = {
  termination: ["terminate", "termination", "exit", "cancel", "ending", "end", "early", "convenience", "fault", "cause", "notice", "wind"],
  privacy: ["privacy", "gdpr", "personal", "pii", "breach", "notification", "regulator", "72h", "supervisory", "ico", "incident"],
  security: ["encrypt", "encryption", "cipher", "aes", "tls", "cryptographic", "secret", "kms", "key", "protect"],
  sla: ["uptime", "availability", "outage", "downtime", "latency", "sla", "credit", "reliability", "incident", "recovery"],
  retention: ["retention", "retain", "archive", "purge", "delete", "disposal", "years", "hmrc", "statutory", "records"],
  liability: ["liability", "indemnity", "indemnify", "cap", "damages", "consequential", "loss", "claim", "ceiling"],
  billing: ["invoice", "invoicing", "payment", "pay", "fee", "fees", "billing", "net30", "overdue", "subscription", "charge"],
  ip: ["intellectual", "copyright", "ownership", "owns", "invention", "work", "license", "licensing", "patent", "source"],
  coc: ["merger", "acquisition", "acquired", "control", "ownership", "transfer", "assign", "assignment", "buyout"],
  audit: ["audit", "auditing", "inspect", "inspection", "soc2", "iso", "evidence", "logs", "trail", "compliance"],
};

const SYNONYM_TO_CONCEPT = new Map<string, string>();
for (const [concept, words] of Object.entries(CONCEPT_GROUPS)) {
  for (const w of words) SYNONYM_TO_CONCEPT.set(w, concept);
}

function tokenize(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((t) => t.length >= 2);
}

function conceptMap(tokens: string[]): Map<string, number> {
  const vec = new Map<string, number>();
  for (const tok of tokens) {
    const concept = SYNONYM_TO_CONCEPT.get(tok);
    if (concept) vec.set(`c:${concept}`, (vec.get(`c:${concept}`) ?? 0) + 1.5);
    for (let i = 0; i <= tok.length - 3; i++) {
      const tri = `g:${tok.slice(i, i + 3)}`;
      vec.set(tri, (vec.get(tri) ?? 0) + 0.35);
    }
  }
  return vec;
}

function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0, na = 0, nb = 0;
  for (const v of a.values()) na += v * v;
  for (const v of b.values()) nb += v * v;
  if (na === 0 || nb === 0) return 0;
  for (const [k, v] of a.entries()) {
    const bv = b.get(k);
    if (bv) dot += v * bv;
  }
  return Math.min(1, dot / (Math.sqrt(na) * Math.sqrt(nb)));
}

function validateDocs(documents: RetrievalDocument[]): void {
  if (!Array.isArray(documents) || documents.length === 0) throw new ValidationError("documents must be a non-empty array");
  const seen = new Set<string>();
  for (const d of documents) {
    if (!d || typeof d.docId !== "string" || !d.docId.trim()) throw new ValidationError("each document requires non-empty docId");
    if (seen.has(d.docId)) throw new ValidationError(`duplicate docId: ${d.docId}`);
    seen.add(d.docId);
    if (typeof d.title !== "string" || typeof d.text !== "string" || (!d.title.trim() && !d.text.trim())) {
      throw new ValidationError(`document ${d.docId} requires title or text`);
    }
  }
}

/** Rank documents deterministically using blended lexical overlap and semantic concept+trigram similarity. */
export function hybridRetrieve(documents: RetrievalDocument[], query: string, options: RetrievalOptions = {}): RetrievalHit[] {
  validateDocs(documents);
  if (typeof query !== "string" || !query.trim()) throw new ValidationError("query must be a non-empty string");
  const topK = options.topK ?? 5;
  if (!Number.isInteger(topK) || topK < 1 || topK > 50) throw new ValidationError("topK must be an integer between 1 and 50");
  const lw = options.lexicalWeight ?? 0.35;
  const sw = options.semanticWeight ?? 0.65;
  if (!Number.isFinite(lw) || !Number.isFinite(sw) || lw < 0 || sw < 0 || lw + sw <= 0) {
    throw new ValidationError("weights must be finite non-negative numbers with a positive sum");
  }
  const qTokens = tokenize(query);
  const qSet = new Set(qTokens);
  const qVec = conceptMap(qTokens);

  return documents
    .map((doc) => {
      const dTokens = tokenize(`${doc.title} ${doc.text}`);
      const dSet = new Set(dTokens);
      const matched = [...qSet].filter((t) => dSet.has(t));
      const lexicalScore = Number((qSet.size === 0 ? 0 : matched.length / qSet.size).toFixed(4));
      const semanticScore = Number(cosine(qVec, conceptMap(dTokens)).toFixed(4));
      const hybridScore = Number(Math.min(1, (lw * lexicalScore + sw * semanticScore) / (lw + sw)).toFixed(4));
      return { docId: doc.docId, title: doc.title, hybridScore, lexicalScore, semanticScore, matchedTerms: matched };
    })
    .sort((a, b) => b.hybridScore - a.hybridScore || a.docId.localeCompare(b.docId))
    .slice(0, topK);
}

function scoreCases(rankedPerCase: RetrievalHit[][], cases: RetrievalEvalCase[]): { passed: number; recall: number; mrr: number } {
  let passed = 0, rrSum = 0;
  for (let i = 0; i < cases.length; i++) {
    const expected = new Set(cases[i].expectedDocIds);
    const hits = rankedPerCase[i];
    if (hits.some((h) => expected.has(h.docId))) passed += 1;
    const rankIdx = hits.findIndex((h) => expected.has(h.docId));
    if (rankIdx >= 0) rrSum += 1 / (rankIdx + 1);
  }
  return {
    passed,
    recall: Number((passed / cases.length).toFixed(4)),
    mrr: Number((rrSum / cases.length).toFixed(4)),
  };
}

/** Evaluate retrieval quality for a prompt iteration against the keyword-only baseline. */
export async function evaluatePromptRetrieval(input: PromptEvalInput): Promise<RetrievalEvalReport> {
  if (typeof input.promptVersion !== "string" || !input.promptVersion.trim()) {
    throw new ValidationError("promptVersion must be non-empty");
  }
  validateDocs(input.documents);
  if (!Array.isArray(input.cases) || input.cases.length === 0) throw new ValidationError("cases must be a non-empty array");
  const topK = input.topK ?? 3;
  if (!Number.isInteger(topK) || topK < 1 || topK > 50) throw new ValidationError("topK must be an integer between 1 and 50");
  const minRecall = input.minRecall ?? 0;
  if (!Number.isFinite(minRecall) || minRecall < 0 || minRecall > 1) throw new ValidationError("minRecall must be between 0 and 1");

  const evalHits: RetrievalHit[][] = [];
  const baseHits: RetrievalHit[][] = [];
  for (const c of input.cases) {
    if (!c || typeof c.caseId !== "string" || !c.caseId.trim() || typeof c.query !== "string" || !c.query.trim()) {
      throw new ValidationError("each eval case requires non-empty caseId and query");
    }
    if (!Array.isArray(c.expectedDocIds) || c.expectedDocIds.length === 0) {
      throw new ValidationError(`eval case ${c.caseId} requires non-empty expectedDocIds`);
    }
    try {
      const h = input.retriever
        ? await input.retriever(input.documents, c.query, { topK })
        : hybridRetrieve(input.documents, c.query, { topK });
      evalHits.push(h);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ValidationError(`retriever failed on ${c.caseId}: ${msg}`);
    }
    baseHits.push(hybridRetrieve(input.documents, c.query, { topK, lexicalWeight: 1, semanticWeight: 0 }));
  }

  const cur = scoreCases(evalHits, input.cases);
  const base = scoreCases(baseHits, input.cases);
  if (cur.recall < minRecall) {
    throw new ValidationError(`recall@${topK} ${cur.recall} is below required minRecall ${minRecall}`);
  }
  const digestSha256 = createHash("sha256")
    .update(JSON.stringify({ p: input.promptVersion.trim(), topK, recall: cur.recall, mrr: cur.mrr, total: input.cases.length }))
    .digest("hex");

  return {
    promptVersion: input.promptVersion.trim(),
    topK,
    totalCases: input.cases.length,
    passedCases: cur.passed,
    recallAtK: cur.recall,
    mrr: cur.mrr,
    baselinePassedCases: base.passed,
    baselineRecallAtK: base.recall,
    baselineMrr: base.mrr,
    digestSha256,
  };
}

export const GOLDEN_RETRIEVAL_CORPUS: RetrievalDocument[] = [
  { docId: "doc-termination", title: "Clause 4: Cancellation & Exit", text: "Either party may terminate without cause on thirty days notice." },
  { docId: "doc-privacy", title: "Schedule B: Incident Response", text: "Report personal data breach events to the supervisory authority within 72h." },
  { docId: "doc-security", title: "Cryptographic Controls", text: "Protect customer secrets with AES-256 cipher storage and TLS 1.3 transport." },
  { docId: "doc-sla", title: "Service Reliability Targets", text: "Guaranteed 99.95% availability with monthly downtime credit tiers." },
  { docId: "doc-retention", title: "Statutory Archive Rules", text: "Maintain tax ledger records for six years before scheduled purge." },
  { docId: "doc-liability", title: "Section 9: Risk Cap", text: "Aggregate damages capped at annual contract value excluding willful indemnity." },
  { docId: "doc-billing", title: "Commercial Terms", text: "Recurring platform fees settle net30 upon electronic invoice delivery." },
  { docId: "doc-ip", title: "Work Product Assignment", text: "Custom source artifacts created under SOW vest exclusively with client upon license grant." },
  { docId: "doc-coc", title: "Corporate Restructuring", text: "Assignment requires consent upon merger, buyout, or ownership transfer." },
  { docId: "doc-audit", title: "SOC2 Verification Rights", text: "Customer may inspect annual compliance logs and security trail reports." },
];

export const GOLDEN_RETRIEVAL_EVAL_CASES: RetrievalEvalCase[] = [
  { caseId: "c1", query: "ending the contract early without fault", expectedDocIds: ["doc-termination"] },
  { caseId: "c2", query: "notifying GDPR regulator about leaked PII", expectedDocIds: ["doc-privacy"] },
  { caseId: "c3", query: "how stored keys use encryption at rest", expectedDocIds: ["doc-security"] },
  { caseId: "c4", query: "compensation when system experiences an outage", expectedDocIds: ["doc-sla"] },
  { caseId: "c5", query: "how long HMRC financial files stay retained", expectedDocIds: ["doc-retention"] },
  { caseId: "c6", query: "maximum financial ceiling on legal claim", expectedDocIds: ["doc-liability"] },
  { caseId: "c7", query: "overdue billing payment timeline", expectedDocIds: ["doc-billing"] },
  { caseId: "c8", query: "who owns software patent rights", expectedDocIds: ["doc-ip"] },
  { caseId: "c9", query: "vendor undergoes acquisition change of control", expectedDocIds: ["doc-coc"] },
  { caseId: "c10", query: "reviewing annual ISO operational evidence", expectedDocIds: ["doc-audit"] },
];
