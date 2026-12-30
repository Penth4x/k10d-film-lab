#!/usr/bin/env bash
set -euo pipefail

# Fail CI only if the specific kernel files compiled by Film Lab have drifted
# between the pinned submodule commit and the upstream branch head.
check_pin_paths() {
    local sub_path="$1"
    local branch="$2"
    shift 2
    local paths=("$@")

    local pinned
    if git rev-parse --verify HEAD >/dev/null 2>&1; then
        pinned="$(git rev-parse "HEAD:${sub_path}")"
    else
        pinned="$(git -C "${sub_path}" rev-parse HEAD)"
    fi

    git -C "${sub_path}" fetch --quiet --depth 1 origin "${branch}"
    local remote_head
    remote_head="$(git -C "${sub_path}" rev-parse FETCH_HEAD)"

    if ! git -C "${sub_path}" diff --quiet "${pinned}" FETCH_HEAD -- "${paths[@]}"; then
        echo "ERROR: Film Lab kernel sources in ${sub_path} drifted vs origin/${branch} (${remote_head}):" >&2
        git -C "${sub_path}" diff --stat "${pinned}" FETCH_HEAD -- "${paths[@]}" >&2
        echo "Update the ${sub_path} submodule pin so Film Lab stays in lockstep with upstream kernels." >&2
        exit 1
    fi
    echo "OK: ${sub_path} (${paths[*]}) matches origin/${branch} (${remote_head}, pinned ${pinned})"
}

check_pin_paths "third_party/qemu" "frn-publish" "hw/frn/prime/"
check_pin_paths "third_party/k10d-firmware-c" "custom/lvgl-lua-poc" "custom/k10d_fx_kernels.h" "custom/k10d_fx_kernels.c"
