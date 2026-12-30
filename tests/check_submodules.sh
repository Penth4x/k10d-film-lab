#!/usr/bin/env bash
set -euo pipefail

# Fail CI if either pinned submodule commit falls behind its upstream branch head.
check_pin() {
    local sub_path="$1"
    local repo_url="$2"
    local branch="$3"

    local pinned
    if git rev-parse --verify HEAD >/dev/null 2>&1; then
        pinned="$(git rev-parse "HEAD:${sub_path}")"
    else
        pinned="$(git -C "${sub_path}" rev-parse HEAD)"
    fi
    local checked_out
    checked_out="$(git -C "${sub_path}" rev-parse HEAD)"
    local remote_head
    remote_head="$(git ls-remote "${repo_url}" "refs/heads/${branch}" | awk '{print $1}')"

    if [ -z "${remote_head}" ]; then
        echo "ERROR: could not resolve ${repo_url} refs/heads/${branch}" >&2
        exit 1
    fi
    if [ "${pinned}" != "${remote_head}" ] || [ "${checked_out}" != "${remote_head}" ]; then
        echo "ERROR: submodule ${sub_path} is pinned=${pinned} checked_out=${checked_out}, but ${repo_url} (${branch}) is at ${remote_head}" >&2
        echo "Update the submodule pin so Film Lab stays in lockstep with the camera/emulator." >&2
        exit 1
    fi
    echo "OK: ${sub_path} pinned at ${pinned} == ${branch}"
}

check_pin "third_party/qemu" "https://github.com/Penth4x/qemu.git" "frn-publish"
check_pin "third_party/k10d-firmware-c" "https://github.com/Penth4x/k10d-firmware-c.git" "custom/lvgl-lua-poc"
