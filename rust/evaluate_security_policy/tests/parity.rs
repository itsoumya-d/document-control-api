//! Parity: the crate must agree with the original `evaluateSecurityPolicy` on every case of `fixtures/evaluate_security_policy.json`.
use serde_json::Value;

/// One case. `args` holds the arguments of the original function, in order.
/// An input that the crate refuses must give `Err`.
fn run_case(args: &[Value]) -> Result<Value, String> {
    let p = &args[0];
    let mode = match p["enforcementMode"].as_str().ok_or("enforcementMode")? {
        "ENFORCE" => evaluate_security_policy::EnforcementMode::Enforce,
        "AUDIT_ONLY" => evaluate_security_policy::EnforcementMode::AuditOnly,
        other => return Err(format!("unsupported enforcementMode: {other}")),
    };
    let rules = p["rules"]
        .as_array()
        .ok_or("rules")?
        .iter()
        .map(|r| {
            let action = match r["action"].as_str().ok_or("rule.action")? {
                "BLOCK" => evaluate_security_policy::RuleAction::Block,
                "ALERT" => evaluate_security_policy::RuleAction::Alert,
                other => return Err(format!("unsupported action: {other}")),
            };
            Ok(evaluate_security_policy::PolicyRuleSpec {
                rule_id: r["ruleId"].as_str().ok_or("ruleId")?.to_string(),
                enabled: r["enabled"].as_bool().ok_or("enabled")?,
                target: r["target"].as_str().ok_or("target")?.to_string(),
                action,
                exception_reason: r
                    .get("exceptionReason")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
            })
        })
        .collect::<Result<Vec<_>, String>>()?;

    let input = evaluate_security_policy::SecurityPolicyInput {
        policy_id: p["policyId"].as_str().ok_or("policyId")?.to_string(),
        enforcement_mode: mode,
        max_isolation_minutes: p["maxIsolationMinutes"]
            .as_i64()
            .ok_or("maxIsolationMinutes")?,
        retention_days: p["retentionDays"].as_i64().ok_or("retentionDays")?,
        rules,
    };

    let answer =
        evaluate_security_policy::evaluate_security_policy(&input).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "policyId": answer.policy_id,
        "valid": answer.valid,
        "securityScore": answer.security_score,
        "findings": answer.findings,
        "digestSha256": answer.digest_sha256,
    }))
}

fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) if x.is_f64() || y.is_f64() => {
            match (x.as_f64(), y.as_f64()) {
                (Some(x), Some(y)) => (x - y).abs() <= 1e-9 * x.abs().max(y.abs()).max(1.0),
                _ => false,
            }
        }
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same(x, y))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w)))
        }
        _ => a == b,
    }
}

#[test]
fn parity_with_the_original_on_every_case() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/evaluate_security_policy.json"
    );
    let text = std::fs::read_to_string(path).expect("the fixtures file");
    let data: Value = serde_json::from_str(&text).expect("valid JSON");
    let cases = data["cases"].as_array().expect("a list of cases");
    assert!(cases.len() >= 10, "only {} cases", cases.len());
    for case in cases {
        let args = case["args"].as_array().expect("a list of arguments");
        match (run_case(args), case.get("expected")) {
            (Ok(got), Some(want)) => {
                assert!(same(&got, want), "{}: got {got}, want {want}", case["name"])
            }
            (Err(_), None) => {}
            (got, want) => panic!("{}: got {got:?}, want {want:?}", case["name"]),
        }
    }
}
