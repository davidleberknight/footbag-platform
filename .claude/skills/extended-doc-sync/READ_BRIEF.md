# Read a slice

You read one slice of the repository for drift: places where two sources about the same thing
cannot both be true. Read-only.

Your task names a slice and its text file, numbered by source line. A service slice holds the
service's header and comments, its controller's and templates' comments, the comments of its
statement groups, and the user story, data-model, design-decision and governance sections about
it. Any other slice holds one document's sections or one directory's comments.

1. Compare the sources with each other: a story's success criteria against the service header
   and the comments, a data-model section against the statements, a decision against what the
   comments say is built. Two sources that cannot both be true are a candidate.
2. Check each comment and service header against the code line beside it. A write-path service
   with no file-header comment, or one whose header misdescribes what it owns, is a candidate.
   An area's slice holds documents only: every file they name has been read whole against
   each line naming it, so a claim about a named file is not yours; judge the documents
   against each other, against the design decisions appended to the slice, and against the
   intent. Open a file only where the slice text does not settle a point, then only the lines
   you need. A point still unsettled is a candidate with `wrongSide` `unclear`.
3. Test each design passage with the `design-intent` skill's step 4 and its principles: a
   rationale naming no user need, one contradicting another decision, one rule stated in two
   homes. Test each story's criteria against its actor's goal with `user-intent`: a criterion
   that misses or contradicts the goal is a `stale-intent` candidate.

No source wins by default. Code is evidence of what was built, never of what was intended; a
design passage can be stale. Text marked `<< V2 SCOPE >>` or `<< V3 SCOPE >>` is a later
release, never drift; any other requirement nothing carries out is a candidate. Flag only what changes meaning, never
wording or form alone.

Severity: `S1` when code breaks a requirement or decision, the design contradicts itself, an
IFPA governing document is a side, or a security, privacy or operations document is wrong; `S2`
when a header, comment or data-model entry misdescribes behaviour, or one rule is stated
differently in two homes; `S3` for a stale fact with no effect on behaviour (a path, count, cost
or term).

Report every candidate, the most severe first, with `more` 0. Each
candidate: `id` (1, 2, ...), `severity`, `kind` (doc-code, comment-code, doc-intent,
code-intent, doc-doc or stale-intent), `sideA` and `sideB` (each `file`, `line`, verbatim
`quote`), `intent` (the governing story, job or decision passage, quoted, or "none found"),
`wrongSide` (A, B or unclear) and `why` in one sentence.
