#!/usr/bin/env bash
# Fail only on tests that pass in stock Litefin but not here (upstream has failing tests of its own).
#   compare-tests.sh <upstream results> <our results>
set -euo pipefail
new=$(comm -13 <(grep '^FAIL' "$1" | sort) <(grep '^FAIL' "$2" | sort))
again=
while IFS= read -r file; do
    [ -n "$file" ] || continue
    # Some tests depend on timing: one more try, alone
    echo "Trying $file again"
    ok=1
    timeout 60 node --test-force-exit "$file" >/dev/null 2>&1 </dev/null || ok=0
    [ $ok = 1 ] || again+=$(grep -F "FAIL $file ::" <<<"$new")$'\n'
done < <(sed -E 's/^FAIL (.*) :: .*/\1/' <<<"$new" | sort -u)
if [ -n "$again" ]; then
    printf 'Broken by the LiteFinU changes:\n%s' "$again" >&2
    exit 1
fi
echo "No test fails here that passes in stock Litefin"
