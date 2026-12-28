# Notes: evaluate_security_policy

This crate validates and scores an endpoint security policy configuration in pure safe Rust and returns a canonical SHA-256 digest matching `src/security-policy.ts`.

## Design decisions

1. Pure standard-library SHA-256 and JSON escaping with `#![forbid(unsafe_code)]`: avoids pulling in external crypto or serialization crates while guaranteeing exact digest parity with Node's `createHash("sha256").update(JSON.stringify(canonical))`.
2. Typed `EnforcementMode`, `RuleAction`, and `PolicyValidationError` enums: eliminates invalid string states inside Rust callers and exposes structured validation errors instead of untyped exceptions.
3. Rule sorting before digest hashing and score clamping via `saturating_sub` and `.max(0)`: makes the SHA-256 digest independent of rule order and prevents integer underflow when many penalties stack.

## Interviewer questions

1. Q: Why sort the rules before computing `digest_sha256`?
   A: Sorting by trimmed `rule_id` ensures identical policies produce the same SHA-256 hash regardless of input array ordering. That keeps change detection deterministic.
2. Q: How do you ensure the digest matches the TypeScript implementation byte for byte?
   A: We serialize the exact same key order (`policyId`, `enforcementMode`, `maxIsolationMinutes`, `retentionDays`, `rules`), escape JSON control characters identically, and hash the UTF-8 bytes with SHA-256.
3. Q: What distinguishes a `PolicyValidationError` from a finding with `valid: false`?
   A: Structural errors like empty IDs, out-of-range isolation windows, or empty rule lists abort evaluation with `Err`. Policy weaknesses like duplicate IDs or unexcepted wildcards still return `Ok` with `valid: false` and a reduced score.
