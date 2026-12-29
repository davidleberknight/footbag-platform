# Footbag Website Modernization Project: Claude Code Guide

**Document Purpose:**

How this repository sets up Claude Code, why, and where to look. Read it before using Claude Code here. It covers only this project's choices. How Claude Code itself works (memory, rules, skills, hooks, permissions, subagents) is in the official documentation, linked in the last section, and is not repeated here.

The configuration files are the source of truth: root `CLAUDE.md`, `.claude/rules/`, `.claude/skills/`, `.claude/hooks/`, `.claude/agents/` and `.claude/settings.json`. Where this guide and one of them disagree, the file wins and this guide is stale. Nothing loads this guide into Claude's context, so its length costs Claude nothing.

## 1. Three premises

Every choice below follows from one of these.

1. **Context is finite.** Claude reasons better over a small, relevant working set, so very little loads at session start and the rest loads when a task needs it.
2. **An instruction is a request; only machinery guarantees.** Anything that must always hold is a permission rule or a hook, not prose.
3. **The harness is production code.** It is reviewed, tested in CI and changed under the same discipline as the application, because one bad line misdirects every later session.

## 2. What Claude has in context, and when

| When | What, in this project |
|---|---|
| Every session | Root `CLAUDE.md` (process and non-negotiables); `.claude/rules/asking.md` (what needs your approval, how Claude asks you questions and runs an approved plan; the one rule with no `paths:`); the description of each skill Claude may invoke; the top of the machine-local memory index |
| When a matching file is opened | A nested `CLAUDE.md` (`src/db/`, `tests/`, `freestyle/`, `legacy_data/`); the path-scoped rule for that kind of file (section 3) |
| When a task calls for it | A skill's full text; the canonical documents in `docs/`; a memory entry |

Two project choices sit on top of the product's loading rules:

- **Claude opens each file before editing it.** A rule loads when a matching file is opened, not when one is only searched, so root `CLAUDE.md` requires Claude to open every file it will change, and to read a rule by hand only when it has not loaded, as before creating a new file.
- **Claude reads the governing passage before designing.** Nothing loads a design document on its own, so root `CLAUDE.md` requires Claude to load the intent skills and read the story or decision that governs, and to say which one governs, before proposing what to build.

The mechanics (what counts as opening a file, what survives compaction) are on the official memory and context-window pages.

## 3. Where things live, and why there

| Concern | Lives in | Why there |
|---|---|---|
| Process and non-negotiables | root `CLAUDE.md` | Needed every session; kept short |
| The authority order, read order and skill order | root `CLAUDE.md`, only | One home; every other file links to it |
| Conventions for one layer (controllers, services, views, database, adapters, tests, comments, operator scripts, script secrets, closing reports, Terraform) | `.claude/rules/<layer>.md`, scoped by `paths:` | Loads only when that kind of file is touched |
| How a documentation or harness edit is asked for and shown | `.claude/rules/doc-edits.md`, scoped to markdown, `.claude/` and `.github/` | Loads before any doc edit, because Claude reads a file before editing it |
| Documentation rules (canonical versus status, no history) | `.claude/rules/doc-governance.md` | Scoped to the documents |
| Changing the harness itself | `.claude/rules/claude-harness-governance.md` and the `update-claude-harness` skill | Loads when a harness file or this guide is opened |
| Repeatable procedures | `.claude/skills/<name>/SKILL.md`, with long reference material in plain files beside it | The body loads only when the skill runs |
| Guardrails that must always hold | `.claude/hooks/*.sh`, wired in `.claude/settings.json` | Deterministic; section 5 |
| Read-only helpers for isolated research | `.claude/agents/` (`auditor`, `researcher`) | Fresh context, restricted tools |
| Saved multi-agent workflows | `.claude/workflows/` | Run only by the skill that names them |
| Design intent | `docs/` (stories, decisions, data model, governance, testing) | Canonical and timeless; read on demand |
| Implementation status, deviations, open work | the maintainers' private tracker (`tracker-ops` skill) | Status never goes in a canonical document |
| A service's or page's contract | the service file's header comment | Next to the code it governs |

**Where a new instruction goes** is an ordered choice held in the `update-claude-harness` skill: the first home that fits, with the root `CLAUDE.md` last.

**The skills, by purpose.** `browser-qa`, `legacy-delivery` and `triage-bugs` also start only when the maintainer asks.

- **Deciding what to build:** `user-intent` (what a person using the site is trying to do, and whether the story serves it), `design-intent` (why the system is built as it is, and whether a design holds), `deployed-surface` (what is actually deployed), `tracker-ops`.
- **Building:** `add-public-page`, `add-browse-view`, `extend-service-contract`, `write-tests`, `page-check`, `browser-qa`.
- **Docs and pull requests:** `doc-sync`, `prepare-pr`.
- **Freestyle and legacy data:** `footbag-freestyle-dictionary`, `freestyle-dictionary-surface`, `footbag-curated-media`, `pipeline-invariant-enforcer`, `legacy-delivery`.
- **Bugs:** `file-bug`, `triage-bugs`.
- **Heavy reviews and operations, started only by the maintainer:** `story-check` (the user stories checked for stale text and bugs and every story's pages walked, one topic at a time, in five stages that run side by side across topics; after a walk of the pages, two separate checks in its folder read the server log and the audit log, whatever was walked; `bug-hunt` holds the method of its hunt step and is not started on its own), `extended-doc-sync`, `freestyle-bug-hunt`, `audit-memory`, `check-vulnerabilities`, `patch-versions`. These carry `disable-model-invocation: true`: Claude never starts them on its own, and their descriptions cost no context. When the maintainer asks for one in plain words, Claude reads its `SKILL.md` and follows it.
- **The harness:** `update-claude-harness`.

## 4. How Claude decides and asks

- **What wins when sources disagree** is the authority order in root `CLAUDE.md`: a human decision in the task, then the IFPA governing documents, then clear design intent, then the code, which shows what was built but never what was intended.
- **User intent first, then design intent.** For a page or feature, `user-intent` works out who is acting and what they are trying to do before reading the story, and reports a stale or thin story to the maintainer. Its findings are evidence, never an authority. `design-intent` then routes the question to the passage that governs and tests that passage against the project's principles.
- **What needs your approval** is one list, in `.claude/rules/asking.md`. Your ruling approves every edit that follows directly from it, so Claude makes and shows you, without asking: wording a named ruling requires, on a page or in an email; the document, rule and skill edits a ruling requires; corrections of settled technical facts; and work a story, decision or ruling already approves. It always asks first about new functionality, new technology, any other wording users read, freestyle terminology, a change of intent or of a decision, and any edit to an IFPA governing document, `.github/`, a hook, settings or permissions.
- **Questions to you** follow `.claude/rules/asking.md`: settle what the sources can settle, then ask one question at a time, in plain words, with one recommendation, ending on a `Your call:` line you can answer from a phone.
- **Tracker versus documents.** Canonical documents hold timeless design; the private tracker holds status and known deviations. A card is a lead, never intent: a hook reminds Claude to check every card's claims against the documents and the code.

## 5. The safety model

**Three outcomes, chosen by policy.** Every guarded action is allowed, asked or denied:

- **Allow** what is provably read-only. Reading files, history, the database through a read-only open, the tracker, the web and AWS reads through `.claude/bin/aws-read.sh` never prompts.
- **Ask** when an action writes, deletes or reaches something real: AWS beyond those reads, a host, the database, visitor-facing wording no named ruling requires, the full test gate. That is your decision.
- **Deny, naming the rewrite,** when Claude could do the same thing another way. Examples are a leading `cd`, a shell loop, process substitution, an inline program that writes a file, or a redirect into the working tree. The denial goes back to Claude as feedback, so you are never asked about work Claude can simply reshape.

**Files stay inside the project.** A shell command or a file edit that would write outside the repository, its companion checkouts, `~/footbag-project-dev` and Claude's own scratch folder is refused. `~/footbag-project-dev`, outside every checkout, is part of the project: it holds what a developer downloads and keeps, such as the public site data and the copy of the Legacy Archive, and any file a script must keep on the computer. A script may use another place in the home folder only when `scripts/ci/home-paths-allowlist.txt` lists it; a new line there is your decision. These guards see commands and code, not everything a running program does.

Deny beats ask, and ask beats allow, at every layer. A static permission rule is used wherever one can express the guard, because subagents always inherit it. Hooks cover what a static rule cannot see, such as a mutating flag in the middle of a command. Security hooks fail closed: one that cannot run blocks the call.

**The hooks, by family.** Each script's header comment states its exact logic, and `scripts/ci/test_hooks.sh` pins it.

| Family | Hooks | Decision | What it protects |
|---|---|---|---|
| Repository and GitHub writes | `block-git-mutations.sh`, `guard-dangerous-git.sh` | deny | Commits, pushes and history are the maintainer's; issue edits on the two private repositories are the one sanctioned write |
| Reach into real systems | `guard-aws-reach.sh`, `guard-prod-ops.sh`, `guard-db-destructive.sh`, `guard-rm.sh` | deny once, then ask | AWS (including calls hidden inside scripts, but not the reads `.claude/bin/aws-read.sh` accepts), production hosts and services, the database, deletions |
| Secrets | `block-secrets.sh`, `guard-secret-reads.sh` | deny | Secret-bearing files, read or written |
| Shapes the product cannot analyse | `guard-leading-cd.sh`, `guard-shell-loop.sh`, `guard-process-substitution.sh`, `guard-interpreter-writes.sh`, `guard-find-exec.sh`, `guard-readonly-bash.sh` | deny, with the rewrite | Turns a would-be prompt into feedback Claude acts on |
| Tests | `guard-full-suite-vitest.sh`, `guard-foreground-tests.sh` | deny, with the rewrite | The full gate is the maintainer's; test runs go in the background, and nothing waits on them by sleeping |
| Heavy browser reads | `guard-heavy-browser-reads.sh` | deny, with the light tool | Screenshots and the network log run only when you ask for them in your own words |
| Explained prompts | `guard-maintainer-gate.sh` | deny once, then ask | Makes Claude say what a gated command does before the prompt appears, then puts Claude's reason in the prompt |
| Wording, memory, paths | `guard-ui-wording.sh`, `guard-memory-write.sh`, `guard-companion-paths.sh`, `guard-outside-writes.sh` | ask or deny | Visitor-facing copy only with your approval, or announced when Claude has named your ruling and the file; freestyle copy always asks; memory only with an audit and your yes; the file tools reach companion repositories only through their links; no shell command or file edit writes outside the project |
| Read-only approval | `allow-readonly-bash.sh` | allow | Parses the whole command and approves only if every part is provably read-only; otherwise stays silent and the normal prompt decides. Safe even as the only hook that fires |
| End of turn | `guard-question-quality.sh`, `guard-handed-commands.sh`, `require-doc-sync.sh`, `guard-background-work.sh` | block the stop | Questions stand alone and show their sources; no state-changing command is handed to you to type; code changes get one doc sync reminder each; no background work is orphaned, and the closing status is honest (before "Session done", the `auditor` confirms nothing is left) |
| Skills first | `require-skill.sh` | deny, naming the skill | In the main conversation, a harness edit, a test edit or a page visit waits until its skill has loaded. It cannot see a proposal made in chat, a subagent's work or a file changed by a script, and it does not prove the skill was followed |
| Session and reading | `strip-local-allows.sh`, `track-doc-sync.sh`, `remind-card-verification.sh` | none | A "don't ask again" click lasts one session; doc-sync tracking, which names the check to run at the first code edit; the card-verification reminder |

**Subagents** inherit the permission rules, and the settings hooks fire inside them too. The `auditor`, the one custom agent with `Bash`, also declares the full Bash hook chain in its own frontmatter; the self-check keeps the two in step. A subagent cannot ask you anything: it returns its questions to the main session.

## 6. Approvals and approval fatigue

**Approval fatigue.** This is Anthropic's name for what happens when a person is asked too often: they stop paying attention to what they approve, and the prompt protects nothing. So the three outcomes above keep a balance: an ordinary read does not prompt, work Claude can do another way goes back to Claude, and a prompt is kept for an action that writes, deletes or reaches something real. Hold a new guard or rule to the same balance: ask only what is yours to decide.

**Every request says why, in plain English.** A prompt you cannot understand is as easy to wave through as one too many. Claude says what it is about to do, what it affects and why in its message just before the prompt, and that message is enough to decide on. On a phone it is the only part you see without a tap: the app folds everything in the prompt behind "show details", and nothing here can change that. What the prompt itself adds depends on what raised it:

| What raises the prompt | What the prompt says |
|---|---|
| A command guard: a deletion, AWS, the database, production, or a service or container change | Claude's reason; then `APPROVE DELETE`, `APPROVE AWS ACCESS`, `APPROVE DATABASE WRITE OR DELETE` or `APPROVE PRODUCTION OR HOST CHANGE`, with what the command does; then the command |
| Any other command on the ask list, such as a full test run or a package install | The same three lines, the second opening `APPROVE A COMMAND ON YOUR ASK LIST` |
| The wording guard | `HUMAN APPROVAL OF UI COPY`, why it asks, and the text before and after |
| The memory guard | `HUMAN APPROVAL OF MEMORY WRITE`, the file, and what memory is for |
| Claude Code itself, or a rule on another tool, such as an edit under `.claude/` or an unlisted web page | Nothing from this project; Claude's message is the explanation |

A command guard's prompt reads like this:

> Why, in the words of Claude: "Remove the old notes file, now merged into the guide"<br>
> APPROVE DELETE: This deletes files, and the guard could not confirm that all of them are in the session scratchpad. Approve only if these files should go.<br>
> Command: rm notes.txt

The words in quotation marks are Claude's claim, not a check, so judge the command too. A command guard never asks without a reason: it sends the command back to Claude. Every command these guards ask about is also refused the first time Claude runs it in a session; the refusal goes to Claude, not you, and tells it to explain the command in its message first. When two guards cover one command, either text may show, and each stands alone. A request with no reason in the message or the prompt is a harness defect worth reporting.

## 7. Permission files

| File | Scope | Who writes it | Holds |
|---|---|---|---|
| `.claude/settings.json` | every developer and CI | reviewed commits | All deliberate allow, ask and deny rules; hook wiring; the companion checkouts as extra working directories |
| `.claude/settings.local.json` | this machine, this repository | you, by hand or by a "don't ask again" click | Machine-local values such as the private tracker's slug, and extra deny rules. A click's saved allow or ask lasts one session: `strip-local-allows.sh` removes it at the next start, and Claude is denied edits to this file |
| `~/.claude/settings.json` | this machine, every project | you | Rules naming an absolute path on this machine, such as the session scratchpad |

The allow list holds read-only heads and a short, reviewed list of development conveniences. The full test gate, deploys, every bare `aws` command, Terraform, package installs and destructive commands sit in ask or deny. The exact lists are in `.claude/settings.json`.

## 8. Changing the harness

- Start with the `update-claude-harness` skill, in plan mode. `.claude/rules/claude-harness-governance.md`, which loads when Claude opens a harness file, holds the discipline: plan mode first, literal before and after text, approved first for a hook, settings or permission change, a permission rule before a hook wherever one can express the guard, a fixture test for every hook, and this guide synced in the same change.
- `bash scripts/ci/assert_claude_harness.sh` checks the harness for consistency (valid settings, wired hooks, resolving references, rule sizes, the ask-list floor and more; its header lists every check). It runs in CI as the `harness` job. `bash scripts/ci/test_hooks.sh` is the hook fixture suite.
- `/doctor prompt-audit` reports stale or conflicting instruction text. `/skill-doctor` and `/context` show what each skill and file costs in context.
- The `bug-hunt` skill's discrepancy lane tests the guards adversarially, and the harness review in `update-claude-harness`, run on request, finds where this guide has drifted from the configuration.

## 9. Memory and companion repositories

**Memory** holds only machine-local facts and your own working preferences. Every project fact goes to its canonical home, because memory is per-machine and never reaches subagents or other developers. `guard-memory-write.sh` gates every write, and the `audit-memory` skill reviews the store on request.

**Companion repositories** are reached through fixed-name, gitignored links at the repository root, so tooling names them the same way on every machine:

- `footbag_private_repo`: the maintainers' private operations checkout, holding the tracker, the runbooks and the Terraform values. Optional for a developer or tester; required to apply infrastructure or run the full data load.
- `footbag_dev_tester_repo`: the private bug-report repository (`file-bug`, `triage-bugs`).
- `footbag_legacy_repo` and `footbag_legacy_repo_original_data`: the legacy site's data, for the migration only.

The rules for touching them live here, in `.claude/rules/private-repo.md` and `legacy_data/CLAUDE.md`. No skill fails when one is absent: it says what wiring is missing in one line and carries on with the rest. Setup is in `docs/DEV_ONBOARDING.md` for developers and testers, and in the private repository's `ONBOARDING.md` (private GitHub repo) for everyone with private access.

## 10. Subagents and parallel work

A subagent buys two things: a separate context, so the main session keeps only the conclusion, and a second pair of hands. It pays for both by starting from nothing, reloading the project's instructions and returning a summary that drops detail. Three things are weighed together: elapsed time, room in the main context, and tokens.

**When to use a subagent**

- **Delegate a question, not a lookup.** Work that reads many files and needs only a conclusion goes to a subagent. A few known files, or text Claude will edit or quote, is read directly, by line range.
- **Try the cheaper fix first.** Reading part of a file, or sending a test log to the scratchpad and searching it for failures, keeps the context small without a subagent.
- **Use the narrowest agent.** `auditor` for code and documents, `researcher` for the web, both on a lighter model and cheaper to start than a general-purpose agent. Name a stronger model when the work is judgement, and keep a fork for work that needs the whole conversation.
- **Brief it once, fully.** The goal, what is already known, where to look, what to leave alone and how short the answer should be. The main session checks the cited lines before relying on them.
- **Use a fresh agent to check work.** One that did not write the code or the finding, and is not told the expected answer, catches more.

**When to run things in parallel**

- **Independent work starts together:** reads in one message, separate research questions at once, and a long test run in the background while other work goes on. Waiting is for a step that needs an earlier result.
- **The shared development site and database come first.** A session runs its own site, on other ports with its own copy of the database, only when another session's site is up.
- **What shares state takes turns:** a rebuild of the shared local database, one browser, the build output, and any file two sessions would both edit. A schema change is finished before anyone else tests or seeds against it.
- **Memory sets the limit on test runs.** One large test run already uses the workers the machine can hold, so two at once are slower or fail. Lint, type and convention checks can run beside one.
- **One session at a time needs the maintainer.** Everything else beside it must be able to finish without asking.
- **An isolated worktree suits only a self-contained change.** It starts from committed work, so it misses uncommitted edits, and Claude does not merge the result back.

## 11. I want to...

| I want to | Start here |
|---|---|
| Decide where a new instruction belongs | `update-claude-harness` |
| Change a coding convention | The layer's rule in `.claude/rules/`, through `update-claude-harness` |
| Add or change a skill | `update-claude-harness`; the authoring standard is in `claude-harness-governance.md` |
| Add or change a guard | `update-claude-harness`; a permission rule first, a hook only where a rule cannot express it, with a fixture in `scripts/ci/test_hooks.sh` |
| Stop a prompt I keep seeing | Check whether it is a read Claude should express differently (a deny with a rewrite) or one that deserves a reviewed allow in `.claude/settings.json`; never click "don't ask again" expecting it to last |
| Understand why a prompt appeared | Claude's message just before it, and its opening words (section 6); otherwise `/permissions` |
| Work out why a rule or skill did not load | `/context`, then the official "debug your config" page |
| See what the harness costs in context | `/context`, `/skill-doctor` |
| Check the harness after a change | `bash scripts/ci/assert_claude_harness.sh` |

## 12. Official documentation

All under `https://code.claude.com/docs/en/`.

| Page | Read it for |
|---|---|
| `features-overview` | When to use `CLAUDE.md`, a rule, a skill, a subagent or a hook |
| `memory` | How `CLAUDE.md`, rules and `paths:` load, and auto memory |
| `claude-directory` | What lives where in `.claude/` |
| `context-window` | What fills context and what survives compaction |
| `skills` | Skill frontmatter, description loading, `disable-model-invocation` |
| `sub-agents` | What a subagent inherits and how custom agents are defined |
| `hooks` | Hook events, decisions, and Stop hooks |
| `permissions` | Rule syntax and the deny, ask, allow order |
| `permission-modes` | Plan mode and auto mode |
| `settings` | Settings scopes and precedence |
| `best-practices` | Anthropic's general advice for working with Claude Code |
| `debug-your-config` | When a rule, skill, hook or setting does not apply |
