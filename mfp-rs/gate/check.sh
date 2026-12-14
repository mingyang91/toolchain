# Run with sh from the Rust module root.
set -eu
: "${CARGO_TARGET_DIR:=$(mktemp -d)/gate}"
export CARGO_TARGET_DIR
cargo run --quiet --offline --locked --manifest-path gate/Cargo.toml
