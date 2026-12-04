#!/usr/bin/env bash
# Scans an image for known vulnerabilities with Trivy and fails on any HIGH or CRITICAL one
# that has a fix available (in the OS packages or in node_modules). Every finding is listed
# first, whatever its severity, so the log shows the whole picture.
#   scripts/scan-vulnerabilities.sh <local image> [<platform>]
# Needs docker; Trivy runs from its image, pinned by digest. TRIVY_CACHE_DIR keeps its database
# between runs (default: a temporary folder).
set -euo pipefail

image="${1:?usage: scan-vulnerabilities.sh <image> [<platform>]}"
platform="${2:-}"

TRIVY_IMAGE='aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36'
cache="${TRIVY_CACHE_DIR:-$(mktemp -d)}"
mkdir -p "$cache"

trivy() {
    docker run --rm \
        -v /var/run/docker.sock:/var/run/docker.sock \
        -v "${cache}:/root/.cache" \
        "$TRIVY_IMAGE" image --quiet --scanners vuln --pkg-types os,library \
        ${platform:+--platform "$platform"} "$@" "$image"
}

echo "--- vulnerabilities in ${image}${platform:+ (${platform})}, all severities"
trivy --format table --exit-code 0

echo "--- gate: HIGH or CRITICAL with a fix available"
if ! trivy --format table --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1; then
    echo "FAIL: ${image}${platform:+ (${platform})} has HIGH or CRITICAL vulnerabilities with a fix available" >&2
    exit 1
fi
echo "Vulnerability gate passed: no fixable HIGH or CRITICAL vulnerabilities."
