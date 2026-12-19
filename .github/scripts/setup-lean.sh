#!/usr/bin/env bash
set -euo pipefail

# Install Elan directly. This repository is not itself a Lake project.
case "$RUNNER_OS-$RUNNER_ARCH" in
  Linux-X64)
    archive=elan-x86_64-unknown-linux-gnu.tar.gz
    digest=797beeb1244d07a6887942f85b32b5c03339c5a69adbb24ffa6ca747eb6bd5e4 ;;
  macOS-ARM64)
    archive=elan-aarch64-apple-darwin.tar.gz
    digest=168e74a381e01c4d6d322f04dc72ab08fec416cbfb3aaa7805f209231f61acf6 ;;
  Windows-X64)
    archive=elan-x86_64-pc-windows-msvc.zip
    digest=299606d5465efeb44be5601366c4867e668ca0bad96cf3d4e25654f8e271853c ;;
  *) echo "Unsupported runner $RUNNER_OS-$RUNNER_ARCH" >&2; exit 1 ;;
esac

(
  cd "$RUNNER_TEMP"
  curl -fsSL --retry 3 -o "$archive" \
    "https://github.com/leanprover/elan/releases/download/v4.5.0/$archive"
  if [[ "$RUNNER_OS" == macOS ]]; then
    echo "$digest  $archive" | shasum -a 256 -c -
  else
    echo "$digest  $archive" | sha256sum -c -
  fi
  if [[ "$RUNNER_OS" == Windows ]]; then
    # Git Bash on the Windows runner does not include unzip.
    uv run --no-project --python 3.12 python -m zipfile -e "$archive" .
  else
    tar -xzf "$archive" elan-init
  fi
  ./elan-init -y --default-toolchain none --no-modify-path
)

if [[ "$RUNNER_OS" == Windows ]]; then
  # Git Bash uses /c/... internally. Subsequent steps need the native path.
  cygpath -w "$HOME/.elan/bin" >> "$GITHUB_PATH"
else
  echo "$HOME/.elan/bin" >> "$GITHUB_PATH"
fi

# Run from the checkout so Elan installs the version pinned in lean-toolchain.
"$HOME/.elan/bin/lean" --version
