#!/usr/bin/env bash
# Usage: destroy-env.sh <eph-pr-n> <slot>   Only ephemeral envs can be destroyed.
set -euo pipefail
env=$1 slot=$2
[[ "$env" == eph-pr-* ]] || { echo "refusing to destroy non-ephemeral env '$env'" >&2; exit 1; }
npx cdk destroy "shop-env-$env" -c env="$env" -c slot="$slot" --force
