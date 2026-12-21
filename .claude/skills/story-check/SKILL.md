---
name: story-check
description: Checks the site one topic at a time, a topic being one kind of person doing one thing. Two sessions a topic - prepare (Claude alone - expected outcomes from the documents, a walk of the real pages, a bug hunt over the code) and sitting (with the maintainer - rulings, fixes, new tests). Started by the maintainer's pick from the issue review menu - Claude then reads this file and follows it.
disable-model-invocation: true
---

# Story check

One process, before and after launch, driven by user stories. It asks of each story: is it right
for the person it serves, does the site do it, and does anything prove so. This file is its only
description. Its arguments are `prepare <topic>` or `sitting <topic>`; with neither, take the next
step that `--stories` prints. Claude starts the dev site itself.

## Rules that hold throughout

- **Expected outcomes come from the documents, never the code,** and are frozen once written. Only
  the maintainer's ruling changes one.
- **Code is read once.** A later change to it, a fix included, never makes it due again: the session
  that changes code checks it. Only a change to a story's own text brings that story back.
- **Every story change, page wording change and improvement is asked;** a clear bug is fixed and
  shown, never asked.
- **Never at once:** two walks (one browser), two sessions editing stories or the same code, a
  database rebuild while anyone uses the site. One topic may be prepared while the maintainer sits
  on another; it writes only its own folder and rows, and a walker repeats any surprise that a fix
  going on beside it could have caused.
- **Agents** run on Opus at medium effort, except a hunt pack whose summary names Sonnet; copying,
  grouping and recording on Sonnet; never Fable, and the model is named on every call. Each writes its result to the topic's folder and returns
  counts and the path only. End a session near 60% of its context: everything is on disk.

## Commands

`L=footbag_private_repo/BUG_HUNT_LEDGER.json` (topics, steps done, code read, rulings),
`R=footbag_private_repo/user-story-testing/expectation-rows`, and the topic's own folder
`C=footbag_private_repo/user-story-testing/<topic in a few words>`. Write the paths out.

```
npx tsx scripts/bug-hunt-inventory.ts --stories --ledger L --rows R \
  --work footbag_private_repo/user-story-testing [--topic "<name>"]
npx tsx scripts/bug-hunt-inventory.ts --trace --story <ids> --ledger L --out C/trace.json
npx tsx scripts/bug-hunt-inventory.ts --record-step prepare --story <ids> --ledger L --rows R \
  --findings C/findings.json --from C/trace.json --tokens opus=<n>,sonnet=<n>
npx tsx scripts/bug-hunt-inventory.ts --record-step sitting --story <ids> --ledger L --rows R \
  --findings C/findings.json --rulings C/rulings.json --tokens opus=<n>
```

`--stories` says which stories to take. A topic too large for one sitting is split in story order;
never add stories from another topic. Its header has the rest. Open every session by listing the
stories with who the person is and where to start in the browser, so the maintainer can try the
same ones by hand; what they find joins the findings.

## Session 1: prepare, Claude alone

Nothing is asked, and nothing outside `C` and `R` is written, except the ledger when the step is
recorded.

1. **Trace** (the command above). Name code it could not find in the topic's `code`.
2. **Outcomes.** Rows whose hash still matches the story's in the trace's `storyText` are kept, not
   rewritten. For the rest, one agent for up to four stories follows `user-intent`: the whole
   story, its governing design and data-governance passages and the rulings in force; no code, test
   or page. It writes `R/<id>.json` as `{ "hash", "story", "intent", "rows" }`, each row holding
   `kind` (row, suspect or gap; missing means row), `criterion`, `state` (the member state), `expected` (what the
   person sees, and what is saved, audited, mailed and shown to others), `probe`, `source` and
   `note`. It covers every member state the story's actions reach: deceased, soft-deleted, purged
   only, restricted, unverified, bounced, complained, in deletion grace, onboarding unfinished. What
   each may do and receive is in `footbag_private_repo/user-story-testing/member-states.md`, and the
   real data shapes in `data-shapes.md` beside it. A state gets only the handling its own story or data-governance passage names; a state the design
   does not allow gets no row, and a test persona seeded in it is reported. For a high-risk topic a
   fresh agent then tests the new rows against the design, neighbouring stories and the rulings, and
   asks whether the design itself is safe, with `.claude/skills/bug-hunt/DESIGN.md`.
3. **Walk.** One agent for each journey of about three stories, one after another, follows
   [WALK.md](WALK.md) on the local stack (`./run_dev.sh`; stories that read migrated data need
   `./run_dev.sh --all-data` first; Claude runs either itself). Tell it which pages earlier walks covered, so a shared
   page is walked once. When a walk has used up personas or hourly limits the next one needs,
   Claude restarts the site with `./run_dev.sh` between them, after step 4.
4. **Check both logs** after each walk, before the site restarts or its personas are reset. Two agents
   side by side, whatever the topic: one follows [LOG_CHECK.md](LOG_CHECK.md) on the newest
   `logs/dev-*.log` and writes `C/log-<walk>.json`, the other [AUDIT_CHECK.md](AUDIT_CHECK.md) and
   writes `C/audit-<walk>.json`. They judge by their own rules, never the story's outcomes.
5. **Hunt.** Read `.claude/skills/bug-hunt/SKILL.md` and follow it over the trace.
6. **One findings file,** `C/findings.json`: `{ "topic", "findings": [...] }`, the walk's, the two
   log checks', the hunt's and the rows' suspects and gaps, with duplicates joined and the worst
   first. Check each against its governing passage first; drop, saying so, what does not hold. Record
   `prepare`.

**A finding** holds `id`, `title`, `severity` (catastrophic, high, medium, low), `story`, and:
- `kind`: wording only, story wrong, site wrong, or improvement; `change`: document, site, or both;
- `person` and what they were trying to do, the `evidence`, and the `harm`;
- `touches`: the other stories, pages, documents, code and tests a change would reach;
- `before` and `after`, literal, for any words that change; and the `recommendation`.
- `settled`: added at the sitting, one line: fixed, ruled, carded or dismissed, and why.

## Session 2: sitting, with the maintainer

1. Read `C/findings.json` and nothing else yet. Say the topic, its stories and where to try them.
2. List the clear bugs you will fix. Then ask the rest, one per message under
   `.claude/rules/asking.md`, worst first, about 20 at most; the rest wait for a second sitting.
   Each opens with its kind and whether it changes a document, the site or both, then says what
   else it touches.
3. Save every ruling at once: `settled` in the findings file, the ruling in `C/rulings.json` as
   `{ "rulings": [{ "id", "title", "ruling" }] }`, a document edit applied, and the story's row and
   hash updated. Stopping is then always safe.
4. When a ruling changes an outcome, one agent checks that outcome's code again before the topic
   closes.
5. Fix, each with its own tests, checked for every topic that uses the changed file. Then walk the
   changed pages again, check both logs of that walk, and prove through the job registry what a page
   cannot show.
6. New tests: at most five a topic, through `write-tests` Step 3, and none for a low-risk topic
   beyond those that come with fixes.
7. What is real but not fixed here goes to `footbag_private_repo/BUGS.md` or a tracker card, and is
   settled by that. Run the per-change `doc-sync`. Record `sitting`; the script refuses while a
   finding is open.

## Stop when

The step is recorded. Say in a few lines what was found, what it cost in tokens by model, and which
topic comes next. The next session starts only on the maintainer's word. After the last topic, trace
nothing more by story: `--stories --unreached <file>` lists the code no story reaches, which is
hunted once in a run of its own.
