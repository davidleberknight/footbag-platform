---
name: extended-doc-sync
description: Drift audit of the documents and the application's service headers and comments, read go-live first. Finds where documents, design intent, comments and code disagree, verifies each in a fresh context, and brings every one to the maintainer with a recommended answer derived from the design intent. Run only when the maintainer asks for an "extended doc sync" by name; never inferred, and not the per-change doc-sync.
disable-model-invocation: true
---

# Extended doc sync

The audit that leaves the documents, the design intent and the application's comments and
service headers consistent with the code. No source is presumed correct: a design passage can
be stale, a comment can lie, and code can have drifted from the design. Every discrepancy goes
to the maintainer under `.claude/rules/asking.md`, which also fixes the order a recommendation
is derived in. This is drift only; defect hunting is the separate bug-hunt pass.

Scope is the convention-gate decision's: document accuracy, service file-header accuracy, and
the accuracy of every operational file a go-live document names (a script and its remote half,
Terraform, Docker, the go-live code), its header and comments against its code. Test, legacy
and freestyle-tree comments, and scripts no go-live document names, are held by the comment
rule and the conventions gate; the harness by the `update-config` review.

## How it is built

`scripts/extended-doc-sync-inventory.ts` does everything mechanical: it runs the mechanical
checks and the parity gates, and cuts the repository into slices derived from the code, one per
service carrying its controller, templates, statement groups, stories and data-model and design
sections, the rest per directory or per document. Its header says how. Tier A is what must be
correct at go-live; tier B waits until after launch. The saved workflow
`.claude/workflows/extended-doc-sync-stages.js` then runs two model stages, both Sonnet: one
reader per file pack (`FILE_BRIEF.md`) or document slice (`READ_BRIEF.md`), and verifiers that
see the two sides but not the reader's reasoning and try to refute each candidate
(`VERIFY_BRIEF.md`).

The approved scope may be cut into areas, each every document section on one critical
subject plus every operational file those sections name. An area's files are read whole,
each against every line naming it, before its documents; a file is read once, and again only
when its code, or a line about it, changes other than by an approved edit. A run reads at
most the scope's `runLines` (20,000 by default, about eight readers, a small remainder taken
with it) and the next run resumes where it stopped.
The bug hunt takes the same areas and units (`--purpose hunt`) once this audit has recorded
an area and the maintainer has ruled its findings.

## Run

When the private checkout holds a handover for this process (a `HANDOVER_*.md` whose title
names the extended doc sync or the bug hunt), read it whole first: it carries the
coordination state across sessions and the maintainer's rulings for this stretch of work,
which win over a step here they contradict.

Run directory: `footbag_private_repo/doc-sync-run/<date>-<n>/` (the next unused n), gitignored there, written `<run>`.
Ledger: `footbag_private_repo/DOC_SYNC_LEDGER.json`. When the private checkout is absent, say so
in one line, put `<run>` and the ledger under the session scratchpad, and omit `--private-root`.

1. `npx tsx scripts/extended-doc-sync-inventory.ts --status --ledger <ledger> --private-root footbag_private_repo`
   shows each tier's position, the next slices and the open findings. Open findings are asked
   before more slices are read. Under an area scope read only the `approved scope` line and
   its `next in scope` lines: `<k>/9 slices recorded` counts whole areas, and `(<n> lines,
   <m> files to read)` is the area's document lines and its files still unread, not the
   run's size, which the inventory's summary gives. The tier A and B lines and the stale-slice
   count describe the whole repository; they are neither this scope's progress nor a fault.
   Tell the maintainer which area or areas the run covers and what is left of each after it;
   the areas after the current chunk are unread as planned.
2. `npx tsx scripts/extended-doc-sync-inventory.ts --inventory --out <run>/inventory.json --ledger <ledger> --private-root footbag_private_repo`
   selects the next slice of the approved scope the ledger records, as many as that scope
   allows a run (for areas, the next reads within its line budget); the script refuses
   anything outside it. Without `--slice` a run takes the areas in scope order and may go on
   into the next area's files. `--slice <area>` reads exactly the named areas and lifts the
   line budget, reading each area whole, so use it only to stop at an area boundary, and only
   once the inventory shows the area's due lines fit the budget. Only the maintainer changes the scope; an approved one is written with
   `--set-scope --scope <file> --ledger <ledger> --private-root footbag_private_repo`, which
   refuses a scope that leaves any section of its documents in no area. Read its
   summary line, its failing gates and its mechanical findings; a detector that fires many times
   in one document is one finding with a count and two or three examples. Tier B is not run
   before launch unless the maintainer asks.
3. Before step 4, tell the maintainer the reads (each area, its file packs and its
   documents) and their size in lines, and run them only on their go for that run.
4. `Workflow({ name: 'extended-doc-sync-stages', args: { slices: <inventory's read>, priorRulingsPath: '<run>/inventory.json', runId: '<date>-<n>', resultsPath: '<run>/results.json' } })`.
   Report slices read, candidates, refuted, findings by severity, and the tokens its completion
   notice gives; rerun only a slice it reports failed.
5. `npx tsx scripts/extended-doc-sync-inventory.ts --record --results <run>/results.json --ledger <ledger> --from <run>/inventory.json`
   marks the slices read and carries the findings to the ledger. Check that the ledger's open
   findings grew by the results' finding count. Then stop: the next batch runs
   only on the maintainer's go.

## Ask

From a fresh session, reading only `--status`, the ledger's open findings, the inventory's
mechanical findings and the cards, so each question is asked from a small context.

- A finding a verifier confirmed with a named wrong side is applied as its `why` says, never
  re-derived, by parallel editing agents over disjoint files. Before any other finding reaches
  the maintainer, re-derive it with the `design-intent` skill: read
  its governing passage and the code this session, never copying the reader's verdict, and drop,
  saying so, any the intent does not bear out. An `unverified` finding is checked by a
  fresh-context subagent first.
- A finding the design intent settles unambiguously, or, only where the design is silent, the
  AWS Well-Architected Framework or the vendor's published guidance settles (researched this
  session, the page cited), is settled whatever its severity, and so is each mechanical
  finding. A settled finding is never asked, not even to ratify: it is applied, shown to the
  maintainer as literal BEFORE/AFTER, and recorded as a ruling naming the settling passage.
  One that touches an IFPA document, wording members or visitors read, the harness,
  `.github`, or a change of meaning or design is asked like an unsettled one. Every question
  is its own message, one at a time, never a list. A tier B S3 finding is recorded and left for after
  launch, not asked.
- Then each finding neither settles, S1 first, one at a time, at most ten in a session,
  under the asking rule, written for someone reading on a phone who saw none of the run. After
  the bold title, each message opens with "What this is:" two or three short sentences saying
  what the feature is, where it shows on the site and who sees it, in everyday words, with no
  file name, identifier or internal term (a term that clashes with a site term, such as "tier",
  is not used); then what each side says, one sentence each. Every fact the message states about
  the site (a page, its title, its address, how a member reaches it, a button or link label, a
  notice, who sees it) is read this turn from the template, the route and the page-shaping
  service, and quoted verbatim, or checked by a fresh-context subagent first; never from memory.
- The maintainer triages every ruling; no record is assumed. A tiny fix, a document's or
  comment's wording with no change of behaviour or design, is applied in the asking session once
  the maintainer says so. For anything larger a card is one option, not the default: each new
  card, and each step added to one (the `tracker-ops` skill), is its own question. A record
  names the losing side, the winning passage and the exact change. A feature not yet built is
  recorded and left. No doc-sync session changes public page wording; wording on the freestyle
  pages goes to the freestyle maintainer.
- Record the rulings: write `{ "findings": [], "rulings": [{ "id", "title", "ruling" }] }`,
  each id the finding's, and run step 5's `--record` with it and the run's inventory. A ruled
  finding leaves the open list, and the next run is told never to raise it again.
- As soon as a file's fixes are in and tested (its code, its header or a document line about
  it), mark that file checked so the fix costs no reread, even with other findings open:
  build a fresh inventory and run `--accept-edits --ledger <ledger> --from <fresh inventory>
  --units <file unit ids>`, naming only the files this session changed. It refuses a file an
  open finding still names. Any session that fixes a bug in a read file does the same. A file
  someone else changed is cleared the same way once its changed lines, diffed against the text
  last read with line numbers ignored, have been checked beside the file; it is read whole
  again only when an open finding still names it or the change is too large to check that way.
  Once no finding is open, run it without
  `--units` to mark the edited area documents checked.

## Sensitive data

Never put raw emails, phone numbers, addresses, private names from non-public data, password
hashes, tokens, session values, API keys, staging credentials or demo-user identifiers in a
finding, question or ledger. Use `[redacted-email]`-style placeholders, counts, or table,
column, route, service and test names.

## Stop when

A batch stops once its findings are recorded in the ledger. An asking session stops when the
open findings are ruled or the ten-question cap is reached. Tier A is done when `--status` shows
every tier A slice recorded and no open finding left; an area scope is done when `--status`
shows every area and file unit recorded and no open finding left.
