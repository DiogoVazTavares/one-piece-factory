#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -f .acceptance/fail-check ]]; then
  echo 'Intentional acceptance check failure' >&2
  exit 1
fi
if [[ -f .acceptance/pause-check ]]; then
  echo 'Acceptance check paused; interrupt with Ctrl-C or remove .acceptance/pause-check'
  while [[ -f .acceptance/pause-check ]]; do sleep 1; done
fi
python3 -m unittest discover -s tests -v
