#!/usr/bin/env bash
# Writes a redacted `cdk diff` of all stacks to cdk-diff.txt. Fails if cdk diff itself errors.
set -euo pipefail
dir=$(dirname "$0")
status=0
npx cdk diff --all --method=template --no-color > cdk-diff.raw 2>&1 || status=$?
"$dir/redact.sh" < cdk-diff.raw > cdk-diff.txt
rm -f cdk-diff.raw
tail -c 60000 cdk-diff.txt
exit "$status"
