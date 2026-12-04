#!/usr/bin/env bash
# Builds the FN-DSA-512 Stylus verifier and reports sizes (see ../mldsa-verifier/build.sh).
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p out
export RUSTFLAGS="-C link-arg=-zstack-size=${STACK:-131072}"
cargo build --release --lib --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/falcon_verifier.wasm out/fndsa512.wasm
wasm-opt ${WASM_OPT:--Oz} --enable-bulk-memory --enable-sign-ext --strip-debug --strip-producers out/fndsa512.wasm -o out/fndsa512.opt.wasm
for f in out/fndsa512.wasm out/fndsa512.opt.wasm; do
  printf '%-24s raw %7d B   brotli-11 %7d B\n' "$f" "$(stat -c %s "$f")" "$(brotli -c -q 11 -w 22 "$f" | wc -c)"
done
