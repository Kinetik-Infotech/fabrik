#!/bin/sh
set -eu

PRODUCT="fabrik"
ACCOUNT="39fedf2a4d187eb433a593ace0656637"
KEYCHAIN="cloudflare-fabrik"

die() { printf '%s\n' "$*" >&2; exit 1; }

[ $# -ge 1 ] || die "Usage: sh scripts/deploy-worker.sh <folder with a wrangler.toml> [wrangler command ...]"
dir=$1
shift
config="$dir/wrangler.toml"
[ -f "$config" ] || die "$config does not exist."

if grep -q '^pages_build_output_dir' "$config"; then
  pages=1
else
  pages=0
  named=$(sed -n 's/^account_id *= *"\([0-9a-f]*\)".*/\1/p' "$config")
  [ "$named" = "$ACCOUNT" ] || die "$config must name $PRODUCT's account: account_id = \"$ACCOUNT\". Nothing was run."
fi

token=$(security find-generic-password -s "$KEYCHAIN" -w 2>/dev/null) || token=""
if [ -z "$token" ]; then
  die "No Cloudflare API token for $PRODUCT is in the Keychain item $KEYCHAIN. Nothing was run.
Make a token scoped to the account $ACCOUNT in the Cloudflare dashboard, then store it with this command in your own
Terminal, pasting the token at its prompt:

  security add-generic-password -U -a \"\$USER\" -s $KEYCHAIN -w"
fi

if [ $# -eq 0 ]; then
  if [ "$pages" = 1 ]; then set -- pages deploy --branch main; else set -- deploy; fi
fi

cd "$dir"
unset CLOUDFLARE_API_KEY CLOUDFLARE_EMAIL CF_API_KEY CF_EMAIL CF_API_TOKEN CF_ACCOUNT_ID WRANGLER_LOG_SANITIZE
export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT" CLOUDFLARE_API_TOKEN="$token"
exec npx wrangler@4 "$@"
