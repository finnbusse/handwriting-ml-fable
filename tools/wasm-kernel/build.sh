#!/bin/sh
# Builds the WebAssembly SIMD kernel with the system clang (wasm32 target) and wasm-ld; no emscripten, no libc.
#   ../../web/js/engine/kernel.wasm   float32 weights: what the app runs (committed, the app has no build step)
#   hwsyn_i16.wasm                    int16 weights: measured only, not used by the app
# The same clang gives the same bytes; tests/engine/kernel-build.test.mjs rebuilds and compares.
set -e
cd "$(dirname "$0")"
OUT=${1:-../../web/js/engine/kernel.wasm}
CF="--target=wasm32 -O3 -msimd128 -mbulk-memory -ffreestanding -nostdlib -fno-builtin -Wall -Wextra -Wl,--no-entry -Wl,--strip-all -Wl,-z,stack-size=65536"
clang $CF -DWQ=0 -o "$OUT" hwsyn_kernel.c
[ -n "$1" ] || clang $CF -DWQ=16 -o hwsyn_i16.wasm hwsyn_kernel.c
ls -l "$OUT"
