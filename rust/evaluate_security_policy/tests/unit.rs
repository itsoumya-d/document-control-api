use evaluate_security_policy::*;

fn sample_rule(id: &str, enabled: bool, target: &str) -> PolicyRuleSpec {
    PolicyRuleSpec {
        rule_id: id.to_string(),
        enabled,
        target: target.to_string(),
        action: RuleAction::Block,
        exception_reason: None,
    }
}

fn base_policy() -> SecurityPolicyInput {
    SecurityPolicyInput {
        policy_id: "prod-baseline".to_string(),
        enforcement_mode: EnforcementMode::Enforce,
        max_isolation_minutes: 240,
        retention_days: 90,
        rules: vec![sample_rule("r1", true, "/usr/bin/*")],
    }
}

#[test]
fn normal_enforce_policy_scores_100_and_is_valid() {
    let out = evaluate_security_policy(&base_policy());
    assert!(out
        .as_ref()
        .is_ok_and(|r| r.valid && r.security_score == 100 && r.digest_sha256.len() == 64));
}

#[test]
fn empty_policy_id_and_empty_rules_are_rejected() {
    let mut bad_id = base_policy();
    bad_id.policy_id = "  ".to_string();
    assert_eq!(
        evaluate_security_policy(&bad_id),
        Err(PolicyValidationError::EmptyPolicyId)
    );
    let mut no_rules = base_policy();
    no_rules.rules.clear();
    assert_eq!(
        evaluate_security_policy(&no_rules),
        Err(PolicyValidationError::EmptyRules)
    );
}

#[test]
fn limit_isolation_and_zero_retention_are_rejected() {
    let mut high = base_policy();
    high.max_isolation_minutes = 10081;
    assert_eq!(
        evaluate_security_policy(&high),
        Err(PolicyValidationError::InvalidIsolationWindow)
    );
    let mut zero_ret = base_policy();
    zero_ret.retention_days = 0;
    assert_eq!(
        evaluate_security_policy(&zero_ret),
        Err(PolicyValidationError::InvalidRetentionDays)
    );
}

#[test]
fn duplicate_rule_id_marks_policy_invalid() {
    let mut dup = base_policy();
    dup.rules = vec![sample_rule("r1", true, "/a"), sample_rule("r1", true, "/b")];
    let res = evaluate_security_policy(&dup);
    assert!(res
        .as_ref()
        .is_ok_and(|r| !r.valid && r.security_score == 85));
}

#[test]
fn negative_score_is_clamped_to_zero() {
    let mut weak = base_policy();
    weak.enforcement_mode = EnforcementMode::AuditOnly;
    weak.rules = vec![
        sample_rule("r1", true, "*"),
        sample_rule("r2", true, "*"),
        sample_rule("r3", true, "*"),
        sample_rule("r4", true, "*"),
    ];
    let res = evaluate_security_policy(&weak);
    assert!(res
        .as_ref()
        .is_ok_and(|r| !r.valid && r.security_score == 0));
}

#[test]
fn order_of_rules_does_not_change_digest() {
    let mut p1 = base_policy();
    p1.rules = vec![sample_rule("r1", true, "/a"), sample_rule("r2", true, "/b")];
    let mut p2 = base_policy();
    p2.rules = vec![sample_rule("r2", true, "/b"), sample_rule("r1", true, "/a")];
    assert_eq!(
        evaluate_security_policy(&p1).ok().map(|r| r.digest_sha256),
        evaluate_security_policy(&p2).ok().map(|r| r.digest_sha256)
    );
}
