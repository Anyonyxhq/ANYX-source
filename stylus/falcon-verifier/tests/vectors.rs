//! Generates deterministic FN-DSA-512 vectors with the full `fn-dsa` crate (keygen + sign), checks them
//! with the verify-only path, and writes ../test/falcon-vectors.json for the on-chain runner.
//! (noble's `falcon512` is round-3 Falcon: no context, no hashed key in mu. It is NOT wire-compatible.)
use falcon_verifier::verify;
use fn_dsa::{signature_size, sign_key_size, vrfy_key_size, DomainContext, KeyPairGenerator, KeyPairGeneratorStandard,
    SigningKey, SigningKeyStandard, FN_DSA_LOGN_512, HASH_ID_RAW};
use rand_chacha::ChaCha20Rng;
use rand_core::SeedableRng;

#[test]
fn fndsa512_vectors() {
    let mut out = Vec::new();
    let ctx: &[u8] = b"QWOTS/account/v2";
    for k in 0u8..3 {
        let mut rng = ChaCha20Rng::from_seed([k; 32]); // test-only deterministic RNG
        let mut kg = KeyPairGeneratorStandard::default();
        let mut sk = [0u8; sign_key_size(FN_DSA_LOGN_512)];
        let mut vk = [0u8; vrfy_key_size(FN_DSA_LOGN_512)];
        kg.keygen(FN_DSA_LOGN_512, &mut rng, &mut sk, &mut vk);
        let mut s = SigningKeyStandard::decode(&sk).unwrap();
        let msg = [k ^ 0x5a; 32];
        let mut sig = vec![0u8; signature_size(FN_DSA_LOGN_512)];
        s.sign(&mut rng, &DomainContext(ctx), &HASH_ID_RAW, &msg, &mut sig);
        assert!(verify(&vk, &msg, ctx, &sig));
        let mut bad_msg = msg; bad_msg[0] ^= 1;
        let mut bad_sig = sig.clone(); bad_sig[100] ^= 4;
        assert!(!verify(&vk, &bad_msg, ctx, &sig));
        assert!(!verify(&vk, &msg, ctx, &bad_sig));
        assert!(!verify(&vk, &msg, b"", &sig));
        for (m, c, sg, e, note) in [(&msg[..], ctx, &sig, true, "valid"), (&bad_msg[..], ctx, &sig, false, "msg bit"),
            (&msg[..], ctx, &bad_sig, false, "sig bit"), (&msg[..], &b""[..], &sig, false, "ctx changed")] {
            out.push(serde_json::json!({"scheme": "fn-dsa-512", "pk": format!("0x{}", hex::encode(vk)),
                "msg": format!("0x{}", hex::encode(m)), "ctx": format!("0x{}", hex::encode(c)),
                "sig": format!("0x{}", hex::encode(sg)), "expect": e, "note": format!("key{k} {note}")}));
        }
    }
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../test/falcon-vectors.json");
    std::fs::write(path, serde_json::to_string_pretty(&serde_json::json!({"generator": "fn-dsa 0.4.0", "vectors": out})).unwrap()).unwrap();
    println!("fn-dsa-512: {} vectors written, pk {} B, sig {} B", out.len(), vrfy_key_size(FN_DSA_LOGN_512), signature_size(FN_DSA_LOGN_512));
}
