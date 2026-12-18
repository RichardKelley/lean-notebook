#!/usr/bin/env bash
set -euo pipefail

# Both workflows use x86-64 Ubuntu runners. The kernel needs Lean, but
# lean-action requires a Lake project and checks for lake-manifest.json.
archive="$RUNNER_TEMP/elan.tar.gz"
curl -fsSL --retry 3 -o "$archive" \
  https://github.com/leanprover/elan/releases/download/v4.5.0/elan-x86_64-unknown-linux-gnu.tar.gz
echo "797beeb1244d07a6887942f85b32b5c03339c5a69adbb24ffa6ca747eb6bd5e4  $archive" | sha256sum -c -
tar -xzf "$archive" -C "$RUNNER_TEMP" elan-init
"$RUNNER_TEMP/elan-init" -y --default-toolchain none --no-modify-path
echo "$HOME/.elan/bin" >> "$GITHUB_PATH"

# Run from the checkout so Elan installs the version pinned in lean-toolchain.
"$HOME/.elan/bin/lean" --version
