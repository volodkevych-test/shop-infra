#!/usr/bin/env bash
# Filter: replaces anything that looks like an AWS account id. Use before posting text to GitHub.
set -euo pipefail
sed -E 's/[0-9]{12}/<account>/g'
