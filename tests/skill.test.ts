import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runSkillCommand } from "../src/skill-cli.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "dca-skill-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("document-control-operator agent skill", () => {
  it("documents SKILL.md steps cleanly and runs fixture pipeline end to end", async () => {
    const skillPath = path.resolve("skills/document-control-operator/SKILL.md");
    expect(existsSync(skillPath)).toBe(true);
    const md = readFileSync(skillPath, "utf8");
    expect(md).toContain("name: document-control-operator");
    for (const step of ["1.", "2.", "3.", "4.", "5.", "6."]) {
      expect(md).toContain(step);
    }

    const ret = await runSkillCommand(["eval-retrieval", "--top-k", "2"]);
    expect(ret.exitCode).toBe(0);
    expect(JSON.parse(ret.stdout).recallAtK).toBe(1);

    const dry = await runSkillCommand(["verify-dry-run", "--fixture"]);
    expect(dry.exitCode).toBe(0);
    const dryJson = JSON.parse(dry.stdout);
    expect(dryJson.score_before).toBe(0);
    expect(dryJson.score_after).toBe(100);

    const loop = await runSkillCommand(["eval-loop", "--file", "data/loop_eval_cases.json"]);
    expect(loop.exitCode).toBe(0);
    expect(JSON.parse(loop.stdout).guardedPassCount).toBe(12);
  });

  it("refuses empty or unknown commands cleanly", async () => {
    const empty = await runSkillCommand([]);
    expect(empty.exitCode).toBe(1);
    expect(empty.stderr).toContain("Usage:");

    const bad = await runSkillCommand(["nope"]);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain("Unknown command");
  });

  it("rejects malformed JSON input without writing files", async () => {
    const dir = makeTempDir();
    const badFile = path.join(dir, "broken.json");
    const outFile = path.join(dir, "out.json");
    writeFileSync(badFile, "{not-valid-json", "utf8");

    const res = await runSkillCommand(["repair-write", "--input", badFile, "--out", outFile, "--approve"]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("ERROR:");
    expect(existsSync(outFile)).toBe(false);
  });

  it("stops before writing files without --approve and writes once approved", async () => {
    const dir = makeTempDir();
    const inFile = path.join(dir, "doc.json");
    const outFile = path.join(dir, "repaired.json");
    const ledgerFile = path.join(dir, "repair.jsonl");
    writeFileSync(
      inFile,
      JSON.stringify({
        document_number: " doc 042 ",
        title: "Custody Charter",
        status: " Draft ",
        current_version: 0,
        retention_until: "2033/12/31",
        content: "Controlled charter body",
      }),
      "utf8",
    );

    const denied = await runSkillCommand(["repair-write", "--input", inFile, "--out", outFile, "--ledger", ledgerFile]);
    expect(denied.exitCode).toBe(2);
    expect(denied.approvalRequired).toBe(true);
    expect(denied.stderr).toContain("APPROVAL_REQUIRED:");
    expect(existsSync(outFile)).toBe(false);
    expect(existsSync(ledgerFile)).toBe(false);

    const approved = await runSkillCommand(["repair-write", "--input", inFile, "--out", outFile, "--ledger", ledgerFile, "--approve"]);
    expect(approved.exitCode).toBe(0);
    expect(existsSync(outFile)).toBe(true);
    expect(existsSync(ledgerFile)).toBe(true);
    const written = JSON.parse(readFileSync(outFile, "utf8"));
    expect(written.document_number).toBe("DOC-042");
  });

  it("returns explicit error when required input file is missing", async () => {
    const res = await runSkillCommand(["verify-dry-run", "--input", path.join(makeTempDir(), "missing.json")]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("ERROR:");
  });

  it("satisfies idempotent dry-run invariant and 10/10 fixed eval cases", async () => {
    const r1 = await runSkillCommand(["verify-dry-run", "--fixture"]);
    const r2 = await runSkillCommand(["verify-dry-run", "--fixture"]);
    expect(r1.stdout).toBe(r2.stdout);

    const cases = JSON.parse(readFileSync(path.resolve("data/skill_eval_cases.json"), "utf8")) as Array<{
      case_id: string;
      command: string;
      expect_exit: number;
      expect_contains: string;
    }>;
    let passed = 0;
    for (const tc of cases) {
      const argv = tc.command ? tc.command.split(" ") : [];
      const res = await runSkillCommand(argv);
      const combined = `${res.stdout}\n${res.stderr}`;
      expect(res.exitCode, tc.case_id).toBe(tc.expect_exit);
      expect(combined, tc.case_id).toContain(tc.expect_contains);
      passed += 1;
    }
    expect(passed).toBe(10);
  });
});
