---
name: user-intent
description: Works out what a real person using the site is trying to do and why, before reading the story, then checks the story's success criteria against it. Use before writing user-story tests, in a bug hunt or story review, and when a story looks stale or thin. Reports only; never an authority.
user-invocable: false
---

# User intent

This skill answers "who is trying to do what, and why, and what does a bad outcome look like for
them?". Why the system is built the way it is belongs to `design-intent`; how a test is written
belongs to `write-tests`. A story is a reminder of a conversation, not the whole of it, so its
criteria can be thin or stale; this skill finds where.

**Its findings are evidence about a story, never an authority.** It edits no document, and
nothing is built or tested on a "corrected" story until the maintainer rules on it, under
`.claude/rules/asking.md`. Where its finding and a design passage disagree, neither wins: both go
to the maintainer.

## The procedure (steps 1 to 4 before reading the story's criteria)

1. **Actor.** Name who acts and who else is affected. The actors are the story sections' own:
   visitor, member (by tier and by member state), event organizer, club leader, group owner,
   administrator, system administrator and the background jobs; plus a curator, and a third
   party who never signed in (a registrant's partner, a deceased member's family, someone sent
   mail they did not ask for). Member states come from the `story-check` skill
   and the persona catalog (`src/testkit/canonicalPersonas.ts`), never from a list kept here.
2. **Goal and motivation.** In the actor's words, what progress they want and why, in their
   situation. A goal is not a task: "stop taking entries so I can plan the draw", not "click
   close".
3. **Journey.** The steps from arriving to done, including what they see before and after, the
   mail they receive, and the next visit. Someone new to the site must follow every word of it, and
   one thing keeps one name throughout.
4. **Harms and durable side effects.** For each step: what a wrong outcome costs this person or
   another (money taken, a place lost, private data shown, history erased, a message not sent or
   sent wrongly), and what must durably happen for them (rows, audit, outbox and mail, stored
   media, other people's pages). Include misuse: what someone could do with the feature that
   nobody intended. What is saved, audited, mailed or shown to others is often fixed by the design
   and missing from the story: read it from the data model ("Audit log" and "Outbox pattern"),
   `docs/BACKGROUND_JOBS.md` and `docs/DATA_GOVERNANCE.md`, and mark a gap where none states it.
5. **Compare.** Now read the whole story, from its heading to the next (the prose under the
   criteria included), and the passages it cites. Mark each goal, harm and side effect:
   - **clear**: a criterion states it;
   - **suspect**: a criterion contradicts the goal or the harm, or reads as describing code;
   - **gap**: no criterion decides it.

## Output

One row per outcome. In the `story-check` skill, report only the suspect and gap rows, each as a
candidate in the shape it gives:

| Actor (persona to walk as) | Goal | Step | Expected outcome (what they see) | Side effects | Harm if wrong | Source | Mark |
|---|---|---|---|---|---|---|---|

The source column is the criterion's own text, or "none". A suspect or gap row never carries an
invented expected outcome: it carries the question, the options, and a recommendation derived from
the actor's goal, for the maintainer. Every such question says its kind (wording only, story wrong,
site wrong, or improvement), whether it changes a document, the code or both, and what else the
change touches.

## Stop when

Every actor the story's actions reach has a goal row, every harm has a row, and every suspect and
gap row is written as a question for the maintainer.
