#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
export NODE_ENV=test
node --test --test-concurrency=1 \
  test/unit/recoveryReviewRegistry.test.js test/unit/loginObservation.test.js test/unit/appVersionPolicy.test.js \
  test/unit/crawlerValidation.test.js test/unit/journeyTiming.test.js
(cd deploy/wallet-journey && python3 -B -m unittest test_observer test_guard test_ops_report test_login_report)
./node_modules/.bin/prisma generate
node --test --test-concurrency=1 \
  test/unit/authMiddlewareErrors.test.js test/unit/emailOtpLogin.test.js \
  test/unit/emailOtpHttp.test.js test/unit/web3authLogin.test.js test/unit/ssoHandoff.test.js
export PG_BIN="${PG_BIN:-$(pg_config --bindir)}"
bash test/account-transfer/run.sh node test/account-transfer/session-guard.cjs
bash test/account-transfer/run.sh node test/account-transfer/execute-http.cjs --manual
bash test/account-transfer/run.sh node test/account-transfer/execute-http.cjs
python3 deploy/api-cutover/test-release-audit.py
