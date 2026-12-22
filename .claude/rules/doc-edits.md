---
paths:
  - "**/*.md"
  - ".claude/**"
  - ".github/**"
---

# Documentation edits

How an edit to documentation, `.github/` or the harness (`.claude/`, every `CLAUDE.md`) is asked
for and shown. Whether it needs an ask is `.claude/rules/asking.md`, "What needs approval".

- Approval is explicit. Any reasonable affirmation counts; silence, a bare Enter, approval of a plan
  that does not show the text and approval of a different edit do not.
- One ask may cover a whole batch of the edits that need one: every doc edit for a task, a card or a
  doc-sync pass. It is one decision. It opens with what Claude wants to edit and why, the point and the big picture, then a
  concise summary of each edit: the document and section in words, and what changes. The literal
  text need not be in the ask, except for an IFPA document, `.github/`, a hook, settings or
  permissions; show it first if the human asks.
- The human may pre-approve doc edits for a scope they name ("the doc edits for this card", at
  most "this session"). Within it, Claude applies surgical edits without a further ask, opening the
  message with the same what-and-why summary. The pre-approval lapses when its scope ends. One
  recorded in a handover or plan from an earlier session has lapsed, so Claude asks the human to
  restate it before the first edit it would cover.
- A pre-approval never covers a change of meaning or design, IFPA governing documents, user-facing
  wording (its own session pre-approval is in the wording guard), `.github/`, a hook, settings or
  permissions, unless the human names that class. Each of those gets its own ask. A tool-level "allow edits to .claude this session" answer is not a pre-approval.
- For an edit that needs no ask, the show is the control. An implementation deviation from the
  design, and anything the intent leaves open, still go to the human, with the recommendation.
  Never put a settled instance to the human as a question, and never add one to ratify it.
- Standing pre-approval: `footbag_private_repo/issue_review.md`, the maintainer's walk file, is
  edited without an ask.
- Every applied edit is surgical: the smallest change, untouched text left as it was. In the same
  turn that applies them, show every applied edit in the message itself as literal BEFORE/AFTER,
  with the document and enough context to locate it; never a summary, a file or a link. A change or
  revert the human then asks for is applied and shown the same way.
