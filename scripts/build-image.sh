#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

export CARGO_HOME="${CARGO_HOME:-$ROOT/.tools/cargo}"
export RUSTUP_HOME="${RUSTUP_HOME:-$ROOT/.tools/rustup}"
export PATH="$CARGO_HOME/bin:$PATH"
export RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }-D warnings"
export RUSTDOCFLAGS="${RUSTDOCFLAGS:+$RUSTDOCFLAGS }-D warnings"

cargo fmt --all -- --check
cargo check --workspace --all-targets --all-features
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo test --workspace --all-features
cargo doc --workspace --all-features --no-deps
cargo build --release --workspace --all-features

VITE_API_MODE="${VITE_API_MODE:-remote}" npm run build
mkdir -p .docker-build
cp target/release/subweb-server .docker-build/subweb-server

DOCKER_ARGS=(build -t "${IMAGE_TAG:-subweb:local}")
for variable in HTTP_PROXY HTTPS_PROXY NO_PROXY; do
  if [[ -n "${!variable:-}" ]]; then
    DOCKER_ARGS+=(--build-arg "$variable=${!variable}")
  fi
done
DOCKER_ARGS+=("$ROOT")
docker "${DOCKER_ARGS[@]}"
