#!/usr/bin/env bash
# Run every test file on its own and write one sorted line per result.
#   run-tests.sh <source tree> <output file>
# Each file gets its own process that is made to exit: some upstream tests leave
# timers open, and a plain "npm test" then never ends.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=$(realpath -m "$2")
export REPORTER="$here/failures-reporter.mjs"
one() {
    local res code=0
    res=$(timeout 30 node --test-force-exit \
        --test-reporter="$REPORTER" "$1" 2>/dev/null </dev/null) || code=$?
    printf '%s\n' "$res" | grep -aE '^(ok|FAIL) ' || true
    # Crashed, timed out, or failed without naming a test
    if [ "$code" != 0 ] && ! grep -q '^FAIL ' <<<"$res"; then echo "FAIL $1 :: (did not finish)"; fi
}
export -f one
cd "$1"
printf '%s\0' tests/*.test.js | xargs -0 -P "${JOBS:-4}" -I{} bash -c 'one "$1"' _ {} | sort > "$out"
echo "$1: $(grep -c '^ok' "$out") passed, $(grep -c '^FAIL' "$out" || true) failed"
