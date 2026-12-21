export const meta = {
  name: 'bug-hunt-stages',
  description: 'Bug hunt stages: hunt, refute and cluster',
  whenToUse: 'Only from the hunt step of the story-check skill, which passes its inputs in args',
  phases: [
    { title: 'Hunt', detail: 'one agent per pack, each probing its own candidates' },
    { title: 'Refute', detail: 'Opus, fresh context, real or not, pooled', model: 'opus' },
    { title: 'Cluster', detail: 'Sonnet, proposed findings-file entries', model: 'sonnet' },
  ],
}

const BRIEFS = '.claude/skills/bug-hunt/'
// Candidates per refuter, drawn from any pack.
const REFUTE_POOL = 25
// Below this a candidate goes to the Leads, never dropped.
const CONFIDENCE = 0.8

const PROBE = {
  type: 'object',
  properties: { command: { type: 'string' }, output: { type: 'string' }, result: { type: 'string', enum: ['failed', 'passed', 'not-run'] } },
  required: ['command', 'output', 'result'],
}
const CANDIDATES = {
  type: 'object',
  properties: {
    candidates: { type: 'array', items: { type: 'object', properties: {
      id: { type: 'string' }, title: { type: 'string' },
      layer: { type: 'string', enum: ['design', 'implementation', 'discrepancy'] },
      file: { type: 'string' }, line: { type: 'integer' }, trace: { type: 'string' }, cls: { type: 'string' },
      severity: { type: 'string', enum: ['Catastrophic', 'High', 'Medium', 'Low'] },
      confidence: { type: 'number' }, governing: { type: 'string' }, probe: PROBE,
    }, required: ['id', 'title', 'layer', 'file', 'line', 'trace', 'cls', 'severity', 'confidence', 'governing', 'probe'] } },
    rows: { type: 'object', properties: { met: { type: 'integer' }, broken: { type: 'integer' }, notReached: { type: 'integer' } }, required: ['met', 'broken', 'notReached'] },
    units: { type: 'array', items: { type: 'object', properties: { file: { type: 'string' }, status: { type: 'string', enum: ['read', 'not-reached'] } }, required: ['file', 'status'] } },
    questions: { type: 'array', items: { type: 'string' } },
  },
  required: ['candidates', 'rows', 'units', 'questions'],
}
const VERDICTS = {
  type: 'object',
  properties: { verdicts: { type: 'array', items: { type: 'object', properties: {
    id: { type: 'string' }, verdict: { type: 'string', enum: ['real', 'not-real', 'unverified'] }, quote: { type: 'string' },
  }, required: ['id', 'verdict', 'quote'] } } },
  required: ['verdicts'],
}
// `file` is the path only once the agent has read the written file back; empty, with `error`, when not.
const CLUSTERED = {
  type: 'object',
  properties: {
    findings: { type: 'integer' }, leads: { type: 'integer' }, questions: { type: 'integer' },
    file: { type: 'string' }, error: { type: 'string' },
  },
  required: ['findings', 'leads', 'questions', 'file'],
}
// A guard hook refuses a shell redirect to a variable path, and an agent may then report the
// write as done; the Write tool and a read-back make a claimed file a real one.
const WRITE_CHECKED = 'Write it with the Write tool, never a shell redirect, then Read it back. ' +
  'Return the path in `file` only if the read-back shows what you wrote; otherwise return `file` as "" and say why in `error`.'

  phase('Hunt')
  const probes = !args.probes
    ? 'not allowed this run: record each probe as not-run'
    : `allowed: write them in ${args.scratchDir}; run them as a test run, or a script run with every external binary stubbed through its test seam` +
      (args.devUrl ? `, or a request to the local dev stack at ${args.devUrl}` : '') + ', never against a real environment'
  // One line per item; an object is serialised, never joined as [object Object].
  const tracked = args.tracked && args.tracked.length
    ? `\nTracked already, skip: ${args.tracked.map((t) => (typeof t === 'string' ? t : JSON.stringify(t))).join('; ')}`
    : ''
  const found = await parallel(args.packs.map((p) => () => agent(
    `Read ${BRIEFS}HUNT_BRIEF.md and follow it.\nPack: ${p.file}\nOutcome rows: ${args.rowsDir}\nRows file: ${p.file.replace(/\.json$/, '.rows.json')}\nProbes: ${probes}${tracked}`,
    { label: `hunt:${p.file.split('/').pop()}`, phase: 'Hunt', model: p.model, effort: 'medium', schema: CANDIDATES },
  )))
  const missing = args.packs.filter((_, i) => !found[i]).map((p) => p.file)
  if (missing.length) log(`${missing.length} pack(s) returned nothing: ${missing.join(', ')}`)
  // Each hunter numbers its own candidates, so ids are prefixed with the pack before pooling.
  const all = found.flatMap((f, i) => (f ? f.candidates.map((c) => ({ ...c, id: `${i}:${c.id}` })) : []))
  const notReached = found.flatMap((f) => (f ? f.units.filter((u) => u.status === 'not-reached').map((u) => u.file) : []))
  const questions = found.flatMap((f) => (f ? f.questions : []))
  // Each hunter's rows are in a file beside its pack; only the counts come back.
  const rows = { met: 0, broken: 0, notReached: 0 }
  for (const f of found.filter(Boolean)) for (const k of Object.keys(rows)) rows[k] += f.rows[k]
  // A Low is not worth a refuter's tokens; it is kept with the Leads, marked unverified.
  const refutable = (c) => c.confidence >= CONFIDENCE && c.severity !== 'Low'
  const confident = all.filter(refutable)
  const leads = all.filter((c) => !refutable(c)).map((c) => ({ ...c, verdict: c.severity === 'Low' ? 'low-unverified' : 'below-confidence' }))

  phase('Refute')
  const pools = []
  for (let i = 0; i < confident.length; i += REFUTE_POOL) pools.push(confident.slice(i, i + REFUTE_POOL))
  const verdictSets = await parallel(pools.map((pool, i) => () => agent(
    `Read ${BRIEFS}REFUTE_BRIEF.md and follow it.\nCandidates:\n${JSON.stringify(pool.map(({ id, title, file, line, trace, governing, probe }) => ({ id, title, file, line, trace, governing, probe })), null, 1)}`,
    { label: `refute:${i + 1}`, phase: 'Refute', model: 'opus', effort: 'medium', schema: VERDICTS },
  )))
  const byId = new Map(verdictSets.filter(Boolean).flatMap((v) => v.verdicts).map((v) => [v.id, v]))
  const real = []
  let refuted = 0
  for (const c of confident) {
    const v = byId.get(c.id)
    // A candidate no refuter answered is kept as a Lead, never dropped.
    if (!v || v.verdict === 'unverified') leads.push({ ...c, verdict: 'unverified' })
    else if (v.verdict === 'not-real') refuted++
    else real.push({ ...c, verdictQuote: v.quote })
  }

  phase('Cluster')
  const clustered = await agent(
    `Read the "Severity and output" section of ${BRIEFS}SKILL.md. Merge duplicate findings, calibrate each ` +
    'severity from its probe output, and write each finding as an entry in that section\'s format, ' +
    'with no ID yet; write each Lead with the step that would settle it, and list each question ' +
    'with its owner. Keep every finding and Lead. Write one JSON object ' +
    `{ "findings": [...], "leads": [...], "questions": [...] } to ${args.resultsPath}. ${WRITE_CHECKED} Return the counts.\n` +
    `Findings:\n${JSON.stringify(real, null, 1)}\nLeads:\n${JSON.stringify(leads, null, 1)}\nQuestions:\n${JSON.stringify(questions, null, 1)}`,
    { label: 'cluster', phase: 'Cluster', model: 'sonnet', effort: 'low', schema: CLUSTERED },
  )
  const written = clustered && clustered.file ? clustered.file : null
  if (!written) log(`results file not written: ${clustered ? clustered.error || 'no reason given' : 'the cluster agent returned nothing'}`)
  return {
    packs: args.packs.length, missing, candidates: all.length, refuted, real: real.length, leads: leads.length,
    notReached, rows, resultsPath: written, resultsError: written ? null : (clustered && clustered.error) || 'not written',
  }

