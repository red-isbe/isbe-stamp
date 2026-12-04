#!/usr/bin/env bash
# Checks the attestations of a multi-arch image built to an OCI archive, before it is pushed:
# each platform (linux/amd64, linux/arm64) has an SBOM and a provenance; the provenance traces
# the build to the repository and the commit and carries no personal data (no email address, no
# GitHub event: Buildx runs with provenance-add-gha=false).
#   scripts/check-provenance.sh <image.tar|OCI layout dir> <commit> <repository URL>
# Needs jq and tar.
set -euo pipefail

source="${1:?usage: check-provenance.sh <oci archive or dir> <commit> <repository URL>}"
commit="${2:?usage: check-provenance.sh <oci archive or dir> <commit> <repository URL>}"
repository="${3:?usage: check-provenance.sh <oci archive or dir> <commit> <repository URL>}"

if [ -d "$source" ]; then
    dir="$source"
else
    dir="$(mktemp -d)"
    trap 'rm -rf "$dir"' EXIT
    tar -xf "$source" -C "$dir"
fi
failed=0
fail() {
    echo "FAIL: $*" >&2
    failed=1
}
blob() { printf '%s/blobs/%s' "$dir" "${1/://}"; }

# The OCI layout points to the multi-arch index.
index="$(blob "$(jq -r '.manifests[0].digest' "$dir/index.json")")"
for platform in linux/amd64 linux/arm64; do
    echo "--- ${platform}"
    image="$(jq -r --arg os "${platform%%/*}" --arg arch "${platform#*/}" \
        '.manifests[] | select(.platform.os == $os and .platform.architecture == $arch) | .digest' "$index")"
    if [ -z "$image" ]; then
        fail "no ${platform} image"
        continue
    fi
    attestation="$(jq -r --arg image "$image" \
        '.manifests[] | select(.annotations["vnd.docker.reference.digest"] == $image) | .digest' "$index")"
    if [ -z "$attestation" ]; then
        fail "${platform} has no attestations"
        continue
    fi
    statement() {
        jq -r --arg type "$1" '.layers[] | select(.annotations["in-toto.io/predicate-type"] | startswith($type)) | .digest' \
            "$(blob "$attestation")" | head -n 1
    }
    sbom="$(statement 'https://spdx.dev/Document')"
    provenance="$(statement 'https://slsa.dev/provenance/')"
    if [ -n "$sbom" ]; then
        echo "SBOM: $(jq '.predicate.packages | length' "$(blob "$sbom")") packages"
    else
        fail "${platform} has no SBOM"
    fi
    if [ -z "$provenance" ]; then
        fail "${platform} has no provenance"
        continue
    fi
    file="$(blob "$provenance")"
    if [ "$(jq '[.. | objects | select(has("github_event_payload"))] | length' "$file")" -gt 0 ]; then
        fail "${platform}: the provenance carries the GitHub event (set provenance-add-gha=false on the builder)"
    fi
    emails="$(grep -oE '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}' "$file" | sort -u || true)"
    if [ -n "$emails" ]; then
        fail "${platform}: the provenance has email addresses: $(tr '\n' ' ' <<< "$emails")"
    fi
    if grep -qF "$commit" "$file"; then echo "provenance: commit ${commit}"; else fail "${platform}: the provenance does not name the commit"; fi
    if grep -qF "$repository" "$file"; then echo "provenance: ${repository}"; else fail "${platform}: the provenance does not name the repository"; fi
done

if [ "$failed" -ne 0 ]; then
    echo 'Provenance check failed.' >&2
    exit 1
fi
echo 'Provenance check passed: SBOM and provenance on both platforms, traced to the commit, no personal data.'
