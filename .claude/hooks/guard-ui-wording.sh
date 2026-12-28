#!/usr/bin/env bash
# Wording gate, defense-in-depth behind the root CLAUDE.md rule that public UI wording
# changes only on explicit human instruction. An Edit, Write or MultiEdit that adds text
# a site visitor reads (template copy and visible attributes, prose string literals in
# server and client code, email subjects and bodies) asks the human once, the prompt
# saying that a human must approve this change to visible UI copy and naming the file,
# each changed line before and after, and the new text. It passes silently when the
# human already approved that text, and passes with an announcement when it follows from
# a named ruling (below). A label, button or error with no ruling behind it asks.
#
# Wording is judged in whole units: a text node or visible attribute in a template, a
# prose string literal in code. Only a unit the file did not already hold is new
# wording, so text that is deleted, moved or repeated from elsewhere in the same file
# passes, and so do code directives such as 'use strict'.
#
# Approval is read from the session transcript. A message the human typed counts
# (origin.kind "human", including one sent while Claude was working), and so does a plan
# the human approved through ExitPlanMode: the plan whose tool result Claude Code
# reports as approved, as the human last saw and edited it. Nothing else counts: never
# another tool result, a rejected or unanswered plan, hook feedback, a task
# notification, a compaction summary or Claude's own text. Either approves a unit when
# it contains the unit's words; a typed message also approves one when it opens with a
# yes and the Claude text it answers contains them, as a literal BEFORE/AFTER shows it.
# A unit of under three words also needs the file's name in that text, so a common word
# in some message cannot approve it.
#
# Pre-approval: a human message such as "approve all ui wording" or "approve ui edits"
# lets every new unit through for the rest of the session without a prompt, prose
# included, each unit still announced to the human. A later message such as "stop
# approving UI wording" ends it. Only a typed message grants or ends it, never a plan.
#
# Ruling: a line of its own, `Wording from ruling: "<its words>" in <path>, <path>`, lets
# new text through in the files it names. It counts in a plan the human approved, or in
# Claude's own message in the main session when the quoted words, five or more, are in a
# message the human typed or in a rulings file at the private checkout's last commit, which
# only a human makes. That the new text follows from the ruling is Claude's claim; the
# announcement shows both. The line goes in the plan or in the message ending an
# earlier turn; text between tool calls is not always in the transcript.
#
# Freestyle: a freestyle file, or text naming freestyle, tricks, dexes, notation,
# modifiers or ADD, passes under neither a pre-approval nor a ruling. Only its own text
# in a message or an approved plan approves it.
#
# Every ask says why: the text was in no message the human typed or plan they approved,
# no pre-approval is in force, and no ruling is named for the file.
# Every shown unit is cut at 200 characters and at most six are shown.
#
# Fails to "ask": any internal error (bad input, missing node, unreadable transcript)
# prompts the human. It never denies. It does not see a one-word string in code, which
# reads the same as a code value; the written rule still covers one.
# The work is in Node because jq's regex substitution takes minutes on a large template.
set -uo pipefail

ask_static() {
  printf '%s\n' '{"systemMessage":"A human must approve a change to visible UI copy, and the wording guard could not check this edit: look at the diff before approving.","hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"HUMAN APPROVAL OF UI COPY (check failed): this edit may change text site visitors read, and the wording guard could not read the edit or the conversation to tell whether you approved it. Approve only if you have seen and want the exact wording this edit writes."}}'
  exit 0
}

PROG="$(cat <<'JS'
const fs = require('fs');
const path = require('path');
const ev = JSON.parse(fs.readFileSync(0, 'utf8'));
const t = ev.tool_input || {};
if (!t.file_path) process.exit(0);
const proj = process.env.CLAUDE_PROJECT_DIR || ev.cwd || '';
const file = path.isAbsolute(t.file_path) ? t.file_path : path.join(proj, t.file_path);
const rel = path.relative(proj, file).split(path.sep).join('/');

let kind = null;
if (/^src\/(db|testkit|types|dev-bootstrap)\//.test(rel) || /^src\/run[A-Z][A-Za-z]*\.ts$/.test(rel)) kind = null;
else if (/^src\/views\/.*\.hbs$/.test(rel)) kind = 'hbs';
else if (/^src\/.*\.ts$|^src\/public\/js\/.*\.js$|^curated\/email_templates\/[^/]*\.json$/.test(rel)) kind = 'code';
if (!kind) process.exit(0);

// Prose string literals: a space and a word, not SQL or a directive, outside comments and log lines.
function codeUnits(s) {
  s = s.replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n').filter((l) => !/^\s*(\/\/|\*)|logger\.|console\.|process\.(stdout|stderr)\.write\(/.test(l)).join('\n')
    // A regex literal (after an operator, bracket or return) is code: it can hold a quote or backtick.
    .replace(/(^|[=(,:;!&|?{}[>]\s*|return\s+)\/(?![\/*])(?:[^\/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/gm, '$1 ')
    // A trailing line comment (whitespace, //, whitespace) is dropped when the quotes before it balance.
    .split('\n').map((l) => { const i = l.search(/\s\/\/\s/); if (i < 0) return l; const p = l.slice(0, i);
      return ["'", '"', '`'].every((q) => (p.split('\\' + q).join('').split(q).length - 1) % 2 === 0) ? p : l; }).join('\n');
  const lits = (s.match(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g) || [])
    // A backtick span that holds code is a mis-pairing, not copy.
    .filter((l) => l[0] !== '`' || !/=>|;\s*\n|\)\s*\{/.test(l));
  return lits.map((l) => l.slice(1, -1).replace(/\$\{[^}]*\}/g, ' ').replace(/\\n/g, ' ').replace(/\\(.)/g, '$1'))
    .filter((l) => /[A-Za-z]{2,}\s+[A-Za-z]/.test(l) && !/^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|CREATE)\b/.test(l)
      && !/^\s*use (strict|client|server)\s*$/.test(l));
}
// Template copy: each text node, visible attribute and quoted prose in Handlebars, split
// where a Handlebars expression or a tag interrupts it.
function hbsUnits(s) {
  const units = [];
  const keep = (re) => (m) => { for (const x of m.matchAll(re)) units.push(x[1]); return '\u0000'; };
  s = s.replace(/\{\{!--[\s\S]*?--\}\}|\{\{![\s\S]*?\}\}|<!--[\s\S]*?-->/g, '\u0000')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '\u0000')
    .replace(/\{\{[^}]*\}\}/g, keep(/"([^"]*\s[^"]*)"/g))
    .replace(/<[^>]*>/g, keep(/(?:alt|title|placeholder|aria-label)="([^"]*)"/g))
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  return units.concat(s.split('\u0000'));
}
// A written \n (as a plan or message quotes an email body) separates words, as it does in the unit.
const norm = (s) => ' ' + (s.replace(/\\[nrt]/g, ' ').toLowerCase().replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
  .replace(/\$\{[^}]*\}|\{\{[^}]*\}\}|\{[a-z_]+\}/gi, ' ').match(/[a-z0-9]+/g) || []).join(' ') + ' ';
// Units keyed by their normalised words; the value is the text as written, for display.
function units(s) {
  const out = new Map();
  for (const u of (kind === 'hbs' ? hbsUnits(s) : codeUnits(s)).flatMap((x) => x.split('\u0000'))) {
    const k = norm(u);
    if (/[a-z]/.test(k) && !out.has(k)) out.set(k, u.replace(/\s+/g, ' ').trim());
  }
  return out;
}

// The file before and after every edit; an edit whose old text is not in the file is
// judged on its own fragments.
const orig = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
let doc = orig;
const beforeParts = [orig], afterParts = [];
for (const e of [...(t.edits || []), ...(typeof t.old_string === 'string' ? [t] : [])]) {
  const i = doc ? doc.indexOf(e.old_string) : -1;
  if (i < 0) { beforeParts.push(e.old_string); afterParts.push(e.new_string); continue; }
  doc = e.replace_all ? doc.split(e.old_string).join(e.new_string)
    : doc.slice(0, i) + e.new_string + doc.slice(i + e.old_string.length);
}
afterParts.push(typeof t.content === 'string' ? t.content : doc);
const had = new Map(beforeParts.flatMap((p) => [...units(p)]));
const now = new Map(afterParts.flatMap((p) => [...units(p)]));
const fresh = [...now].filter(([k]) => !had.has(k)).map(([k, raw]) => ({ k, raw, words: k.trim().split(' ').length }));
if (!fresh.length) process.exit(0);
const gone = [...had].filter(([k]) => !now.has(k)).map(([, raw]) => raw);

// Each human message, typed at the prompt or sent while Claude was working, with the
// Claude text it answers when it opens with a yes. A subagent's transcript holds no
// human message; its session's file does.
let tp = ev.transcript_path || '';
if (tp.includes('/subagents/')) tp = tp.slice(0, tp.indexOf('/subagents/')) + '.jsonl';
const affirm = /^\s*(y|yes|yep|yeah|yup|ok|okay|go|go ahead|approved?|lgtm|do it|apply|ship it|sounds good|agreed|confirmed?)\b/i;
const msgs = [];
let prev = '', said = '';
const plans = new Set();
const approvedPlan = /^(<persisted-output>[\s\S]*?Preview[^\n]*\n)?User has approved your plan\b/;
for (const line of (tp && fs.existsSync(tp) ? fs.readFileSync(tp, 'utf8') : '').split('\n')) {
  if (!line.includes('"assistant"') && !line.includes('"human"') && !line.includes('"queue-operation"')
    && !line.includes('User has approved your plan')) continue;
  let e; try { e = JSON.parse(line); } catch { continue; }
  let text = null;
  if (e.type === 'assistant') {
    const c = e.message && e.message.content;
    const own = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '';
    prev += ' ' + own;
    said += '\n' + own;
    if (Array.isArray(c)) for (const b of c) if (b && b.type === 'tool_use' && b.name === 'ExitPlanMode') plans.add(b.id);
    continue;
  }
  // An approved plan: Claude Code's own tool result for an ExitPlanMode call, saying the
  // human approved it and carrying the plan as approved. A rejection is an error result
  // with no plan, so it never matches.
  const r = e.type === 'user' && !e.origin && e.toolUseResult && typeof e.toolUseResult.plan === 'string'
    && e.toolUseResult.isAgent !== true && Array.isArray(e.message && e.message.content)
    && e.message.content.find((b) => b && b.type === 'tool_result' && plans.has(b.tool_use_id) && b.is_error !== true);
  if (r && approvedPlan.test(typeof r.content === 'string' ? r.content
    : Array.isArray(r.content) ? r.content.map((b) => (b && b.text) || '').join(' ') : '')) {
    msgs.push({ raw: e.toolUseResult.plan, h: norm(e.toolUseResult.plan), prev: '', plan: true });
    continue;
  }
  if (e.type === 'user' && e.origin && e.origin.kind === 'human' && !e.isMeta) {
    const c = e.message && e.message.content;
    text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join(' ') : '';
  } else if (e.type === 'attachment' && e.attachment && e.attachment.type === 'queued_command'
    && e.attachment.origin && e.attachment.origin.kind === 'human') {
    const c = e.attachment.prompt;
    text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join(' ') : null;
  } else if (e.type === 'queue-operation' && e.operation === 'enqueue' && typeof e.content === 'string'
    && !/^\s*</.test(e.content)) {
    // A message sent while Claude works reaches the transcript as a user line only when
    // the turn ends; its enqueue line lands at once, so it counts from the moment it is sent.
    // Some queued lines are system notices, so none proves a ruling.
    msgs.push({ raw: e.content, h: norm(e.content), prev: '', queued: true });
    continue;
  }
  if (text === null) continue;
  msgs.push({ raw: text, h: norm(text), prev: affirm.test(text) ? norm(prev) : '' });
  prev = '';
}
const fileWords = norm(path.basename(rel).replace(/\.[a-z]+$/, '')).trim();
const approved = (u) => msgs.some((m) => [m.h, m.prev].some((x) => x.includes(u.k) && (u.words >= 3 || x.includes(' ' + fileWords + ' '))));
let todo = fresh.filter((u) => !approved(u));
if (!todo.length) process.exit(0);

// The latest pre-approval or withdrawal of one decides; a pre-approval covers every unit,
// prose included.
const UI = '\\bui\\s+(copy|text|words?|wording|edits?)\\b';
const grant = new RegExp('\\b(all|technical|approve[ds]?)\\b[^\\n.]{0,40}' + UI + '|' + UI + '[^\\n]{0,60}\\btechnical\\b', 'i');
// A question or a complaint about approving is neither a grant nor a withdrawal.
const grants = (raw) => raw.split(/(?<=[.?!\n])/).some((s) => grant.test(s)
  && !/\?\s*$|\b(before|why|must i|have to|make me|making me)\b/i.test(s));
const withdraw = new RegExp('\\b(stop(?!\\s+(asking|prompting|the\\s+(approval\\s+)?prompts?))|revoke|withdraw|cancel)\\b[^\\n]{0,40}' + UI
  + '|\\b(no|not|don\'?t|do not|never)\\s+(to\\s+)?(approve|all)\\b[^\\n]{0,40}' + UI, 'i');
let preApproved = null; // null: never granted or withdrawn
for (const m of msgs) {
  if (m.plan) continue;
  if (withdraw.test(m.raw)) preApproved = false;
  else if (grants(m.raw)) preApproved = true;
}
const quote = (s) => '"' + s + '"';
// Every shown unit is cut at 200 characters and at most six are shown, so no reason can grow with the file.
const cap = (s) => quote(s.length > 200 ? s.slice(0, 200) + '...' : s);
const more = (n) => (n > 6 ? ' (and ' + (n - 6) + ' more)' : '');
// Freestyle wording always asks, whatever else is approved.
const freestyle = /freestyle|trick|notation|symbolic|concepts|vocabulary|observed/i.test(rel)
  || todo.map((u) => u.raw).concat(gone).some((s) => /\b(freestyl\w*|tricks?|dex(es)?|dexterit\w+|notations?|modifiers?)\b/i.test(s)
    || /\bADDs?\b/.test(s));
if (preApproved && !freestyle) {
  process.stdout.write(JSON.stringify({ systemMessage: 'UI copy changed in ' + rel
    + ' under your pre-approval of UI wording. New text: '
    + todo.slice(0, 6).map((u) => cap(u.raw)).join('; ') + more(todo.length) }) + '\n');
  process.exit(0);
}

// Wording that follows from a ruling named for this file. An explicit withdrawal
// ("stop approving UI wording") puts it back to asking.
const committedRulings = () => {
  const git = (...a) => require('child_process').execFileSync('git', ['-C', path.join(proj, 'footbag_private_repo'), ...a],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, maxBuffer: 1 << 26 });
  try {
    return git('ls-tree', '-r', '--name-only', 'HEAD').split('\n').filter((f) => /(^|\/)rulings\.json$|^BUG_HUNT_LEDGER\.json$/.test(f))
      .flatMap((f) => { try { return Object.values(JSON.parse(git('show', 'HEAD:' + f)).rulings || {}); } catch { return []; } })
      .map((r) => norm(String((r && r.ruling) || '')));
  } catch { return []; }
};
const rulingFor = (text, proved) => {
  for (const [, words, files] of text.matchAll(/^[\s>*+#\d.)`_-]*Wording from ruling[*_]*:[\s*_]*["\u201c]([^\n]+?)["\u201d] in ([^\n]+)$/gm)) {
    const w = norm(words);
    const named = files.split(/[\s,;`*()[\]]+/).map((f) => f.replace(proj + '/', '').replace(/^\.\/|\.+$/g, ''));
    if (w.trim().split(' ').length >= 5 && named.includes(rel) && proved(w)) return words;
  }
  return null;
};
if (preApproved !== false && !freestyle) {
  const ruling = msgs.filter((m) => m.plan).map((m) => rulingFor(m.raw, () => true)).find(Boolean)
    || rulingFor(said, (w) => msgs.some((m) => !m.plan && !m.queued && m.h.includes(w)) || committedRulings().some((r) => r.includes(w)));
  if (ruling) {
    process.stdout.write(JSON.stringify({ systemMessage: 'UI copy changed in ' + rel + ' under your ruling ' + cap(ruling)
      + '. New text: ' + todo.slice(0, 6).map((u) => cap(u.raw)).join('; ') + more(todo.length) }) + '\n');
    process.exit(0);
  }
}

// Whole changed lines of the file, so wording a template expression splits into
// pieces still reads as the sentence a visitor sees.
const linesOf = (s) => s.split('\n').map((l) => l.trim()).filter((l) => /[A-Za-z]/.test(l));
const after = typeof t.content === 'string' ? t.content : doc;
const beforeLines = new Set(linesOf(orig)), afterLines = new Set(linesOf(after));
const shown = (ls) => ls.slice(0, 6).map((l) => quote(l.length > 200 ? l.slice(0, 200) + '...' : l)).join(' / ');
const lineBefore = linesOf(orig).filter((l) => !afterLines.has(l) && gone.some((g) => norm(l).includes(norm(g))));
const lineAfter = linesOf(after).filter((l) => !beforeLines.has(l) && todo.some((u) => norm(l).includes(u.k)));
const reason = 'HUMAN APPROVAL OF UI COPY: Claude is changing text site visitors read in ' + rel
  + ', and public UI wording changes only with a human\'s approval, so approve or reject this exact text.\n'
  + 'Why it asks: this text was not in a message you typed or a plan you approved, and '
  + 'no pre-approval of UI wording is in force, and ' + (freestyle ? 'freestyle wording always asks' : 'no ruling is named for this file') + '.\n'
  + (lineBefore.length ? 'Line before: ' + shown(lineBefore) + '\n' : '')
  + (lineAfter.length ? 'Line after: ' + shown(lineAfter) + '\n' : '')
  + (gone.length ? 'Text it replaces or removes: ' + gone.slice(0, 6).map(cap).join('; ') + more(gone.length) + '\n' : '')
  + 'New text: ' + todo.slice(0, 6).map((u) => cap(u.raw)).join('; ') + more(todo.length)
  + '\nTo let UI wording through for the rest of this session, say "approve all ui wording".';
process.stdout.write(JSON.stringify({ systemMessage: reason,
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason } }) + '\n');
JS
)"

command -v node >/dev/null 2>&1 || ask_static
OUT="$(node -e "$PROG" 2>/dev/null)" || ask_static
printf '%s' "$OUT"
