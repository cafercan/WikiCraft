#!/usr/bin/env bash
# Prints what CHANGELOG.md says about a version: the text of its release on GitHub.
#   scripts/release-notes.sh 0.1.0
set -euo pipefail
cd "$(dirname "$0")/.."
notes=$(awk -v heading="## $1" '/^## / { on = ($0 == heading); next } on' CHANGELOG.md)
if [ -z "${notes//[[:space:]]/}" ]; then
  echo "CHANGELOG.md has no section \"## $1\"" >&2
  exit 1
fi
printf '%s\n' "$notes" | sed '/./,$!d'
