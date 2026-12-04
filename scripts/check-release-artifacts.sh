#!/usr/bin/env bash
# Checks what a release distributes before anything is published: the committed tree, the
# archive and the image. Fails on a secret (gitleaks, rules in .gitleaks.toml), on a private or
# developer file, and on a trace of a development or local environment.
#   scripts/check-release-artifacts.sh <isbe-stamp-<version>.zip> <local image>
# Needs docker, unzip and git; gitleaks runs from its image.
set -euo pipefail

zip="${1:?usage: check-release-artifacts.sh <archive.zip> <image>}"
image="${2:?usage: check-release-artifacts.sh <archive.zip> <image>}"

GITLEAKS_IMAGE='ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f'
repo="$(git rev-parse --show-toplevel)"
work="$(mktemp -d)"
trap 'rm -rf "$work"; [ -n "${container:-}" ] && docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
failed=0

fail() {
    echo "FAIL: $*" >&2
    failed=1
}

# gitleaks over a directory (not a git history), with this repository's rules.
scan_secrets() {
    local label="$1" dir="$2"
    echo "--- secrets: ${label}"
    if ! docker run --rm -v "${dir}:/scan:ro" -v "${repo}/.gitleaks.toml:/gitleaks.toml:ro" "$GITLEAKS_IMAGE" \
        dir --redact --no-banner --config /gitleaks.toml /scan; then
        fail "gitleaks found secrets in ${label}"
    fi
}

# Files that are private or only for developers: never in an archive or an image.
FORBIDDEN_PATHS='(^|/)(\.env[^/]*|[^/]*\.env|[^/]*\.keystore\.json|[^/]*\.token|[^/]*\.password|local-secrets[^/]*|local-notes|data|test|coverage|\.git|\.github|\.githooks|\.gitleaks\.toml|docker-compose\.dev\.yml|development\.md|CONTRIBUTING\.md|[^/]*\.db|[^/]*\.pem|[^/]*\.key|id_[a-z0-9]+)(/|$)'
# .env.example and deploy/*.env.example are the configuration examples an entity needs.
ALLOWED_PATHS='(^|/)(\.env\.example|[a-z]+\.env\.example)$'

check_paths() {
    local label="$1" list="$2"
    echo "--- private or developer files: ${label}"
    local hits
    hits="$(grep -E "$FORBIDDEN_PATHS" "$list" | grep -vE "$ALLOWED_PATHS" || true)"
    if [ -n "$hits" ]; then
        echo "$hits" >&2
        fail "private or developer files in ${label}"
    fi
}

# Traces of a development or local network: they belong in docs/development.md or local-notes/.
INTERNAL_MARKERS='host\.docker\.internal|127\.0\.0\.1:8545|localhost:8545|local-notes|local-secrets-role|@alastria\.io'

check_markers() {
    local label="$1" dir="$2"
    echo "--- internal references: ${label}"
    local hits
    hits="$(grep -rInE "$INTERNAL_MARKERS" "$dir" --exclude-dir=node_modules || true)"
    if [ -n "$hits" ]; then
        echo "$hits" >&2
        fail "internal references in ${label}"
    fi
}

# 1. The committed tree the archive is cut from (HEAD, without history).
mkdir -p "$work/tree"
git -C "$repo" archive HEAD | tar -x -C "$work/tree"
scan_secrets 'committed tree' "$work/tree"

# 2. The archive.
mkdir -p "$work/zip"
unzip -q "$zip" -d "$work/zip"
(cd "$work/zip" && find . -mindepth 1 | sed 's|^\./[^/]*/||') > "$work/zip.list"
check_paths 'archive' "$work/zip.list"
scan_secrets 'archive' "$work/zip"
check_markers 'archive' "$work/zip"

# 3. The image: its files, its configuration and the commands that built its layers.
container="$(docker create "$image")"
mkdir -p "$work/image"
docker export "$container" | tar -x -C "$work/image" --exclude='dev/*' --exclude='proc/*' --exclude='sys/*' 2>/dev/null || true
if [ ! -f "$work/image/app/dist/main.js" ]; then
    fail "could not read the image's files (no /app/dist/main.js)"
fi
# node_modules comes from the public npm registry (package-lock.json): its own test and data
# folders are not ours, so only Stamp's files are checked by name.
(cd "$work/image/app" && find . -mindepth 1 -path ./node_modules -prune -o -print | sed 's|^\./||') > "$work/image.list"
check_paths 'image /app' "$work/image.list"
if [ -n "$(find "$work/image/data" -mindepth 1 2>/dev/null)" ]; then
    fail 'the image ships files in /data: the local record must start empty'
fi
mkdir -p "$work/image-app"
(cd "$work/image/app" && tar -c --exclude=node_modules .) | tar -x -C "$work/image-app"
scan_secrets 'image /app (without node_modules)' "$work/image-app"
check_markers 'image /app' "$work/image/app"

echo "--- image configuration and history: ${image}"
config="$(docker image inspect "$image" --format '{{json .Config.Env}}')"
if echo "$config" | grep -iqE '"[A-Z_]*(TOKEN|PASSWORD|SECRET|PRIVATE_KEY|MNEMONIC)[A-Z_]*=[^"]+'; then
    echo "$config" >&2
    fail 'the image sets a secret-looking environment variable'
fi
history="$(docker image history --no-trunc --format '{{.CreatedBy}}' "$image")"
if echo "$history" | grep -iqE '(TOKEN|PASSWORD|SECRET|PRIVATE_KEY|MNEMONIC)[A-Z_]*=[^ ]+'; then
    fail 'a build step of the image carries a secret-looking value'
fi
if echo "$history" | grep -qE "$INTERNAL_MARKERS"; then
    fail 'a build step of the image refers to a development environment'
fi

if [ "$failed" -ne 0 ]; then
    echo 'Release artifacts check failed.' >&2
    exit 1
fi
echo 'Release artifacts check passed: no secrets, private files or internal references.'
