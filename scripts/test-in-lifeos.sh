#!/bin/sh
# Run the test suite inside a clean checkout of LifeOS.
#
# imap.ts imports the send gate and the mail helpers from the LifeOS install it lives in, so the tests only mean
# something next to a real LifeOS tree. This script fetches one LifeOS release, puts this repo at
# LIFEOS/TOOLS/Imap inside it, installs both dependency sets and runs the tests. Nothing touches your own install.
#
#   sh scripts/test-in-lifeos.sh                 # default release below
#   LIFEOS_REF=v8.761.0 sh scripts/test-in-lifeos.sh
#
# Needs: git, bun, tar, network access to github.com and the npm registry.
set -eu

LIFEOS_REF="${LIFEOS_REF:-v10.0.215.1}"
LIFEOS_REPO="${LIFEOS_REPO:-https://github.com/danielmiessler/LifeOS.git}"

here="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT INT TERM

echo "LifeOS $LIFEOS_REF"
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$LIFEOS_REF" "$LIFEOS_REPO" "$work/lifeos"

root="$work/lifeos/LifeOS/install"
dest="$root/LIFEOS/TOOLS/Imap"
[ -f "$root/LIFEOS/TOOLS/gmail.ts" ] || { echo "no LIFEOS/TOOLS/gmail.ts in $LIFEOS_REF; layout changed" >&2; exit 1; }

mkdir -p "$dest"
(cd "$here" && tar --exclude=./node_modules --exclude=./.git -cf - .) | (cd "$dest" && tar -xf -)

# A throwaway HOME keeps the run away from any real LifeOS install on this machine.
export HOME="$work/home"
mkdir -p "$HOME"

(cd "$root" && bun install --silent)                     # LifeOS runtime deps (the send gate needs them)
(cd "$dest" && bun install --frozen-lockfile --silent)   # imapflow, mailparser, nodemailer
cd "$dest" && bun test imap.test.ts
