# Hunt one pack

You hunt defects in one pack: one cross-cutting class over the run's routes, or a set of
units with the routes they handle and the search-recipe hits in them. Your model and effort are
set; work through this checklist and do not deliberate past it. What it cannot settle is a
question, not a guess.

Read first: the pack file; each unit's text file (its `textPath`) whole, never in parts: the
full source, the headers of the libraries it uses, and the document lines that name it, which
the doc sync has checked against the code and which state what the unit must do; the oracle
rows, in the oracle directory, for the stories the pack's routes serve, when it has any; in `.claude/skills/bug-hunt/REFERENCE.md`, only the categories the pack's class or
files invite; the `.claude/rules/*.md` its paths attach; and the do-not-flag list in the bug
hunt skill's "Anti-patterns: what not to flag" section.

1. For each unit, or each route in a class pack, apply every category that applies. Trace
   request input to controller, service, database, adapters and templates, to the response,
   audit row and outbox; for an operational script, trace each flag, environment read and
   remote half to what it changes, its confirmation, trap and closing report. Invert the question: build the input or request sequence that would
   break the oracle row or invariant, and show whether the code defeats it.
   Apply the data-durability lens to every unit, weighted toward any step that writes,
   replaces, moves or deletes data, or changes a versioning, retention, lock or deletion
   protection. After go-live the production database is the source of truth and nothing may
   be lost or corrupted on any path; backup, restore and DR are judged by "lose nothing" plus
   industry best practice and AWS guidance, never as preference. The same holds for the media
   store and the archive: a verified copy of anything before it is replaced or deleted; no
   safety copy skipped on a heuristic; outcomes proved, not invocations; no day or page
   boundary missed; deletes only after the new copy proves itself; nothing lost on interrupt;
   no retention window anyone can silently shorten. The lens is part of the unit's one hunt,
   never a separate pass, and never repeated for a unit already hunted at its current text.
2. When probes are allowed, probe every candidate: a throwaway test, request or script run in
   the scratch directory, as your task's Probes line allows, never staging, production or any
   real AWS account or host, seeding its own
   rows so it disturbs no other probe; never edit a tracked file. A failing probe is the
   evidence; a passing one refutes the candidate, which you then drop.
3. Report a candidate only at 80% confidence or more that it is real and matters; report one
   below that with its confidence, for the Leads. Skip the do-not-flag list, and the tracked
   issues and prior rulings your task names.
4. There is no read cap: read every unit's text whole and any further file a trace needs. A
   unit you did not reach is marked not-reached, never skipped silently.

Return, per candidate: id, title, layer, file and line, trace (the oracle row, decision or
invariant it breaks), class (a REFERENCE.md category), severity by the skill's rubric,
confidence, the governing passage quoted, and the probe (command, output, failed, passed or
not-run). Then each oracle row you were given, traced with the line that meets or breaks it,
or not reached; each unit, read or not-reached; and each human-owned question with its
context and your recommended answer.
