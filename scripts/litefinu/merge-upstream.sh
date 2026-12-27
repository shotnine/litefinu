#!/usr/bin/env bash
# Put an official Litefin release under the LiteFinU changes on the current branch.
#   merge-upstream.sh v2.14.0 [revision]
# A revision above 0 is a LiteFinU fix on the same Litefin. The TV needs a higher version
# for it that stays below the next Litefin: 2.13.0 fix 1 = 2.13.1, Litefin 2.13.1 = 2.13.100.
# Leaves HEAD (detached) on the commit to build. The branch itself is not moved:
# the result is a single commit on top of it, which only the release tag points to.
# To fix a conflict for good, merge the release into main by hand and push that.
set -euo pipefail
tag=$1
revision=${2:-0}
here=$(cd "$(dirname "$0")" && pwd)
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Not a release tag: $tag" >&2; exit 2; }
[[ $revision =~ ^[0-9]{1,2}$ ]] || { echo "Not a revision (0-99): $revision" >&2; exit 2; }
IFS=. read -r major minor patch <<<"${tag#v}"
version="$major.$minor.$((patch * 100 + 10#$revision))"

# Commit the version on top of HEAD when it is not Litefin's own
set_version() {
    [ "$version" != "${tag#v}" ] || return 0
    sed -i "s/version=\"${tag#v}\" viewmodes/version=\"$version\" viewmodes/" config.xml
    sed -i "s/^    \"version\": \"${tag#v}\"/    \"version\": \"$version\"/" package.json
    grep -qF "version=\"$version\" viewmodes" config.xml && grep -qF "\"version\": \"$version\"" package.json ||
        { echo "Could not set version $version" >&2; exit 1; }
    git add config.xml package.json
    git reset --quiet --hard "$(git commit-tree "$(git write-tree)" -p HEAD -m "LiteFinU $version")"
}

git fetch --quiet --no-tags https://github.com/MoazSalem/litefin "+refs/tags/$tag:refs/upstream/$tag"
theirs=$(git rev-parse "refs/upstream/$tag^{commit}")
base=$(git rev-parse HEAD)
git checkout --quiet --detach

if git merge-base --is-ancestor "$theirs" HEAD; then
    set_version
    echo "$tag is already merged; version $version"
    exit 0
fi

git merge --no-commit --no-ff "$theirs" || true
git rev-parse --quiet --verify MERGE_HEAD >/dev/null || { echo "The merge did not start" >&2; exit 1; }

# The version line always conflicts: take theirs and put our identity back
git show "$theirs:config.xml" > config.xml
node "$here/rebrand-config.mjs"
git add config.xml

# Keep our workflows: theirs publish Litefin, and Actions may not push changes to them
git rm -rfq --ignore-unmatch --cached .github/workflows
rm -rf .github/workflows
git checkout "$base" -- .github/workflows

if conflicts=$(git diff --name-only --diff-filter=U) && [ -n "$conflicts" ]; then
    echo "::error::Litefin $tag and the LiteFinU changes both touched: $(echo $conflicts)" >&2
    exit 1
fi

commit=$(git commit-tree "$(git write-tree)" -p "$base" -m "Update to Litefin $tag" -m "Upstream commit $theirs")
git merge --quit
git reset --quiet --hard "$commit"
set_version
echo "Merged $tag as $commit; version $version"
