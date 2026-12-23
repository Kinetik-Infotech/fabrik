#!/bin/sh
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE"

CRATE=rs_poker-5.0.0
CRATE_URL=https://static.crates.io/crates/rs_poker/$CRATE.crate
CRATE_SHA256=8839d3a0d7de65f98ae31ed2bf0a6a77ebc2f35483fd87b131717d3bcb112696
BINDGEN_VERSION=0.2.130

sha256() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else sha256sum "$1" | cut -d' ' -f1; fi
}

size() { wc -c < "$1" | tr -d ' '; }

have=$(wasm-bindgen --version 2>/dev/null | cut -d' ' -f2 || true)
if [ "$have" != "$BINDGEN_VERSION" ]; then
  echo "make.sh: needs wasm-bindgen $BINDGEN_VERSION, found '${have:-none}'." >&2
  echo "Install it with: cargo install wasm-bindgen-cli --version $BINDGEN_VERSION --locked" >&2
  exit 1
fi

mkdir -p vendor
rm -rf "vendor/$CRATE" "vendor/$CRATE.crate"
curl -fsSL -o "vendor/$CRATE.crate" "$CRATE_URL"
got=$(sha256 "vendor/$CRATE.crate")
if [ "$got" != "$CRATE_SHA256" ]; then
  echo "make.sh: $CRATE.crate has SHA-256 $got, expected $CRATE_SHA256. Stopping." >&2
  exit 1
fi
tar -xzf "vendor/$CRATE.crate" -C vendor
(cd "vendor/$CRATE" && patch -p1 --forward --quiet < "$HERE/patches/$CRATE.patch")

CARGO_DIR=${CARGO_HOME:-$HOME/.cargo}
RUSTFLAGS="--remap-path-prefix=$CARGO_DIR/registry/src=/cargo --remap-path-prefix=$HERE=/poker-engine" \
  cargo build --release --lib --target wasm32-unknown-unknown
rm -rf pkg
wasm-bindgen --target web --out-dir pkg --out-name poker_engine \
  target/wasm32-unknown-unknown/release/poker_engine.wasm
node notices.mjs > pkg/THIRD-PARTY-NOTICES

for f in pkg/poker_engine.js pkg/poker_engine_bg.wasm pkg/THIRD-PARTY-NOTICES; do
  printf '%s  %s bytes  sha256 %s\n' "$f" "$(size "$f")" "$(sha256 "$f")"
done
