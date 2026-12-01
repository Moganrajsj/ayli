#!/usr/bin/env bash
set -euo pipefail
npm ci
npm run typecheck
npx vinext check
npx vinext init --platform=cloudflare --name ayli-staging --cdn-cache=none --data-cache=none --image-optimization=none
npm run build:vinext
# Review generated configuration and lockfile before committing.
# Deployment is intentionally not automatic.
