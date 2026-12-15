#!/bin/bash
# Deploys the Cloudflare version of CastSlate (worker/README.txt explains when and why).
#
# Uploads ONLY what is committed to git (HEAD), the same files Vercel serves, never the extra local
# files in this folder (_backups, _demo-*, notes, keys). The Cloudflare files themselves (worker/,
# wrangler.jsonc, _headers) are taken from this folder, so they can be tested before they're committed.
#
#   worker/deploy.sh            deploy to Cloudflare (private test address until the domain is added)
#   worker/deploy.sh --dry-run  build only, upload nothing
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/castslate-cf.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT

cd "$REPO"
git archive HEAD | tar -x -C "$OUT"
cp -R worker wrangler.jsonc _headers "$OUT/"
# Files never served: the same list as Vercel, plus the Worker's own code.
cat .vercelignore worker/assetsignore.txt > "$OUT/.assetsignore"

cd "$OUT"
export WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true
if [ "${1:-}" = "--dry-run" ]; then
  npx --yes wrangler@4 deploy --dry-run --outdir "$OUT/.bundle"
else
  npx --yes wrangler@4 deploy
fi
