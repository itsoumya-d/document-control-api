import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { evaluateLoopSuiteFromFile } from "./incident-loop.js";
import { GOLDEN_RETRIEVAL_CORPUS, GOLDEN_RETRIEVAL_EVAL_CASES, evaluatePromptRetrieval } from "./retrieval-eval.js";
import { runVerifyRepairLoop, type DocumentControlOutput } from "./verify-repair.js";
import { GOLDEN_WORKFLOW_EVAL_CASES, evaluateWorkflowRollout } from "./workflow-connector.js";

export interface SkillCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  approvalRequired: boolean;
}

const DEFAULT_FIXTURE: DocumentControlOutput = {
  document_number: " doc 042 ",
  title: "NDA",
  status: " Draft ",
  current_version: 0,
  retention_until: "2033/12/31",
  content: "nda body",
};

function parseFlags(args: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = args[i + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

function loadDocumentPayload(flags: Record<string, string | boolean>): DocumentControlOutput {
  if (flags.fixture) return { ...DEFAULT_FIXTURE };
  const inputPath = typeof flags.input === "string" ? flags.input.trim() : "";
  if (!inputPath) throw new Error("Either --fixture or --input <path> is required");
  if (!existsSync(inputPath)) throw new Error(`Input file not found: ${inputPath}`);
  const parsed = JSON.parse(readFileSync(inputPath, "utf8")) as DocumentControlOutput;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Input JSON must be an object");
  }
  return parsed;
}

/** Execute one documented operator skill command cleanly with approval gating on writes. */
export async function runSkillCommand(argv: string[]): Promise<SkillCommandResult> {
  const [cmd, ...rest] = argv.map((s) => s.trim()).filter(Boolean);
  if (!cmd) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "Usage: skill-cli <eval-retrieval|verify-dry-run|repair-write|eval-loop|eval-workflows> [flags]",
      approvalRequired: false,
    };
  }
  const flags = parseFlags(rest);
  try {
    if (cmd === "eval-retrieval") {
      const topK = flags["top-k"] !== undefined ? Number(flags["top-k"]) : 2;
      if (!Number.isInteger(topK) || topK < 1 || topK > 50) throw new Error("top-k must be an integer in 1..50");
      const rep = await evaluatePromptRetrieval({
        promptVersion: "skill-hybrid-v2",
        documents: GOLDEN_RETRIEVAL_CORPUS,
        cases: GOLDEN_RETRIEVAL_EVAL_CASES,
        topK,
      });
      return { exitCode: 0, stdout: JSON.stringify(rep, null, 2), stderr: "", approvalRequired: false };
    }

    if (cmd === "verify-dry-run") {
      const payload = loadDocumentPayload(flags);
      const res = runVerifyRepairLoop(payload);
      const out = {
        score_before: res.initialVerification.score,
        score_after: res.finalVerification.score,
        passed: res.finalVerification.passed,
        needsHumanReview: res.needsHumanReview,
        humanFaults: res.humanFaults,
        repaired: res.repaired,
      };
      return { exitCode: 0, stdout: JSON.stringify(out, null, 2), stderr: "", approvalRequired: false };
    }

    if (cmd === "repair-write") {
      const outPath = typeof flags.out === "string" ? flags.out.trim() : "";
      if (!outPath) throw new Error("--out <path> is required for repair-write");
      const payload = loadDocumentPayload(flags);
      if (flags.approve !== true) {
        return {
          exitCode: 2,
          stdout: "",
          stderr: `APPROVAL_REQUIRED: file write to ${outPath} blocked; re-run with --approve after human confirmation.`,
          approvalRequired: true,
        };
      }
      const ledgerPath = typeof flags.ledger === "string" ? flags.ledger.trim() : undefined;
      if (ledgerPath) mkdirSync(path.dirname(ledgerPath), { recursive: true });
      mkdirSync(path.dirname(outPath), { recursive: true });
      const res = runVerifyRepairLoop(payload, { ledgerPath });
      writeFileSync(outPath, `${JSON.stringify(res.repaired, null, 2)}\n`, "utf8");
      return {
        exitCode: 0,
        stdout: JSON.stringify({ written: outPath, ledger: ledgerPath ?? null, score_after: res.finalVerification.score }, null, 2),
        stderr: "",
        approvalRequired: false,
      };
    }

    if (cmd === "eval-loop") {
      const filePath = typeof flags.file === "string" ? flags.file.trim() : "data/loop_eval_cases.json";
      const rep = evaluateLoopSuiteFromFile(filePath);
      return { exitCode: 0, stdout: JSON.stringify(rep, null, 2), stderr: "", approvalRequired: false };
    }

    if (cmd === "eval-workflows") {
      const rep = evaluateWorkflowRollout(GOLDEN_WORKFLOW_EVAL_CASES);
      return { exitCode: 0, stdout: JSON.stringify(rep, null, 2), stderr: "", approvalRequired: false };
    }

    return { exitCode: 1, stdout: "", stderr: `Unknown command: ${cmd}`, approvalRequired: false };
  } catch (err) {
    return { exitCode: 1, stdout: "", stderr: `ERROR: ${(err as Error).message}`, approvalRequired: false };
  }
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntry) {
  runSkillCommand(process.argv.slice(2)).then((res) => {
    if (res.stdout) process.stdout.write(`${res.stdout}\n`);
    if (res.stderr) process.stderr.write(`${res.stderr}\n`);
    process.exit(res.exitCode);
  });
}
