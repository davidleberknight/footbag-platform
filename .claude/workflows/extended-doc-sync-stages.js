export const meta = {
  name: 'extended-doc-sync-stages',
  description: 'Extended doc sync: read each slice for drift, then try to refute every candidate in fresh context',
  whenToUse: 'Only from the extended-doc-sync skill, which passes the slices and the results path in args',
  phases: [
    { title: 'Read', detail: 'Sonnet, one reader per file pack or document slice', model: 'sonnet' },
    { title: 'Verify', detail: 'Sonnet, blind to the reader, tries to refute, pooled across slices', model: 'sonnet' },
    { title: 'Write', detail: 'Sonnet copies the surviving findings to the results file', model: 'sonnet' },
  ],
}

// Candidates per verifier, drawn from any slice, so a slice with two candidates does not
// pay for a verifier of its own.
const VERIFY_POOL = 25

// The brief path comes first and the varying input last, so agents of one role share a
// cached prefix.
const BRIEFS = '.claude/skills/extended-doc-sync/'

const SIDE = {
  type: 'object',
  properties: { file: { type: 'string' }, line: { type: 'integer' }, quote: { type: 'string' } },
  required: ['file', 'line', 'quote'],
}
const CANDIDATES = {
  type: 'object',
  properties: {
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          severity: { type: 'string', enum: ['S1', 'S2', 'S3'] },
          kind: { type: 'string', enum: ['doc-code', 'comment-code', 'doc-intent', 'code-intent', 'doc-doc', 'stale-intent'] },
          sideA: SIDE,
          sideB: SIDE,
          intent: { type: 'string' },
          wrongSide: { type: 'string', enum: ['A', 'B', 'unclear'] },
          why: { type: 'string' },
        },
        required: ['id', 'severity', 'kind', 'sideA', 'sideB', 'intent', 'wrongSide', 'why'],
      },
    },
    more: { type: 'integer' },
  },
  required: ['candidates', 'more'],
}
const VERDICTS = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          verdict: { type: 'string', enum: ['confirmed', 'refuted', 'unverified'] },
          quote: { type: 'string' },
        },
        required: ['id', 'verdict', 'quote'],
      },
    },
  },
  required: ['verdicts'],
}
const WRITTEN = {
  type: 'object',
  properties: { written: { type: 'integer' }, file: { type: 'string' } },
  required: ['written', 'file'],
}

const ruled = args.priorRulingsPath
  ? `\nAlready ruled by the maintainer, do not report again: the "priorRulings" array in ${args.priorRulingsPath}`
  : args.priorRulings && args.priorRulings.length
    ? `\nAlready ruled by the maintainer, do not report again:\n${JSON.stringify(args.priorRulings)}`
    : ''

phase('Read')
// A pack of whole files is read against the lines that name them; a slice of documents
// against each other and the intent.
const found = await parallel(args.slices.map((s) => () => agent(
  `Read ${BRIEFS}${s.kind === 'file' ? 'FILE_BRIEF' : 'READ_BRIEF'}.md and follow it.\nSlice: ${s.id}\nSlice text: ${s.textPath}${ruled}`,
  { label: `read:${s.id}`, phase: 'Read', model: 'sonnet', effort: 'medium', schema: CANDIDATES },
)))
const failed = args.slices.filter((_, i) => !found[i]).map((s) => s.id)
if (failed.length) log(`reading failed for ${failed.length} slice(s): ${failed.join(', ')}`)
// Each reader numbers its own candidates, so ids carry the slice before pooling. Every
// candidate is kept: a cap would be a sample.
let more = 0
const candidates = found.flatMap((f, i) => {
  if (!f) return []
  more += f.more
  // The run prefix keeps ids unique across runs: read ids are positional, and the record
  // drops any finding whose id is already ruled.
  return f.candidates.map((c) => ({ ...c, id: `${args.runId ? `${args.runId}:` : ''}${args.slices[i].id}:${c.id}`, slice: args.slices[i].id }))
})

phase('Verify')
const pools = []
for (let i = 0; i < candidates.length; i += VERIFY_POOL) pools.push(candidates.slice(i, i + VERIFY_POOL))
const verdictSets = await parallel(pools.map((pool, i) => () => {
  // Blind: the verifier sees the sides and the intent, never the reader's reasoning.
  const blind = pool.map(({ id, kind, sideA, sideB, intent }) => ({ id, kind, sideA, sideB, intent }))
  return agent(
    `Read ${BRIEFS}VERIFY_BRIEF.md and follow it.\nCandidates:\n${JSON.stringify(blind, null, 1)}`,
    { label: `verify:${i + 1}`, phase: 'Verify', model: 'sonnet', effort: 'medium', schema: VERDICTS },
  )
}))
const byId = new Map(verdictSets.filter(Boolean).flatMap((v) => v.verdicts).map((v) => [v.id, v]))
const survivors = []
let refuted = 0
for (const c of candidates) {
  const v = byId.get(c.id)
  // A candidate the verifier never answered is kept and labelled, never dropped.
  const verdict = v ? v.verdict : 'unverified'
  if (verdict === 'refuted') refuted++
  else survivors.push({ ...c, verdict, verdictQuote: v ? v.quote : '' })
}
// Severity orders the asking; it never decides whether a finding is asked.
const rank = { S1: 0, S2: 1, S3: 2 }
survivors.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id))

phase('Write')
const written = await agent(
  `Write this JSON object to ${args.resultsPath} exactly as given, changing nothing, then return ` +
  `the number of findings and the path.\n${JSON.stringify({ findings: survivors, rulings: [] }, null, 1)}`,
  { label: 'write', phase: 'Write', model: 'sonnet', effort: 'low', schema: WRITTEN },
)
const count = (sev) => survivors.filter((s) => s.severity === sev).length
return {
  slices: args.slices.length,
  failed,
  candidates: candidates.length,
  overCap: more,
  refuted,
  confirmed: survivors.filter((s) => s.verdict === 'confirmed').length,
  unverified: survivors.filter((s) => s.verdict === 'unverified').length,
  S1: count('S1'),
  S2: count('S2'),
  S3: count('S3'),
  resultsPath: written ? written.file : null,
  written: written ? written.written : 0,
}
