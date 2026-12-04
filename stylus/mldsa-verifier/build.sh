#!/usr/bin/env bash
# Builds the ML-DSA-44 and ML-DSA-65 Stylus verifiers and reports sizes.
#   ./build.sh            -> out/mldsa44.wasm, out/mldsa65.wasm (+ wasm-opt'd variants, brotli sizes)
#   ENDPOINT=http://127.0.0.1:8547 ./build.sh   also runs `cargo stylus check` (eth_call only, no tx)
# Knobs (defaults = the measured, recommended build):
#   STACK=262144    WASM shadow stack in bytes. 64 KiB traps; 128 KiB is enough for ML-DSA-44 but NOT for -65.
#   WASM_OPT=-Oz    binaryen pass. -Oz vs -O3 makes <2% gas difference at opt-level 3.
#   CARGO_PROFILE_RELEASE_OPT_LEVEL=3   ("z" costs ~3x the gas and is not smaller; see SPIKE-REPORT.md)
# Needs: rust 1.91.0 (rust-toolchain.toml) + wasm32-unknown-unknown, cargo-stylus 0.10.x, binaryen (wasm-opt), brotli.
# The brotli-11 figure approximates the on-chain size; `cargo stylus check` prints the exact "contract size".
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p out

STACK="${STACK:-262144}"
export RUSTFLAGS="-C link-arg=-zstack-size=$STACK"
echo "stack size: $STACK bytes"

build() { # $1 = name, $2 = cargo feature args
  cargo build --release --lib --target wasm32-unknown-unknown $2
  cp target/wasm32-unknown-unknown/release/mldsa_verifier.wasm "out/$1.wasm"
  # Same as stylus-sdk projects with [wasm-opt]: size-optimize, keep only the Stylus-safe features.
  wasm-opt ${WASM_OPT:--Oz} --enable-bulk-memory --enable-sign-ext --strip-debug --strip-producers \
    "out/$1.wasm" -o "out/$1.opt.wasm"
  for f in "out/$1.wasm" "out/$1.opt.wasm"; do
    raw=$(stat -c %s "$f"); br=$(brotli -c -q 11 -w 22 "$f" | wc -c)
    printf '%-24s raw %7d B   brotli-11 %7d B\n' "$f" "$raw" "$br"
  done
}

build mldsa44 ""
build mldsa65 "--features mldsa65"

if [[ -n "${ENDPOINT:-}" ]]; then
  for n in mldsa44 mldsa65; do
    echo "== cargo stylus check $n.opt.wasm @ $ENDPOINT"
    cargo stylus check --wasm-file "out/$n.opt.wasm" --endpoint "$ENDPOINT" || true
  done
fi
