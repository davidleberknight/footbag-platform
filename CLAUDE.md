# CLAUDE.md: footbag-platform

Modernizing footbag.org for the International Footbag Players Association (IFPA).

## Source of truth

### Authority order : who wins when sources conflict

1. An explicit human decision in the current task.
2. The IFPA governing documents (`ifpa/*`) for membership, tiers, and published rules.
3. Clear design intent, as recorded in `docs/USER_STORIES.md`, `docs/BACKGROUND_JOBS.md`, `docs/DESIGN_DECISIONS.md`, `docs/DATA_MODEL.md`, the `.claude/rules/*` and service file-header JSDoc. These records can be stale or incomplete; what design intent is and when it is clear: the `design-intent` skill. Whether a story serves its actor's goal: the `user-intent` skill, whose findings are evidence about a story, never a rank.
4. Current code, including the schema, Terraform and scripts: evidence of implemented behavior only, never of design intent.

A gap that a private-tracker issue records is a known deviation; any other disagreement follows `.claude/rules/asking.md`.

### Read order : what to load first, to save tokens (not an authority ranking)

- `PROJECT_SUMMARY_CONCISE.md`: orientation and routing to the canonical documents.
- The maintainers' private tracker (`tracker-ops` skill): open work, tracked deviations and known bugs.
- The code, schema, scripts or Terraform the task touches, and the owning service's file-header JSDoc.

## How legacy and freestyle data is changed now

Nothing is regenerated from an upstream source. Type a correction into the committed file the load
reads; Python only loads and derives from those files, and is frozen except for fixes. Never run
`export_canonical_platform.py` or `05p5_remediate_canonical.py`. Exceptions: member accounts, built
by the delivery run and corrected through their ruling files, and the Emerging Vocabulary
generator, kept until version 2.

## Non-negotiable rules

1. Edit documentation, `.github/` or `.claude/` files only as `.claude/rules/asking.md`, "What needs approval", allows, and by `.claude/rules/doc-edits.md`. `.claude/settings.local.json` is the human's to apply; propose the change.
2. Change user-facing wording, in any medium, only as that same section allows, and never silently. A task about style, fonts, layout, capitalisation, refactoring or tests changes no words: recasing a word is not rewording it, and any sentence, heading or label that seems worth rewording, cutting or adding is put to the human as its own question with literal BEFORE/AFTER, never only inside the plan for that task, and left as it is until approved.
3. **Pre-design gate.** In plan mode, and whenever deciding what to build or how, or explaining why something is built as it is, load the `design-intent` skill and read the governing passage first: the success criteria in `docs/USER_STORIES.md` for functional requirements (`docs/BACKGROUND_JOBS.md` for a background job), `docs/DESIGN_DECISIONS.md` for technical and non-functional ones. Say which passage governs or that none does. For a functional requirement, also load `user-intent` and state the actor and goal. Where the design clearly rules, it outranks your analysis and the code; if it looks wrong or stale, say so rather than proposing around it. Never add schema, service methods or behavioral code that no user story, design decision or human direction grounds.
4. **Pre-writing-code gate.** Before you write or edit code, invoke the matching skill and open each touched file with Read, which loads its `.claude/rules/*.md` and per-subtree `CLAUDE.md`; read a rule by hand only when it has not loaded, as before creating a new file (grepping does not load a rule).
5. IMPORTANT: **plan before any build.** Write no code, tests included, and launch no agent that writes code, until the human approves a plan in plan mode. Once a build runs, however it started, wait for it: never stop it unless the human says to, and never enter plan mode meanwhile, which halts it part way. Never call ExitPlanMode while a question is unanswered or a subagent whose result bears on the plan is still running. The plan opens with what done means: the success criteria it meets and how each is verified. It lists each discrepancy settled from the intent, with the passages, and has no open-questions section. Every plan's last step is the per-change doc sync (the `doc-sync` skill).
6. Never give the human a state-changing command to type against AWS, a host or their workstation, `!` prefix included. Name the `scripts/` script that owns it, with its flags; if none does, write a tested, documented one owning preconditions, confirmation, verification and cleanup. Reads exempt.

## Working defaults

- Verify with `bash scripts/test-targets.sh <changed paths>`: run exactly the commands it prints; for a change that only swaps visible text, only its VITEST line.
- Skill composition order when several apply: `extend-service-contract`, `add-public-page`, `write-tests`, `doc-sync`, `prepare-pr`.
- No em-dashes in prose. The final message stands alone: everything the human must read, approve or act on is in it, never only in text shown mid-turn.
- Before handing back, check the work against the plan's definition of done and audit for loose ends.
- Git and GitHub work, anything already filed for later, and the human's own discretionary calls are never `Not done:` items.
- A command handed to the human survives a paste: lines under 80 characters, broken with a trailing `\`. Flag one that cannot run through the `!` prefix (it pipes, so a credential prompt fails).
- A visible change is done only once driven through its pages.
- Never wait for, ask about, share or stop another session's dev site: run your own, on other ports
  with its own database copy, by `.claude/skills/page-check/OWN_SITE.md`.
- When a file you are working on changed in a way you did not make, message the other local sessions (`ListAgents`, `SendMessage`) to find which one made it and agree who owns the file before you go on.
- Write nothing transient into this repository: audits and analysis stay in the conversation, scratch goes to the session scratchpad, and a handover, plan or personal-data file goes to the private operations checkout, gitignored there.