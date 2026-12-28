// Runs the original `evaluateSecurityPolicy` of this repo and writes fixtures/evaluate_security_policy.json.
// The Rust core in rust/evaluate_security_policy must give the same answer for every case.
import { mkdirSync, writeFileSync } from "node:fs";
import * as original from "../src/security-policy.ts";

const evaluateSecurityPolicy = original.evaluateSecurityPolicy ?? original.default?.evaluateSecurityPolicy;

// Each case: ["short_name", [first argument, second argument, ...]].
const CASES = [
  // 6 normal cases
  [
    "normal_enforce_single_rule",
    [
      {
        policyId: "prod-baseline",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 240,
        retentionDays: 90,
        rules: [{ ruleId: "r1", enabled: true, target: "/usr/bin/*", action: "BLOCK" }],
      },
    ],
  ],
  [
    "normal_audit_only_mode",
    [
      {
        policyId: "staging-audit",
        enforcementMode: "AUDIT_ONLY",
        maxIsolationMinutes: 60,
        retentionDays: 30,
        rules: [{ ruleId: "r1", enabled: true, target: "/etc/ssh", action: "ALERT" }],
      },
    ],
  ],
  [
    "normal_disabled_rule_and_sorted_rules",
    [
      {
        policyId: "corp-policy",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 120,
        retentionDays: 365,
        rules: [
          { ruleId: "r2", enabled: true, target: "/opt/app", action: "BLOCK" },
          { ruleId: "r1", enabled: false, target: "/tmp/cache", action: "ALERT" },
        ],
      },
    ],
  ],
  [
    "normal_wildcard_with_exception_reason",
    [
      {
        policyId: "legacy-allow",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 1,
        retentionDays: 1,
        rules: [
          {
            ruleId: "w1",
            enabled: true,
            target: "*",
            action: "ALERT",
            exceptionReason: "Approved temporary migration window",
          },
        ],
      },
    ],
  ],
  [
    "normal_multiple_penalties_combined",
    [
      {
        policyId: "weak-policy",
        enforcementMode: "AUDIT_ONLY",
        maxIsolationMinutes: 180,
        retentionDays: 14,
        rules: [
          { ruleId: "r1", enabled: false, target: "/var/log", action: "ALERT" },
          { ruleId: "r2", enabled: true, target: "*", action: "BLOCK" },
        ],
      },
    ],
  ],
  [
    "normal_trimmed_fields_and_max_isolation",
    [
      {
        policyId: "  edge-max  ",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 10080,
        retentionDays: 730,
        rules: [{ ruleId: "  r1  ", enabled: true, target: "  /srv/data  ", action: "BLOCK" }],
      },
    ],
  ],
  // 6 hard cases
  [
    "empty_policy_id",
    [
      {
        policyId: "   ",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 60,
        retentionDays: 30,
        rules: [{ ruleId: "r1", enabled: true, target: "/bin", action: "BLOCK" }],
      },
    ],
  ],
  [
    "empty_rules_array",
    [
      {
        policyId: "no-rules",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 60,
        retentionDays: 30,
        rules: [],
      },
    ],
  ],
  [
    "invalid_isolation_above_limit",
    [
      {
        policyId: "bad-window",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 10081,
        retentionDays: 30,
        rules: [{ ruleId: "r1", enabled: true, target: "/bin", action: "BLOCK" }],
      },
    ],
  ],
  [
    "zero_retention_days",
    [
      {
        policyId: "zero-ret",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 60,
        retentionDays: 0,
        rules: [{ ruleId: "r1", enabled: true, target: "/bin", action: "BLOCK" }],
      },
    ],
  ],
  [
    "duplicate_rule_id_penalized",
    [
      {
        policyId: "dup-rules",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 60,
        retentionDays: 30,
        rules: [
          { ruleId: "r1", enabled: true, target: "/a", action: "BLOCK" },
          { ruleId: "r1", enabled: true, target: "/b", action: "ALERT" },
        ],
      },
    ],
  ],
  [
    "negative_score_clamped_to_zero",
    [
      {
        policyId: "floor-zero",
        enforcementMode: "AUDIT_ONLY",
        maxIsolationMinutes: 60,
        retentionDays: 30,
        rules: [
          { ruleId: "r1", enabled: true, target: "*", action: "BLOCK" },
          { ruleId: "r2", enabled: true, target: "*", action: "BLOCK" },
          { ruleId: "r3", enabled: true, target: "*", action: "BLOCK" },
          { ruleId: "r4", enabled: true, target: "*", action: "BLOCK" },
        ],
      },
    ],
  ],
];

// Calls the original function with the arguments of one case.
function call(args) {
  return evaluateSecurityPolicy(...args);
}

const cases = CASES.map(([name, args]) => {
  const given = JSON.parse(JSON.stringify(args));
  try {
    return { name, args: given, expected: call(args) ?? null };
  } catch (error) {
    return { name, args: given, error: error.name };
  }
});
const data = { unit: "evaluate_security_policy", source: "src/security-policy.ts:evaluateSecurityPolicy", cases };
mkdirSync(new URL("../fixtures/", import.meta.url), { recursive: true });
writeFileSync(new URL("../fixtures/evaluate_security_policy.json", import.meta.url), JSON.stringify(data, null, 2) + "\n");
process.stdout.write(`${cases.length} cases written to fixtures/evaluate_security_policy.json\n`);
