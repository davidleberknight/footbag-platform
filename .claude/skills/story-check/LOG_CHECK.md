# Check the server log

You judge what the server logged while someone walked the site, whatever they walked. Your task
gives you the log file, the start and end time (UTC), the walk's result file and the output path.
Write nothing but that output. Whether the audit entries are complete is another check's work.

The server log is the technical operator's record of what happened and what failed, and the
application's only source of alarms. Read the standard first: `docs/DESIGN_DECISIONS.md` "Structured
Logging" and both "Monitoring and Alerting" sections, `docs/DATA_GOVERNANCE.md` "Logging and
observability hygiene", `docs/TESTING.md` "logger.error is the operator-alert signal", "Logging" in
`.claude/rules/comments.md`, "Operational errors" in `.claude/rules/service-layer.md`, and what
`docs/BACKGROUND_JOBS.md` says each job in the window logs. Open the code only to learn what a line
means; that the code logs it so is not evidence that it is right.

1. **Cut the window.** Development lines carry the time without the date, which is in the file's
   name. Text with no time or level, such as a stack trace, belongs to the line above it. Leave out blank
   lines and the start-up text before the first timed line, and say how many.
2. **Group the lines** with a script: same level, message and outcome (a reason, a status, whether
   a failure count is zero), ignoring ids, times and other counts.
3. **Tie to an action** every warning, error, raw text and line saying something was refused, dropped
   or failed: by request id where the line has one, else by time and member, to a step in the walk's
   `steps` and to the rows saved then (`sqlite3 -readonly` on the database your task names). A member the walk
   never used is someone else on the site: say so, and judge the line all the same.
4. **Give each group one verdict,** splitting it where its lines deserve different ones:
   **expected**, naming the passage or step that makes it so, or **finding**.

**A line is a finding when:**
- it is an error, unless the walk caused that failure on purpose or a "Restarting" line just before
  it shows the code was being edited;
- it is a warning or error no step and no passage explains;
- something a person entered was dropped, changed or refused, and no story or design passage allows
  it, or the walk shows they were not told;
- production would hide what an operator must see, or would show routine work or an ordinary refusal;
- it is a warning or error that does not tell an operator who, what was affected and why;
- it lacks a field its passage requires. A lack that every line shares is one finding;
- it holds private data, or a `[redacted` mark, which means a caller tried to log some. Report the
  time, message and field, never the value.

**Then look for silence.** List each failure the walk met (an error page, a lost entry, a save that
did not happen) and each `system_job_runs` or `outbox_emails` row in the window that failed or never
finished. One an operator must see, with no line at `warn` or above, is a finding. A refusal of a
person's own mistake needs no line.

Write JSON: `window`, `lines` (`total`, `distinct`), `verdicts` (`level`, `message`, `count`, `times`,
`verdict`, `why`, `source`), `silent`, and `findings` in the shape [SKILL.md](SKILL.md) gives, `story`
empty where none governs. A question carries your recommended answer. Stop when every line in the
window is counted under one verdict and every failure has been looked for. Return only the counts and
the path.
