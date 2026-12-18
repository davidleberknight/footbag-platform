---
name: bug-hunt
description: Runs an adversarial bug hunt, one approved run at a time over the extended doc sync's area scope, for defects against the design intent - implementation (security and correctness, checked against expected outcomes written from the stories before the code is read), unsafe design on the highest-risk surfaces, and code that breaks clear intent, including harness guards that do not guard. Follows the extended doc sync area by area, which owns document drift. Orchestrates in plan mode in the MAIN session through a saved workflow whose hunters probe their own candidates, has every candidate refuted in fresh context, and writes findings to BUGS.md only after plan approval; remediation happens in later sessions. Started only by the maintainer typing `/bug-hunt`, usually with the words the issue review menu gives. Not a testing strategy, not a documentation audit and not browser QA.
disable-model-invocation: true
---

# Bug Hunt: adversarial defect hunt across design, code and the discrepancies between them


**This skill orchestrates; it does not read the catalogs itself.** The method detail lives
in four briefs, each read by the agent that needs it, never by the orchestrator, which keeps
the main session's context lean. `HUNT_BRIEF.md` is each hunter's checklist and
`REFUTE_BRIEF.md` each refuter's; the saved workflow `.claude/workflows/bug-hunt-stages.js`
hands them out. The other two:

- `REFERENCE.md`: the implementation-layer category catalog (4.4.1 to 4.4.54, the last
  being the UI/UX lane's method), the design-pattern divergence catalog (4.4B),
  cross-cutting observations, calibration lenses and search recipes.
- `DESIGN.md`: the oracle lane's method, and the design-layer method: the threat model,
  the contract, data, migration and parity sweeps, the optional tabletop, the refutation
  checklist and the design bug taxonomy.

## 1. Mission and defect layers

One hunt, three defect layers. Every finding names the layer that is defective, because the
layer routes the remediation (fix the spec, fix the code, or settle which side is wrong) and
misrouting a fix converts one bug into two:

- **Design/specification**: on a five-ranked surface, a requirement, design decision,
  contract, governance rule, migration rule or parity rule is unsafe or missing, such that
  competent future code would still produce wrong production behavior. Definition in
  `DESIGN.md`.
- **Implementation**: deployed code fails a clear requirement, domain invariant, or
  security or correctness expectation: every class in the `REFERENCE.md` catalog.
- **Discrepancy**: the code breaks a clear design intent, or a harness guard does not
  guard. Section 7.

Every finding carries a **trace**: the story criterion, design decision or domain invariant
it breaks. A candidate with no trace is recorded as Low or as a Lead, never above.

Do not assume the docs are right. When code and a doc disagree, the defect may sit in
either, in both, or in a missing tracked deviation. Reason from the platform goal, the
domain invariants and the authority order in root `CLAUDE.md`; never silently pick a side.
Section 13 draws the boundaries with the other skills.

## 2. Prompt contract

**Role:** white-hat adversarial reviewer for this repository: careful maintainer, security
engineer, domain analyst and hostile user trying to find real defects before production
does. Reject what violates the design even when it "works"; refute your own candidates
before believing them. What a checklist cannot settle is a question, not a deliberation.

**Objective:** a verified findings report in `BUGS.md` across the three layers, every
finding reproduced, every ambiguity resolved by the maintainer before the file is written.
Section 11 is the success checklist.

**Non-goals:** no browser QA, no redesign, no code or doc fixes, no test plan, no
speculative issues recorded as bugs, no remediation in the same session, and no
finding-count target: a short findings list is a valid result.

## 3. Hard constraints

- **Plan mode in the MAIN session, from resolution on.** The orchestrator is not a forked
  skill, because only the main session can ask the human. The hunt stage starts before plan
  mode, because plan mode stops its hunters writing probes and its results file; plan mode
  starts when the results come back to be resolved. The repository is never written: the
  sole writes are the hunters' throwaway probes in the session scratchpad, the run directory
  `footbag_private_repo/bug-hunt-run/<date>-<n>/`, `BUGS.md` after the maintainer approves the
  finalized plan, and the hunt ledger through the hunt record command (section 11).
- **Single deliverable, then a clean handoff.** Triage and fresh-context re-verification
  happen in a later session; the `BUGS.md` header carries the standing re-audit
  instruction (section 9).
- **Every genuine question is answered before finalizing**, asked per
  `.claude/rules/asking.md`, each message after its bold title opening with "What this is:"
  in everyday words, then the problem, the settled lines, and the one recommended answer, as
  the extended doc sync skill's Ask step does. Homework comes first: every fact about the site a question states (a page, its title and address,
  a button or link label, a notice, who sees it) is read this turn from the template, route and
  service and quoted verbatim, or checked by a fresh-context subagent; never stated from memory.
- **The workflow hunts, a fresh refuter judges.** Each hunter sweeps one pack and probes its
  own candidates; a refuter that never saw the hunter's reasoning judges each one real or
  not. The main session reads the verdicts and re-verifies only a finding above Low that
  has no failing probe. Agents have no channel to the human; they return questions with
  context and a recommendation.
- **Reproduce before recording.** An implementation finding carries one concrete
  reproduction, run by the hunter that found it: a request against the local dev server
  (`./run_dev.sh`, which the orchestrator starts only for a run that holds a route, local
  database only), a run of an operational script with every external binary stubbed through
  its test seam, a
  `sqlite3 -readonly` query against the local real-data build, a run of an existing test
  with `npx vitest run <file>`, or a throwaway probe in the session scratchpad, never
  committed. Never staging or production. A candidate with no reproduction is a Lead naming
  the reproduction that would settle it.
- **Rendered confirmation for visitor-facing claims stays in the main session.** A finding
  about what a visitor sees is CONFIRMED only against rendered output, never templates
  alone; static tracing locates, the orchestrator renders. When the kickoff does not
  authorize running the app, the candidate is a Lead naming the render as its step.
- **Never stage, commit, push or pull.** No done-tracking: findings leave `BUGS.md` when
  their fix lands; no closures, dates or RESOLVED markers.

## 4. Scope

- **The doc sync's scope, one run at a time.** A run hunts what the extended doc sync's
  approved area scope and line budget hand it (its inventory with `--purpose hunt`): area by
  area, only as far as the doc sync has recorded and the maintainer has ruled, each unit once,
  never again: a later change or fix to it is checked by the session that makes it, with the
  per-change doc sync and its tests. The hunt ledger (`footbag_private_repo/BUG_HUNT_LEDGER.json`) holds
  the run position and the rulings. A run may go on beside the next area's doc sync in another
  session (they write different ledgers), but never beside another hunt run or a `BUGS.md`
  triage session, which writes the same file and takes finding IDs. A run starts only on the maintainer's go for that run,
  after its size is reported. A unit the inventory marks for the freestyle hunt goes to
  `freestyle-bug-hunt`, and a pipeline unit is hunted under the pipeline invariant gate. When
  the private checkout is absent, say so in one line, keep the run directory and hunt ledger
  in the session scratchpad, and hunt as usual.
- **Implementation layer:** the run's units; for a run holding a route, the deployed
  surface, derived fresh per
  `.claude/skills/deployed-surface/SKILL.md`.
- **Design layer:** the threat model over the five-ranked surfaces and the stories behind
  them, undelivered ones included. "Not built yet" is a status fact, never a finding.
- **Discrepancy layer:** the deployed code against the clear intent of the story, decision,
  rule or service contract that governs it, and the `.claude/` guards against what they
  claim to block.
- **Tracked deviations are not findings**; a stale tracker issue is.
- **Standing exclusions:** CAPTCHA acceptance criteria (Turnstile deferred by design); the
  `legacy_data/` pipeline, hunted by its own subagent (migrated data shaping deployed routes,
  and migration and go-live design, stay in scope). Per-run exclusions come only from the
  kickoff prompt and are recorded in the scope note.
- **Post-go-live source of truth** is the production database; flag any design or code
  implying a runtime dependency on migration inputs after go-live unless a canonical doc
  retains one.
- For a narrow ask, dispatch only the relevant lanes and say which were skipped and why.
  Never print raw member PII, hashes, tokens or credential-like values.

## 5. Orient (orchestrator): load the minimum

1. When the private checkout holds a handover for this process (a `HANDOVER_*.md` whose
   title names the bug hunt or the extended doc sync), read it whole first: it carries the
   coordination state across sessions (the run in flight, the batch, the chunk) and the
   maintainer's rulings for this stretch of work, which win over a step here they
   contradict. Then this file and the two briefs' tables of contents.
2. Root `CLAUDE.md`: the authority order (do not restate it).
3. `npx tsx scripts/extended-doc-sync-inventory.ts --status --purpose hunt --scope-from footbag_private_repo/DOC_SYNC_LEDGER.json --ledger footbag_private_repo/BUG_HUNT_LEDGER.json --private-root footbag_private_repo`,
   then the same with `--inventory --out <run>/hunt.json` in place of `--status`. Then
   `npx tsx scripts/bug-hunt-inventory.ts --inventory --from <run>/hunt.json --oracle footbag_private_repo/bug-hunt-run/oracle --out <run>/inventory.json`
   and `--pack --inventory <run>/inventory.json --out <run>/packs`. `<run>` is
   `<date>-<n>`, the next unused n; a run directory with no `rulings.json` was never
   recorded and is not a batch, and nothing but this batch's files goes in it. Tell the
   maintainer first where the hunt stands within the area, as "batch N of area X: U units,
   L lines, P packs; H of the area's T units hunted before it, R left after it". The status
   line counts whole areas (`0/9 scope slices hunted` stays 0 until an area's last unit is
   hunted), and `next: <area> (<k> units)` is units due, not the area's size; H is the sum
   of `huntUnits` in the recorded run directories whose `hunt.json` reads that area, N is
   their count plus one, T is H plus the units due. A unit two areas share is due under both
   until hunted, so a later area's count falls as earlier batches record. An area "waiting on
   doc sync" waits for its own doc sync to be recorded and ruled, which the maintainer runs
   chunk by chunk: say "areas X to Y wait for their own doc sync, as planned", and call it a
   problem only when the area this run should hunt is waiting. Go on only on their go for
   this run. Every unparsed route is read by the auth-gate class pack; say how many there are.
4. The main session builds the tracked-work list itself, with no agent: each finding in
   `footbag_private_repo/BUGS.md` as `B<N>: <title>`, each Lead by its title, and each open
   issue title from the maintainers' private tracker (`gh issue list -R "$FOOTBAG_PRIVATE_REPO" --state open`,
   read-only); it goes to the workflow as an array of strings, one item each. If
   `FOOTBAG_PRIVATE_REPO` is unset, say one line that the tracker is not wired here and
   proceed with `BUGS.md` alone. A hunt run never re-audits existing `BUGS.md` entries; that
   is the triage the `BUGS.md` header instructs, which starts only once every unit of the
   current chunk's areas is hunted.
5. The hunt inventory hands out no unit of an area the doc sync has not recorded and the
   maintainer has not ruled, and lists those areas as waiting; when it hands out none, say so
   in one line and recommend the next doc sync run. Each unit's text ends with the document
   lines that name it, checked by the doc sync: they state what the unit must do.
6. Start the dev stack (`./run_dev.sh`) only when the pack summary has a class pack (the run
   holds a route) and the kickoff allows it. Otherwise a probe is a test run, a throwaway
   probe in the scratchpad, or a script run with every external binary stubbed through its
   test seam; a candidate only a running stack could reproduce stays a Lead.

Governance and IFPA pre-reads (`docs/DATA_GOVERNANCE.md`, `ifpa/*`) are loaded by the lane
whose candidate touches them and re-read by the orchestrator when it verifies.

## 6. Method: oracle, hunt, refute, resolve

1. Oracle, only when the inventory lists a changed story: `Workflow({ name: 'bug-hunt-stages', args: { stage: 'oracle', stories: <the inventory's changed stories>, oracleDir: 'footbag_private_repo/bug-hunt-run/oracle' } })`.
   The oracle directory persists across runs and each row file carries the hash of the story
   text it was written from, so an unchanged story keeps its rows.
2. Hunt: `Workflow({ name: 'bug-hunt-stages', args: { stage: 'hunt', packs: <the pack summary's packs>, oracleDir, probes: <true unless the kickoff says not>, devUrl: <only when the stack runs>, priorRulingsPath: '<run>/hunt.json', scratchDir: <session scratchpad>/probes, tracked: <step 4's list, an array of strings>, resultsPath: '<run>/results.json' } })`.
   It hunts every pack, keeps candidates below the confidence floor as Leads, pools the rest
   to fresh-context refuters, and writes the proposed findings, Leads and questions.
3. Every unit it returns as not reached is hunted again in a pack of its own, until none is.
4. When the run holds a route that renders a page, the UI/UX pass (`REFERENCE.md` 4.4.54)
   runs as its own agent on the dev stack:
   `general-purpose` with the Playwright MCP tools, one snapshot per page per viewport,
   measured with the rendered-style helper, no screenshots.
5. Re-verify in the main session only a finding above Low with no failing probe, and spot-
   check a sample of classifications against the catalog. Then calibrate against the
   do-not-flag list (section 10).

The orchestrator owns the coverage ledger, one row per success criterion of a deployed
story, from the rows the hunters return: probe-verified, test-verified, traced or unchecked.

### Phase H: resolve, then finalize

No finding is finalized while it rests on a guess. Work every discrepancy through the
sources first. Where unambiguous design intent, or, only where the design is silent, the
AWS Well-Architected Framework or the vendor's published guidance (researched this session,
the page cited) settles the answer, the finding is recorded as the sources settle it and
never asked, not even to ratify: its proposed `BUGS.md` entry names what settled it, and the
maintainer sees it in the plan they approve. Only what neither settles goes to the
human BEFORE the report is finalized, one at a time, at most ten in a session, each
self-contained with a recommendation derived from design intent. Classify each open design
decision by owner (CTO (project maintainer), IFPA secretary, IFPA Board (bylaw votes only:
funds account, dues and membership levels, election timing), legacy-site webmaster,
technical design) so the right person is asked. Only when every question is answered and
the section 11 conditions have been walked as a literal checklist does the plan get finalized:
the complete proposed `BUGS.md` content, the scope note and the coverage summary. Exit plan
mode; on approval, write `BUGS.md` exactly as approved and deliver the closing summary.

## 7. The discrepancy lane

The lane reads what the code does beside what the design clearly intends, worked out from
the authority order in root `CLAUDE.md` with the `design-intent` skill's standard for
"clear". It looks for behavior, not wording (wording drift is the extended doc sync's).
Three outcomes:

- **Code bug.** The intent is clear; the code does not carry it. Routed to the
  implementation group with its trace and reproduction.
- **Unclear intent.** The sources leave two readings standing. This is never recorded as a
  finding: it is a question to the maintainer, asked one at a time under
  `.claude/rules/asking.md`, with the reading the intent best supports recommended.
- **Stale story.** The code carries the story, but the story misses or contradicts what its
  actor is trying to do (`user-intent`). Never recorded as a finding: a question to the
  maintainer, naming the actor and goal, each side and the recommendation.

Two shapes the lane always covers: harness guards that do not guard (a guard hook
bypassable by substitution or reordering, a permission only a hook carries, an agent chain
drifted from `settings.json`), deduped first against `scripts/ci/assert_claude_harness.sh`
and stopping where the guide marks a divergence deliberate (`REFERENCE.md` 4.4.48); and a
gate whose implementation covers less than its name or comment says, which is a
configuration defect here while a missing gate is a `write-tests` hand-off. The
orchestrator re-derives the intent itself before recording.

## 8. Fix recommendations start from design intent

Every finding carries a remediation recommendation, derived top-down:

1. Establish what the design intends from the authority order (governing documents, then
   design decisions, user stories, data model, rules and service contracts; for a harness
   finding, `docs/CLAUDE_CODE_GUIDE.md` and `claude-harness-governance.md`), re-reading the
   cited passages this run. State it in the finding's **Design intent** field. If the intent
   itself is the defect, the fix is a design fix saying what the corrected intent should be.
2. Name the defective layer (section 1), then descend to the minimal point of repair.
3. Recommend the minimal change, 1 to 3 lines, not a diff. If remediation needs design
   discussion, say so and stop short of drafting it.

Never recommend patching code to match a doc, or editing a doc to match code, without first
establishing which one is wrong.

## 9. Severity and output

**Severity** is one scale for all layers, per the risk rubric in `docs/TESTING.md`, and it
is calibrated from the reproduction: what the reproduction showed decides, not what the
class could in principle do. A class that can be Catastrophic lands as Medium when the
reproduction shows a cosmetic effect, and the finding says why.

Catastrophic: identity compromise or wrong-identity linking, broad PII or credential leak,
admin takeover, data loss, auth bypass, unsafe cutover, a harness bypass reaching code
execution or credential exfiltration. High: role escalation, single-record privacy leak,
unauthorized mutation, anti-enumeration bypass, session theft, silent loss of a
security-critical notification, missing webhook idempotency, divergent staging and
production adapters, a harness guard evadable in one step. Medium: a user-visible feature
break, public-record display error, operational workflow break, a silent break from a
non-shipped asset. Low: cosmetic issues, dead code, redundant guards, stale comments with
no behavioral consequence.

**Output.** Single sink: `BUGS.md` in the private operations checkout
(`footbag_private_repo/BUGS.md`, gitignored there), written once, after approval; on a machine
without that checkout, the session scratchpad. Groups in
order: (1) security and correctness severity sections (Catastrophic, High, Medium, Low; a
section exists only when it has findings), implementation findings and harness guard
bypasses; (2) design bugs (specification layer), ordered by severity; (3) pattern
divergence (`REFERENCE.md` 4.4B); (4) Leads (unverified): the only home for suspicions, admitted only when confirmation needs
expensive deep verification or staging or production access, each naming the step that
would settle it, no ID. One running B-ID sequence across all groups, continued from the
`Next finding ID` pointer; never reuse a retired ID.

```markdown
##### B<N>: <short title>

- **Layer:** design | implementation | discrepancy
- **Trace:** <the story criterion, design decision or domain invariant it breaks; none
  caps the finding at Low>
- **Location:** `src/<path>:<line>`, or the doc, rule or config section; cite both the
  governing text and the code when both exist
- **Class:** <a REFERENCE.md 4.4.x / 4.4B.x category, or a DESIGN.md category>
- **Owner:** <design and harness findings only: CTO (project maintainer) | IFPA secretary |
  IFPA Board (bylaw votes only) | legacy-site webmaster | technical design>
- **Verification:** <path traced and refutation attempted; fresh-context refutation
  (required above Low); rendered against the running app (visitor-facing)>
- **Design intent:** <what the design intends, naming the sources (section 8)>
- **User intent:** <functional findings only: the actor and goal, from `user-intent`>
- **Description:** <1 to 3 sentences>
- **Confidence:** reproduced | traced end to end, not reproduced
- **Evidence / reproduction:** <the command or request run and what it returned; a code
  citation alone is not a reproduction; or the two quoted passages for a discrepancy>
- **Impact:** <what fails, what leaks, who is affected, why it survives to production>
- **Suggested fix:** <design-intent-first; 1 to 3 lines>
- **Existing test coverage:** <"covered by tests/X.test.ts" | "no test covers this">
```

Design findings whose decision is still open are not recorded; they are asked (Phase H).

**Header.** The `BUGS.md` header records the coverage ledger's counts per status.

**Fresh-context re-audit instruction.** The `BUGS.md` header carries a standing instruction
to the remediation session: before acting on any finding, a fresh context re-resolves the
cited locations, re-derives the design intent from the named sources, attempts to refute
the finding, and confirms the recommended fix is minimal at the correct layer. A finding
that fails the re-audit is returned to the maintainer with the refutation.

**Remediation.** No finding is fixed in the hunt session. A finding leaves `BUGS.md` when
its fix lands.

## 10. Anti-patterns: what not to flag

False-positive calibrators, never suppression of verified bugs. When uncertain, verify to a
yes or no.

- "Hard to read", "file too long", untyped `any` without a runtime miscast, performance
  outside 4.4.47, "UX could be friendlier".
- Undelivered-feature absence, documented-deferred work, CAPTCHA criteria, the
  `legacy_data/` pipeline: status facts or exclusions.
- A missing test or gate with no named invariant; and even with one, it is a `write-tests`
  hand-off, not a finding here.
- Grammar or style preferences, speculative risks with no evidence, duplicates, anything
  that stops mattering after go-live.
- Harness: anything `scripts/ci/assert_claude_harness.sh` already pins, a divergence the
  guide marks deliberate, or a vendor-guidance observation (that is `update-config`'s).
- "Dead / unused / removable": a valid Low finding only after removal is proven
  behavior-neutral; an allow-list entry or middleware whose only effect is the absence path
  can be load-bearing.
- Document, comment and service-header drift, and every mechanical hygiene hit: the
  `extended-doc-sync` skill's, listed as a hand-off. Code that breaks the intent the stale
  text once carried is a code bug and stays.
- A pattern `scripts/ci/assert_conventions.sh` already gates: a hit means the gate is
  broken, a configuration defect, never a pattern finding.

## 11. Stopping condition: every unit, once

Every unit the inventory lists for this run is hunted with every category that applies. Rank
decides the model, effort and order, never whether a unit is hunted. The run is
done when:

- (a) when the run holds a route, the deployed surface was re-derived this run and every story classified per
  `.claude/skills/deployed-surface/SKILL.md`, each deployed story's expected outcomes written
  from its text before the code was read (the oracle);
- (b) every pack has returned, and every unit is marked read (none not-reached);
- (c) every cross-cutting class pack, when the run has any, has returned over the run's routes;
- (d) every candidate is probed where it can be and judged real, not real, or kept as a Lead
  by a fresh-context refuter, and a final sweep for each major noun in the findings has run;
- (e) the coverage ledger has a row for every success criterion of a deployed story the
  run's routes serve, and none
  behind a five-ranked surface is unchecked;
- (f) every question was resolved one at a time before the plan was finalized, and output
  is restricted to `BUGS.md`.

One discipline is mandatory: **invert the question** (the hunt brief's first step). The
scenario tabletop in `DESIGN.md` is optional: run it when the kickoff names a design area, or
when the leads cluster on one flow. A short findings list is a valid result; never re-sweep
to reach a count. After the approved write, record the run and the maintainer's rulings:
write `{ "rulings": [{ "id", "title", "ruling" }] }` (a `findings` key is refused; defects
live in `BUGS.md`) and run
`npx tsx scripts/extended-doc-sync-inventory.ts --record --purpose hunt --results <run>/rulings.json --ledger footbag_private_repo/BUG_HUNT_LEDGER.json --from <run>/hunt.json`.
The record prints the units it marked hunted; check that it equals the batch's unit count.
The next run's hunters are told never to raise a ruled finding again. When a handover
coordinates the process, rewrite only the hunt's line of its status, re-reading the file
just before the edit, since a doc sync session may be running beside this one: the area, batches recorded, units hunted and
left, and what the next session does. Then stop: the next run starts only on the maintainer's go.

## 12. After the write

End with one short summary: counts per group and severity; the two or three
highest-leverage findings in one sentence each; the `write-tests` hand-offs by defect
class; open decisions by owner (should be none); and the offer to plan remediation per
finding, gated by the maintainer, one at a time, starting from the fresh-context re-audit.

**Attack this skill, every run.** Where did its filters, exclusions, ranking or stopping
wording let a bug slip this run? Record concrete skill-improvement notes in the closing
summary; never edit the skill mid-hunt. **Close the loop on escaped defects**: a false
negative found after a hunt becomes a permanent deterministic check through `write-tests`;
a new class becomes a proposed catalog category. A false positive that survived
verification names the verification step that should have caught it.

**Calibration.** Every escaped defect becomes a seeded one in the replay corpus
(`footbag_private_repo/BUG_HUNT_CORPUS.md`, created with the first): the one-line break that reintroduces it, its
file, its trace and the lane that should have caught it. After a change to this skill or
its briefs, apply each break to a scratch copy of the current tree, run the changed lanes
on it, and record each lane's recall in the corpus file. A lane or a discipline earns its
place by what it catches there.

## 13. Boundaries

- **`freestyle-bug-hunt`** owns trick CONTENT accuracy: the freestyle domain invariants and
  consistency with the recorded doctrine. Everything else on the freestyle surfaces is fair game
  here. Only a candidate grounded in a freestyle domain rule hands off there.
- **`extended-doc-sync`** owns drift between documents, design intent, comments and code,
  and runs first; `doc-sync` owns the per-change check. This hunt lists a stale document
  as a hand-off to them, never a finding.
- **`write-tests`** owns every test and gate gap, including the escaped-defect check.
- **`update-config`** owns the harness review against vendor guidance and every harness
  edit; this hunt reports harness defects, edits nothing.
- **`scripts/ci/assert_claude_harness.sh`** is the deterministic harness self-check; the
  discrepancy lane dedups against it.
- Browser QA (`browser-qa`), the testing strategy (`docs/TESTING.md`) and remediation are
  out of scope.

## 14. Known limitations

- No live AWS contact and no GitHub-side settings visibility: record a narrow Lead or ask
  one question rather than guess.