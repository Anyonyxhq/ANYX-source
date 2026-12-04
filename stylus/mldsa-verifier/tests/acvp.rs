//! NIST ACVP ML-DSA sigVer (FIPS 204) vectors, external interface, pure mode: the mode the contract implements.
//! Source: https://github.com/usnistgov/ACVP-Server gen-val/json-files/ML-DSA-sigVer-FIPS204/internalProjection.json
//!   ACVP_JSON=/path/internalProjection.json cargo test --release --test acvp [--features mldsa65]
//! Skipped when ACVP_JSON is unset. Also writes ../test/acvp-<param>.json (same format as vectors.json) for the
//! on-chain runner.
use mldsa_verifier::{verify, PK_LEN};

#[test]
fn acvp_sigver_external_pure() {
    let Ok(path) = std::env::var("ACVP_JSON") else {
        eprintln!("ACVP_JSON not set, skipping");
        return;
    };
    let param = if PK_LEN == 1312 { "ML-DSA-44" } else { "ML-DSA-65" };
    let j: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let (mut n, mut pass_true, mut pass_false) = (0, 0, 0);
    let mut out = Vec::new();
    for g in j["testGroups"].as_array().unwrap() {
        if g["parameterSet"] != param || g["signatureInterface"] != "external" || g["preHash"] != "pure" {
            continue;
        }
        for t in g["tests"].as_array().unwrap() {
            let h = |k: &str| hex::decode(t[k].as_str().unwrap()).unwrap();
            let (pk, msg, ctx, sig) = (h("pk"), h("message"), h("context"), h("signature"));
            let expect = t["testPassed"].as_bool().unwrap();
            assert_eq!(verify(&pk, &msg, &ctx, &sig), expect, "tcId {} ({})", t["tcId"], t["reason"]);
            n += 1;
            if expect { pass_true += 1 } else { pass_false += 1 }
            out.push(serde_json::json!({"scheme": param.to_lowercase(), "pk": format!("0x{}", t["pk"].as_str().unwrap().to_lowercase()),
                "msg": format!("0x{}", t["message"].as_str().unwrap().to_lowercase()), "ctx": format!("0x{}", t["context"].as_str().unwrap().to_lowercase()),
                "sig": format!("0x{}", t["signature"].as_str().unwrap().to_lowercase()), "expect": expect,
                "note": format!("ACVP tcId {} {}", t["tcId"], t["reason"].as_str().unwrap_or(""))}));
        }
    }
    assert!(n > 0, "no {param} external/pure groups found");
    let dst = format!("{}/../test/acvp-{}.json", env!("CARGO_MANIFEST_DIR"), param.to_lowercase());
    std::fs::write(dst, serde_json::to_string_pretty(&serde_json::json!({"source": "NIST ACVP-Server ML-DSA-sigVer-FIPS204", "vectors": out})).unwrap()).unwrap();
    println!("{param} ACVP external/pure: {n} cases, {pass_true} valid accepted, {pass_false} invalid rejected");
}
