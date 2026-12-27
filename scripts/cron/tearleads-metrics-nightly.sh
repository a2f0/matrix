#!/usr/bin/env bash
# Nightly Tearleads metrics refresh and production publish for
# https://metrics.tearleads.com (a2f0/matrix#124, superseding
# tearleads-reviews-metrics.sh).
#
# Uses Hermes's dedicated standing clones ("Scheduled runs" in docs/health.md):
#   - the matrix clone that holds this script, normally ~/github/matrix-hermes
#     (reviews sync/report v2, ci:report, delivery:report, tearleads:probes)
#   - its sibling tearleads-hermes clone
#     (deployProductionMetrics.sh --skip-terraform + live verification)
#
# Refuses dirty checkouts or non-main branches, never runs `mise trust`, and
# never reads or prints secret values. Soft-fails nightly hardware probes so a
# transient browser or network failure never blocks publishing fresh Reviews,
# CI, and Delivery data. Prints a short summary delivered by the Hermes
# no-agent cron job; full logs are kept in
# ~/.hermes/logs/tearleads-metrics-nightly/ (newest 30 runs).
set -euo pipefail

script_dir="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
matrix_workspace="$(CDPATH='' cd -P -- "$script_dir/../.." && pwd -P)"
# shellcheck source=scripts/cron/lib.sh
. "$script_dir/lib.sh"

cron_sanitize_git_env

BASE_PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export PATH="$BASE_PATH"

github_dir="$(dirname "$matrix_workspace")"
tearleads_repo="$github_dir/tearleads-hermes"
secrets_dir="${MATRIX_SECRETS_DIR:-$github_dir/matrix-secrets}"
reader_env="$secrets_dir/tearleads/prod/reviews-reader.env"
writer_env="$secrets_dir/tearleads/prod/reviews-uploader.env"

umask 077
log_dir="$HOME/.hermes/logs/tearleads-metrics-nightly"
mkdir -p "$log_dir"
chmod 700 "$log_dir"
log="$log_dir/$(date +%Y-%m-%dT%H%M%S).txt"
: > "$log"
chmod 600 "$log"

tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/tearleads-metrics-nightly-XXXXXX")"
SECONDS=0
current_step="startup"
step_start_seconds=0

utc_now() {
  date -u +%Y-%m-%dT%H:%M:%SZ
}

begin_step() {
  current_step="$1"
  step_start_seconds=$SECONDS
  printf -- '=== %s (%s, +%ss) ===\n' "$current_step" "$(utc_now)" "$SECONDS" >>"$log"
}

finish_step() {
  local step_elapsed=$((SECONDS - step_start_seconds))
  printf -- '--- %s finished (%s, +%ss, step %ss) ---\n' "$current_step" "$(utc_now)" "$SECONDS" "$step_elapsed" >>"$log"
}

append_log_file() {
  if [ -s "$1" ]; then
    awk '1' "$1" >>"$log"
  fi
}

# Report from the EXIT trap rather than an ERR trap: bash 3.2 (macOS
# /bin/bash) does not run the parent's ERR trap when a subshell such as
# `( ... ) >>"$log"` fails, and set -E would run an ERR trap inside those
# subshells, writing the report into the redirected log or report file.
# Subshells do not inherit the EXIT trap, so this reports once.
on_exit() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    local now_utc step_elapsed
    now_utc="$(utc_now)"
    step_elapsed=$((SECONDS - step_start_seconds))
    echo "Tearleads nightly metrics FAILED during: $current_step (exit $rc) at $now_utc (elapsed ${SECONDS}s, step ${step_elapsed}s)"
    echo "Last log lines:"
    tail -n 20 "$log" || true
    echo "Full report: $log"
  fi
  cleanup
  exit "$rc"
}

cleanup() {
  cron_release_lock
  rm -rf -- "$tmp_dir"
  cron_prune_logs "$log_dir" 30
}

trap on_exit EXIT

bun_bin_for() {
  cron_bun_bin_for "$1" "$log"
}

sync_clean_main() {
  local repo="$1"
  local label="$2"
  if [ ! -d "$repo/.git" ]; then
    echo "ERROR: $label not found at $repo" >>"$log"
    return 1
  fi
  local branch
  branch="$(git -C "$repo" branch --show-current)"
  if [ "$branch" != "main" ]; then
    echo "ERROR: $label ($repo) is on branch '$branch', expected 'main'; refusing to touch it." >>"$log"
    return 1
  fi
  if [ -n "$(git -C "$repo" status --porcelain)" ]; then
    echo "ERROR: $label ($repo) has local changes; refusing to touch it." >>"$log"
    return 1
  fi
  git -C "$repo" pull --ff-only >>"$log" 2>&1
  local pending="$repo/.git/matrix-cron-install-pending"
  : >"$pending"
  local bun_bin
  bun_bin="$(bun_bin_for "$repo")"
  (
    cd "$repo"
    PATH="$bun_bin:$BASE_PATH" bun install --frozen-lockfile >>"$log" 2>&1
  )
  rm -f -- "$pending"
}

begin_step "preflight"
cron_acquire_lock "$matrix_workspace" "tearleads-metrics-nightly" "$log"
sync_clean_main "$matrix_workspace" "matrix-hermes"
sync_clean_main "$tearleads_repo" "tearleads-hermes"
matrix_bun="$(bun_bin_for "$matrix_workspace")"
tearleads_bun="$(bun_bin_for "$tearleads_repo")"

if [ ! -e "$tearleads_repo/.secrets" ]; then
  echo "ERROR: $tearleads_repo/.secrets is missing" >>"$log"
  false
fi
if [ ! -r "$reader_env" ]; then
  echo "ERROR: $reader_env is missing or unreadable" >>"$log"
  false
fi

r2_mirror_args=()
if [ -r "$writer_env" ]; then
  r2_mirror_args=(--mirror-r2 --r2-env-file "$writer_env")
else
  echo "WARN: $writer_env not readable; running ci:report and tearleads:probes without --mirror-r2" >>"$log"
fi
finish_step

begin_step "reviews sync"
sync_json="$tmp_dir/sync.json"
(
  cd "$matrix_workspace"
  PATH="$matrix_bun:$BASE_PATH" bun run --silent agent-tool reviews sync --json
) >"$sync_json" 2>>"$log"
append_log_file "$sync_json"
finish_step

begin_step "reviews report"
reviews_json="$tmp_dir/reviews.json"
(
  cd "$matrix_workspace"
  PATH="$matrix_bun:$BASE_PATH" bun run --silent reviews:report --r2-env-file "$reader_env"
) >"$reviews_json" 2>>"$log"
append_log_file "$reviews_json"
finish_step

begin_step "ci report"
ci_json="$tmp_dir/ci.json"
(
  cd "$matrix_workspace"
  PATH="$matrix_bun:$BASE_PATH" bun run --silent ci:report \
    --repo-dir "$tearleads_repo" \
    "${r2_mirror_args[@]+"${r2_mirror_args[@]}"}"
) >"$ci_json" 2>>"$log"
append_log_file "$ci_json"
finish_step

begin_step "delivery report"
delivery_json="$tmp_dir/delivery.json"
(
  cd "$matrix_workspace"
  PATH="$matrix_bun:$BASE_PATH" bun run --silent delivery:report
) >"$delivery_json" 2>>"$log"
append_log_file "$delivery_json"
finish_step

begin_step "nightly hardware probes"
probes_json="$tmp_dir/probes.json"
probes_ok=0
probes_summary="failed (soft-failed; deployed without nightly-probes)"
deploy_extra=()
if (
  cd "$matrix_workspace"
  PATH="$matrix_bun:$BASE_PATH" bun run --silent tearleads:probes \
    --repo-dir "$tearleads_repo" \
    "${r2_mirror_args[@]+"${r2_mirror_args[@]}"}"
) >"$probes_json" 2>>"$log"; then
  probes_ok=1
  append_log_file "$probes_json"
  probes_summary="$(jq -r '"\(.latestStatus // "unknown") (\(.runCount // 0) runs, latest \(.latestDate // "none") @ \((.latestRevision // "")[0:9]), skipped=\(.skipped), r2=\(.mirroredR2))"' "$probes_json" 2>/dev/null || echo "succeeded")"
else
  probes_rc=$?
  echo "WARN: tearleads:probes failed (exit $probes_rc); continuing deploy with --without-nightly-probes" >>"$log"
  deploy_extra+=(--without-nightly-probes)
  probes_summary="failed (exit $probes_rc; soft-failed with --without-nightly-probes)"
fi
finish_step

begin_step "deploy production metrics"
deploy_out="$tmp_dir/deploy.txt"
(
  cd "$tearleads_repo"
  PATH="$tearleads_bun:$BASE_PATH" ./scripts/deploy/deployProductionMetrics.sh \
    --skip-terraform \
    "${deploy_extra[@]+"${deploy_extra[@]}"}"
) 2>&1 | tee "$deploy_out" >>"$log"
finish_step

begin_step "live verification"
printf '=== seo probe (%s, +%ss) ===\n' "$(utc_now)" "$SECONDS" >>"$log"
(
  cd "$tearleads_repo"
  PATH="$tearleads_bun:$BASE_PATH" bun run --silent agent-tool seo probe --page metrics.tearleads.com /
) >>"$log" 2>&1

generated_at="$(jq -r '.generatedAt' "$reviews_json")"
expected_stamp="Generated $(jq -r '.generatedAt[0:16] | gsub("T"; " ")' "$reviews_json") UTC"

required_ids=(
  'id="pulse-overview"'
  'id="ts-controls"'
  'id="tab-epochs"'
  'id="tab-core"'
  'id="tab-codebase"'
  'id="tab-api"'
  'id="tab-formal"'
  'id="tab-ci"'
  'id="tab-reviews"'
  'id="view-lines"'
  'id="view-health"'
  'id="section-ci"'
  'id="section-reviews"'
  'id="cp-compare-controls"'
)
if [ "$probes_ok" -eq 1 ]; then
  required_ids+=('id="nightly-probes"')
fi

required_badges=(
  /badges/endpoints.svg
  /badges/tla-models.svg
  /badges/lean-theorems.svg
  /badges/engine-wasm.svg
  /badges/ci-p50.svg
  /badges/review-runs.svg
)

verify_live_once() {
  local attempt="$1"
  local live_html="$tmp_dir/live.html"
  local data_index="$tmp_dir/data-index.json"
  local badge_headers="$tmp_dir/badge-headers.txt"
  local badge_body="$tmp_dir/badge.svg"
  local bust
  bust="$(date +%s)-$attempt"

  if ! curl -fsSL --connect-timeout 10 --max-time 60 -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
      "https://metrics.tearleads.com/?verify=$bust" >"$live_html" 2>>"$log"; then
    echo "live verification attempt $attempt: failed fetching /" >>"$log"
    return 1
  fi
  if ! grep -Fq "$expected_stamp" "$live_html"; then
    echo "live verification attempt $attempt: missing expected '$expected_stamp'" >>"$log"
    return 1
  fi
  local marker
  for marker in "${required_ids[@]}"; do
    if ! grep -Fq "$marker" "$live_html"; then
      echo "live verification attempt $attempt: missing $marker" >>"$log"
      return 1
    fi
  done

  if ! curl -fsSL --connect-timeout 10 --max-time 60 -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
      "https://metrics.tearleads.com/data/index.json?verify=$bust" >"$data_index" 2>>"$log"; then
    echo "live verification attempt $attempt: failed fetching /data/index.json" >>"$log"
    return 1
  fi
  if ! jq -e '.schemaVersion == 1 and (.datasets | type == "array") and (.datasets | length) >= 8' "$data_index" >/dev/null 2>>"$log"; then
    echo "live verification attempt $attempt: invalid /data/index.json" >>"$log"
    return 1
  fi

  local dataset_path
  while IFS= read -r dataset_path; do
    [ -n "$dataset_path" ] || continue
    case "$dataset_path" in
      /*) ;;
      *)
        echo "live verification attempt $attempt: dataset path '$dataset_path' is not site-relative" >>"$log"
        return 1
        ;;
    esac
    if ! curl -fsSL --connect-timeout 10 --max-time 60 -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
        "https://metrics.tearleads.com${dataset_path}?verify=$bust" 2>>"$log" \
        | jq -e 'type == "object"' >/dev/null 2>>"$log"; then
      echo "live verification attempt $attempt: failed validating $dataset_path" >>"$log"
      return 1
    fi
  done < <(jq -r '.datasets[].path' "$data_index")

  local badge
  for badge in "${required_badges[@]}"; do
    if ! curl -fsSL --connect-timeout 10 --max-time 60 -D "$badge_headers" -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
        "https://metrics.tearleads.com${badge}?verify=$bust" >"$badge_body" 2>>"$log"; then
      echo "live verification attempt $attempt: failed fetching $badge" >>"$log"
      return 1
    fi
    if ! grep -iq '^content-type:[[:space:]]*image/svg+xml' "$badge_headers" \
        || ! grep -Fq '<svg' "$badge_body"; then
      echo "live verification attempt $attempt: invalid SVG or content-type on $badge" >>"$log"
      return 1
    fi
  done
  return 0
}

# Cloudflare's edge can serve the previous version for a few seconds after
# `wrangler deploy`; retry the full live verification (bounded) before failing.
live_attempts=6
live_delay=5
live_ok=0
attempt=1
while [ "$attempt" -le "$live_attempts" ]; do
  if verify_live_once "$attempt"; then
    live_ok=1
    break
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -le "$live_attempts" ]; then
    sleep "$live_delay"
  fi
done
if [ "$live_ok" -ne 1 ]; then
  echo "ERROR: live verification of https://metrics.tearleads.com/ failed after $live_attempts attempts" >>"$log"
  false
fi
finish_step

dataset_count="$(jq -r '.datasets | length' "$tmp_dir/data-index.json")"
sync_summary="$(jq -r 'if .status == "synced" then "uploaded \(.uploaded // 0), alreadyRemote \(.alreadyRemote // 0), alreadySynced \(.alreadySynced // 0), totalLocal \(.totalLocal // 0)" else "\(.status) (uploaded \(.uploaded // 0), failed \(.failed // 0), stopReason \(.stopReason // "none"))" end' "$sync_json")"
reviews_summary="$(jq -r '"\(.totals.runs) runs (\(.totals.liveRuns) live, \(.totals.backfillRuns) backfill), \(.totals.matchedPrs) PRs across \(.repositories | length) public repos"' "$reviews_json")"
ci_summary="$(jq -r '"\(.workflows | length) workflows, \([.workflows[] | (.totalRuns // .storedRuns // 0)] | add // 0) runs, mirrored \(.mirroredKeys | length) R2 keys"' "$ci_json" 2>/dev/null || echo "updated")"
delivery_summary="$(jq -r '"\(.mergedPrs // 0) merged PRs (\(.firstMergedDate // "?")..\(.lastMergedDate // "?")), \(.trafficDays // 0) traffic days"' "$delivery_json" 2>/dev/null || echo "updated")"
version_id="$(sed -n 's/^Current Version ID: //p' "$deploy_out" | tail -n 1)"
if [ -z "$version_id" ]; then
  version_id="unknown"
fi

echo "Tearleads nightly metrics"
echo "Reviews sync: $sync_summary"
echo "Reviews report: $reviews_summary"
echo "CI report: $ci_summary"
echo "Delivery report: $delivery_summary"
echo "Nightly probes: $probes_summary"
echo "Generated: $generated_at"
echo "Deploy: https://metrics.tearleads.com/ (version $version_id, ${#required_ids[@]} sections, $dataset_count datasets, ${#required_badges[@]} badges verified)"
echo "Full report: $log"
