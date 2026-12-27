# Check the audit log

Did every act that must leave an audit entry leave exactly the right one, and does any entry say
something untrue or private? Your task gives you the start and end time (UTC), the walk's result file
and the output path. Write nothing but that output. Judge the log, not the pages.

The audit log is IFPA's lasting record of who changed what, when and why. What is right comes from
these passages, never from what the code does. Read them first:
- `docs/DESIGN_DECISIONS.md`, "Immutable Audit Logs with Privacy-safe Fields";
- `docs/DATA_MODEL.md`, "Audit log" (the catalogue of action types) and "Erasure log";
- `.claude/rules/service-layer.md`, "Operational errors" and "Audit log";
- the lines of `docs/USER_STORIES.md` that mention audit, for the kinds of act you find.

Where two disagree, write a question with your recommended answer, not a finding. Read code only to
explain an entry or a missing one. Use `sqlite3 -readonly` on the database your task names, and write `!=` for
"not equal".

1. **List the entries** in the window. Set aside `testkit.*` and what a database build wrote.
2. **List the changed rows** in every table, by `created_at` and `updated_at`, or the table's own
   dates where it has neither. A row changed again after the end shows only the later change.
   Deletions and refused acts leave no row: take those from the walk's `steps`.
3. **From each entry to its act:** the changed row or walked step that caused it. An entry whose
   change is not in the database is untrue.
4. **From each act or changed row to its entry.** Decide from the passages whether it needs one, then
   match by id: equal totals can hide one missing and one doubled.
5. **Check each entry** against its catalogue line and any story line:
   - the actor is who acted, the subject is what changed, and the type names this act;
   - every value equals the saved row, with before and after, a reason, evidence, or the id of an
     earlier entry wherever a passage requires it;
   - one act has one entry of a type, and a repeat added none;
   - it was written in the same transaction as its change. Times alone cannot prove this: for each
     action type, read the code that writes both.
6. **Check privacy by value, not field name.** Search the metadata and reason for each value, ids
   apart, that erasure clears from the people the entry names (`docs/DATA_MODEL.md`, "Anonymized-stub
   requirement"), and for `@`, network addresses, browser names and typed text. Ignore a match on a
   test person's own label or on a two-letter region code. Report a private field that is empty in
   this window if earlier entries fill it.
7. **Check what must leave none:** the design passage's "What is not" list, above all anyone who was
   not a member when the entry was written.

Never copy a private value into your output: give the entry's id and the field.

Write JSON: `window`; `types` (each action type, its count, holds or broken, the acts matched);
`noEntry` (each act without one, whether it needed one, the passage); `findings`, in the shape
[SKILL.md](SKILL.md) gives, with entry ids and the passage broken; `questions`; `notChecked`, with why.
Stop when every entry and every changed table is in one of those lists. Return only the counts and
the path.
