#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
program=$(nix eval --raw .#apps.x86_64-linux.default.program)
case "$program" in
  /nix/store/*) printf '%s\n' "$program" ;;
  *) printf '%s\n' 'ade-composition-app-invalid' >&2; exit 1 ;;
esac
