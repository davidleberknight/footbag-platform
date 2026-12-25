---
name: design-intent
description: Why the system is built as it is, and whether a design holds - the procedure, the ratified principles, a router to the governing passage, and the ladder when intent is unclear. Use in plan mode, before deciding what to build or how, before asking the maintainer, and when code and a document disagree.
user-invocable: false
---

# Design intent

This skill answers "how and why is the system built this way, and does the design hold?". What a
person using the site is trying to do, and why, is the `user-intent` skill's question: for a page
or feature, load it first. The authority order is in root `CLAUDE.md`; questions follow
`.claude/rules/asking.md`. Intent is a passage's stated purpose and rationale, never your own
reconstruction of it. It is clear when the sources agree, when one passage rules on the point and
nothing contradicts it, or when the purpose leaves only one reasonable reading.

## The procedure

1. Name the purpose: what this page, feature or mechanism is for, from its user story, background
   job or IFPA document. If none names it, say so: that is a question, not a gap to fill.
2. Route the question (the router below) and read only the governing passage: grep its heading,
   then read that section by offset. For a design decision read `Decision:` and `Rationale:`.
   Cite a heading by its text, never by line number.
3. Grounded or invented? List everything you are about to add or change (page element, route,
   service, table, redirect, migration, public text) and name the passage that asks for each.
   Anything unnamed is invented: drop it or ask. Text Claude drafted is not grounding. For each,
   ask what existing mechanism could be reused, or what could be deleted instead.
4. Test the passage against the principles. Suspect it is stale when its rationale names no user
   need (`user-intent` decides that), it contradicts another passage or a principle, it adds
   mechanism no requirement needs, or it only describes what the code does. Report the clash to
   the maintainer; never build on it or defend it.
5. An existing example is evidence only where a ratified decision or rule backs it. Two examples
   that differ are a bug to report, not a precedent to choose from.
6. Act or ask. If that settles it, act and name the passage that did; if not, climb the ladder.
   A disagreement between code, a comment, a document and the intent goes to the maintainer with
   the answer this procedure recommends, unless the asking rule's "What needs approval" lets it
   be corrected and shown. IFPA documents are never presumed stale and never edited
   here: a conflict with one goes to the maintainer for IFPA to decide. On any other document a
   maintainer ruling wins, and the document it contradicts is corrected.

## When intent is unclear

1. The governing passage: if it is clear and nothing contradicts it, act and cite it.
2. The principles below, with their sources.
3. First principles: why the system is built this way; what the person is trying to accomplish
   (`user-intent`); and so what durable side effects the system needs.
4. The maintainer, under the asking rule: one question, each side with its source, and a
   recommendation. Never go from step 1 to step 4 without step 3.

## The principles (a passage is tested against them, never the reverse)

1. Volunteer maintainability: "optimize for volunteer maintainability, not technical
   sophistication" (PROJECT_SUMMARY "Design Philosophy").
2. Simplicity: "the simplest design to meet requirements with the lowest-cost technology"
   (PROJECT_SUMMARY "Technology Stack", "Why These Choices").
3. One canonical home: "Each fact has one home" (PROJECT_SUMMARY "Why This Scheme Is Efficient for
   Claude Code"). Extend the home; never build a parallel one.
4. Same code everywhere: environments differ "not to divergent business logic or route behavior"
   (DESIGN_DECISIONS "Dev/Prod Parity").
5. Server-rendered pages: "Core pages and form submissions function without JavaScript"
   ("JavaScript as Progressive Enhancement"); "A GET or HEAD request changes no stored state"
   ("Every GET Is Read-only").
6. Two phases around go-live: "two source-of-truth phases tied to the platform lifecycle"
   ("Curator Content Source of Truth"; also "Migrations and Non-production Databases with a Live
   Production Database" and "Legacy Independence at Go-Live"). Before production is live, data is
   corrected at its source and rebuilt; once it is live its database is the only source of truth,
   corrected on an admin page or by migration.
7. Established practice: "Each technology is used the way its own current guidance says"
   (PROJECT_SUMMARY "Design Philosophy"). This is looked up, not found in the documents: where a
   passage is silent or unclear on a technical point, fetch the current authoritative source in
   the turn and cite it, never answering from memory. A departure is stated with its reason and
   remaining risk; an unstated one fails step 4.
8. Minimal special logic: a member state (restricted, deceased, in deletion grace, unverified)
   gets only the special handling its own story or data-governance passage names, ideally none;
   a restricted member is still a member, except that a board suspension leaves them off the
   Official IFPA Roster until it ends (maintainer rulings).

## Router (read only the matching row)

| Question | Read |
|---|---|
| What must a page or feature do; what is a person trying to do | `user-intent` first, then the story's criteria in `docs/USER_STORIES.md` (a job: `docs/BACKGROUND_JOBS.md`) |
| Why is the system shaped this way | PROJECT_SUMMARY "Design Philosophy" |
| Why this technology | PROJECT_SUMMARY "Technology Stack", "Why These Choices" |
| Why server-rendered pages | DESIGN_DECISIONS "Server-rendered HTML with Handlebars Templates" |
| Why pages look and behave alike | "One Public Rendering Standard", "Layered Architecture: Controllers, Services, Middleware, Adapters" |
| Any other technical choice | the matching DESIGN_DECISIONS entry, `Decision:` and `Rationale:` |
| How should this technology be used | the current authoritative guidance, fetched (principle 7) |
| Environments | "Dev/Prod Parity", "Development Parity" |
| Go-live and migration | the decisions in principle 6, and "Legacy Data Migration" |
| Data shape | that table's section of `docs/DATA_MODEL.md` |
| What a story must save, audit, mail or schedule | `docs/DATA_MODEL.md` "Audit log" and "Outbox pattern"; `docs/BACKGROUND_JOBS.md`; the service's file-header JSDoc |
| Members, historical persons, privacy, search, exports | `docs/DATA_GOVERNANCE.md` |
| Release scope | USER_STORIES "Release Scope" |
| Security | PROJECT_SUMMARY "Security Design" |
| The sport | `ifpa/rules/`, `ifpa/SanctioningGuidelines.md`, `ifpa/IFPAMembershipStructure_2026.md` |
| Code layers; one page's contract | the view-layer, service-layer, controller-conventions, db-layer and adapter-conventions rules; the service's file-header JSDoc |
| Known deviations | the private tracker (`tracker-ops` skill) |
