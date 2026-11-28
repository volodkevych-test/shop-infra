#!/usr/bin/env bash
# Usage: deploy-env.sh <env> [slot]
# Deploys one non-production environment stack. Ephemeral envs (eph-pr-<n>) need a slot.
set -euo pipefail
env=$1 slot=${2:-}
case "$env" in
  prod) echo "prod is deployed only by the deploy-prod project" >&2; exit 1 ;;
  staging-[1-3]) npx cdk deploy "shop-env-$env" --require-approval never --progress events ;;
  eph-pr-[0-9]*)
    [[ -n "$slot" ]] || { echo "ephemeral env $env needs a slot" >&2; exit 1; }
    npx cdk deploy "shop-env-$env" -c env="$env" -c slot="$slot" --require-approval never --progress events ;;
  *) echo "unknown env '$env'" >&2; exit 1 ;;
esac
