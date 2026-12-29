---
name: story-check
description: Finds stale text in the user stories and bugs, and walks every story as the person it serves, one topic at a time, in five stages that run in parallel across topics. Started by the maintainer's pick from the issue review menu - Claude then reads this file and follows it.
disable-model-invocation: true
---

# Story check

The extended doc sync and bug hunt, with user stories in place of
operational files, then a walk of every story and new tests. A topic is one
kind of person doing one thing. The stories, the design and the site are
generally right. Look only for stale text (a passage that contradicts
itself, another passage, the design or the person's goal) and bugs (the site
breaks a passage that is right). Drop improvements, preferences and
redesigns, and any finding without a quoted passage.

**Ask about intent; the rest follows from it.** Work out each discrepancy
with `user-intent` and `design-intent`. Where the intent is clear, settle it
and show it. Where it is not certain, always ask, under
`.claude/rules/asking.md`; never assume. Ask what is intended, never about a
detail or a nitpick.

**The right model for the job,** named on every call, at medium effort.
Sonnet does the mechanical research: reading, collecting, driving pages.
Opus does the real work: disproving, merging, judging, fixing, tests, and
hunting the riskiest code.

**Nothing is read twice or redone.** A stage reads only what it names. Give
every agent the rulings already made, and what `BUGS.md` says is worth
recording. Each writes its result to the topic's folder at once and returns
only counts and the path. A story is checked again only when its text
changes. When a bug fix changes it, the session that made the fix checks the
changed lines, walks and tests what they say, and records again the steps the
story had, so it never becomes a session of its own.
Code is hunted once, and a fix never makes it due again. Before
starting a stage, say its size: the lines to read, the agents, and what the
same stage cost last time. At the session's end, run the script's `--cost`,
which counts the whole session, give both its figures to the last step
recorded and to no other, the tokens read again as `opus.again=<n>`, and report in a few lines what the session cost, what it
found and the next saving to try.

**Small sessions, and agents for the work.** One heavy stage a
session, four sessions a topic: text check and answers; bug hunt; page walk,
its questions and the fixes; new tests. One too large takes fewer stories,
never a second stage. Each starts fresh from `C/next.md` and the "Starting a
session" paragraph, and ends by updating `C/next.md`, then by the "Ending a session" paragraph, both of `footbag_private_repo/issue_review.md`. The main session
assigns, judges and talks to the maintainer, from an agent's report and the
lines it cites, never by reading the whole file it wrote. Agents read code, drive pages, write fixes and run tests, and return a short
result; those that touch the same file work in turn. A later round goes to a
fresh agent, given the files and the gaps, once the first has passed 200,000
tokens of context. If the session is
compacted, finish the item in hand and hand over.

**Every bug is fixed, in the cheapest place.** The hunt session
settles and fixes its stories' known leads. It takes a catastrophic or high
bug to the maintainer at once and fixes it under an approved plan, or leaves
it to the very next session where it is too large. The walk session fixes the
hunt's other findings with its own. What it cannot hold goes to `BUGS.md` with
its evidence, to be fixed in groups that share code. Before filing, check the
design and the rulings for whether it is intended. Fixes and new tests go
in a plan first (root `CLAUDE.md`), grouped into one. Where a fix touches the
database structure, money, sign-in, private data, or the live site or its
hosting, ask first unless a ruling, a story or a design decision already says
what must happen; then fix it, show it and name what settles it. Ask first too
for whatever `.claude/rules/asking.md`, "What needs approval", says to.

One Opus agent makes all of a plan's fixes, with their tests, after the last
answer. The agent's task quotes, for each fix, the passage that asks for it. A
finding whose passage does not say so, however small, is held for the sitting. A recommended fix
is only a suggestion: its test reproduces the failure itself. When a check
stops on something new on a page, question the new thing first, never loosen
the check to pass it. While fixing, run only the fix's own tests. After the last fix, once each and in this
order: the breaker, where step 7 of `write-tests` calls for one; the walk of
the changed pages; what `scripts/test-targets.sh` prints, its browser and
page-style tests on their own ports (`page-check`'s `OWN_SITE.md`).

**Keep no history.** When a topic finishes, delete `C`: its rulings are in
`L`, its outcomes in the stories and the tests.

## Files and commands

`L` is `footbag_private_repo/BUG_HUNT_LEDGER.json` and `C` is the topic's
folder in `footbag_private_repo/user-story-testing/`, named for the topic in a
few words. `C/next.md` holds what is settled, the next step, and what that
step needs to begin: open findings, code by line range, the closest tests and
fixture, and the personas. Read it first, look up only what it lacks, by line
range, and rewrite it last. Rulings go to `C/rulings.json` as
`{ "rulings": [{ "id", "title", "ruling" }] }`. What each member state may do
and receive is in `member-states.md` beside the topic folders.

```
npx tsx scripts/bug-hunt-inventory.ts --stories --ledger L \
  --work footbag_private_repo/user-story-testing [--topic "<name>"]
npx tsx scripts/bug-hunt-inventory.ts --trace --story <ids> \
  --ledger L --out C/trace.json
npx tsx scripts/bug-hunt-inventory.ts --record-step <step> \
  --story <ids> --ledger L --tokens opus=<n>,sonnet=<n>
npx tsx scripts/bug-hunt-inventory.ts --cost
```

Record each stage when it ends: `check`, `answers` (add
`--rulings C/rulings.json`), `hunt` (add `--from C/trace.json`), `walk`,
`tests` (add `--findings C/findings.json`, refused while one is open; where the
folder is gone, make that file with an empty list). Record
`answers` again, with `--rulings`, as soon as a later ruling is given: until
then no hunter has it, and a story it rewords is rechecked.

A `RULE_...` item is text that stands outside every story, such as one general
rule. It goes through the stages like a story, and a trace lists in `rules`
the ones that hold for its stories.

`C/findings.json` is `{ "topic", "findings": [...] }`, every stage's findings
in one list. A finding holds `id`, `title`, `kind` (site wrong, story wrong,
wording only), `severity` (catastrophic, high, medium, low), `story`, the
quoted passages with file and line, the `evidence`, the `intent`, `before`
and `after` for words that change, `ask` where the intent is uncertain, and
`settled` once closed: fixed, ruled, filed in `BUGS.md` or dismissed, and why.
`C/candidates.json` holds the same shape.

## Stages

| Stage | Needs | Writes, besides `C` |
|---|---|---|
| 1. Text check (Claude) | nothing | nothing |
| 2. Answers (maintainer) | 1 | the stories |
| 3. Bug hunt (Claude) | 2 | `BUGS.md`, fixes |
| 4. Page walk (Claude) | 3 | `BUGS.md`, fixes |
| 5. New tests (Claude) | 4 | `BUGS.md`, fixes, tests |

Stages of different topics run side by side, by the "Side by side" paragraph
of `footbag_private_repo/issue_review.md`.

1. **Text check.** Run `--trace` to locate the stories. A Sonnet agent reads
   them whole, with the trace's `rules` and the design passages they rest on,
   following `user-intent`, and writes `C/candidates.json`. No code is read. Fresh Opus
   agents, 25 candidates each, see only the quotes and the intent, never the
   reader's reasoning, and try to disprove each one. Merge what survives into
   `C/findings.json`.
2. **Answers.** Read only `next.md` and `findings.json`. Show the
   corrections whose intent is clear as one before-and-after list, asking
   only for those the asking rule says to ask first. Then ask each uncertain intent, one per message, quoting both
   passages and proposing no redesign. Before asking, check every fact the
   question rests on against the local data. Save each answer in
   `C/rulings.json` before the next question, and drop the questions it
   settles. After the last, one Opus agent makes every story edit.
3. **Bug hunt.** Run `--trace` again, then follow
   `.claude/skills/bug-hunt/SKILL.md`, only over code nobody has read. Take
   the stories `--stories` prints for this stage; any left over get another
   hunt session. A hunt with nothing left to read is recorded from its trace, with
   no agents. The stories' success criteria and the trace's `rules`, as ruled, are the expected outcomes. Where the
   site and a story disagree and the intent is uncertain, hold the question
   for the walk session; ask at once only about a catastrophic or high bug.
   Before recording `hunt`, save every finding and question, with its
   evidence, in `C/findings.json`.
4. **Page walk, for every story.** Walk the finished site as the person the
   story serves (visitor, member, event organizer and so on), from where they
   would really start to the goal they came for. Start the dev site and load
   the data yourself, in the background, before the walk: `./run_dev.sh`, or
   `./run_dev.sh --all-data` for a story that reads migrated data. When another
   session's site is up, run neither: start your own by `page-check`'s
   `OWN_SITE.md`, whose copy holds the data already loaded. To save curated
   content as a persona, start either with `ALLOW_CURATED_SIDECAR_WRITES=0`. If
   `/dev/personas` lists nobody, run
   `./scripts/manage-test-personas.sh --seed-test-personas`. Stop the site
   once the logs are checked. For every success criterion ask two things: does the
   screen show it, and did it really happen (what was saved, mailed, logged
   and shown to others)? Judge the flow, each heading, label, button and
   message, and what the person is told to do next, against what they are
   trying to do. A story with no page of its own is walked where its effect
   is seen: the mail, or another person's page.
   - A Sonnet agent drives the pages by [WALK.md](WALK.md) and records the
     exact words and saved rows. Before the site restarts, another checks the
     audit log by [AUDIT_CHECK.md](AUDIT_CHECK.md) and, on the topic's last
     walk only, one checks the server log by [LOG_CHECK.md](LOG_CHECK.md).
     Opus then judges the record as that person.
   - A page that breaks a criterion is a bug. A page or
     criterion that may not serve the person's goal is a question about
     intent. Page wording follows the asking rule's "What needs approval".
   - Name the trace's `rules` in the walker's task. A `RULE_...` item is walked
     where it shows, on one page of each kind, finished topics' pages included.
   - A background job's Operation lines (when it runs, what follows a missed
     run, its alarms, how long its records are kept) are criteria: Opus sets
     them beside the job registry and the alarms in `terraform/`.
   - Give the walker the hunt's open findings. After the walk come the
     questions, one plan for every fix, then the fixes.
   - Before recording `walk`, see that every hunt and walk finding is in
     `C/findings.json` with its outcome, and settle each criterion the walk did
     not reach: name the code or test that carries it out, or write it as a finding.
   - A page several stories share is recorded once. After a fix, walk only
     what it changed.
5. **New tests.** By `write-tests`: brand new tests of the stories' flow and
   side effects, from the success criteria as ruled, never from the code. List
   every whole journey a person makes, from where they really start to their
   goal. Each one no existing test follows to the end gets one test, whatever
   the topic's risk, the most harmful first. It checks every criterion the
   journey passes: what the person sees, what is saved, mailed and logged, and
   what others then see. A test that fails because the site breaks a criterion
   has found a bug: fix the site, never the test. The session may end with it
   failing when the bug is a heavier one: file it in `BUGS.md`, marked `BLOCKS
   THE PUSH` with its failing test, and the next step is to triage bugs.
   Record `tests` only when every journey has its test.

**The last run,** after the last topic: `--stories --unreached <file>` lists
the code nobody has read. Add one session's worth of those files to the last
topic's `owns` with `--set-topics`, run `--trace` over all its stories, then
do stage 3 without the two class packs, judging each file by the design
passages that govern it. The next session asks about and fixes what it found.
Repeat until the list is empty.
