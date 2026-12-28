---
name: bug-hunt
description: The bug hunt method that the story-check skill reads for its hunt step. Never started on its own.
disable-model-invocation: true
user-invocable: false
---

# Bug hunt: the method

The hunt step of the `story-check` skill, which owns the process and the one
findings file. The expected outcomes are the stories' own success criteria. It looks for real defects in the code a topic's stories reach, judged against what
the design intends, and changes nothing. The detail lives in files each agent reads for itself, so
the main session does not: `HUNT_BRIEF.md` (each hunter's checklist), `REFUTE_BRIEF.md` (each
refuter's), `REFERENCE.md` (the defect categories, search recipes and calibration) and `DESIGN.md`
(the design-layer method). The saved workflow `.claude/workflows/bug-hunt-stages.js` hands them out.

## Three layers

Every finding names the layer that is defective, because that decides the repair:

- **Design**: on a highest-risk surface, a requirement, decision, contract or governance rule is
  unsafe or missing, so that competent code would still behave wrongly (`DESIGN.md`).
- **Implementation**: the code fails a clear requirement, invariant, or security or correctness
  expectation (`REFERENCE.md`).
- **Discrepancy**: the code breaks a clear design intent, or a guard does not guard.

Every finding carries a trace, the success criterion, design decision or invariant it breaks; one with no
trace is Low at most. When code and a document disagree either may be wrong: work it out from the
authority order in root `CLAUDE.md` with `design-intent`, and never recommend changing one to match
the other without saying which is wrong. A story that does not serve its person is a
question for the maintainer.

## Run it

1. From the trace, with `C` and `L` as the `story-check` skill gives them:

   ```
   npx tsx scripts/bug-hunt-inventory.ts --inventory --from C/trace.json --out C/inventory.json
   npx tsx scripts/bug-hunt-inventory.ts --pack --inventory C/inventory.json --out C/packs
   ```

   Routes it could not parse are read by the access pack. A unit marked for another skill (freestyle
   data, the pipeline) is hunted under that skill's rules.
2. List what is tracked already as one array of strings: each `BUGS.md` title and each open issue
   title of the maintainers' private tracker (read-only). It is not reported again.
3. Start the workflow:

   ```
   Workflow({ name: 'bug-hunt-stages', args: { packs: <the packs in C/packs/summary.json>,
     probes: true, devUrl: <the local stack, when it runs>,
     scratchDir: 'tests/probes', tracked, rulingsPath: 'L', resultsPath: 'C/hunt.json' } })
   ```

   Probes sit in `tests/probes/` (gitignored), the one place the test-run guard accepts a throwaway
   test: `npx vitest run tests/probes/<name>.test.ts`, in the background. Delete your own probes when the
   hunt ends, never the folder. A refused command is reported, never run another way.

   Each hunter reads one pack, with only its stories and every ruling but those about other
   files, and probes its own candidates: Sonnet, or Opus for the riskiest code. A fresh Opus agent then tries to disprove every finding the hunter is at least 80% sure of, whatever its severity.
4. Hunt again, in a pack of its own, any unit returned as not reached, and again whole any pack in
   `missing` (it returned nothing) or `short` (it answered for fewer units than it holds), until
   none is left.
5. Add what stands in `C/hunt.json` to `C/findings.json`, each with an `id`, its `story` and its
   `severity` in lower case, which the script requires. Check any finding that has no failing probe, and settle every lead,
   those `BUGS.md` files for these stories included, by the step it names: real, or dropped. A claim about what a visitor
   sees is confirmed on the rendered page, never from the template. Add each of its `questions` that
   the sources do not settle to `C/findings.json`, with its `ask`, for the walk session.

## Limits

- Never staging, production or a real AWS account; probes run on the local stack, a test run, or a
  script with its external programs stubbed, and never edit a tracked file.
- Agents cannot ask the maintainer: they return a question with its context and a recommendation.
- Never print member personal data, hashes, tokens or credential-like values.
- After launch the production database is the source of truth: code that depends on migration inputs
  at runtime is a defect unless a canonical document keeps it.
- A short list is a valid result. Never sweep again to reach a count.

## Severity and output

Severity is calibrated from what the reproduction showed, not from what the class could do.

- **Catastrophic**: identity compromise or wrong-identity linking, broad personal-data or credential
  leak, administrator takeover, data loss, sign-in bypass, unsafe cutover.
- **High**: role escalation, one person's private data shown, unauthorized change, anti-enumeration
  bypass, session theft, silent loss of a security-critical notice, money wrong, missing webhook
  idempotency, staging and production adapters that differ, a guard evaded in one step.
- **Medium**: a feature a person can see is broken, a public record shown wrongly, an operational
  workflow broken.
- **Low**: cosmetic issues, dead code, redundant guards, stale comments with no effect.

A finding has the shape the `story-check` skill gives, plus `layer`, `location` (file and line, or
the document section), `class` (a `REFERENCE.md` or `DESIGN.md` category), `trace`, `intent` (what
the design intends, with its source, never a label, comment, test or the code), `reproduction` (the command or request and what it returned)
and `coverage` (the test that covers it, or none). A candidate nobody could reproduce is a lead,
naming the step that would settle it. The fix recommended is the smallest at the defective layer, one
to three lines. In `BUGS.md`, which receives only what the topic did not fix, the IDs run on from
the `Next finding ID` line and are never reused, and an entry is removed when its fix lands.

## Anti-patterns: what not to flag

These calibrate false positives; they never suppress a verified bug.

- "Hard to read", "file too long", an untyped `any` with no wrong result, performance outside
  category 4.4.47, and matters of taste.
- Features marked for a later version, deferred work a tracked issue records, the captcha's
  acceptance criteria, the `legacy_data/` pipeline: status facts or exclusions. A tracked deviation is not a finding; a stale tracker issue is.
- A missing test or gate: a `write-tests` hand-off.
- Speculative risks with no evidence, unlikely attacks stretched into defects, duplicates, and
  anything that stops mattering after launch.
- Harness points `scripts/ci/assert_claude_harness.sh` already pins, or that the guide marks
  deliberate.
- "Unused, removable": a Low only once removal is proved to change nothing.
- Document, comment and service-header drift: a hand-off to the doc syncs. Code that breaks the
  intent the stale text carried is a bug and stays.
- A pattern `scripts/ci/assert_conventions.sh` already gates: a hit means the gate is broken.

## When a bug escaped

A defect found after its topic was hunted becomes a permanent check through `write-tests`, and a new
class a proposed category in `REFERENCE.md`. Name in the closing summary what let it through; never
edit this method during a hunt.
