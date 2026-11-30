#!/usr/bin/env bash
# Usage: deploy-release.sh <shared|staging|prod>
# One stage of an infrastructure release. The release workflow runs them in order:
# shared, then every staging environment, then prod after staging passed its smoke tests.
set -euo pipefail
case "${1:-}" in
  shared)  stacks=(shop-shared) ;;
  staging) stacks=(shop-env-staging-1 shop-env-staging-2 shop-env-staging-3) ;;
  prod)    stacks=(shop-env-prod) ;;
  *) echo "unknown release stage '${1:-}'" >&2; exit 1 ;;
esac
npx cdk deploy "${stacks[@]}" --concurrency 3 --require-approval never --progress events
