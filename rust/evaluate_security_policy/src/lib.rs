//! Validates and scores an endpoint security policy deterministically with a SHA-256 digest. The Rust version of `evaluateSecurityPolicy` in `src/security-policy.ts`.
#![forbid(unsafe_code)]

use std::collections::HashSet;
use std::fmt;

/// Policy enforcement mode controlling whether threats are blocked or only audited.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnforcementMode {
    /// Actively blocks policy violations.
    Enforce,
    /// Records violations without blocking active threats.
    AuditOnly,
}

/// Action taken when a security rule matches its target.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuleAction {
    /// Blocks the matching activity.
    Block,
    /// Emits an alert without blocking.
    Alert,
}

/// One endpoint security rule inside a policy configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyRuleSpec {
    /// Stable rule identifier.
    pub rule_id: String,
    /// Whether the rule is active.
    pub enabled: bool,
    /// Target path or pattern matched by the rule.
    pub target: String,
    /// Action taken when triggered.
    pub action: RuleAction,
    /// Optional justification required for wildcard (`*`) targets.
    pub exception_reason: Option<String>,
}

/// Input payload representing an endpoint security policy configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecurityPolicyInput {
    /// Non-empty policy identifier.
    pub policy_id: String,
    /// Enforcement mode (`ENFORCE` or `AUDIT_ONLY`).
    pub enforcement_mode: EnforcementMode,
    /// Maximum host isolation duration in minutes (`1..=10080`).
    pub max_isolation_minutes: i64,
    /// Evidence retention period in days (`>= 1`).
    pub retention_days: i64,
    /// Non-empty list of policy rules.
    pub rules: Vec<PolicyRuleSpec>,
}

/// Deterministic evaluation result for an endpoint security policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyEvaluationResult {
    /// Trimmed policy identifier.
    pub policy_id: String,
    /// True when no duplicate rule IDs or unexcepted wildcard findings exist.
    pub valid: bool,
    /// Bounded security score in `0..=100`.
    pub security_score: i64,
    /// Ordered list of policy findings.
    pub findings: Vec<String>,
    /// Lowercase SHA-256 hex digest of the canonical policy JSON.
    pub digest_sha256: String,
}

/// Errors raised when an endpoint security policy violates structural validation rules.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyValidationError {
    /// The policy ID is empty after trimming.
    EmptyPolicyId,
    /// `max_isolation_minutes` is outside `1..=10080`.
    InvalidIsolationWindow,
    /// `retention_days` is less than `1`.
    InvalidRetentionDays,
    /// The rule list is empty.
    EmptyRules,
    /// A rule has an empty `rule_id` after trimming.
    EmptyRuleId,
}

impl fmt::Display for PolicyValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyPolicyId => write!(f, "policyId must be non-empty"),
            Self::InvalidIsolationWindow => {
                write!(
                    f,
                    "maxIsolationMinutes must be an integer between 1 and 10080"
                )
            }
            Self::InvalidRetentionDays => write!(f, "retentionDays must be an integer >= 1"),
            Self::EmptyRules => write!(f, "rules must be a non-empty array"),
            Self::EmptyRuleId => write!(f, "every rule must define a non-empty ruleId"),
        }
    }
}

impl std::error::Error for PolicyValidationError {}

fn write_json_string(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let code = c as u32;
                let _ = fmt::write(out, format_args!("\\u{code:04x}"));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn sha256_hex(bytes: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (bytes.len() as u64).wrapping_mul(8);
    let mut msg = bytes.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, word) in w.iter_mut().take(16).enumerate() {
            let b = i * 4;
            *word = u32::from_be_bytes([chunk[b], chunk[b + 1], chunk[b + 2], chunk[b + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = String::with_capacity(64);
    for word in h {
        let _ = fmt::write(&mut out, format_args!("{word:08x}"));
    }
    out
}

fn policy_digest(policy: &SecurityPolicyInput) -> String {
    let mut rules: Vec<(&str, bool, &str, &str)> = policy
        .rules
        .iter()
        .map(|r| {
            let action = match r.action {
                RuleAction::Block => "BLOCK",
                RuleAction::Alert => "ALERT",
            };
            (r.rule_id.trim(), r.enabled, r.target.trim(), action)
        })
        .collect();
    rules.sort_by(|a, b| a.0.cmp(b.0));

    let mode = match policy.enforcement_mode {
        EnforcementMode::Enforce => "ENFORCE",
        EnforcementMode::AuditOnly => "AUDIT_ONLY",
    };

    let mut canonical = String::new();
    canonical.push_str("{\"policyId\":");
    write_json_string(&mut canonical, policy.policy_id.trim());
    canonical.push_str(",\"enforcementMode\":");
    write_json_string(&mut canonical, mode);
    let _ = fmt::write(
        &mut canonical,
        format_args!(
            ",\"maxIsolationMinutes\":{},\"retentionDays\":{},\"rules\":[",
            policy.max_isolation_minutes, policy.retention_days
        ),
    );
    for (idx, (rule_id, enabled, target, action)) in rules.iter().enumerate() {
        if idx > 0 {
            canonical.push(',');
        }
        canonical.push_str("{\"ruleId\":");
        write_json_string(&mut canonical, rule_id);
        let _ = fmt::write(&mut canonical, format_args!(",\"enabled\":{enabled}"));
        canonical.push_str(",\"target\":");
        write_json_string(&mut canonical, target);
        canonical.push_str(",\"action\":");
        write_json_string(&mut canonical, action);
        canonical.push('}');
    }
    canonical.push_str("]}");

    sha256_hex(canonical.as_bytes())
}

/// Validates and scores an endpoint security policy configuration deterministically.
pub fn evaluate_security_policy(
    input: &SecurityPolicyInput,
) -> Result<PolicyEvaluationResult, PolicyValidationError> {
    let policy_id = input.policy_id.trim();
    if policy_id.is_empty() {
        return Err(PolicyValidationError::EmptyPolicyId);
    }
    if !(1..=10080).contains(&input.max_isolation_minutes) {
        return Err(PolicyValidationError::InvalidIsolationWindow);
    }
    if input.retention_days < 1 {
        return Err(PolicyValidationError::InvalidRetentionDays);
    }
    if input.rules.is_empty() {
        return Err(PolicyValidationError::EmptyRules);
    }

    let mut findings: Vec<String> = Vec::new();
    let mut seen_rules: HashSet<String> = HashSet::new();
    let mut score: i64 = 100;

    if input.enforcement_mode == EnforcementMode::AuditOnly {
        score = score.saturating_sub(20);
        findings.push("policy is in AUDIT_ONLY mode and will not block active threats".to_string());
    }

    for rule in &input.rules {
        let id = rule.rule_id.trim();
        if id.is_empty() {
            return Err(PolicyValidationError::EmptyRuleId);
        }
        if seen_rules.contains(id) {
            findings.push(format!("duplicate ruleId: {id}"));
            score = score.saturating_sub(15);
        }
        seen_rules.insert(id.to_string());

        let has_exception = rule
            .exception_reason
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        if rule.target.trim() == "*" && !has_exception {
            findings.push(format!(
                "wildcard target on rule {id} requires exceptionReason"
            ));
            score = score.saturating_sub(25);
        }
        if !rule.enabled {
            findings.push(format!("rule {id} is disabled"));
            score = score.saturating_sub(10);
        }
    }

    let bounded = score.max(0);
    let valid = findings
        .iter()
        .all(|f| !f.starts_with("duplicate") && !f.starts_with("wildcard"));

    Ok(PolicyEvaluationResult {
        policy_id: policy_id.to_string(),
        valid,
        security_score: bounded,
        findings,
        digest_sha256: policy_digest(input),
    })
}
