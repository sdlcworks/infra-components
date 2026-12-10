#!/usr/bin/env bash
set -euo pipefail

version="components-build/0.0.36"
sha256="5cfd9951d1569b569157d187f811a3ab397eb60b11b249c76b9c229a29848e77"
url="https://github.com/sdlcworks/public-releases/releases/download/components-build/0.0.36/components-build-default"

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cache="${root}/.js/.components-build"
binary="${cache}/components-build-${sha256}"

digest() { sha256sum "$1" | cut -d' ' -f1; }

if [ ! -x "${binary}" ] || [ "$(digest "${binary}")" != "${sha256}" ]; then
  mkdir -p "${cache}"
  staging="${binary}.download"
  curl -fL --retry 6 --retry-all-errors --retry-delay 5 -o "${staging}" "${url}"
  if [ "$(digest "${staging}")" != "${sha256}" ]; then
    echo "components-build ${version} digest mismatch" >&2
    rm -f "${staging}"
    exit 1
  fi
  chmod +x "${staging}"
  mv "${staging}" "${binary}"
fi

exec "${binary}" "$@"
