---
name: update-claude-harness
description: "Decide where an instruction, rule, skill, hook or permission belongs, and change this repo's Claude Code harness: CLAUDE.md files, rules, skills, agents, hooks, settings.json, env vars, MCP servers. Use in plan mode and before any such edit, whenever a new or changed instruction needs a home, or when asked to review or audit the harness."
---

# update-claude-harness (footbag-platform)

A harness change follows `.claude/rules/claude-harness-governance.md` (it auto-loads on `.claude/**` and `CLAUDE.md` edits; if you have only grepped a path, Read it).

## Instruction text

Every line of a CLAUDE.md, rule or skill costs context and adherence. Before adding or keeping one:

- Apply the removal test: would removing this cause Claude to make mistakes? If not, cut it. Do not restate default good practice.
- Choose the home before drafting the text: take the first that fits, and name it in the plan with the reason.
  1. Already stated or enforced by a hook, permission rule, skill or rule: add nothing, or correct it there.
  2. Must hold every time: a setting or permission rule, a hook where neither can express it, or a CI check for what a script's code does. Instructions are advisory.
  3. Matters only when one script or tool runs: that script's own output, as `scripts/test-targets.sh` does.
  4. A procedure: a skill.
  5. One kind of file: a path-scoped rule (`paths:` frontmatter). One folder: its nested `CLAUDE.md`. Either loads only when a matching file is opened.
  6. Needed in every session, before any file is open: the root `CLAUDE.md`, or a rule without `paths:`, which costs the same. Keep the root file under 200 lines, and never cut the maintainer's stated intent from it without a ruling.
- Keep each path-scoped rule under 40,000 characters, the per-file limit at a 200K-token context window; past it Claude receives only the start of the file.
- Read-only commands are allowed generally; no instruction asks permission for a read.
- No history, incident stories or dated narration; state the rule in force.
- Explore, Plan and any agent setting `omitClaudeMd` skip CLAUDE.md and the unscoped rules, and no fresh subagent sees the conversation or memory: a rule a subagent must follow goes in its prompt or its agent file.

## Harness review (on request)

Compare the harness with current Anthropic guidance; edit nothing. The maintainer may first run `/doctor prompt-audit` for stale or conflicting instruction text. Fetch the official pages: memory (CLAUDE.md and rules), best practices, settings, permissions, permission modes, hooks, skills, subagents and the tools reference. Act on a documented mechanic or a stated best practice, quoted with its URL; ignore version notes and anything not on a fetched page. Audit every instruction file against the standard above, and the guide against the config. Report KEEP, REVISE or ADD with literal before and after text, then follow the governance rule for any change.

## Stop when

The approved edit is applied, any guide sync it required is done, any new hook or deterministic rule has its fixture test or CI check, and the harness self-check passes. A review stops at its report.
