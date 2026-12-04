//! Host-side correctness test against the noble-generated vectors (../test/vectors.json).
//! Run: cargo test --release            (ML-DSA-44)
//!      cargo test --release --features mldsa65
use mldsa_verifier::{handle, verify, PK_LEN, SELECTOR};

fn unhex(s: &str) -> Vec<u8> {
    hex::decode(s.trim_start_matches("0x")).unwrap()
}

fn abi_encode(parts: [&[u8]; 4]) -> Vec<u8> {
    let mut head = Vec::new();
    let mut tail = Vec::new();
    for p in parts {
        let off = 4 * 32 + tail.len();
        let mut w = [0u8; 32];
        w[24..].copy_from_slice(&(off as u64).to_be_bytes());
        head.extend_from_slice(&w);
        let mut l = [0u8; 32];
        l[24..].copy_from_slice(&(p.len() as u64).to_be_bytes());
        tail.extend_from_slice(&l);
        tail.extend_from_slice(p);
        tail.resize(tail.len().div_ceil(32) * 32, 0);
    }
    let mut out = SELECTOR.to_vec();
    out.extend(head);
    out.extend(tail);
    out
}

#[test]
fn noble_vectors() {
    let scheme = if PK_LEN == 1312 { "ml-dsa-44" } else { "ml-dsa-65" };
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../test/vectors.json");
    let j: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let (mut n, mut ok_valid, mut ok_invalid) = (0, 0, 0);
    for v in j["vectors"].as_array().unwrap().iter().filter(|v| v["scheme"] == scheme) {
        let (pk, msg, ctx, sig) = (unhex(v["pk"].as_str().unwrap()), unhex(v["msg"].as_str().unwrap()),
            unhex(v["ctx"].as_str().unwrap()), unhex(v["sig"].as_str().unwrap()));
        let expect = v["expect"].as_bool().unwrap();
        let got = verify(&pk, &msg, &ctx, &sig);
        assert_eq!(got, expect, "{} {}", scheme, v["note"]);
        let ret = handle(&abi_encode([&pk, &msg, &ctx, &sig])).unwrap();
        assert_eq!(ret[31] == 1, expect, "ABI path {}", v["note"]);
        n += 1;
        if expect { ok_valid += 1 } else { ok_invalid += 1 }
    }
    assert!(n > 0);
    println!("{scheme}: {n} vectors, {ok_valid} valid accepted, {ok_invalid} invalid rejected");
}

#[test]
fn malformed_abi_reverts() {
    assert!(handle(&[]).is_none());
    assert!(handle(&[0x06, 0x78, 0x74, 0xcf]).is_none());
    let mut bad = abi_encode([&[1u8; 3], b"", b"", b""]);
    bad[4 + 30] = 0xff; // first offset becomes 0xff80: out of range
    assert!(handle(&bad).is_none());
    let mut bad = abi_encode([&[1u8; 3], b"", b"", b""]);
    bad[4 + 3] = 0x01; // non-zero high bytes in the offset word
    assert!(handle(&bad).is_none());
}
