#!/bin/sh
# One markdown table row per platform of an image: its compressed size (the config and every layer, as a registry
# stores them: what a pull downloads) and what the image says it is (the dev.tuanm.prime.* labels).
#
#   image-report.sh <label> registry <repo@sha256:digest>   an image in a registry, through 'docker buildx imagetools'
#   image-report.sh <label> oci <dir>                         an OCI image layout on disk (buildx --output type=oci, extracted)
#
# Needs jq. Prints rows only; the caller prints the table header. IMAGETOOLS=<program> replaces the registry client
# (it is called as `<program> raw <ref>` for a manifest and `<program> config <ref>` for the image configuration).
set -eu

[ "$#" -eq 3 ] || { echo "usage: $0 <label> registry <repo@digest> | $0 <label> oci <dir>" >&2; exit 2; }
label=$1
mode=$2
where=$3

imagetools() {
  if [ -n "${IMAGETOOLS:-}" ]; then
    "$IMAGETOOLS" "$@"
  elif [ "$1" = raw ]; then
    docker buildx imagetools inspect --raw "$2"
  else
    docker buildx imagetools inspect --format '{{json .Image}}' "$2"
  fi
}

case "$mode" in
  oci)
    # A layout has the manifests in index.json and the blobs by digest.
    roots() { jq -r '.manifests[].digest' "$where/index.json"; }
    manifest() { cat "$where/blobs/sha256/${1#sha256:}"; }
    # $1 = the manifest's digest, $2 = the digest of its config blob
    config() { cat "$where/blobs/sha256/${2#sha256:}"; }
    ;;
  registry)
    repo=${where%@*}
    roots() { echo "${where#*@}"; }
    manifest() { imagetools raw "$repo@$1"; }
    config() { imagetools config "$repo@$1"; }
    ;;
  *) echo "unknown mode: $mode" >&2; exit 2 ;;
esac

# An index lists manifests (and attestations, whose platform is unknown/unknown: skipped); an image manifest has layers.
walk() {
  doc=$(manifest "$1")
  if [ "$(printf '%s' "$doc" | jq -r 'has("manifests")')" = true ]; then
    printf '%s' "$doc" | jq -r '.manifests[] | select(.platform.architecture != "unknown") | .digest' |
      while read -r child; do walk "$child"; done
    return
  fi
  bytes=$(printf '%s' "$doc" | jq '[.config.size, (.layers[].size)] | add')
  layers=$(printf '%s' "$doc" | jq '.layers | length')
  info=$(config "$1" "$(printf '%s' "$doc" | jq -r '.config.digest')" |
    jq -r '[.os + "/" + .architecture, (.config.Labels["dev.tuanm.prime.space.variant"] // "-"), (.config.Labels["dev.tuanm.prime.version"] // "-")] | @tsv')
  printf '%s\t%s\t%s\n' "$info" "$bytes" "$layers"
}

# Collected first: a layout or a registry that gives nothing is an error, not an empty report.
rows=$(for root in $(roots); do walk "$root"; done)
[ -n "$rows" ] || { echo "image-report: no image found in $where" >&2; exit 1; }
printf '%s\n' "$rows" |
  while IFS="$(printf '\t')" read -r platform variant version bytes layers; do
    mib=$(awk -v b="$bytes" 'BEGIN { printf "%.1f", b / 1048576 }')
    echo "| $label | $platform | $variant | $version | $mib MiB | $bytes | $layers |"
  done
