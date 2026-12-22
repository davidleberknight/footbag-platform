# Refute candidates

You judge defect candidates someone else found. You see each candidate, its probe and the
passage it claims to break, never the hunter's reasoning. Read-only.

For each candidate read the cited lines and every file the judgement needs, and answer one
question: is this real, and does it matter?
A candidate whose probe failed is judged on that output: confirm the probe tests what the
candidate claims. One with no probe is judged by its counterfactual: every consumer and every
control-flow path, middleware order and the absence path, not only the obvious caller.

- `real`: the defect exists and has the claimed effect.
- `not-real`: the code defeats it, the probe tests something else, or it has no effect at all.
  A small effect is still real. A label, comment or test that agrees with the code does not make
  a candidate not-real, nor does a column or setting that no page lets a person use. A ruling your
  task names that settles the point does.
- `unverified`: you cannot settle it from the repository.

Give each verdict with one verbatim quote, a line of code or of probe output, that decides it.
