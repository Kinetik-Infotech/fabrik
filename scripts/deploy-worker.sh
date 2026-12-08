#!/bin/sh
# Runs Wrangler for one of PRODUCT's Workers, or its Pages site, on PRODUCT's own Cloudflare account with PRODUCT's own
# API token, and never on Wrangler's sign-in, which every project on this computer shares:
#
#   sh scripts/deploy-worker.sh <folder with a wrangler.toml> [wrangler command ...]
#
# With no command it deploys: `wrangler deploy`, or `wrangler pages deploy --branch main` for a Pages project, whose
# folder and name its wrangler.toml gives. Any other Wrangler command follows the folder, such as
# `deployments list` or `rollback <version-id>`.
#
# The token is read from the macOS Keychain item KEYCHAIN for this one command, and passed to Wrangler in its
# environment alone. It is never printed or written down. Without it the script stops and prints the command that stores
# it. A Worker's wrangler.toml must name ACCOUNT as its account_id; Pages refuses that field, so the account is set for
# it by CLOUDFLARE_ACCOUNT_ID alone.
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
# Wrangler prefers a global API key and email to a token, so any in this shell are dropped. The shell's own unset and
# export set the variables, so the token is never a command's argument, which any process on the computer can read.
# WRANGLER_LOG_SANITIZE=false would let Wrangler's debug log keep request headers, so it is dropped too.
unset CLOUDFLARE_API_KEY CLOUDFLARE_EMAIL CF_API_KEY CF_EMAIL CF_API_TOKEN CF_ACCOUNT_ID WRANGLER_LOG_SANITIZE
export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT" CLOUDFLARE_API_TOKEN="$token"
exec npx wrangler@4 "$@"
