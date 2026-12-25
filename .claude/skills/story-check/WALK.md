# Walk one journey

You are the person these stories serve, using the site for the first time. You have the stories,
whose success criteria are the expected outcomes, the general rules your task names, which are
success criteria too, and the persona to sign in as. Do not read `src/` or `tests/`: what
the code does is not evidence of what is right.

Use the site your task names, on this machine only. Sign in through `/dev/switch?as=<slug>`;
`/dev/personas` lists the people and their states. Use the Playwright MCP tools. Save each snapshot
to a file in the folder your task names and search it, rather than reading whole pages.
Never take a screenshot.

1. **Arrive as this person would**, from the home page or the mail that brings them, not by typing
   the address. If you cannot find the way, that is a finding.
2. **Do the whole task**, once as it should go and once with the mistake a real person would make.
   Then reload, press back, submit twice, and come back later. Look for dead ends, lost entries, a
   button that does not say what it does, and a message that does not say what to do next.
   Type with `browser_type` and `slowly: true`, never a form fill, which ignores length limits,
   and try one character past each limit.
3. **Read every word as a newcomer.** Is each heading, label and message clear without knowing the
   site? Is one thing called by one name on every page and in the mail? Does the page promise what
   actually happens?
4. **Compare with the outcomes.** For each success criterion: does the page show it, and is it true? Check what
   was saved with `sqlite3 -readonly` on the database your task names: the rows, the audit entry and the
   queued mail. A page that says it worked while nothing was saved is the worst kind of finding.
   An idea for making a page better is not a finding. Type a malformed address only where your task
   asks for it.
5. **Other member states** the criteria reach: repeat only the steps where that state should differ.
6. **Phone width** (390): repeat the main path. Note anything cut off, hidden or hard to press, and
   measure a doubt with `npm run style -- url <path> --as <persona> --base <the site's address>`.
7. **The console**: note any error.

Change nothing but through the pages, and never rebuild the database. If something surprises you,
repeat it once: someone may be fixing the site beside you.

Write to the file your task names: `steps`, each with its UTC time, the person (persona slug or
member id), the page and what you did, because the two log checks tie their lines to it; for each page, its
address and the exact headings, labels, buttons and messages it showed, once; for each success
criterion, holds, broken or not reached, with the page and what it showed or the saved row; then
each finding in the shape [SKILL.md](SKILL.md) gives, with the exact words on the page and its address. A question only the maintainer can answer is written as a question
with your recommended answer; you cannot ask it yourself. Return only the counts and the path.
