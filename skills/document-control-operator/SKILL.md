---
name: document-control-operator
description: Run document-control-api verification, hybrid retrieval evaluation, incident-loop checks, and approval-gated repairs from Claude Code, Codex, or Cursor without manual code reading.
---

# document-control-operator

Use this skill when an AI coding agent needs to build, test, benchmark retrieval quality, audit incident loops, or verify and repair controlled document payloads in `document-control-api`. All read and evaluation steps are deterministic and stateless; any step that writes repaired JSON or ledger files stops for explicit human approval (`--approve`) before modifying disk.

## Steps

1. Build the TypeScript modules into `dist/`:
   ```bash
   npm run build
   ```
   Good result: exits `0` with no TypeScript errors and emits `dist/skill-cli.js`.

2. Run the automated test suite to verify the local workspace before running evaluations:
   ```bash
   npm test
   ```
   Good result: exits `0` with all Vitest test files passing.

3. Run the hybrid semantic retrieval evaluation harness (`topK = 2`):
   ```bash
   node dist/skill-cli.js eval-retrieval --top-k 2
   ```
   Good result: prints JSON with `"recallAtK": 1` and `"mrr": 1` (`10 / 10` passed cases).

4. Verify and mechanically repair a document payload in dry-run mode (zero disk writes):
   ```bash
   node dist/skill-cli.js verify-dry-run --fixture
   ```
   Or check your own JSON file: `node dist/skill-cli.js verify-dry-run --input path/to/doc.json`.
   Good result: prints `"score_before"`, `"score_after"`, `"needsHumanReview"`, and `"repaired"` without writing files.

5. Audit incident and support loop safety policies against the fixed regression suite:
   ```bash
   node dist/skill-cli.js eval-loop --file data/loop_eval_cases.json
   ```
   Good result: prints JSON with `"suiteSize": 12`, `"guardedPassCount": 12`, and `"guardedPassRate": 1`.

6. Request human approval and apply a verified repair to disk only after explicit sign-off (`--approve`):
   First run without `--approve` to verify the approval gate stops cleanly:
   ```bash
   node dist/skill-cli.js repair-write --input path/to/doc.json --out path/to/repaired.json --ledger path/to/repair.jsonl
   ```
   Show the diff plan and any `humanFaults` to the user. Only after the user explicitly approves file writes, re-run with `--approve`:
   ```bash
   node dist/skill-cli.js repair-write --input path/to/doc.json --out path/to/repaired.json --ledger path/to/repair.jsonl --approve
   ```
   Good result: exits `2` (`APPROVAL_REQUIRED:`) without `--approve` (zero files created); exits `0` with `--approve` and writes both the repaired JSON and appended JSONL ledger entry.
