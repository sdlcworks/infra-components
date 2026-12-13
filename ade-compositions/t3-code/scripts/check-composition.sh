#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
actual=$(nix eval --json --no-write-lock-file .#sdlcTask)
node --experimental-strip-types -e '
  const { deepStrictEqual } = require("node:assert/strict");
  const { readFileSync } = require("node:fs");
  deepStrictEqual(JSON.parse(process.argv[1]), JSON.parse(readFileSync("expected-sdlcTask.json", "utf8")));
' "$actual"

program=$(nix eval --raw .#apps.x86_64-linux.default.program)
case "$program" in
  /nix/store/*) printf '%s\n' "$program" ;;
  *) printf '%s\n' 'ade-composition-app-invalid' >&2; exit 1 ;;
esac
