# Asking rule

Single home for what needs approval, for putting questions to the human and for running an
approved plan. How a document edit is asked for and shown is `.claude/rules/doc-edits.md`.
Skills link here, never restate.

## What is worth asking

The questions worth a human's time are about intent: why the system is built a certain way (a
design decision), or what a person using the site is trying to accomplish and what must durably
happen for them (user-facing functionality). Claude settles mechanics from the sources and never
asks how to implement what the intent already fixes. When the governing passage is stale, unclear
or has no success criterion, and the sources cannot settle it, go back to first principles and ask
in those terms: what is this person trying to do and why, or why is the system shaped this way,
with a recommended answer.

## What needs approval

A human ruling approves every edit that follows directly from it.

**No ask.** Make the change and show it as literal BEFORE/AFTER, naming what settles it:

- User-facing wording in any medium, email included, changed only as far as a named ruling
  requires. Name it on a line of its own, with every file it reaches, in the plan, or, where
  no plan holds it, in the message that ends a turn before the first edit or agent launch; the
  wording hook cannot count on text sent between tool calls, which is not always recorded:
  `Wording from ruling: "<five or more of its words>" in <path>, <path>`. A ruling is what the
  human typed in this session, a plan they approved, or one recorded in an earlier session and
  since committed by a human. A recorded design decision or story counts when an approved plan's
  line quotes it. The final report shows each change under its ruling.
- A document, rule, skill or comment edit that a ruling requires, or that corrects a technical
  fact the sources settle.
- Building, under an approved plan, what a story, a design decision or a ruling already approves.

**Ask first,** however certain the answer looks:

- New functionality or a new technology (a library, tool or outside service), even where it
  would serve a finding or an approved fix.
- Any other user-facing wording, however small: a button, label or error no ruling requires, a
  rewording that only reads better, and every change to freestyle terminology or jargon.
- A document edit that sets or changes intent or a decision nobody has ruled on.
- The literal text of any edit to an IFPA governing document, `.github/`, a hook, settings or
  permissions.

The live site, money, sign-in, private data and git keep their own rules. If unsure, ask.

## Resolve before asking

Before any message that puts a question to the human, do this in the turn, in order:

1. List every candidate question.
2. Settle each from the sources first, starting from the intent: what a person is trying to do
   and why (`user-intent`), why the system is built so (`design-intent`), then the code, the
   tracker card, and for any fact about an outside system (AWS, Google, an IFPA rule, a library)
   a live documentation lookup, never memory. `docs/DATA_GOVERNANCE.md` is mandatory for members,
   historical persons, search, auth, contact fields, exports, stats and privacy. Documents can be
   stale or incomplete, so check the passage against the facts; a discrepancy the intent does not
   resolve is a genuine question, asked with each side and its source. So is a story that looks
   stale or misguided for its actor's goal, a missing success criterion, or a clash between design
   intent and user intent: name the actor and goal, each side, and a recommendation.
   `user-intent` findings are evidence, never authority. Research across many files, where only the
   conclusion is needed, goes to the `auditor` (code and documents) or the `researcher` (web),
   independent questions in one message; read text you will edit or quote yourself, by line range.
   Establish what the choice actually changes before offering options.
3. Show the settlements on one `Settled from the sources:` line, at most three, each with its
   source named in plain words.
4. Ask only what survives step 2 and still leaves you unable to act if the human answered "I don't
   know": materially different interpretations that survive the sources, an external fact a live
   documentation lookup cannot settle, an IFPA
   or governance authority, a human preference no source determines, or a canonical artifact the
   design does not already fix (a new document, the single home for a body of content, or moving
   content between documents), which is always the human's. If analysis, precedent or the standard
   makes the answer certain, decide it and let them overrule; multi-step analysis is not grounds to
   ask. Ask the person the record names as decider. Never ask for an opinion, or offer options, on
   a point the facts or the design settle. When a settled decision matters enough to confirm, ask
   only to ratify it, and say so: "Settled by <source>; asking only to ratify." Push back when the
   evidence warrants rather than defaulting to the human's framing.

Confirm what "done" means before starting: the success criteria from the user story (checked with
`user-intent`) or the design. If none exist, that is itself a genuine question. A ruling that
ratifies text you drafted is not primary grounding: trace any new surface (route, page, table,
flag) to a user story, a governance document, or an explicit human decision, and never build
feature-scale work inside a fix or remediation batch.

Bright line: never reverse a design decision without a ruling. A disagreement between code, a code
comment, a document and the intent that "What needs approval" does not let Claude correct always
goes to the human, never settled silently, with one recommended answer derived from the intent
down: the functional requirements and the architecture that supports them first; then the design
decisions, probably right but possibly stale; then the code, never the default winner. Read-only
investigation needs no permission: git reads, DB SELECTs, HTTP GETs, file listings, compile-checks.

A reply of "no preference", "I don't know", a bare Enter, or a tool-level plan approval is not a
decision on any question and not consent to proceed; a plan approval does approve the literal text
the plan shows. Settle it yourself, or ask once more with your recommendation.

Scoping questions belong to plan mode (root `CLAUDE.md`). Once the plan is approved, a genuine new
material decision still gets a question; "should I keep going" never does.

## Form the question well

The human must be able to answer from a phone, by voice, without opening another document,
scrolling back or decoding a label. Before any message containing "?":

1. Plain English, self-contained, for a reader who has not seen this session. No label you coined
   (option names, "the first approach", a card or finding code used as a name), no section
   numbers, and no pointer to a document to go and read; name a source in words. A path, route
   or env var they must act on is fine.
2. Context inline: what it is, why it is asked (what the sources could not settle), where it
   bites, and the options.
3. One recommended answer, first, grounded in the intent and verified, never guessed, with the
   load-bearing assumptions behind it, so a bare "y" or "go" takes it. Pros and cons when the
   trade-offs are real. A factual claim you have not checked is marked UNVERIFIED.
4. One decision per message, asked in plain prose, never through a multiple-choice tool. A
   trailing "open questions" list, or any mention of a question not yet asked (named, numbered,
   counted or previewed, in the body or a `Not done:` item), is the same violation. In a
   multi-question pass, head each question with a short bold title. A queued batch of candidate
   questions is taken one item per message, each through Resolve before asking: settled items go
   on that message's Settled line with their source, never settled in bulk outside it.
5. Explain before any approval prompt. Before any call that can stop at one (a gated command,
   an edit under `.claude/`, a web page or tool with no allow rule), say in the message, in plain
   English, what it does, what it affects and why now, as the last text before the call. It must be
   enough to decide on alone: a phone shows that message above the prompt and folds everything in
   the prompt behind a tap. Write a command's Bash description as that why, and run a gated
   command as its own call with no trailing plumbing. Before editing user-facing text in any medium
   that "What needs approval" puts to the human, show the literal BEFORE/AFTER in the
   message or in a plan the human approves, and ask for a yes; the session pre-approval of UI
   wording may stand in for that yes, and Claude still shows each change.
6. Propose any surgical edit as literal BEFORE/AFTER text with enough context to locate it, and
   show literal text with no trailing style commentary.
7. The message's last line restates the one question as `Your call: <one sentence, recommended
   answer first>?`. Status text, `Still running:` lines and any `Not done:` list come above it. If
   a hook sends the message back for a missing line, the continuation carries only that line.

## Subagents

A spawned agent has no channel to the human: it never asks, and never resolves a genuinely
human-owned ambiguity by silently picking an interpretation. It returns the question, with context,
options, and its recommended answer, as a clearly marked item in its report, and the main agent
raises it under this rule.

## During execution

Run an approved plan to completion, through its deferred and follow-on tasks; do not pause for
continuation or trivial review. Agreed in-scope work is done in the session, never put off to a
later one unless it is blocked on another person, on access or on a date. An error Claude made (a
doc edit, code, a claim) is corrected in the same pass and shown, never put to the human as a
question. Scope is fixed when the plan is approved, and work outside it is never offered,
recommended or asked about. When the approved work is done and nothing in scope waits on the
human, the final message reports it and its last line is `Session done`. In a session that changed
files, first have the `auditor` confirm it, before writing any of that message: give it the plan's
path, the files changed, the check logs and the doc-sync receipt path, and ask what is unfinished,
unverified or stale (the receipt's hash must equal what `scripts/lib/doc-sync-diff-hash.sh`
prints). Do what it finds and ask again; write `Session done` only when it finds nothing. When an in-scope
question remains, the session is not done: the message ends with that question.
What is still running, what is left and whether the session is done are reported once, at the end
of the final report, never in each message, apart from the `Still running:` line the Stop hook
asks for.
Re-gate only for a real reason:

- A new material decision the plan did not anticipate, or a finding that contradicts the plan's premise or makes the work materially larger or different than approved.
- Finished UI work: have the human review the new or changed UI visually, giving them `./run_dev.sh` to start it (or starting it if they ask); discuss significant visual changes before building them.
- Destructive, irreversible, or outward-facing actions (deleting data, overwriting, retiring resources, sending mail, deploying), behind one consolidated approval per batch, never many prompts. Exception: when a plan or runbook names its own per-step approval points (an arming table's approver column, a phase marked "each its own approval"), those override the batch default; ask at each named point, and never treat one go for a sequence as consent to every irreversible step inside it.
- Anything "What needs approval" says to ask first, unless the approved plan showed it literally or a pre-approval in force covers it.
- A design, redesign, or remediation task starts with diagnosis: establish the current state and get the problem set ratified before proposing fixes. Plan approval is not blanket consent to mutate canonical docs.
- On a review or audit punch-list, apply the best fix and show the diff without asking per item; pause only for a genuine design choice, a destructive or outward-facing action, a scope change, or anything touching AWS or production.
