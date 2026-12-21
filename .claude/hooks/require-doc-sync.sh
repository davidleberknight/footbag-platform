#!/usr/bin/env bash
# Stop hook: a turn that changed code is reminded, once per distinct change, to run the
# per-change doc sync. Only files git can see count, and a turn waiting on background work
# is never held. track-doc-sync.sh arms the marker. The gate clears only
# when scripts/doc-sync-diff.ts has written a receipt whose hash matches the tree's
# current non-documentation change, as scripts/lib/doc-sync-diff-hash.sh computes it
# for both sides; loading the skill clears nothing, and a code edit after the check
# re-arms it. Plan mode never blocks. Claude Code ends the turn after eight
# consecutive blocks, which bounds a stuck loop.
# Fail-open: a parse problem, or a project without the hash helper, lets the turn end.
set -uo pipefail
input="$(cat)"
sid="$(jq -r '.session_id // empty' <<<"$input" 2>/dev/null)" || exit 0
[ -n "$sid" ] || exit 0
[ "$(jq -r '.permission_mode // empty' <<<"$input" 2>/dev/null)" = plan ] && exit 0
[ "$(jq -r '.background_tasks // [] | length' <<<"$input" 2>/dev/null)" -gt 0 ] 2>/dev/null && exit 0
dir="$(jq -r '.scratchpad_dir // empty' <<<"$input" 2>/dev/null)"
base="${dir:-${TMPDIR:-/tmp}}"
marker="$base/.doc-sync-pending-$sid"
receipt="$base/.doc-sync-receipt-$sid"
[ -f "$marker" ] || exit 0
proj="${CLAUDE_PROJECT_DIR:-$(jq -r '.cwd // empty' <<<"$input" 2>/dev/null)}"
[ -n "$proj" ] && [ -f "$proj/scripts/lib/doc-sync-diff-hash.sh" ] || exit 0
paths=""
state=""
while IFS= read -r p; do
  [ -n "$(git -C "$proj" ls-files --cached --others --exclude-standard -- ":(literal)$p" 2>/dev/null)" ] || continue
  paths+="$p"$'\n'
  state+="$p $(sha256sum < "$proj/$p" 2>/dev/null)"$'\n'
done < <(sort -u "$marker")
if [ -z "$paths" ]; then rm -f "$marker"; exit 0; fi
now="$(cd "$proj" && bash scripts/lib/doc-sync-diff-hash.sh 2>/dev/null)" || exit 0
[ -n "$now" ] || exit 0
if [ -f "$receipt" ] && [ "$(jq -r '.hash // empty' "$receipt" 2>/dev/null)" = "$now" ]; then
  rm -f "$marker"
  exit 0
fi
reminded="$base/.doc-sync-reminded-$sid"
[ "$(cat "$reminded" 2>/dev/null)" = "${state%$'\n'}" ] && exit 0
printf '%s' "$state" > "$reminded"
changed="$(printf '%s' "$paths" | head -8 | paste -sd, - | sed 's/,/, /g')"
jq -cn --arg r "$receipt" --arg c "$changed" '{decision:"block",reason:("Code changed since the per-change doc sync last checked it (" + $c + "). Run `npx tsx scripts/doc-sync-diff.ts --receipt " + $r + "`, follow the doc-sync skill on what it prints. Apply settled drift this change caused and show it as literal BEFORE/AFTER; ask only about what the intent leaves open. Then finish the turn.")}'
exit 0
