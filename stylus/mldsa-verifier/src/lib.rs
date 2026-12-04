//! Stateless ML-DSA (FIPS 204) signature verifier as an Arbitrum Stylus contract. SPIKE, NOT AUDITED.
//!
//! One deployed binary = one parameter set: ML-DSA-44 by default, ML-DSA-65 with `--features mldsa65`.
//!
//! ABI (Solidity-compatible, a single function, no storage, no state):
//!
//! ```solidity
//! function verify(bytes pk, bytes msg, bytes ctx, bytes sig) external view returns (bool); // 0x067874cf
//! ```
//!
//! `verify` is FIPS 204 Algorithm 3 `ML-DSA.Verify(pk, M, sig, ctx)` (pure ML-DSA, not HashML-DSA):
//! M' = 0x00 ‖ len(ctx) ‖ ctx ‖ M. Wrong lengths, malformed encodings and `ctx` longer than 255 bytes
//! return `false`; they do not revert. This lets an ERC-4337 account map every failure to
//! SIG_VALIDATION_FAILED. Only calldata that is not a well-formed `verify` call reverts.
//!
//! The math is RustCrypto `ml-dsa` (=0.1.2, `default-features = false`: no alloc, no RNG).
//! This crate only adds the Stylus entrypoint and a hand-rolled ABI decoder. The `stylus-sdk`
//! router and alloy are not used, which keeps the program small.
#![cfg_attr(target_arch = "wasm32", no_std)]

use ml_dsa::{EncodedVerifyingKey, Signature, VerifyingKey};

#[cfg(not(feature = "mldsa65"))]
pub type Params = ml_dsa::MlDsa44;
#[cfg(feature = "mldsa65")]
pub type Params = ml_dsa::MlDsa65;

#[cfg(not(feature = "mldsa65"))]
pub const PK_LEN: usize = 1312;
#[cfg(not(feature = "mldsa65"))]
pub const SIG_LEN: usize = 2420;
#[cfg(feature = "mldsa65")]
pub const PK_LEN: usize = 1952;
#[cfg(feature = "mldsa65")]
pub const SIG_LEN: usize = 3309;

/// keccak256("verify(bytes,bytes,bytes,bytes)")[0..4]
pub const SELECTOR: [u8; 4] = [0x06, 0x78, 0x74, 0xcf];

/// FIPS 204 ML-DSA.Verify with context string. Never panics on malformed input.
pub fn verify(pk: &[u8], msg: &[u8], ctx: &[u8], sig: &[u8]) -> bool {
    if pk.len() != PK_LEN || sig.len() != SIG_LEN || ctx.len() > 255 {
        return false;
    }
    let enc_vk = match EncodedVerifyingKey::<Params>::try_from(pk) {
        Ok(v) => v,
        Err(_) => return false,
    };
    // sigDecode (Alg. 27): checks the z norm bound and HintBitUnpack well-formedness.
    let sigma = match Signature::<Params>::try_from(sig) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let vk = VerifyingKey::<Params>::decode(&enc_vk);
    vk.verify_with_context(msg, ctx, &sigma)
}

/// Minimal ABI decoding of `verify(bytes,bytes,bytes,bytes)` calldata. Returns `None` on malformed input.
pub fn decode_call(data: &[u8]) -> Option<[&[u8]; 4]> {
    if data.len() < 4 + 4 * 32 || data[..4] != SELECTOR {
        return None;
    }
    let body = &data[4..];
    let word = |at: usize| -> Option<usize> {
        let w = body.get(at..at.checked_add(32)?)?;
        // Upper 24 bytes must be zero (no silently truncated huge offsets/lengths).
        if w[..24].iter().any(|&b| b != 0) {
            return None;
        }
        let mut v = 0usize;
        for &b in &w[24..] {
            v = v.checked_mul(256)?.checked_add(b as usize)?;
        }
        Some(v)
    };
    let mut out: [&[u8]; 4] = [&[]; 4];
    for (i, slot) in out.iter_mut().enumerate() {
        let off = word(i * 32)?;
        let len = word(off)?;
        let start = off.checked_add(32)?;
        *slot = body.get(start..start.checked_add(len)?)?;
    }
    Some(out)
}

/// Full call handler: calldata in, 32-byte ABI bool out (None means revert).
pub fn handle(data: &[u8]) -> Option<[u8; 32]> {
    let [pk, msg, ctx, sig] = decode_call(data)?;
    let mut ret = [0u8; 32];
    ret[31] = verify(pk, msg, ctx, sig) as u8;
    Some(ret)
}

#[cfg(target_arch = "wasm32")]
mod stylus_entry {
    #[link(wasm_import_module = "vm_hooks")]
    extern "C" {
        fn read_args(dest: *mut u8);
        fn write_result(data: *const u8, len: usize);
        fn pay_for_memory_grow(pages: u16);
        #[cfg(feature = "bench")]
        fn native_keccak256(bytes: *const u8, len: usize, output: *mut u8);
    }

    /// Benchmark entry (feature "bench" only): 4-byte selector, then a 4-byte big-endian iteration count.
    #[cfg(feature = "bench")]
    unsafe fn bench(data: &[u8]) -> Option<[u8; 32]> {
        if data.len() < 8 { return None; }
        let n = u32::from_be_bytes([data[4], data[5], data[6], data[7]]);
        let mut out = [0u8; 32];
        match data[..4] {
            [0xbe, 0x7c, 0x00, 0x01] => {
                let mut st = [0u64; 25];
                st[0] = n as u64;
                keccak::Keccak::new().with_f1600(|f| for _ in 0..n { f(&mut st) });
                out[..8].copy_from_slice(&st[0].to_be_bytes());
            }
            [0xbe, 0x7c, 0x00, 0x02] => {
                let mut buf = [0u8; 136];
                for _ in 0..n {
                    native_keccak256(buf.as_ptr(), 136, out.as_mut_ptr());
                    buf[..32].copy_from_slice(&out);
                }
            }
            _ => return None,
        }
        Some(out)
    }

    /// Calldata buffer (zero-initialized, so it costs no bytes in the binary).
    /// 16 KiB: a 32-byte userOpHash call is 4.1 KB (44) / 5.6 KB (65); the largest ACVP case (8 KiB msg) is 14 KB. Larger calls revert.
    const MAX_ARGS: usize = 16 * 1024;
    static mut ARGS: [u8; MAX_ARGS] = [0; MAX_ARGS];

    #[no_mangle]
    pub extern "C" fn user_entrypoint(len: usize) -> usize {
        if len > MAX_ARGS {
            return 1; // revert
        }
        unsafe {
            let buf = &mut *core::ptr::addr_of_mut!(ARGS);
            read_args(buf.as_mut_ptr());
            #[cfg(feature = "bench")]
            let r = if buf[0] == 0xbe { bench(&buf[..len]) } else { super::handle(&buf[..len]) };
            #[cfg(not(feature = "bench"))]
            let r = super::handle(&buf[..len]);
            match r {
                Some(ret) => {
                    write_result(ret.as_ptr(), ret.len());
                    0
                }
                None => 1,
            }
        }
    }

    /// Stylus activation requires the `pay_for_memory_grow` import (stylus-sdk does the same trick).
    #[no_mangle]
    pub unsafe extern "C" fn mark_used() {
        pay_for_memory_grow(0);
        core::arch::wasm32::unreachable()
    }

    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo) -> ! {
        core::arch::wasm32::unreachable()
    }
}
