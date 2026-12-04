//! FN-DSA-512 (Falcon-512, draft FIPS 206 as implemented by `fn-dsa-vrfy` 0.4) verifier as a Stylus contract.
//! SPIKE, comparison only. Same ABI as the ML-DSA verifier:
//!   function verify(bytes pk, bytes msg, bytes ctx, bytes sig) external view returns (bool); // 0x067874cf
//! pk = 897 bytes, sig = 666 bytes (fn-dsa fixed-size encoding). Message mode is HASH_ID_RAW with domain context `ctx`.
#![cfg_attr(target_arch = "wasm32", no_std)]

use fn_dsa_vrfy::{DomainContext, VerifyingKey, VerifyingKey512, HASH_ID_RAW};

pub const PK_LEN: usize = 897;
pub const SIG_LEN: usize = 666;
pub const SELECTOR: [u8; 4] = [0x06, 0x78, 0x74, 0xcf];

pub fn verify(pk: &[u8], msg: &[u8], ctx: &[u8], sig: &[u8]) -> bool {
    if pk.len() != PK_LEN || sig.len() != SIG_LEN || ctx.len() > 255 {
        return false;
    }
    match VerifyingKey512::decode(pk) {
        Some(vk) => vk.verify(sig, &DomainContext(ctx), &HASH_ID_RAW, msg),
        None => false,
    }
}

pub fn decode_call(data: &[u8]) -> Option<[&[u8]; 4]> {
    if data.len() < 4 + 4 * 32 || data[..4] != SELECTOR {
        return None;
    }
    let body = &data[4..];
    let word = |at: usize| -> Option<usize> {
        let w = body.get(at..at.checked_add(32)?)?;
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
    }
    const MAX_ARGS: usize = 8 * 1024;
    static mut ARGS: [u8; MAX_ARGS] = [0; MAX_ARGS];

    #[no_mangle]
    pub extern "C" fn user_entrypoint(len: usize) -> usize {
        if len > MAX_ARGS {
            return 1;
        }
        unsafe {
            let buf = &mut *core::ptr::addr_of_mut!(ARGS);
            read_args(buf.as_mut_ptr());
            match super::handle(&buf[..len]) {
                Some(ret) => {
                    write_result(ret.as_ptr(), ret.len());
                    0
                }
                None => 1,
            }
        }
    }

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
