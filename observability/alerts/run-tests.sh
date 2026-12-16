#!/bin/sh
# Check and unit-test the alert rules with promtool (a local binary, or the prom/prometheus image), then, with
# NS_TEST_CORE=<core tree with node_modules>, check that every application metric name exists in that core.
set -eu
cd "$(dirname "$0")"
if command -v promtool >/dev/null 2>&1; then
  promtool check rules multitenant.rules.yml && promtool test rules multitenant.rules.test.yml
else
  img=prom/prometheus:v3.5.0
  docker run --rm -v "$PWD:/r" -w /r --entrypoint promtool $img check rules multitenant.rules.yml
  docker run --rm -v "$PWD:/r" -w /r --entrypoint promtool $img test rules multitenant.rules.test.yml
fi
if [ -n "${NS_TEST_CORE:-}" ]; then
  node names-check.js "$NS_TEST_CORE"
else
  echo 'SKIPPED names-check: NS_TEST_CORE unset (metric names not checked against core)'
fi
