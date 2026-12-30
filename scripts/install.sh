#!/bin/sh
set -e

# GJC Coding Agent Installer (standalone binary, no Bun required)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh -s -- --channel nightly
#   curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh -s -- --ref v0.15.0
#   sh scripts/install.sh --dev
#
# Options:
#   --channel <stable|nightly>  Release channel (default: stable)
#   --ref <tag> / -r <tag>      Exact GitHub release tag (binary assets required)
#   --binary                    Explicit binary install (default; no-op alias)
#   --source                    Development/source install via an existing Bun
#   --dev                      Build and install the current checkout via Bun (local only)
#   -h, --help                  Show this help
#
# Bun is never detected, installed, or invoked on the default path.
# --source requires a preinstalled Bun and never downloads one.
# --dev requires an on-disk GJC checkout and a preinstalled Bun.

REPO="Yeachan-Heo/gajae-code"
PACKAGE="@gajae-code/coding-agent"
INSTALL_DIR="${GJC_INSTALL_DIR:-$HOME/.local/bin}"
GITHUB_API="${GJC_GITHUB_API:-https://api.github.com}"
GITHUB_RELEASES="${GJC_GITHUB_RELEASES:-https://github.com/${REPO}/releases/download}"
MIN_BUN_VERSION="1.3.14"
BINARY_SHA256_ASSET="gajae-release-binaries.sha256"
BINARY_MANIFEST_ASSET="gajae-release-binaries-v1.json"

MODE="binary"
CHANNEL="stable"
REF=""
TMP_FILES=""
LOCK_FILE=""
LOCK_NONCE=""
LOCK_RECLAIM_CLAIM=""
TRANSITION_LOCK_FILE=""
TRANSITION_LOCK_CONTENT=""
AUTH_HDR=""
BACKUP_PATH=""
DEST_PATH=""
SOURCE_CLONE_DIR=""
DEV_REPO_ROOT=""
DEV_REQUESTED=0
SOURCE_REQUESTED=0
BINARY_REQUESTED=0

usage() {
    cat <<'EOF'
GJC installer — standalone binary (Bun is not required)

Usage:
  curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh
  sh install.sh [--channel stable|nightly] [--ref <tag>]
  sh install.sh --source [--ref <tag>]
  sh scripts/install.sh --dev

Options:
  --channel <stable|nightly>  GitHub release channel (default: stable)
  --ref <tag>, -r <tag>       Exact GitHub release tag
  --binary                    Install the prebuilt binary (default)
  --source                    Source/development install; requires existing Bun
  --dev                      Build and install the current checkout via Bun (local only)
  -h, --help                  Show this help

Environment:
  GJC_INSTALL_DIR             Install directory (default: ~/.local/bin)
  GITHUB_TOKEN / GH_TOKEN     Optional GitHub API token (rate limits)
EOF
}

die() {
    echo "$*" >&2
    exit 1
}

# Never execute a pre-existing destination binary with elevated authority when
# a less-privileged principal can modify it (the file itself or its directory).
existing_path_is_trusted_for_elevated_exec() {
    path="$1"
    [ -e "$path" ] || return 1
    [ -h "$path" ] && return 1
    if [ ! -f "$path" ] && [ ! -d "$path" ]; then
        return 1
    fi
    metadata=$(ls -lnd "$path" 2>/dev/null) || return 1
    mode=$(printf '%s\n' "$metadata" | awk '{print $1}')
    owner=$(printf '%s\n' "$metadata" | awk '{print $3}')
    [ "$owner" = "0" ] || return 1
    case "$mode" in
        *+) return 1 ;;
    esac
    case "$mode" in
        ?????w*|????????w*) return 1 ;;
    esac
    return 0
}

assert_trusted_existing_runtime() {
    path="$1"
    [ -n "$path" ] || return 0
    [ "$(id -u)" -eq 0 ] || return 0
    if ! existing_path_is_trusted_for_elevated_exec "$path"; then
        die "Refusing to execute existing gjc runtime at ${path}: destination is modifiable by a less-privileged principal under an elevated install."
    fi
    dir=$(dirname "$path")
    if ! existing_path_is_trusted_for_elevated_exec "$dir"; then
        die "Refusing to execute existing gjc runtime at ${path}: containing directory is modifiable by a less-privileged principal under an elevated install."
    fi
    return 0
}

release_install_lock() {
    if [ -n "$LOCK_FILE" ] && [ -f "$LOCK_FILE" ]; then
        owner=""
        nonce=""
        read owner nonce < "$LOCK_FILE" || true
        if [ "$owner" = "$$" ] && [ -n "$LOCK_NONCE" ] && [ "$nonce" = "$LOCK_NONCE" ]; then
            rm -f "$LOCK_FILE"
        fi
    fi
    if [ -n "$LOCK_RECLAIM_CLAIM" ] && [ -f "$LOCK_RECLAIM_CLAIM" ]; then
        reclaim_owner=""
        read reclaim_owner _ < "$LOCK_RECLAIM_CLAIM" || true
        if [ "$reclaim_owner" = "$$" ]; then
            rm -f "$LOCK_RECLAIM_CLAIM"
        fi
    fi
    LOCK_FILE=""
    LOCK_NONCE=""
    LOCK_RECLAIM_CLAIM=""
}

cleanup() {
    old_status=$?
    if [ -n "$TMP_FILES" ]; then
        printf '%s\n' "$TMP_FILES" | while IFS= read -r tmp_file; do
            [ -n "$tmp_file" ] || continue
            rm -f "$tmp_file"
        done || true
    fi
    release_telegram_daemon_transition_lock
    release_install_lock
    if [ -n "$SOURCE_CLONE_DIR" ] && [ -d "$SOURCE_CLONE_DIR" ]; then
        rm -rf "$SOURCE_CLONE_DIR"
    fi

    return 0
}

trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM
trap 'cleanup; exit 129' HUP

remember_tmp() {
    TMP_FILES="${TMP_FILES}$1
"
}
exclusive_tmp() {
    prefix="$1"
    dir="${2:-$INSTALL_DIR}"
    mkdir -p "$dir"
    LAST_EXCLUSIVE_TMP=$(mktemp "${dir}/${prefix}.XXXXXX")
    if [ -h "$LAST_EXCLUSIVE_TMP" ]; then
        rm -f "$LAST_EXCLUSIVE_TMP"
        die "Refusing to write through a symlink at $LAST_EXCLUSIVE_TMP"
    fi
    remember_tmp "$LAST_EXCLUSIVE_TMP"
}


is_safe_tag() {
    case "$1" in
        v[A-Za-z0-9]*)
            rest="${1#v}"
            stripped=$(printf '%s' "$rest" | tr -d 'A-Za-z0-9._-')
            [ -z "$stripped" ]
            return $?
            ;;
        *)
            return 1
            ;;
    esac
}

is_stable_release_tag() {
    printf '%s' "$1" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$'
}

is_nightly_release_tag() {
    printf '%s' "$1" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]+\.[0-9]+\.g[0-9a-f]+$'
}

is_release_tag() {
    is_stable_release_tag "$1" || is_nightly_release_tag "$1"
}

is_safe_channel() {
    [ "$1" = "stable" ] || [ "$1" = "nightly" ]
}

has_bun() {
    command -v bun >/dev/null 2>&1
}

require_dev_checkout() {
    case "$0" in
        */scripts/install.sh | scripts/install.sh)
            ;;
        *)
            die "--dev requires running the on-disk scripts/install.sh from a GJC checkout; piped installers cannot use --dev."
            ;;
    esac

    script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd) ||
        die "--dev could not resolve the on-disk installer path."
    DEV_REPO_ROOT=$(CDPATH= cd -- "$script_dir/.." 2>/dev/null && pwd) ||
        die "--dev could not resolve the GJC checkout root."

    if [ ! -f "$script_dir/install.sh" ] || \
        [ ! -f "$DEV_REPO_ROOT/package.json" ] || \
        [ ! -f "$DEV_REPO_ROOT/bun.lock" ] || \
        [ ! -f "$DEV_REPO_ROOT/packages/coding-agent/package.json" ]; then
        die "--dev requires a GJC checkout containing scripts/install.sh, package.json, bun.lock, and packages/coding-agent/package.json."
    fi
}

has_git() {
    command -v git >/dev/null 2>&1
}

has_git_lfs() {
    command -v git-lfs >/dev/null 2>&1
}


trusted_github_url() {
    case "$1" in
        https://api.github.com/* | https://github.com/*) return 0 ;;
        *) return 1 ;;
    esac
}

require_official_github_origins() {
    api=$(printf '%s' "$GITHUB_API" | sed 's:/*$::')
    releases=$(printf '%s' "$GITHUB_RELEASES" | sed 's:/*$::')
    expected_releases="https://github.com/${REPO}/releases/download"
    if [ "$api" != "https://api.github.com" ]; then
        die "GJC_GITHUB_API must be https://api.github.com (got ${GITHUB_API})."
    fi
    if [ "$releases" != "$expected_releases" ]; then
        die "GJC_GITHUB_RELEASES must be ${expected_releases} (got ${GITHUB_RELEASES})."
    fi
}

prepare_github_auth_header() {
    token="$1"
    exclusive_tmp "gjc.curlhdr" "${TMPDIR:-/tmp}"
    AUTH_HDR="$LAST_EXCLUSIVE_TMP"
    old_umask=$(umask)
    umask 077
    printf 'Authorization: Bearer %s\n' "$token" > "$AUTH_HDR"
    umask "$old_umask"
}

curl_github() {
    url="$1"
    out="$2"
    token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
    if [ -n "$token" ] && trusted_github_url "$url"; then
        prepare_github_auth_header "$token"
        curl -fsSL --retry 3 --retry-delay 1 \
            -A "gjc-install" \
            -H "Accept: application/vnd.github+json" \
            -H "X-GitHub-Api-Version: 2022-11-28" \
            -H "@${AUTH_HDR}" \
            -o "$out" "$url"
    else
        curl -fsSL --retry 3 --retry-delay 1 \
            -A "gjc-install" \
            -H "Accept: application/vnd.github+json" \
            -H "X-GitHub-Api-Version: 2022-11-28" \
            -o "$out" "$url"
    fi
}

# api.github.com allows only 60 unauthenticated requests/hour per IP, and a
# shared/NAT'd host can arrive with that budget already spent. The github.com
# web route 302s /releases/latest to /releases/tag/<tag> without touching the
# API limit, and it is the same origin the binaries download from.
resolve_stable_tag_via_web() {
    location=$(curl -fsSL -o /dev/null -w '%{url_effective}' \
        -A "gjc-install" \
        --retry 3 --retry-delay 1 \
        "https://github.com/${REPO}/releases/latest" 2>/dev/null) || return 1
    case "$location" in
        "https://github.com/${REPO}/releases/tag/"*) ;;
        *) return 1 ;;
    esac
    tag=${location#"https://github.com/${REPO}/releases/tag/"}
    case "$tag" in
        */* | "") return 1 ;;
    esac
    is_stable_release_tag "$tag" || return 1
    printf '%s' "$tag"
}

curl_github_status() {
    url="$1"
    out="$2"
    token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
    if [ -n "$token" ] && trusted_github_url "$url"; then
        prepare_github_auth_header "$token"
        curl -sSL --retry 3 --retry-delay 1 \
            -A "gjc-install" \
            -H "Accept: application/vnd.github+json" \
            -H "X-GitHub-Api-Version: 2022-11-28" \
            -H "@${AUTH_HDR}" \
            -o "$out" -w "%{http_code}" "$url"
    else
        curl -sSL --retry 3 --retry-delay 1 \
            -A "gjc-install" \
            -H "Accept: application/vnd.github+json" \
            -H "X-GitHub-Api-Version: 2022-11-28" \
            -o "$out" -w "%{http_code}" "$url"
    fi
}

curl_github_optional() {
    url="$1"
    out="$2"
    token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
    if [ -n "$token" ] && trusted_github_url "$url"; then
        prepare_github_auth_header "$token"
        curl -sSL --retry 2 --retry-delay 1 \
            -A "gjc-install" \
            -H "Accept: application/octet-stream" \
            -H "@${AUTH_HDR}" \
            -o "$out" -w "%{http_code}" "$url"
    else
        curl -sSL --retry 2 --retry-delay 1 \
            -A "gjc-install" \
            -H "Accept: application/octet-stream" \
            -o "$out" -w "%{http_code}" "$url"
    fi
}

extract_json_string() {
    json_file="$1"
    key="$2"
    # Constrained extractor: first "key": "value" whose value matches the
    # allowed charset. Rejects path traversal and shell metacharacters.
    tr -d '\r' < "$json_file" | awk -v key="$key" '
        BEGIN { pat = "\"" key "\"[[:space:]]*:[[:space:]]*\"" }
        {
            line = $0
            while (match(line, "\"" key "\"[ \t]*:[ \t]*\"[^\"]*\"")) {
                s = substr(line, RSTART, RLENGTH)
                sub(/^[^"]*\"[^\"]*\"[ \t]*:[ \t]*\"/, "", s)
                sub(/\"$/, "", s)
                print s
                exit
            }
        }
    '
}


pick_nightly_tag() {
    json_file="$1"
    # Split compact GitHub arrays so each field can be inspected independently.
    tr -d '\r' < "$json_file" | sed 's/[{,]/&\n/g' | awk '
        BEGIN { tag=""; draft=""; pre="" }
        {
            if ($0 ~ /\{/) { tag=""; draft=""; pre="" }
            if (match($0, /"tag_name"[ \t]*:[ \t]*"[^"]+"/)) {
                s = substr($0, RSTART, RLENGTH)
                sub(/^"tag_name"[ \t]*:[ \t]*"/, "", s)
                sub(/"$/, "", s)
                tag = s
            }
            if ($0 ~ /"draft"[ \t]*:[ \t]*true/) draft = "1"
            if ($0 ~ /"draft"[ \t]*:[ \t]*false/) draft = "0"
            if ($0 ~ /"prerelease"[ \t]*:[ \t]*true/) pre = "1"
            if ($0 ~ /"prerelease"[ \t]*:[ \t]*false/) pre = "0"
            if ($0 ~ /\}/) {
                if (pre == "1" && draft != "1" && tag ~ /-nightly\.[0-9]+\.[0-9]+\.g[0-9a-f]+$/) {
                    print tag
                    exit
                }
                tag=""; draft=""; pre=""
            }
        }
    '
}

file_sha256() {
    f="$1"
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$f" | awk '{print $1}'
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$f" | awk '{print $1}'
    elif command -v openssl >/dev/null 2>&1; then
        openssl dgst -sha256 "$f" | awk '{print $NF}'
    else
        die "Need sha256sum, shasum, or openssl to verify the downloaded binary"
    fi
}

lookup_checksum() {
    sums_file="$1"
    asset_name="$2"
    awk -v name="$asset_name" '
        $2 == name || $2 == ("*" name) || $2 == ("./" name) {
            print $1
            exit
        }
    ' "$sums_file"
}

version_ge() {
    current="$1"
    minimum="$2"

    current_major="${current%%.*}"
    current_rest="${current#*.}"
    current_minor="${current_rest%%.*}"
    current_patch="${current_rest#*.}"
    current_patch="${current_patch%%.*}"

    minimum_major="${minimum%%.*}"
    minimum_rest="${minimum#*.}"
    minimum_minor="${minimum_rest%%.*}"
    minimum_patch="${minimum_rest#*.}"
    minimum_patch="${minimum_patch%%.*}"

    if [ "$current_major" -ne "$minimum_major" ]; then
        [ "$current_major" -gt "$minimum_major" ]
        return $?
    fi

    if [ "$current_minor" -ne "$minimum_minor" ]; then
        [ "$current_minor" -gt "$minimum_minor" ]
        return $?
    fi

    [ "$current_patch" -ge "$minimum_patch" ]
}

require_bun_version() {
    version_raw=$(bun --version 2>/dev/null || true)
    if [ -z "$version_raw" ]; then
        die "Failed to read bun version"
    fi

    version_clean=${version_raw%%-*}
    if ! version_ge "$version_clean" "$MIN_BUN_VERSION"; then
        die "Bun ${MIN_BUN_VERSION} or newer is required for --source. Current version: ${version_clean}
Install or upgrade Bun yourself: https://bun.sh/docs/installation
This installer never downloads Bun."
    fi
}


detect_platform() {
    OS="$(uname -s)"
    ARCH="$(uname -m)"

    case "$OS" in
        Linux)
            PLATFORM="linux"
            ldd_out=$(ldd /bin/sh 2>/dev/null || true)
            if printf '%s' "$ldd_out" | grep -q musl; then
                die "Unsupported libc: musl. Prebuilt Linux binaries are glibc-only. See docs/install.md."
            fi
            if [ -z "$ldd_out" ] || ! printf '%s' "$ldd_out" | grep -q 'libc.so.6'; then
                die "Unsupported libc: could not identify glibc. Prebuilt Linux binaries are glibc-only. See docs/install.md."
            fi
            ;;
        Darwin) PLATFORM="darwin" ;;
        *)      die "Unsupported OS: $OS. Prebuilt binaries exist for Linux and macOS. See docs/install.md." ;;
    esac

    case "$ARCH" in
        x86_64|amd64)  ARCH="x64" ;;
        arm64|aarch64) ARCH="arm64" ;;
        *)             die "Unsupported architecture: $ARCH. Prebuilt binaries exist for x64 and arm64." ;;
    esac

    BINARY="gjc-${PLATFORM}-${ARCH}"
}

try_publish_lock_file() {
    lock="$1"
    ( set -C; umask 077; printf '%s %s\n' "$$" "$LOCK_NONCE" > "$lock" )
}

try_claim_lock_recovery() {
    claim="$1"
    stale_owner="$2"
    stale_nonce="$3"
    ( set -C; umask 077; printf '%s %s %s\n' "$$" "$stale_owner" "$stale_nonce" > "$claim" )
}

lock_owner_is_alive() {
    owner="$1"
    case "$owner" in
        ''|0|*[!0-9]*) return 1 ;;
    esac
    if kill -0 "$owner" 2>/dev/null; then
        return 0
    fi
    if ! command -v ps >/dev/null 2>&1; then
        return 0
    fi
    if ps -p "$owner" >/dev/null 2>&1; then
        return 0
    fi
    return 1
}

acquire_lock() {
    lock="${INSTALL_DIR}/.gjc-install.lock"
    reclaim_claim="${lock}.reclaim"
    mkdir -p "$INSTALL_DIR"
    LOCK_NONCE=$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')
    [ -n "$LOCK_NONCE" ] || LOCK_NONCE="$$.$RANDOM"
    if [ -e "$reclaim_claim" ]; then
        die "Another GJC installer is already recovering the install lock in ${INSTALL_DIR} (claim: ${reclaim_claim}). Remove a leftover lock file only after confirming no installer is running."
    fi
    if try_publish_lock_file "$lock" 2>/dev/null; then
        LOCK_FILE="$lock"
        return 0
    fi

    owner=""
    nonce=""
    if [ -f "$lock" ]; then
        read owner nonce < "$lock" || true
    fi
    case "$owner" in
        ''|0|*[!0-9]*) ;;
        *)
            if [ -n "$nonce" ] && ! lock_owner_is_alive "$owner"; then
                lock_contents="$owner $nonce"
                current_contents=$(cat "$lock" 2>/dev/null || true)
                if [ "$current_contents" = "$lock_contents" ]; then
                    if try_claim_lock_recovery "$reclaim_claim" "$owner" "$nonce" 2>/dev/null; then
                        LOCK_RECLAIM_CLAIM="$reclaim_claim"
                        current_contents=$(cat "$lock" 2>/dev/null || true)
                        if [ "$current_contents" = "$lock_contents" ] && rm -f "$lock" 2>/dev/null; then
                            if try_publish_lock_file "$lock" 2>/dev/null; then
                                LOCK_FILE="$lock"
                                return 0
                            fi
                        fi
                        rm -f "$LOCK_RECLAIM_CLAIM"
                        LOCK_RECLAIM_CLAIM=""
                    fi
                fi
            fi
            ;;
    esac

    die "Another GJC installer is already running in ${INSTALL_DIR} (lock: ${lock}). Remove a leftover lock file only after confirming no installer is running."
}

resolve_release_tag() {
    exclusive_tmp "gjc-release"
    json_tmp="$LAST_EXCLUSIVE_TMP"

    if [ -n "$REF" ]; then
        is_release_tag "$REF" || die "Invalid --ref '$REF'. Expected a GitHub release tag like v0.15.0 or v0.15.0-nightly.1.1.gabc."
        echo "Fetching release $REF..."
        if ! curl_github "${GITHUB_API}/repos/${REPO}/releases/tags/${REF}" "$json_tmp"; then
            die "Release tag not found: $REF
For branch/commit source installs, re-run with --source --ref <git-ref> and an existing Bun."
        fi
        LATEST=$(extract_json_string "$json_tmp" "tag_name")
    elif [ "$CHANNEL" = "nightly" ]; then
        echo "Fetching latest nightly GitHub prerelease..."
        if ! curl_github "${GITHUB_API}/repos/${REPO}/releases?per_page=40" "$json_tmp"; then
            die "Failed to list GitHub releases for the nightly channel"
        fi
        LATEST=$(pick_nightly_tag "$json_tmp")
        if [ -z "$LATEST" ]; then
            die "The nightly channel has no published GitHub prerelease yet; it is populated by the scheduled nightly workflow."
        fi
    else
        echo "Fetching latest stable GitHub release..."
        api_status=""
        if api_status=$(curl_github_status "${GITHUB_API}/repos/${REPO}/releases/latest" "$json_tmp"); then
            case "$api_status" in
                200)
                    LATEST=$(extract_json_string "$json_tmp" "tag_name")
                    ;;
                403|429) LATEST="" ;;
                *)
                    LATEST=""
                    ;;
            esac
        else
            api_status="transport"
            LATEST=""
        fi
        if [ "$api_status" = "403" ] || [ "$api_status" = "429" ]; then
            LATEST=$(resolve_stable_tag_via_web) || LATEST=""
            if [ -z "$LATEST" ]; then
                die "Failed to fetch the latest GitHub release. If api.github.com is rate limited, set GITHUB_TOKEN or GH_TOKEN and retry."
            fi
            echo "api.github.com was unavailable; resolved ${LATEST} through github.com instead."
        elif [ -z "$LATEST" ]; then
            die "Failed to fetch the latest GitHub release. If api.github.com is rate limited, set GITHUB_TOKEN or GH_TOKEN and retry."
        fi
    fi

    if [ -n "$REF" ]; then
        is_release_tag "$LATEST" || die "Refusing unsafe release tag: ${LATEST:-<empty>}"
    elif [ "$CHANNEL" = "nightly" ]; then
        is_nightly_release_tag "$LATEST" || die "Refusing non-nightly release tag: ${LATEST:-<empty>}"
    else
        is_stable_release_tag "$LATEST" || die "Refusing non-stable release tag: ${LATEST:-<empty>}"
    fi
    EXPECTED_VERSION="${LATEST#v}"
    echo "Using version: $LATEST"
}

verify_checksum() {
    asset_name="$1"
    downloaded="$2"
    exclusive_tmp "gjc.sha256"
    sums_tmp="$LAST_EXCLUSIVE_TMP"
    exclusive_tmp "gjc.manifest"
    manifest_tmp="$LAST_EXCLUSIVE_TMP"
    sums_url="${GITHUB_RELEASES}/${LATEST}/${BINARY_SHA256_ASSET}"
    http_code=$(curl_github_optional "$sums_url" "$sums_tmp") || die "Failed to fetch integrity asset $sums_url. Existing install was not changed."
    if [ "$http_code" = "200" ]; then
        expected=$(lookup_checksum "$sums_tmp" "$asset_name")
        if [ ${#expected} -ne 64 ]; then
            die "Release checksum file ${BINARY_SHA256_ASSET} did not list ${asset_name}"
        fi
        actual=$(file_sha256 "$downloaded")
        if [ "$actual" != "$expected" ]; then
            die "Checksum mismatch for ${asset_name}: expected ${expected}, got ${actual}. Existing install was not changed."
        fi
        echo "Verified SHA-256 for ${asset_name}"
        return 0
    fi
    if [ "$http_code" != "404" ]; then
        die "Integrity asset ${BINARY_SHA256_ASSET} returned HTTP ${http_code}. Existing install was not changed."
    fi

    manifest_url="${GITHUB_RELEASES}/${LATEST}/${BINARY_MANIFEST_ASSET}"
    http_code=$(curl_github_optional "$manifest_url" "$manifest_tmp") || die "Failed to fetch integrity asset $manifest_url. Existing install was not changed."
    if [ "$http_code" = "200" ]; then
        expected=$(awk -v name="$asset_name" '
            $0 ~ "\"name\"" && $0 ~ name { saw=1 }
            saw && /"sha256"/ {
                if (match($0, /"sha256"[ \t]*:[ \t]*"[0-9a-f]{64}"/)) {
                    s = substr($0, RSTART, RLENGTH)
                    sub(/^.*"sha256"[ \t]*:[ \t]*"/, "", s)
                    sub(/"$/, "", s)
                    print s
                    exit
                }
            }
        ' "$manifest_tmp")
        if [ ${#expected} -ne 64 ]; then
            die "Release manifest ${BINARY_MANIFEST_ASSET} did not list a SHA-256 for ${asset_name}"
        fi
        actual=$(file_sha256 "$downloaded")
        if [ "$actual" != "$expected" ]; then
            die "Checksum mismatch for ${asset_name}: expected ${expected}, got ${actual}. Existing install was not changed."
        fi
        echo "Verified SHA-256 for ${asset_name} from ${BINARY_MANIFEST_ASSET}"
        return 0
    fi
    if [ "$http_code" != "404" ]; then
        die "Integrity asset ${BINARY_MANIFEST_ASSET} returned HTTP ${http_code}. Existing install was not changed."
    fi

    die "Release ${LATEST} has no checksum assets. Existing install was not changed."
}

restore_backup() {
    if [ -n "$BACKUP_PATH" ] && [ -f "$BACKUP_PATH" ] && [ -n "$DEST_PATH" ]; then
        mv -f "$BACKUP_PATH" "$DEST_PATH"
        echo "Restored previous gjc binary at ${DEST_PATH}"
    elif [ -n "$DEST_PATH" ] && [ ! -f "$BACKUP_PATH" ]; then
        rm -f "$DEST_PATH"
    fi
}

verify_installed_binary() {
    dest="$1"
    expected="$2"
    if [ ! -x "$dest" ]; then
        echo "Installed file is not executable: $dest" >&2
        return 1
    fi
    reported=$("$dest" --version 2>/dev/null || true)
    actual=$(printf '%s\n' "$reported" | sed -n 's|^gjc/\([^[:space:]]*\).*|\1|p')
    if [ "$actual" != "$expected" ]; then
        echo "Installed binary --version mismatch (expected gjc/${expected}, got: ${reported:-<empty>})" >&2
        return 1
    fi
    if ! "$dest" --smoke-test >/dev/null 2>&1; then
        echo "Installed binary --smoke-test failed" >&2
        return 1
    fi
    return 0
}

runtime_supports_update_recovery() {
    "$1" update --help 2>/dev/null | grep -q "update-recovery"
}

# Prefer the installed destination runtime, then any other installed runtime,
# but only when it can restore a daemon stopped by legacy pre-publish retirement.
resolve_pre_publish_recovery_runtime() {
    if [ -n "$DEST_PATH" ] && [ -x "$DEST_PATH" ]; then
        assert_trusted_existing_runtime "$DEST_PATH"
        if runtime_supports_update_recovery "$DEST_PATH"; then
            printf '%s\n' "$DEST_PATH"
            return 0
        fi
    fi
    installed=$(resolve_installed_gjc 2>/dev/null || true)
    if [ -n "$installed" ]; then
        assert_trusted_existing_runtime "$installed"
        if runtime_supports_update_recovery "$installed"; then
            printf '%s\n' "$installed"
            return 0
        fi
    fi
    return 1
}

# A legacy candidate without retire-only performs a raw stop that can exit
# nonzero only after stopping an earlier configured provider. Without a
# recovery-capable installed runtime, only an inactive status is safe to stop.
legacy_daemon_status_is_inactive() {
    dest="$1"
    status_output=$("$dest" daemon status --all --json 2>/dev/null) || return 1
    compact=$(printf '%s' "$status_output" | tr -d ' \t\r\n')
    case "$compact" in
        "["*"]") ;;
        *) return 1 ;;
    esac
    printf '%s' "$compact" | grep -q '"health":"' || return 1
    kind_count=$(printf '%s' "$compact" | grep -o '"kind":' | wc -l | tr -d ' ')
    [ "$kind_count" -eq 3 ] || return 1
    for kind in telegram discord slack; do
        printf '%s' "$compact" | grep -q "\"kind\":\"${kind}\"" || return 1
        if printf '%s' "$compact" | grep -q "\"kind\":\"${kind}\",\"configured\":false"; then
            daemon_owner_state_absent_for_kind "$kind" || return 1
        fi
    done
    remaining=$(printf '%s' "$compact" | sed 's/"health":"not_configured"//g; s/"health":"stopped"//g')
    if printf '%s' "$remaining" | grep -q '"health":"'; then
        return 1
    fi
    return 0
}

legacy_daemon_stop_result_is_inactive() {
    printf '%s' "$1" | tr -d ' \t\r\n' | awk -v kind="$2" '
        { s = s $0 }
        END {
            needle = "\"kind\":\"" kind "\",\"action\":\"stop\""
            n = 0; start = 1; pos = 0
            while (start <= length(s)) {
                idx = index(substr(s, start), needle)
                if (idx == 0) break
                n++
                pos = start + idx - 1
                start = pos + length(needle)
            }
            if (n != 1) exit 1
            rest = substr(s, pos)
            okTrue = needle ",\"ok\":true"
            okFalse = needle ",\"ok\":false"
            if (substr(rest, 1, length(okTrue)) == okTrue) {
                a = index(rest, "\"after\":{")
                if (a == 0) exit 1
                after = substr(rest, a + length("\"after\":{"))
                prefix = "\"kind\":\"" kind "\",\"configured\":"
                if (substr(after, 1, length(prefix)) != prefix) exit 1
                tail = substr(after, length(prefix) + 1)
                if (tail !~ /^(true|false),"health":"(stopped|not_configured)"/) exit 1
                if (tail ~ /^false,/ || tail ~ /^true,"health":"not_configured"/) exit 2
                exit 0
            }
            if (substr(rest, 1, length(okFalse)) == okFalse) {
                b = index(rest, "\"before\":{")
                a = index(rest, "\"after\":{")
                if (b == 0 || a == 0) exit 1
                before = substr(rest, b + length("\"before\":{"))
                after = substr(rest, a + length("\"after\":{"))
                expected = "\"kind\":\"" kind "\",\"configured\":false,\"health\":\"not_configured\""
                if (substr(before, 1, length(expected)) != expected) exit 1
                if (substr(after, 1, length(expected)) != expected) exit 1
                if (before ~ /^[^}]*"pid":/ || before ~ /^[^}]*"ownerId":/) exit 1
                if (after ~ /^[^}]*"pid":/ || after ~ /^[^}]*"ownerId":/) exit 1
                exit 2
            }
            exit 1
        }'
}

# Exit 2 marks an unconfigured projection, which cannot expose a live or
# ambiguous owner; prove absence of persisted owner/lock/state for that kind.
legacy_daemon_stop_result_is_retired() {
    result_status=0
    legacy_daemon_stop_result_is_inactive "$1" "$2" || result_status=$?
    case "$result_status" in
        0) return 0 ;;
        2) daemon_owner_state_absent_for_kind "$2" ;;
        *) return 1 ;;
    esac
}

legacy_daemon_stop_success_verified() {
    compact=$(printf '%s' "$1" | tr -d ' \t\r\n')
    case "$compact" in
        "["*"]") ;;
        *) return 1 ;;
    esac
    action_count=$(printf '%s' "$compact" | grep -o '"action":"stop"' | wc -l | tr -d ' ')
    [ "$action_count" -eq 3 ] || return 1
    for kind in telegram discord slack; do
        legacy_daemon_stop_result_is_retired "$1" "$kind" || return 1
    done
    return 0
}

# Structured daemon_mixed partialResults are authoritative: unconfigured
# providers are harmless no-ops, while any failed configured provider or
# unknown shape must fail closed.
legacy_daemon_stop_only_unconfigured_failures() {
    compact=$(printf '%s' "$1" | tr -d ' \t\r\n')
    printf '%s' "$compact" | grep -q '"schema":"gjc.command-error"' || return 1
    printf '%s' "$compact" | grep -q '"ok":false' || return 1
    printf '%s' "$compact" | grep -q '"code":"daemon_mixed"' || return 1
    printf '%s' "$compact" | grep -q '"partialResults":\[' || return 1
    action_count=$(printf '%s' "$compact" | grep -o '"action":"stop"' | wc -l | tr -d ' ')
    [ "$action_count" -eq 3 ] || return 1
    for kind in telegram discord slack; do
        legacy_daemon_stop_result_is_retired "$1" "$kind" || return 1
    done
    return 0
}

# A replaced binary must retire an old-generation chat daemon before a resumed
# session can register with the previous daemon's opt-out-blind router.
run_post_install_recovery() {
    dest="$1"
    preserve_legacy_daemons="${2:-0}"
    assert_trusted_existing_runtime "$dest"
    if runtime_supports_update_recovery "$dest"; then
        if "$dest" update update-recovery; then
            return 0
        fi
        return 1
    fi
    if [ "$preserve_legacy_daemons" -eq 1 ]; then
        return 0
    fi
    # Older installed runtimes predate update-recovery. Retire any old daemon
    # owner best-effort without depending on session opt-out state.
    "$dest" daemon stop --all --force >/dev/null 2>&1 || true
    "$dest" notify recovery >/dev/null 2>&1 || true
    return 0
}

# Retire daemons with a staged candidate without starting any daemon from that
# candidate generation. Starting before the candidate is installed and verified
# would leave a newer daemon behind if replacement verification rolls back.
run_pre_publish_retirement() {
    dest="$1"
    if runtime_supports_optout_recovery "$dest"; then
        if "$dest" update update-recovery --retire-only; then
            return 0
        fi
        return 1
    fi
    # A legacy candidate cannot serialize intent publication and its raw daemon
    # stop against startup recovery. Route retirement through any installed
    # opt-out-aware runtime, whose --retire-only holds the shared lock across
    # marker publication and daemon stop.
    optout_runtime=""
    if [ -n "${DEST_PATH:-}" ] && [ "$DEST_PATH" != "$dest" ] && [ -x "$DEST_PATH" ]; then
        if runtime_supports_optout_recovery "$DEST_PATH"; then
            optout_runtime="$DEST_PATH"
        fi
    fi
    if [ -z "$optout_runtime" ]; then
        installed_runtime=$(resolve_installed_gjc 2>/dev/null || true)
        if [ -n "$installed_runtime" ] && [ "$installed_runtime" != "$dest" ]; then
            if runtime_supports_optout_recovery "$installed_runtime"; then
                optout_runtime="$installed_runtime"
            fi
        fi
    fi
    if [ -n "$optout_runtime" ]; then
        if "$optout_runtime" update update-recovery --retire-only; then
            return 0
        fi
        return 1
    fi
    # Serialize the legacy retirement protocol against the daemon's own
    # transition lock. The runtime rechecks the pending recovery intent under
    # this same lock before publishing ownership, so intent publication here
    # fences a startup that already passed its earlier fence check.
    if ! acquire_telegram_daemon_transition_lock; then
        echo "Pre-publish daemon retirement failed for ${dest}: the Telegram daemon transition lock is held by another process." >&2
        return 1
    fi
    if ! resolve_pre_publish_recovery_runtime >/dev/null 2>&1; then
        if ! legacy_daemon_status_is_inactive "$dest"; then
            release_telegram_daemon_transition_lock
            echo "Pre-publish daemon retirement failed for ${dest}: no installed gjc runtime supports update-recovery to restore a daemon stopped by legacy retirement, and a notification daemon is active." >&2
            return 1
        fi
    fi
    # Fence ordinary daemon startup during the retirement/replacement window
    # whenever a consent-aware session host may observe the durable intent.
    persist_recovery_intent_without_runtime
    release_telegram_daemon_transition_lock
    stop_status=0
    stop_output=$("$dest" daemon stop --all --force --json 2>&1) || stop_status=$?
    # Re-enter the transition lock for the final owner-state proof while the
    # pending intent is still present. An in-flight startup either holds this
    # lock (we fail closed) or must acquire it before it can publish ownership,
    # where it rechecks the intent and refuses.
    if ! acquire_telegram_daemon_transition_lock; then
        echo "Pre-publish daemon retirement failed for ${dest}: the Telegram daemon transition lock is held by another process after legacy daemon stop." >&2
        return 1
    fi
    pending_intent_path=$(recovery_intent_path) || {
        release_telegram_daemon_transition_lock
        echo "Pre-publish daemon retirement failed for ${dest}: unable to resolve the pending notification recovery intent." >&2
        return 1
    }
    if [ ! -f "$pending_intent_path" ]; then
        release_telegram_daemon_transition_lock
        echo "Pre-publish daemon retirement failed for ${dest}: the notification recovery intent is not pending after legacy daemon stop." >&2
        return 1
    fi
    if [ "$stop_status" -eq 0 ]; then
        if legacy_daemon_stop_success_verified "$stop_output"; then
            release_telegram_daemon_transition_lock
            return 0
        fi
        release_telegram_daemon_transition_lock
        echo "Pre-publish daemon retirement returned no verified stopped final state for ${dest}." >&2
        printf '%s\n' "$stop_output" >&2
        return 1
    fi
    compact=$(printf '%s' "$stop_output" | tr -d ' \t\r\n')
    if printf '%s' "$compact" | grep -q '"schema":"gjc.command-error"'; then
        if ! legacy_daemon_stop_only_unconfigured_failures "$stop_output"; then
            release_telegram_daemon_transition_lock
            printf '%s\n' "$stop_output" >&2
            return 1
        fi
    else
        unexpected=$(printf '%s\n' "$stop_output" | grep -v 'notifications are not configured' | grep -v '^[[:space:]]*$' || true)
        configured_failure=$(printf '%s\n' "$stop_output" | grep -c 'notifications are not configured' || true)
        if [ -n "$unexpected" ] || [ "$configured_failure" -eq 0 ]; then
            release_telegram_daemon_transition_lock
            printf '%s\n' "$stop_output" >&2
            return 1
        fi
        for kind in telegram discord slack; do
            daemon_owner_state_absent_for_kind "$kind" || {
                release_telegram_daemon_transition_lock
                printf '%s\n' "$stop_output" >&2
                return 1
            }
        done
    fi
    release_telegram_daemon_transition_lock
    return 0
}

resolve_installed_gjc() {
    bun_bin=""
    if [ "${MODE:-binary}" != "binary" ] && has_bun; then
        bun_bin=$(bun pm bin -g 2>/dev/null || true)
    fi
    for candidate in \
        "${bun_bin:+$bun_bin/gjc}" \
        "$HOME/.bun/bin/gjc" \
        "$(command -v gjc 2>/dev/null || true)"; do
        if [ -n "$candidate" ] && [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    return 1
}

run_installed_recovery() {
    installed=$(resolve_installed_gjc) ||
        die "Installed gjc binary was not found for post-install daemon recovery."
    if ! run_post_install_recovery "$installed"; then
        die "Post-update daemon recovery failed for ${installed}. Run '${installed} update update-recovery' after resolving the reported problem."
    fi
}

runtime_supports_optout_recovery() {
    assert_trusted_existing_runtime "$1"
    "$1" update --help 2>/dev/null | grep -q "retire-only"
}

# Only an installed runtime that advertises retire-only consumes the persisted
# recovery intent on startup. When an installed runtime predates that contract,
# defer stopping daemons until the verified replacement is published so an
# interruption cannot leave a base-era runtime installed with stopped daemons;
# the base-era path may still persist the intent before publication without
# stopping daemons, preserving service while letting a future start recover.
installed_runtime_consumes_recovery_intent() {
    if [ -e "$DEST_PATH" ]; then
        [ -x "$DEST_PATH" ] && runtime_supports_optout_recovery "$DEST_PATH"
        return $?
    fi
    installed=$(resolve_installed_gjc 2>/dev/null || true)
    if [ -z "$installed" ]; then
        return 0
    fi
    runtime_supports_optout_recovery "$installed"
}

runtime_supports_intent_persistence() {
    "$1" update --help 2>/dev/null | grep -q "persist-intent-only"
}

runtime_supports_intent_clear() {
    "$1" update --help 2>/dev/null | grep -q "clear-intent-only"
}

# Rollback restored the previous runtime and its notification service. If a
# pre-publication intent was persisted, consume it with the staged candidate so
# the previous runtime is not left with a stale marker.
clear_persisted_recovery_intent() {
    candidate="$1"
    if [ "${recovery_intent_persisted:-0}" -eq 0 ]; then
        return 0
    fi
    if [ -z "$candidate" ] || [ ! -x "$candidate" ] || ! runtime_supports_intent_clear "$candidate"; then
        echo "Warning: pre-update notification recovery intent remains; the next new gjc runtime start will consume it." >&2
        return 0
    fi
    if ! "$candidate" update update-recovery --clear-intent-only; then
        echo "Warning: failed to clear the pre-update notification recovery intent after rollback; the next new gjc runtime start will consume it." >&2
    fi
}

# When publication fails without a restorable destination, recover through
# another trusted installed runtime that can consume persisted retirement
# intent before any marker is cleared.
resolve_rollback_recovery_runtime() {
    excluded_candidate="$1"
    installed=$(resolve_installed_gjc 2>/dev/null || true)
    if [ -z "$installed" ] || [ "$installed" = "$excluded_candidate" ] || [ "$installed" = "$DEST_PATH" ]; then
        return 1
    fi
    if [ "$(id -u)" -eq 0 ]; then
        existing_path_is_trusted_for_elevated_exec "$installed" || return 1
        existing_path_is_trusted_for_elevated_exec "$(dirname "$installed")" || return 1
    fi
    runtime_supports_optout_recovery "$installed" || return 1
    runtime_supports_update_recovery "$installed" || return 1
    printf '%s\n' "$installed"
}

# Layer names follow the CLI dotenv loading modes (Bun autoload and the line
# parser's NODE_ENV layer). Emit relative paths under the current directory.
dotenv_layer_paths_for_node() {
    layer_value="$1"
    case "$layer_value" in
        "") layer="development" ;;
        *[!A-Za-z0-9_-]*) layer="" ;;
        *) layer="$layer_value" ;;
    esac
    printf '%s\n' ".env"
    if [ -n "$layer" ]; then printf '%s\n' ".env.${layer}"; fi
    if [ "$layer" != "test" ]; then printf '%s\n' ".env.local"; fi
    if [ -n "$layer" ]; then printf '%s\n' ".env.${layer}.local"; fi
}

dotenv_layer_paths() {
    NODE_ENV_VAL="${NODE_ENV:-}"
    dotenv_layer_paths_for_node "$NODE_ENV_VAL"
    # Bun's autoload selects one of three modes from BUN_ENV (even when empty),
    # falling back to NODE_ENV; any non-production/test name selects development.
    if [ "${BUN_ENV+x}" = x ]; then
        BUN_MODE_SOURCE="${BUN_ENV:-}"
    else
        BUN_MODE_SOURCE="$NODE_ENV_VAL"
    fi
    case "$BUN_MODE_SOURCE" in
        production|test) BUN_MODE_SOURCE="$BUN_MODE_SOURCE" ;;
        *) BUN_MODE_SOURCE="development" ;;
    esac
    dotenv_layer_paths_for_node "$BUN_MODE_SOURCE"
}

# True when a project dotenv layer declares KEY with a dynamic value or with
# the same literal value the process inherited. That is exactly the CLI
# provenance rule: either declaration makes the inherited value untrusted.
project_declaration_blocks_key() {
    block_key="$1"
    block_live="$2"
    for layer_file in $(dotenv_layer_paths); do
        [ -f "$layer_file" ] || continue
        if GJC_DOTENV_KEY="$block_key" GJC_DOTENV_LIVE="$block_live" awk '
function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
function blocked_line(line,    s, key, rest, sep, n, i, c, nx, q, out, val, opener, closer, k, ch, inner, suffix, dynamic, literal) {
    sub(/\r$/, "", line)
    s = trim(line)
    if (s == "" || substr(s, 1, 1) == "#") return 0
    sub(/^export[ \t]+/, "", s)
    if (!match(s, /^[A-Za-z_][A-Za-z0-9_]*/)) return 0
    key = substr(s, 1, RLENGTH)
    rest = substr(s, RLENGTH + 1)
    while (substr(rest, 1, 1) == " " || substr(rest, 1, 1) == "\t") rest = substr(rest, 2)
    sep = substr(rest, 1, 1)
    if (sep != "=" && sep != ":") return 0
    rest = substr(rest, 2)
    while (substr(rest, 1, 1) == " " || substr(rest, 1, 1) == "\t") rest = substr(rest, 2)
    if (key != want) return 0
    q = ""; out = ""; n = length(rest); i = 1
    while (i <= n) {
        c = substr(rest, i, 1); nx = (i < n) ? substr(rest, i + 1, 1) : ""
        if (q == "" && c == "\\" && (nx == "\"" || nx == "\047")) { out = out c nx; i += 2; continue }
        if (q != "") {
            if (c == "\\") { out = out c; if (i < n) { out = out nx; i += 2 } else i++; continue }
            if (c == q) { q = ""; out = out c; i++; continue }
            out = out c; i++; continue
        }
        if (c == "\"" || c == "\047") { q = c; out = out c; i++; continue }
        if (c == "#") break
        out = out c; i++
    }
    val = trim(out)
    # rawValueDisagreesWithLineParser: a quote/backtick/CR in an unquoted
    # declaration is classified dynamic by the CLI snapshot.
    rawtrim = val
    if (substr(rawtrim, 1, 1) != "\"" && substr(rawtrim, 1, 1) != "\047") {
        if (index(rawtrim, "\"") > 0 || index(rawtrim, "\047") > 0 || index(rawtrim, "`") > 0 || index(rawtrim, "\r") > 0) return 1
    }
    if (length(val) > 0 && (substr(val, 1, 1) == "\"" || substr(val, 1, 1) == "\047")) {
        opener = substr(val, 1, 1); closer = 0
        for (k = 2; k <= length(val); k++) {
            ch = substr(val, k, 1)
            if (ch == "\\") { k++; continue }
            if (ch == opener) { closer = k; break }
        }
        if (closer == 0) return 1
        inner = substr(val, 2, closer - 2); suffix = substr(val, closer + 1)
        if (index(inner, opener) > 0 || index(inner, "`") > 0 || index(inner, "\r") > 0 || index(inner, "\n") > 0) return 1
        if (opener == "\"" && inner ~ /\\[nr]/) return 1
        if (inner != trim(inner)) return 1
        val = inner
    }
    dynamic = 0; n = length(val); i = 1
    while (i <= n) {
        c = substr(val, i, 1)
        if (c == "\\" && i < n && substr(val, i + 1, 1) == "$") { i += 2; continue }
        if (c == "$" || c == "`") { dynamic = 1; break }
        i++
    }
    if (dynamic) return 1
    literal = ""; n = length(val); i = 1
    while (i <= n) {
        c = substr(val, i, 1)
        if (c == "\\" && i < n && substr(val, i + 1, 1) == "$") { literal = literal "$"; i += 2; continue }
        literal = literal c; i++
    }
    return (literal == live)
}
BEGIN { want = ENVIRON["GJC_DOTENV_KEY"]; live = ENVIRON["GJC_DOTENV_LIVE"]; blocked = 0 }
{ if (blocked_line($0)) { blocked = 1; exit } }
END { exit (blocked ? 0 : 1) }
' "$layer_file"; then
            return 0
        fi
    done
    return 1
}

value_is_trusted() {
    trust_name="$1"
    trust_value="$2"
    trust_isolated="$3"
    [ -n "$trust_value" ] || return 1
    if project_declaration_blocks_key "$trust_name" "$trust_value"; then
        if [ "$trust_isolated" = "1" ] && [ "${GJC_SKIP_PROJECT_SETTINGS:-}" = "1" ]; then
            return 0
        fi
        return 1
    fi
    return 0
}

account_home_is_usable() {
    [ -n "$1" ] || return 1
    case "$1" in
        /*) ;;
        *) return 1 ;;
    esac
    normalized=$(normalize_absolute_path "$1")
    [ -n "$normalized" ] && [ "$normalized" != "/" ]
}

normalize_absolute_path() {
    printf '%s' "$1" | awk '
    {
      n = split($0, parts, "/"); depth = 0
      for (i = 1; i <= n; i++) {
        seg = parts[i]
        if (seg == "" || seg == ".") continue
        if (seg == "..") { if (depth > 0) depth--; continue }
        stack[++depth] = seg
      }
      out = "/"
      for (j = 1; j <= depth; j++) out = out stack[j] (j < depth ? "/" : "")
      print out
    }'
}

# Match the CLI sanitizer: path.normalize then any ".." segment split on
# either separator falls back to the next source or the default. The accepted
# name is returned unnormalized; path.join normalization happens when the
# home-relative agent directory is assembled.
sanitize_config_name() {
    raw="$1"
    trimmed=$(printf '%s' "$raw" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
    [ -n "$trimmed" ] || return 1
    accepted=$(printf '%s' "$trimmed" | awk '
    {
      rooted = (substr($0, 1, 1) == "/")
      n = split($0, parts, "/"); depth = 0; escape = 0
      for (i = 1; i <= n; i++) {
        seg = parts[i]
        if (seg == "" || seg == ".") continue
        if (seg == "..") {
          if (depth > 0) { depth--; continue }
          if (rooted) continue
          escape = 1; break
        }
        stack[++depth] = seg
      }
      if (escape) { print "__ESCAPE__"; exit }
      normalized = ""
      for (j = 1; j <= depth; j++) normalized = (normalized == "" ? stack[j] : normalized "/" stack[j])
      if (rooted) normalized = "/" normalized
      if (normalized == "") normalized = "."
      m = split(normalized, check, /[\\/]/)
      for (j = 1; j <= m; j++) {
        if (check[j] == "..") { print "__ESCAPE__"; exit }
      }
      print "__ACCEPTED__"
    }')
    if [ "$accepted" != "__ACCEPTED__" ]; then return 1; fi
    printf '%s' "$trimmed"
}

account_home_dir() {
    if command -v getent >/dev/null 2>&1; then
        candidate=$(getent passwd "$(id -u)" 2>/dev/null | awk -F: 'NR == 1 { print $6; exit }')
        if account_home_is_usable "$candidate"; then printf '%s' "$candidate"; fi
        return 0
    fi
    if command -v dscl >/dev/null 2>&1; then
        candidate=$(dscl . -read "/Users/$(id -un)" NFSHomeDirectory 2>/dev/null | awk 'NR == 1 { print $2; exit }')
        if account_home_is_usable "$candidate"; then printf '%s' "$candidate"; fi
        return 0
    fi
    return 1
}

# Resolve the same notification recovery intent path the installed runtime
# writes, honoring the provenance-checked agent-directory overrides used by
# CLI startup (project .env declarations shadow inherited overrides unless the
# isolated launcher profile exception applies).
recovery_intent_path() {
    agent_dir=""
    if [ -n "${GJC_CODING_AGENT_DIR:-}" ] && value_is_trusted GJC_CODING_AGENT_DIR "$GJC_CODING_AGENT_DIR" 1; then
        agent_dir="$GJC_CODING_AGENT_DIR"
    elif [ -n "${PI_CODING_AGENT_DIR:-}" ] && value_is_trusted PI_CODING_AGENT_DIR "$PI_CODING_AGENT_DIR" 1; then
        agent_dir="$PI_CODING_AGENT_DIR"
    fi
    if [ -n "$agent_dir" ]; then
        case "$agent_dir" in
            /*) ;;
            *) agent_dir="$(pwd -P)/${agent_dir}" ;;
        esac
        agent_dir=$(normalize_absolute_path "$agent_dir")
    else
        config_name=""
        if [ -n "${GJC_CONFIG_DIR:-}" ] && value_is_trusted GJC_CONFIG_DIR "$GJC_CONFIG_DIR" 0; then
            config_name=$(sanitize_config_name "$GJC_CONFIG_DIR" 2>/dev/null || true)
        fi
        if [ -z "$config_name" ] && [ -n "${PI_CONFIG_DIR:-}" ] && value_is_trusted PI_CONFIG_DIR "$PI_CONFIG_DIR" 0; then
            config_name=$(sanitize_config_name "$PI_CONFIG_DIR" 2>/dev/null || true)
        fi
        [ -n "$config_name" ] || config_name=".gjc"
        home_dir="${HOME:-}"
        if [ -z "$home_dir" ] || ! account_home_is_usable "$home_dir" || project_declaration_blocks_key HOME "$home_dir"; then
            account_home=$(account_home_dir 2>/dev/null || true)
            if ! account_home_is_usable "$account_home"; then
                die "Unable to determine a trustworthy home directory for notification recovery intent."
            fi
            home_dir="$account_home"
        fi
        agent_dir=$(normalize_absolute_path "${home_dir%/}/${config_name}/agent")
    fi
    printf '%s/notifications/notification-recovery-intent.json' "$agent_dir"
}

recovery_agent_dir() {
    intent_file=$(recovery_intent_path) || return 1
    case "$intent_file" in
        */notifications/notification-recovery-intent.json)
            printf '%s' "${intent_file%/notifications/notification-recovery-intent.json}"
            ;;
        *) return 1 ;;
    esac
}

# Match the runtime's canonical Linux process incarnation when /proc is
# available. Other POSIX hosts use a non-canonical placeholder so the live
# shell still blocks takeover without authorizing stale-marker reclamation.
daemon_process_incarnation() {
    tlock_stat="/proc/$1/stat"
    [ -r "$tlock_stat" ] || return 1
    tlock_ticks=$(awk '{ sub(/^.*\) /, ""); print $20 }' "$tlock_stat" 2>/dev/null) || return 1
    case "$tlock_ticks" in
        ''|*[!0-9]*) return 1 ;;
    esac
    printf 'linux:%s' "$tlock_ticks"
}

# Hold the exact Telegram daemon transition marker used by the runtime. The
# marker serializes legacy retirement with startup ownership publication; a
# busy or unreadable marker fails closed instead of racing.
acquire_telegram_daemon_transition_lock() {
    release_telegram_daemon_transition_lock
    tlock_agent_dir=$(recovery_agent_dir) || return 1
    tlock_dir="$tlock_agent_dir/notifications"
    tlock_file="$tlock_dir/telegram-daemon.steal"
    mkdir -p "$tlock_dir" || return 1
    tlock_pid=$$
    tlock_incarnation=$(daemon_process_incarnation "$tlock_pid" 2>/dev/null || true)
    [ -n "$tlock_incarnation" ] || tlock_incarnation="shell"
    tlock_epoch=$(date +%s)
    tlock_created_at=$((tlock_epoch * 1000))
    tlock_token="shell-${tlock_pid}-${tlock_epoch}"
    tlock_content=$(printf '{"pid":%s,"incarnation":"%s","createdAt":%s,"token":"%s"}' "$tlock_pid" "$tlock_incarnation" "$tlock_created_at" "$tlock_token")
    if (umask 077; set -C; printf '%s\n' "$tlock_content" > "$tlock_file") 2>/dev/null; then
        TRANSITION_LOCK_FILE="$tlock_file"
        TRANSITION_LOCK_CONTENT="$tlock_content"
        return 0
    fi
    return 1
}

release_telegram_daemon_transition_lock() {
    if [ -n "${TRANSITION_LOCK_FILE:-}" ] && [ -f "$TRANSITION_LOCK_FILE" ]; then
        tlock_existing=$(cat "$TRANSITION_LOCK_FILE" 2>/dev/null || true)
        if [ -n "${TRANSITION_LOCK_CONTENT:-}" ] && [ "$tlock_existing" = "$TRANSITION_LOCK_CONTENT" ]; then
            rm -f "$TRANSITION_LOCK_FILE" || true
        fi
    fi
    TRANSITION_LOCK_FILE=""
    TRANSITION_LOCK_CONTENT=""
}

# Absence must also be provable: an unsearchable or non-directory path on the way
# to owner state cannot be reported as "no state". Listing is not needed, so a
# search-only parent such as a 0711 /home is fine.
daemon_state_parent_paths_searchable() {
    state_path="$1"
    check_dir=$(dirname "$state_path")
    while [ "$check_dir" != "/" ] && [ "$check_dir" != "." ]; do
        if [ -e "$check_dir" ] || [ -L "$check_dir" ]; then
            if [ ! -d "$check_dir" ] || [ ! -x "$check_dir" ]; then
                return 1
            fi
        fi
        parent_dir=$(dirname "$check_dir")
        [ "$parent_dir" = "$check_dir" ] && break
        check_dir="$parent_dir"
    done
    return 0
}

daemon_state_path_is_absent() {
    state_path="$1"
    if [ -e "$state_path" ] || [ -L "$state_path" ]; then
        return 1
    fi
    daemon_state_parent_paths_searchable "$state_path"
}

daemon_owner_registry_is_absent_or_empty() {
    owners_path="$1"
    if [ -L "$owners_path" ]; then
        return 1
    fi
    if [ ! -e "$owners_path" ]; then
        daemon_state_path_is_absent "$owners_path" || return 1
        return 0
    fi
    if [ ! -d "$owners_path" ] || [ ! -r "$owners_path" ] || [ ! -x "$owners_path" ]; then
        return 1
    fi
    entries=$(ls -A "$owners_path" 2>/dev/null) || return 1
    [ -z "$entries" ] || return 1
    return 0
}

# A clean v0.24.1 stop keeps the state file and adds stoppedAt. Every state file
# gjc writes is one flat JSON object, so accept only that exact shape: nested,
# escaped, repeated or unknown syntax is refused rather than interpreted.
daemon_state_tombstone_is_valid() {
    ws='[[:space:]]*'
    pair="${ws}\"[A-Za-z]+\"${ws}:${ws}(\"[^\"\\\\[:cntrl:]]*\"|[0-9]+|true|false)${ws}"
    state_json=$(tr '\000\r\n\t' '\001   ' < "$1") || return 1
    printf '%s\n' "$state_json" | grep -Eq "^${ws}[{]${pair}(,${pair})*[}]${ws}\$" || return 1
    for field in 'stoppedAt:[1-9][0-9]*' 'version:1' 'pid:[1-9][0-9]*' 'ownerId:"[^"]+"'; do
        key="\"${field%%:*}\"${ws}:"
        [ "$(printf '%s\n' "$state_json" | grep -Eo "$key" | wc -l)" -eq 1 ] || return 1
        printf '%s\n' "$state_json" | grep -Eq "${key}${ws}${field#*:}${ws}[,}]" || return 1
    done
}

daemon_state_absent_or_stopped() {
    state_path="$1"
    if [ -L "$state_path" ]; then
        return 1
    fi
    if [ ! -e "$state_path" ]; then
        daemon_state_path_is_absent "$state_path" || return 1
        return 0
    fi
    if [ ! -f "$state_path" ] || [ ! -r "$state_path" ]; then
        return 1
    fi
    daemon_state_parent_paths_searchable "$state_path" || return 1
    daemon_state_tombstone_is_valid "$state_path" || return 1
    return 0
}

# v0.24.1 reports configured:false/not_configured without inspecting daemon
# owner state, so proven retirement is the only proof available: either the
# ownership artifacts are absent, or the canonical stopped tombstone exists
# while lock, ownership, and owner markers are all absent.
daemon_owner_state_absent_for_kind() {
    state_kind="$1"
    agent_dir=$(recovery_agent_dir) || return 1
    case "$state_kind" in
        telegram)
            daemon_state_path_is_absent "$agent_dir/notifications/telegram-daemon.lock" || return 1
            daemon_state_path_is_absent "$agent_dir/notifications/telegram-daemon.ownership" || return 1
            daemon_owner_registry_is_absent_or_empty "$agent_dir/notifications/telegram-daemon-owners" || return 1
            daemon_state_absent_or_stopped "$agent_dir/notifications/telegram-daemon.state.json" || return 1
            ;;
        discord|slack)
            daemon_state_path_is_absent "$agent_dir/sdk/daemons/$state_kind/owner.lock" || return 1
            daemon_state_absent_or_stopped "$agent_dir/sdk/daemons/$state_kind/state.json" || return 1
            ;;
        *) return 1 ;;
    esac
    return 0
}

# Persist the durable marker directly for base-era installed runtimes that
# predate --persist-intent-only. The live daemon is intentionally left alone.
persist_recovery_intent_without_runtime() {
    intent_file=$(recovery_intent_path)
    intent_dir=$(dirname "$intent_file")
    (umask 077; mkdir -p "$intent_dir") || die "Failed to create the notification recovery intent directory ${intent_dir}."
    intent_tmp="${intent_file}.tmp.$$"
    old_umask=$(umask)
    umask 077
    intent_generation="$$-$(date -u '+%Y%m%d%H%M%S')"
    if ! printf '{"schema":"gjc.notification-recovery-intent.v1","version":"%s","generation":"%s","createdAt":"%s"}\n' "${EXPECTED_VERSION:-source}" "$intent_generation" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$intent_tmp"; then
        umask "$old_umask"
        rm -f "$intent_tmp"
        die "Failed to persist the pre-update notification recovery intent at ${intent_file}."
    fi
    umask "$old_umask"
    if ! mv -f "$intent_tmp" "$intent_file"; then
        rm -f "$intent_tmp"
        die "Failed to persist the pre-update notification recovery intent at ${intent_file}."
    fi
}

# Package-manager installs replace the installed package in place. For runtimes
# whose full recovery already honors opt-out, retire any resident old-generation
# daemon before that replacement begins so an interruption between replacement
# and post-install recovery cannot leave an opt-out-blind daemon attached to a
# resumed opted-out session. Older opt-out-blind runtimes keep their live daemon
# (a failed Bun install must not leave the previous installation without
# notification service and restarting an opt-out-blind daemon is unsafe) and
# persist the durable recovery intent directly before replacement, so an
# interruption after replacement still triggers startup recovery in the new
# runtime. The new runtime retires and replaces that daemon during post-install
# recovery after the package replacement succeeds.
run_pre_replace_recovery() {
    installed=$(resolve_installed_gjc) || return 0
    if ! runtime_supports_optout_recovery "$installed"; then
        persist_recovery_intent_without_runtime
        return 0
    fi
    # Retire-only persists the durable recovery intent before stopping daemons
    # and never starts a daemon from the soon-to-be-replaced package. An abrupt
    # interruption is recovered by startup or the post-install recovery pass.
    if ! "$installed" update update-recovery --retire-only; then
        die "Pre-install daemon retirement failed for ${installed}. Existing install was not changed."
    fi
}

# A failed Bun replacement can leave the pre-replace stop in place. Recover with
# the currently installed runtime only when its generation honors opt-out, which
# restores notification service safely after a rollback to that runtime or a
# partial replacement to the new runtime. Never restart an opt-out-blind daemon.
fail_source_install() {
    base_message="$1"
    installed=$(resolve_installed_gjc) || die "$base_message"
    if runtime_supports_optout_recovery "$installed"; then
        if ! run_post_install_recovery "$installed"; then
            die "${base_message}, and post-update daemon recovery failed for ${installed}. Run '${installed} update update-recovery' after resolving the reported problem."
        fi
    fi
    die "$base_message"
}

install_dev() {
    echo "Building and installing GJC from the current checkout..."
    cd "$DEV_REPO_ROOT" || die "--dev could not enter the GJC checkout at ${DEV_REPO_ROOT}."
    bun install || die "--dev dependency install failed."
    bun run build || die "--dev build failed."
    run_pre_replace_recovery
    if ! bun run install:dev:bin; then
        fail_source_install "--dev install failed."
    fi
    run_installed_recovery
    echo ""
    echo "Installed gjc development build from checkout"
    echo "Run 'gjc' to get started!"
}

install_via_bun() {
    echo "Installing from source via existing bun..."
    if [ -n "$REF" ]; then
        if ! has_git; then
            die "git is required for --source --ref"
        fi

        TMP_DIR="$(mktemp -d)"
        SOURCE_CLONE_DIR="$TMP_DIR"
        SOURCE_TMP="$TMP_DIR"

        if git clone --depth 1 --branch "$REF" "https://github.com/${REPO}.git" "$TMP_DIR" >/dev/null 2>&1; then
            :
        else
            git clone "https://github.com/${REPO}.git" "$TMP_DIR"
            (cd "$TMP_DIR" && git checkout "$REF")
        fi

        if has_git_lfs; then
            (cd "$TMP_DIR" && git lfs pull)
        fi

        if [ ! -d "$TMP_DIR/packages/coding-agent" ]; then
            rm -rf "$TMP_DIR"
            die "Expected package at ${TMP_DIR}/packages/coding-agent"
        fi

        run_pre_replace_recovery
        if ! bun install -g "$TMP_DIR/packages/coding-agent"; then
            rm -rf "$TMP_DIR"
            fail_source_install "Failed to install from source"
        fi
        rm -rf "$TMP_DIR"
    else
        run_pre_replace_recovery
        if ! bun install -g "$PACKAGE"; then
            fail_source_install "Failed to install $PACKAGE"
        fi
    fi
    run_installed_recovery
    echo ""
    echo "Installed gjc via bun (development/source mode)"
    echo "Run 'gjc' to get started!"
}

# A symlinked destination is never replaced with a regular binary. Called once
# before the download so a refusal costs an lstat instead of the whole release
# asset, and again immediately before the replace as the TOCTOU guard. Both call
# sites share this message.
refuse_symlinked_destination() {
    [ -h "$DEST_PATH" ] || return 0
    die "Refusing to replace symlink ${DEST_PATH} with a regular binary. It is most likely a development link created by 'bun run dev:link'; update that checkout through its own workflow, remove the symlink, or set GJC_INSTALL_DIR to a different directory."
}

install_binary() {
    detect_platform
    require_official_github_origins
    acquire_lock

    DEST_PATH="${INSTALL_DIR}/gjc"

    # Nothing about this decision depends on the downloaded bytes, so make it
    # before spending the download on a destination that can never be published.
    refuse_symlinked_destination
    resolve_release_tag

    exclusive_tmp "gjc.download"
    DOWNLOAD_TMP="$LAST_EXCLUSIVE_TMP"
    BACKUP_PATH=""

    BINARY_URL="${GITHUB_RELEASES}/${LATEST}/${BINARY}"
    echo "Downloading ${BINARY}..."
    if ! curl_github "$BINARY_URL" "$DOWNLOAD_TMP"; then
        rm -f "$DOWNLOAD_TMP"
        echo ""
        echo "No prebuilt GJC binary was found for ${PLATFORM}-${ARCH} in ${LATEST}."
        echo "Fallback options:"
        echo "  - Choose a release that publishes ${BINARY}"
        echo "  - Re-run this installer with --source if you are developing GJC and already have Bun"
        echo "Expected asset URL: $BINARY_URL"
        exit 1
    fi

    if [ ! -s "$DOWNLOAD_TMP" ]; then
        rm -f "$DOWNLOAD_TMP"
        die "Downloaded file was empty: $BINARY_URL. Existing install was not changed."
    fi

    verify_checksum "$BINARY" "$DOWNLOAD_TMP"
    VERIFIED_RELEASE_SHA256="$expected"
    chmod +x "$DOWNLOAD_TMP"

    refuse_symlinked_destination

    # Retire old-generation notification daemons before publishing only when
    # the runtime left behind by an interruption can consume the persisted
    # recovery intent on startup. Base-era installs defer retirement until
    # after the verified replacement is published so an interrupted download
    # cannot strand them with stopped daemons and an unconsumable intent.
    # They still persist the durable intent before publication without stopping
    # the legacy daemon, so an interruption after publication triggers startup
    # recovery in the new runtime while old daemons keep service until then.
    recovery_intent_persisted=0
    defer_pre_publish_retirement=0
    if ! installed_runtime_consumes_recovery_intent; then
        defer_pre_publish_retirement=1
        if runtime_supports_intent_persistence "$DOWNLOAD_TMP"; then
            if ! "$DOWNLOAD_TMP" update update-recovery --persist-intent-only; then
                die "Failed to persist the pre-update notification recovery intent for gjc ${EXPECTED_VERSION}. Existing install was not changed."
            fi
            recovery_intent_persisted=1
        fi
    else
        # Retirement only: the verified installed binary runs full recovery
        # only after verification succeeds.
        if ! run_pre_publish_retirement "$DOWNLOAD_TMP"; then
            recovery_runtime=$(resolve_pre_publish_recovery_runtime 2>/dev/null || true)
            if [ -n "$recovery_runtime" ] && ! run_post_install_recovery "$recovery_runtime"; then
                die "pre-update daemon retirement failed before publishing gjc ${EXPECTED_VERSION}, and post-update daemon recovery failed for the existing install at ${recovery_runtime}. Existing install was not changed. Run '${recovery_runtime} update update-recovery' after resolving the reported problem."
            fi
            if [ -n "$recovery_runtime" ]; then
                die "pre-update daemon retirement failed before publishing gjc ${EXPECTED_VERSION}. Existing install was not changed. Run '${recovery_runtime} update update-recovery --retire-only' after resolving the reported problem."
            fi
            die "pre-update daemon retirement failed before publishing gjc ${EXPECTED_VERSION}. Existing install was not changed. Run '${DEST_PATH} update update-recovery --retire-only' after resolving the reported problem."
        fi
    fi

    if [ -e "$DEST_PATH" ]; then
        exclusive_tmp "gjc.bak"
        BACKUP_PATH="$LAST_EXCLUSIVE_TMP"
        rm -f "$BACKUP_PATH"
        cp -p "$DEST_PATH" "$BACKUP_PATH"
    fi

    if ! mv -f "$DOWNLOAD_TMP" "$DEST_PATH"; then
        restore_backup
        if [ -x "$DEST_PATH" ]; then
            if ! run_post_install_recovery "$DEST_PATH" "$defer_pre_publish_retirement"; then
                die "Failed to publish the downloaded binary, and post-update daemon recovery failed after restoring the previous gjc binary at ${DEST_PATH}. Run '${DEST_PATH}' update update-recovery after resolving the reported problem."
            fi
            clear_persisted_recovery_intent "$DOWNLOAD_TMP"
        else
            rollback_runtime=$(resolve_rollback_recovery_runtime "$DOWNLOAD_TMP" || true)
            if [ -n "$rollback_runtime" ]; then
                if ! run_post_install_recovery "$rollback_runtime"; then
                    die "Failed to publish the downloaded binary, and post-update daemon recovery failed for the compatible installed runtime at ${rollback_runtime}. Run '${rollback_runtime} update update-recovery' after resolving the reported problem."
                fi
                clear_persisted_recovery_intent "$DOWNLOAD_TMP"
            else
                echo "Warning: Pre-update notification recovery intent retained because no trusted compatible installed runtime was available to restore daemon service." >&2
            fi
        fi
        die "Failed to publish the downloaded binary. Existing install was preserved if one existed."
    fi

    if ! verify_installed_binary "$DEST_PATH" "$EXPECTED_VERSION"; then
        rejected_candidate=""
        if [ "$recovery_intent_persisted" -eq 1 ]; then
            exclusive_tmp "gjc.rejected"
            rejected_candidate="$LAST_EXCLUSIVE_TMP"
            rm -f "$rejected_candidate"
            if ! mv -f "$DEST_PATH" "$rejected_candidate"; then
                rejected_candidate=""
                rm -f "$LAST_EXCLUSIVE_TMP"
            fi
        fi
        restore_backup
        if [ -x "$DEST_PATH" ]; then
            if ! run_post_install_recovery "$DEST_PATH" "$defer_pre_publish_retirement"; then
                die "Verification failed, and post-update daemon recovery failed after restoring the previous gjc binary at ${DEST_PATH}. Run '${DEST_PATH}' update update-recovery after resolving the reported problem."
            fi
            clear_persisted_recovery_intent "$rejected_candidate"
        else
            rollback_runtime=$(resolve_rollback_recovery_runtime "$rejected_candidate" || true)
            if [ -n "$rollback_runtime" ]; then
                if ! run_post_install_recovery "$rollback_runtime"; then
                    die "Verification failed, and post-update daemon recovery failed for the compatible installed runtime at ${rollback_runtime}. Run '${rollback_runtime} update update-recovery' after resolving the reported problem."
                fi
                clear_persisted_recovery_intent "$rejected_candidate"
            else
                echo "Warning: Pre-update notification recovery intent retained because no trusted compatible installed runtime was available to restore daemon service." >&2
            fi
        fi
        die "Verification failed; existing install was preserved if one existed."
    fi

    if [ "$defer_pre_publish_retirement" -eq 1 ]; then
        # The verified replacement is now installed and can consume a persisted
        # recovery intent, so retirement may safely persist it before stopping
        # daemons and full recovery restarts them from this generation.
        if ! run_pre_publish_retirement "$DEST_PATH"; then
            if run_post_install_recovery "$DEST_PATH"; then
                die "pre-update daemon retirement failed after publishing gjc ${EXPECTED_VERSION}; post-update daemon recovery restored daemon service. Run '${DEST_PATH} update update-recovery --retire-only' after resolving the reported problem."
            fi
            die "pre-update daemon retirement failed after publishing gjc ${EXPECTED_VERSION}, and post-update daemon recovery failed. Run '${DEST_PATH} update update-recovery' after resolving the reported problem."
        fi
    fi

    rm -f "$BACKUP_PATH"
    BACKUP_PATH=""
    release_install_lock

    if ! run_post_install_recovery "$DEST_PATH"; then
        die "Installed gjc ${EXPECTED_VERSION} to ${DEST_PATH}, but post-update daemon recovery failed. Run '${DEST_PATH} update update-recovery' after resolving the reported problem."
    fi

    echo ""
    echo "Installed gjc ${EXPECTED_VERSION} to ${DEST_PATH}"

    case ":$PATH:" in
        *":$INSTALL_DIR:"*) echo "Run 'gjc' to get started!" ;;
        *) echo "Add ${INSTALL_DIR} to your PATH, then run 'gjc'" ;;
    esac
}

while [ $# -gt 0 ]; do
    case "$1" in
        --source)
            SOURCE_REQUESTED=1
            MODE="source"
            shift
            ;;
        --dev)
            DEV_REQUESTED=1
            MODE="dev"
            shift
            ;;
        --binary)
            BINARY_REQUESTED=1
            MODE="binary"
            shift
            ;;
        --channel)
            shift
            [ -n "$1" ] || die "Missing value for --channel"
            CHANNEL="$1"
            is_safe_channel "$CHANNEL" || die "Invalid --channel '$CHANNEL'. Expected stable or nightly."
            shift
            ;;
        --channel=*)
            CHANNEL="${1#*=}"
            is_safe_channel "$CHANNEL" || die "Invalid --channel '$CHANNEL'. Expected stable or nightly."
            shift
            ;;
        --ref)
            shift
            [ -n "$1" ] || die "Missing value for --ref"
            REF="$1"
            shift
            ;;
        --ref=*)
            REF="${1#*=}"
            [ -n "$REF" ] || die "Missing value for --ref"
            shift
            ;;
        -r)
            shift
            [ -n "$1" ] || die "Missing value for -r"
            REF="$1"
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            die "Unknown option: $1"
            ;;
    esac
done

if [ "$DEV_REQUESTED" -eq 1 ]; then
    if [ "$SOURCE_REQUESTED" -eq 1 ] || [ "$BINARY_REQUESTED" -eq 1 ]; then
        die "--dev cannot be combined with --source or --binary."
    fi
    [ -z "$REF" ] || die "--dev cannot be combined with --ref; it uses the current checkout."
    [ "$CHANNEL" = "stable" ] || die "--dev cannot be combined with --channel $CHANNEL; it uses the current checkout."
fi

case "$MODE" in
    source)
        if ! has_bun; then
            die " --source requires an existing Bun ${MIN_BUN_VERSION}+ on PATH.
This installer never downloads Bun. Install it from https://bun.sh/docs/installation
Ordinary installs should omit --source and use the prebuilt binary."
        fi
        require_bun_version
        install_via_bun
        ;;
    dev)
        require_dev_checkout
        if ! has_bun; then
            die "--dev requires an existing Bun on PATH.
This installer never downloads Bun. Install it from https://bun.sh/docs/installation"
        fi
        install_dev
        ;;
    binary)
        install_binary
        ;;
    *)
        die "Internal error: unknown mode $MODE"
        ;;
esac
