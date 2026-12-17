#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only

set -euo pipefail

#---------------------------------------------
# MiroTalk LK Release Script
#
# Usage: scripts/release.sh 1.3.0
#
# Run it on an up-to-date main with CI green (see "Releasing" in
# docs/development.md). It sets the version in package.json and
# package-lock.json and turns CHANGELOG.md's [Unreleased] entries into the
# version's section, unless they're already done; checks everything; then
# asks before it commits, tags, pushes and publishes the GitHub release.
# Cancelled or stopped by a check, it puts the release files back as they were.
#---------------------------------------------

info()    { printf '✅ \033[32m[INFO]\033[0m %s\n' "$*"; }
warning() { printf '⚠️ \033[33m[WARNING]\033[0m %s\n' "$*"; }
error()   { printf '❌ \033[31m[ERROR]\033[0m %s\n' "$*" >&2; exit 1; }

VERSION="${1:-}"
TAG="v$VERSION"
RELEASE_FILES=(CHANGELOG.md package.json package-lock.json)

[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || error "Usage: $0 <version>, e.g. $0 1.3.0"

cd "$(dirname "$0")/.."

command -v gh >/dev/null || error "The GitHub CLI (gh) is needed: https://cli.github.com"
gh auth status >/dev/null 2>&1 || error "Sign in to the GitHub CLI first: gh auth login"

#---------------------------------------------
# Checks
#---------------------------------------------

[[ $(git branch --show-current) == main ]] || error "Releases are made from main."

git fetch --quiet --tags origin main
git merge-base --is-ancestor origin/main HEAD || error "main is behind origin/main: pull first."
if git rev-parse --quiet --verify "refs/tags/$TAG" >/dev/null; then
    error "The tag $TAG already exists."
fi

# Only the release files may have changes, so nothing unrelated slips into the release commit.
OTHER_CHANGES=$(git status --porcelain | grep -vE "^[ M][ M] (CHANGELOG\.md|package\.json|package-lock\.json)$" || true)
[[ -z $OTHER_CHANGES ]] || error "Commit or stash these changes first:"$'\n'"$OTHER_CHANGES"

# The newest release so far: this one must come after it, and its changelog link compares from it.
PREV_TAG=$(git tag --list 'v[0-9]*' --sort=-v:refname | head -n 1)
if [[ -n $PREV_TAG ]]; then
    [[ $(printf '%s\n' "${PREV_TAG#v}" "$VERSION" | sort -V | tail -n 1) == "$VERSION" ]] ||
        error "$VERSION isn't newer than the last release, $PREV_TAG."
fi

#---------------------------------------------
# Prepare the release files (put back as they were unless the release is committed)
#---------------------------------------------

BACKUP=$(mktemp -d)
cp "${RELEASE_FILES[@]}" "$BACKUP/"
restore() {
    for file in "${RELEASE_FILES[@]}"; do cp "$BACKUP/$file" "$file"; done
    rm -rf "$BACKUP"
}
trap restore EXIT

# The app reports this version (e.g. the Sentry release), so it must match the tag.
if [[ $(node -p "require('./package.json').version") != "$VERSION" ]]; then
    npm version "$VERSION" --no-git-tag-version --allow-same-version >/dev/null
    info "Set the version to $VERSION in package.json and package-lock.json."
fi

# The [Unreleased] entries become the version's section, under a new empty [Unreleased], and the links at the
# bottom follow: [Unreleased] compares from the new tag, the new version from the previous one.
if ! grep -q "^## \[$VERSION\] - " CHANGELOG.md; then
    UNRELEASED=$(awk '$0 == "## [Unreleased]" {f=1; next} /^## \[/ {f=0} f' CHANGELOG.md)
    [[ -n ${UNRELEASED//[[:space:]]/} ]] || error "CHANGELOG.md's [Unreleased] section is empty: nothing to release."
    [[ -n $PREV_TAG ]] || error "No previous release tag to compare from: prepare CHANGELOG.md by hand."
    awk -v v="$VERSION" -v d="$(date +%F)" -v prev="$PREV_TAG" '
        $0 == "## [Unreleased]" { print; print ""; print "## [" v "] - " d; next }
        /^\[Unreleased\]: / {
            repo = $2; sub(/\/compare\/.*/, "", repo)
            print "[Unreleased]: " repo "/compare/v" v "...HEAD"
            print "[" v "]: " repo "/compare/" prev "...v" v
            next
        }
        { print }
    ' CHANGELOG.md >"$BACKUP/CHANGELOG.new"
    cp "$BACKUP/CHANGELOG.new" CHANGELOG.md
    info "Moved CHANGELOG.md's [Unreleased] entries to [$VERSION] - $(date +%F)."
fi

#---------------------------------------------
# Check the release files
#---------------------------------------------

for file in package.json package-lock.json; do
    found=$(node -p "require('./$file').version")
    [[ $found == "$VERSION" ]] || error "$file says $found, not $VERSION."
done

grep -q "^## \[$VERSION\] - [0-9]\{4\}-[0-9]\{2\}-[0-9]\{2\}$" CHANGELOG.md ||
    error "CHANGELOG.md has no '## [$VERSION] - YYYY-MM-DD' section."
grep -q "^\[Unreleased\]: .*/compare/$TAG\.\.\.HEAD$" CHANGELOG.md ||
    error "CHANGELOG.md's [Unreleased] link should compare from $TAG."
grep -q "^\[$VERSION\]: " CHANGELOG.md || error "CHANGELOG.md has no [$VERSION] link at the bottom."

NOTES=$(awk -v heading="## [$VERSION]" 'index($0, heading) == 1 {f=1; next} /^## \[/ {f=0} f' CHANGELOG.md)
[[ -n ${NOTES//[[:space:]]/} ]] || error "CHANGELOG.md's [$VERSION] section is empty."

# CI must be green on what's already on GitHub; the release commit only touches the release files.
CI_SHA=$(git rev-parse origin/main)
CI_RESULTS=$(gh run list --commit "$CI_SHA" --json status,conclusion --jq '.[] | "\(.status) \(.conclusion)"')
if [[ -z $CI_RESULTS ]]; then
    warning "No CI run found for ${CI_SHA:0:7} (skipped with [skip ci]?): check the last one is green."
elif grep -qv "^completed success$" <<<"$CI_RESULTS"; then
    error "CI isn't green on ${CI_SHA:0:7} yet: gh run list --commit $CI_SHA"
else
    info "CI is green on ${CI_SHA:0:7}."
fi

#---------------------------------------------
# Release
#---------------------------------------------

echo
echo "Release notes for $TAG:"
echo "$NOTES"
echo
read -r -p "Commit, tag $TAG, push to origin and publish the GitHub release? [y/N] " answer
[[ $answer =~ ^[Yy]$ ]] || error "Cancelled; the release files are back as they were."

if git diff --quiet HEAD -- "${RELEASE_FILES[@]}"; then
    info "The release files are already committed."
else
    git commit --quiet -m "[mirotalk-lk] - docs(changelog): release $VERSION" -- "${RELEASE_FILES[@]}"
    info "Committed: [mirotalk-lk] - docs(changelog): release $VERSION"
fi
# Committed: keep the release files as they are now.
trap - EXIT
rm -rf "$BACKUP"

git tag "$TAG"
git push --atomic origin main "$TAG"
info "Pushed main and $TAG."

gh release create "$TAG" --verify-tag --title "$TAG" --notes "$NOTES"
info "Released $TAG: https://github.com/miroslavpejic85/mirotalk-lk/releases/tag/$TAG"
