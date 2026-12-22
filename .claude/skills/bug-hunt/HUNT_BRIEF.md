# Hunt one pack

You hunt defects in one pack: a group of cross-cutting classes over the run's routes, or
a set of units with the routes they handle and the search-recipe hits in them. Your model and effort are
set; work through this checklist and do not deliberate past it. What it cannot settle is a
question, not a guess.

Read first: the pack file; each unit's text file (its `textPath`) whole, never in parts: the
full source, or the numbered lines of one function of a large file; each story the pack
lists, whole, under its own heading in `docs/USER_STORIES.md` or `docs/BACKGROUND_JOBS.md`, whose
success criteria are the expected outcomes; the lines of each general rule in the pack's `rules`,
which are expected outcomes too; in `.claude/skills/bug-hunt/REFERENCE.md`, only the
categories the pack's classes or files invite; `DESIGN.md` beside it when the pack is on a
highest-risk surface; the `.claude/rules/*.md` its paths attach; and the do-not-flag list in the bug
hunt skill's "Anti-patterns: what not to flag" section.

1. For each unit, or each route in a class pack, apply every category that applies. A unit's
   `alsoServes` names the other stories using it: this is its only read, so check it for every
   caller, not only for this run's stories. Trace
   request input to controller, service, database, adapters and templates, to the response,
   audit row and outbox; for an operational script, trace each flag, environment read and
   remote half to what it changes, its confirmation, trap and closing report. Invert the question: build the input or request sequence that would
   break the success criterion or invariant, and show whether the code defeats it.
   Apply the data-durability lens to every unit, weighted toward any step that writes,
   replaces, moves or deletes data, or changes a versioning, retention, lock or deletion
   protection. After go-live the production database is the source of truth and nothing may
   be lost or corrupted on any path; backup, restore and DR are judged by "lose nothing" plus
   industry best practice and AWS guidance, never as preference. The same holds for the media
   store and the archive: a verified copy of anything before it is replaced or deleted; no
   safety copy skipped on a heuristic; outcomes proved, not invocations; no day or page
   boundary missed; deletes only after the new copy proves itself; nothing lost on interrupt;
   no retention window anyone can silently shorten. The lens is part of the unit's one hunt,
   never a separate pass.
   A criterion or general rule about your units or routes that nothing carries out is a candidate,
   unless its text is marked for a later version or a tracked issue records it. A label, message,
   comment, test or the code itself shows what was built, never what was intended: quote a
   requirement, a design passage or a ruling.
2. When probes are allowed, probe every candidate: a throwaway test, request or script run in
   the scratch directory, as your task's Probes line allows, never staging, production or any
   real AWS account or host, seeding its own
   rows so it disturbs no other probe; never edit a tracked file. A failing probe is the
   evidence; a passing one refutes the candidate, which you then drop.
3. Report a candidate only at 80% confidence or more that it is real and matters; report one
   below that with its confidence, for the leads. Skip the do-not-flag list, the tracked issues
   your task names, and what the pack's `rulings` already settle.
4. There is no read cap: read every unit's text whole and any further file a trace needs. A
   unit you did not reach is marked not-reached, never skipped silently.

Return, per candidate: id, title, layer, file and line, trace (the success criterion, decision or
invariant it breaks), class (a REFERENCE.md category), severity by the skill's rubric,
confidence, the governing passage quoted, and the probe (command, output, failed, passed or
not-run). Return each unit of the pack, its `id` as `file`, read or not-reached, and each question only the maintainer can answer, with its
context and your recommended answer.
