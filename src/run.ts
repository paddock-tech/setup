/**
 * The action's logic. Every dependency (the environment, file reads, the
 * API fetch and the @actions/core functions) is passed in, so the tests need
 * no runner. The action never fails a job: every failure is a warning at
 * most, and on a runner that is not Paddock's it is a silent no-op.
 */

export interface Actions {
  getInput(name: string): string
  setOutput(name: string, value: string): void
  setFailed(message: string): void
  warning(message: string): void
  info(message: string): void
  notice(message: string): void
  summaryAdd(message: string): Promise<void>
  setSecret(value: string): void
}

export interface FetchResponse {
  status: number
  json(): Promise<unknown>
}

export type FetchFn = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<FetchResponse>

export interface Deps {
  env: NodeJS.ProcessEnv
  readFile: (path: string) => string | undefined
  fileExists: (path: string) => boolean
  fetch: FetchFn
  actions: Actions
  now: () => Date
  timeoutMs: number
}

export interface Inputs {
  token: string
  apiBase: string
  summary: boolean
}

export interface Shape {
  cpu: number
  memGiB: number
  diskGiB: number
}

export interface Suggestion {
  state: string
  runsMissing: number
  current: { cpu: number; mem_gib: number }
  suggested?: { cpu: number; mem_gib: number } | null
  heldBy: string
  savingMicros?: number | null
  label: string
  measurements?: {
    runs: number
    since: string
    peakMemMiB: number
    peakRunId: number
    cpuAtMemPeakMilli?: number | null
    cpuRule: string
  } | null
  computedAt: string
}

export interface RunRow {
  id: number
  runId: number
  billedSeconds: number
  costMicros: number
  costFinal: boolean
}

export interface UsageJob {
  currency: string
  costMicros: number
  billedSeconds: number
  shape: Shape
  suggestion: Suggestion | null
}

export interface Detection {
  isPaddock: boolean
  signals: string[]
  runnerName: string
  image: string
  shape: Shape | undefined
  cacheReady: boolean
  cacheHelper: string
  cacheTokenPresent: boolean
  relayUrl: string
  jobEnvPath: string
  jobEnvPresent: boolean
  entrypointPresent: boolean
  setupInfoPresent: boolean
  partialSignals: string[]
}

export type ApiResult =
  | { ok: true; run: RunRow | null; usage: UsageJob | null }
  | { ok: false; reason: string }

const JOB_ENV_PATH = '/etc/flex/job.env'
const ENTRYPOINT_PATH = '/usr/local/bin/flex-entrypoint'
const SETUP_INFO_PATHS = ['/home/runner/actions-runner/.setup_info', '.setup_info'] as const
const CACHE_HELPER_PATHS = ['/usr/local/bin/paddock-cache', '/usr/local/bin/flex-cache'] as const

/** @actions/core masks a secret anywhere it is printed; register every credential we hold. */
export function maskSecrets(deps: Deps, values: string[]): void {
  for (const value of values) {
    if (value) {
      deps.actions.setSecret(value)
    }
  }
}

export function readInputs(actions: Actions): Inputs {
  const summaryRaw = actions.getInput('summary').trim()
  return {
    token: actions.getInput('token').trim(),
    apiBase: actions.getInput('api-base').trim() || 'https://app.paddock.tech',
    // Empty means the runner did not inject the action.yml default (a local
    // run of dist); the declared default is true.
    summary: summaryRaw === '' ? true : isTrue(summaryRaw),
  }
}

function isTrue(value: string): boolean {
  return value.trim().toLowerCase() === 'true'
}

function present(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name]
  return value !== undefined && value.trim() !== ''
}

/** Parses a "KEY=value" job env file. Values are kept in memory only and never logged. */
export function parseJobEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue
    }
    const eq = trimmed.indexOf('=')
    if (eq <= 0) {
      continue
    }
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
  }
  return out
}

/** Parses .setup_info: {"groups":[{"name":"Runner Image","lines":["Image: …","Version: …",…]}]} */
export function parseSetupInfo(text: string): { image: string; version: string } {
  const fallback = { image: '', version: '' }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return fallback
  }
  if (typeof value !== 'object' || value === null) {
    return fallback
  }
  const groups = (value as { groups?: unknown }).groups
  if (!Array.isArray(groups)) {
    return fallback
  }
  const group = groups.find(
    (g): g is { lines?: unknown } => typeof g === 'object' && g !== null && (g as { name?: unknown }).name === 'Runner Image',
  )
  const lines = group?.lines
  if (!Array.isArray(lines)) {
    return fallback
  }
  let image = ''
  let version = ''
  for (const line of lines) {
    if (typeof line !== 'string') {
      continue
    }
    if (line.startsWith('Image:')) {
      image = line.slice('Image:'.length).trim()
    } else if (line.startsWith('Version:')) {
      version = line.slice('Version:'.length).trim()
    }
  }
  return { image, version }
}

function positiveInt(raw: string | undefined): number {
  if (raw === undefined) {
    return 0
  }
  const n = Number.parseInt(raw.trim(), 10)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

function detectShape(deps: Deps): Shape | undefined {
  const env = deps.env
  const cpu = positiveInt(env.FLEX_SHAPE_CPU ?? env.PADDOCK_SHAPE_CPU)
  const mem = positiveInt(env.FLEX_SHAPE_MEM_GIB ?? env.PADDOCK_SHAPE_MEM_GIB)
  const disk = positiveInt(env.FLEX_SHAPE_DISK_GIB ?? env.PADDOCK_SHAPE_DISK_GIB)
  if (cpu > 0 || mem > 0 || disk > 0) {
    return { cpu, memGiB: mem, diskGiB: disk }
  }
  return undefined
}

/**
 * Reads everything a step can see about its own runner. The strong Paddock
 * signals are the ones the runner image publishes to steps: the job env file
 * (/etc/flex/job.env carries the relay URL, the cache helper path and the
 * per-job cache token) and the flex-entrypoint binary. The JIT config and the
 * measure/agent tokens are stripped before the runner starts and are never
 * looked for. A single weak signal (one FLEX_* variable, the helper binary,
 * only .setup_info) is a partial detection: reported, but not "Paddock".
 */
export function detectRunner(deps: Deps): Detection {
  const env = deps.env
  const strong: string[] = []
  const partial: string[] = []

  let jobEnv: Record<string, string> = {}
  let jobEnvPresent = false
  const jobEnvText = deps.readFile(JOB_ENV_PATH)
  if (jobEnvText !== undefined) {
    jobEnvPresent = true
    jobEnv = parseJobEnv(jobEnvText)
    strong.push(JOB_ENV_PATH)
  }

  const entrypointPresent = deps.fileExists(ENTRYPOINT_PATH)
  if (entrypointPresent) {
    strong.push(ENTRYPOINT_PATH)
  }

  let setupInfo: { image: string; version: string } | undefined
  let setupInfoPresent = false
  for (const path of SETUP_INFO_PATHS) {
    const text = deps.readFile(path)
    if (text !== undefined) {
      setupInfoPresent = true
      setupInfo = parseSetupInfo(text)
      break
    }
  }
  if (setupInfoPresent) {
    partial.push('.setup_info')
  }

  let cacheHelper = ''
  for (const path of CACHE_HELPER_PATHS) {
    if (deps.fileExists(path)) {
      cacheHelper = path
      break
    }
  }
  if (cacheHelper !== '') {
    partial.push(cacheHelper)
  }

  const flexEnvNames = Object.keys(env)
    .filter((name) => (name.startsWith('FLEX_') || name.startsWith('PADDOCK_')) && present(env, name))
    .sort()
  if (flexEnvNames.length > 0) {
    partial.push(...flexEnvNames.map((name) => `env ${name}`))
  }

  const runnerName = (env.RUNNER_NAME ?? '').trim()
  const relayUrl = (env.FLEX_RELAY_URL ?? jobEnv.FLEX_RELAY_URL ?? '').trim()
  const cacheTokenPresent = present(env, 'FLEX_CACHE_TOKEN') || (jobEnv.FLEX_CACHE_TOKEN ?? '').trim() !== ''
  const shape = detectShape(deps)

  return {
    isPaddock: strong.length > 0,
    signals: strong,
    runnerName,
    image: setupInfo?.image ?? '',
    shape,
    cacheReady: cacheHelper !== '' && cacheTokenPresent,
    cacheHelper,
    cacheTokenPresent,
    relayUrl,
    jobEnvPath: JOB_ENV_PATH,
    jobEnvPresent,
    entrypointPresent,
    setupInfoPresent,
    partialSignals: partial,
  }
}

export function isTrueString(value: string): boolean {
  return value.trim().toLowerCase() === 'true'
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function int(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function parseRunRow(value: unknown): RunRow | null {
  const row = record(value)
  if (!row) {
    return null
  }
  const id = num(row.id)
  if (id === undefined) {
    return null
  }
  return {
    id,
    runId: int(row.run_id),
    billedSeconds: int(row.billed_seconds),
    costMicros: int(row.cost_micros),
    costFinal: row.cost_final === true,
  }
}

function parseShape(value: unknown): Shape {
  const shape = record(value)
  if (!shape) {
    return { cpu: 0, memGiB: 0, diskGiB: 0 }
  }
  return { cpu: int(shape.cpu), memGiB: int(shape.mem_gib), diskGiB: int(shape.disk_gib) }
}

function parseSuggestion(value: unknown): Suggestion | null {
  const sug = record(value)
  if (!sug) {
    return null
  }
  const measurementsRaw = record(sug.measurements)
  const suggestedRaw = record(sug.suggested)
  return {
    state: str(sug.state),
    runsMissing: int(sug.runs_missing),
    current: { cpu: int(record(sug.current)?.cpu), mem_gib: int(record(sug.current)?.mem_gib) },
    suggested: suggestedRaw ? { cpu: int(suggestedRaw.cpu), mem_gib: int(suggestedRaw.mem_gib) } : null,
    heldBy: str(sug.held_by),
    savingMicros: num(sug.saving_micros),
    label: str(sug.label),
    measurements: measurementsRaw
      ? {
          runs: int(measurementsRaw.runs),
          since: str(measurementsRaw.since),
          peakMemMiB: int(measurementsRaw.peak_mem_mib),
          peakRunId: int(measurementsRaw.peak_run_id),
          cpuAtMemPeakMilli: num(measurementsRaw.cpu_at_mem_peak_milli),
          cpuRule: str(measurementsRaw.cpu_rule),
        }
      : null,
    computedAt: str(sug.computed_at),
  }
}

function parseUsageJob(value: unknown): UsageJob | null {
  const body = record(value)
  if (!body) {
    return null
  }
  return {
    currency: str(body.currency),
    costMicros: int(body.cost_micros),
    billedSeconds: int(body.billed_seconds),
    shape: parseShape(body.shape),
    suggestion: parseSuggestion(body.suggestion),
  }
}

interface GitHubIdentity {
  serverUrl: string
  repository: string
  workflow: string
  job: string
  runId: string
  runAttempt: string
  jobId: string
}

function githubIdentity(env: NodeJS.ProcessEnv): GitHubIdentity {
  return {
    serverUrl: (env.GITHUB_SERVER_URL ?? 'https://github.com').trim().replace(/\/+$/, ''),
    repository: (env.GITHUB_REPOSITORY ?? '').trim(),
    workflow: (env.GITHUB_WORKFLOW ?? '').trim(),
    job: (env.GITHUB_JOB ?? '').trim(),
    runId: (env.GITHUB_RUN_ID ?? '').trim(),
    runAttempt: (env.GITHUB_RUN_ATTEMPT ?? '').trim(),
    jobId: (env.GITHUB_JOB_ID ?? env.GITHUB_RUN_ID ?? '').trim(),
  }
}

function githubJobUrl(identity: GitHubIdentity): string {
  if (identity.repository === '' || identity.runId === '' || identity.jobId === '') {
    return ''
  }
  return `${identity.serverUrl}/${identity.repository}/actions/runs/${identity.runId}/job/${identity.jobId}`
}

/** The canonical short id for "owner/repo"; null when the shape is wrong. */
function splitRepo(repository: string): { owner: string; repo: string } | null {
  const parts = repository.split('/')
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') {
    return null
  }
  return { owner: parts[0], repo: parts[1] }
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

async function apiGet(deps: Deps, url: string, token: string): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs)
  try {
    const response = await deps.fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: controller.signal,
    })
    let body: unknown
    try {
      body = await response.json()
    } catch {
      body = undefined
    }
    return { status: response.status, body }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Reads this job's own Paddock record with the caller's API key: the run list
 * finds the row for this GitHub run, the usage endpoint carries cost and the
 * right-size suggestion. Every failure is a reason string; nothing throws and
 * the token is never included in a reason.
 */
export async function fetchApiData(
  deps: Deps,
  inputs: Inputs,
  identity: GitHubIdentity,
): Promise<ApiResult> {
  const base = stripTrailingSlash(inputs.apiBase)
  const repo = splitRepo(identity.repository)
  if (repo === null || identity.runId === '' || identity.job === '') {
    return { ok: false, reason: 'missing GitHub run identity in the environment' }
  }
  const runId = Number.parseInt(identity.runId, 10)
  if (!Number.isSafeInteger(runId) || runId <= 0) {
    return { ok: false, reason: 'invalid GITHUB_RUN_ID in the environment' }
  }

  let listStatus: number
  let listBody: unknown
  try {
    const params = new URLSearchParams({ repo: identity.repository, state: 'all', limit: '50' })
    const page = await apiGet(deps, `${base}/api/v1/jobs?${params.toString()}`, inputs.token)
    listStatus = page.status
    listBody = page.body
  } catch {
    return { ok: false, reason: 'the Paddock API could not be reached' }
  }
  if (listStatus === 401 || listStatus === 403) {
    return { ok: false, reason: 'the API key was refused (401/403)' }
  }
  if (listStatus < 200 || listStatus >= 300) {
    return { ok: false, reason: `the Paddock API answered ${listStatus}` }
  }
  const jobsRaw = record(listBody)?.jobs
  if (!Array.isArray(jobsRaw)) {
    return { ok: false, reason: 'the Paddock API answer had no jobs list' }
  }

  let run: RunRow | null = null
  for (const entry of jobsRaw) {
    const row = parseRunRow(entry)
    if (row !== null && row.runId === runId) {
      run = row
      break
    }
  }
  if (run === null) {
    return { ok: true, run: null, usage: null }
  }

  let usageStatus: number
  let usageBody: unknown
  try {
    const workflowParams = new URLSearchParams({
      repo: identity.repository,
      workflow: identity.workflow,
      job: identity.job,
    })
    const page = await apiGet(deps, `${base}/api/v1/usage/job?${workflowParams.toString()}`, inputs.token)
    usageStatus = page.status
    usageBody = page.body
  } catch {
    return { ok: true, run, usage: null }
  }
  if (usageStatus === 401 || usageStatus === 403) {
    return { ok: false, reason: 'the API key was refused (401/403)' }
  }
  if (usageStatus < 200 || usageStatus >= 300) {
    return { ok: true, run, usage: null }
  }
  return { ok: true, run, usage: parseUsageJob(usageBody) }
}

const SYMBOLS: Record<string, string> = { USD: '$', EUR: '€' }

/** Integer-only micro-unit formatting, mirroring the console's formatMicros. */
export function formatMicros(micros: number, currency: string): string {
  const symbol = SYMBOLS[currency.toUpperCase()] ?? currency
  const negative = micros < 0
  const absolute = BigInt(negative ? -micros : micros)
  const whole = (absolute / 1_000_000n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const cents = ((absolute % 1_000_000n) / 10_000n).toString().padStart(2, '0')
  return `${negative ? '-' : ''}${symbol}${whole}.${cents}`
}

function formatShape(shape: Shape): string {
  const parts: string[] = []
  if (shape.cpu > 0) {
    parts.push(`${shape.cpu} vCPU`)
  }
  if (shape.memGiB > 0) {
    parts.push(`${shape.memGiB} GiB RAM`)
  }
  if (shape.diskGiB > 0) {
    parts.push(`${shape.diskGiB} GiB disk`)
  }
  return parts.join(' · ')
}

function formatSeconds(seconds: number): string {
  if (seconds < 60) {
    return `${seconds}s`
  }
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/** The Paddock web route for one job, keyed by the GitHub job id. */
export function paddockJobUrl(apiBase: string, jobId: string): string {
  return `${stripTrailingSlash(apiBase)}/jobs/run?id=${encodeURIComponent(jobId)}`
}

export interface SummaryInput {
  detection: Detection
  identity: GitHubIdentity
  githubUrl: string
  apiBase: string
  run: RunRow | null
  usage: UsageJob | null
  tokenConfigured: boolean
  apiReason: string | null
}

/**
 * Builds the job-summary markdown. Every line is sourced: runner facts from
 * the environment and runner files, cost and suggestion from the API answer.
 * Anything unknown is labelled unavailable rather than guessed.
 */
export function buildSummary(input: SummaryInput): string {
  const { detection, identity, githubUrl, apiBase, run, usage, tokenConfigured, apiReason } = input
  const lines: string[] = []

  lines.push('## Paddock runner')
  lines.push('')
  lines.push('| | |')
  lines.push('|---|---|')

  const runnerName = detection.runnerName !== '' ? detection.runnerName : identity.jobId !== '' ? `job ${identity.jobId}` : 'this runner'
  lines.push(`| Runner | ${escapeCell(runnerName)} |`)
  if (detection.image !== '') {
    lines.push(`| Image | ${escapeCell(detection.image)} |`)
  }
  const detectedShape = detection.shape
  const apiShape = usage?.shape
  const shapeText = detectedShape !== undefined ? formatShape(detectedShape) : apiShape !== undefined && formatShape(apiShape) !== '' ? formatShape(apiShape) : ''
  if (shapeText !== '') {
    lines.push(`| Shape | ${escapeCell(shapeText)} |`)
  } else {
    lines.push('| Shape | unavailable in this job\'s environment |')
  }
  if (identity.runId !== '') {
    lines.push(`| GitHub run | ${escapeCell(identity.runId)} |`)
  }

  lines.push('')
  lines.push('### Cache')
  lines.push('')
  if (detection.cacheReady) {
    lines.push(`Paddock cache is ready on this runner (\`${escapeCell(detection.cacheHelper)}\`). Add a step to use it:`)
    lines.push('')
    lines.push('```yaml')
    lines.push('- uses: paddock-tech/cache@v1')
    lines.push('  with:')
    lines.push('    path: ~/.cache')
    lines.push("    key: deps-${{ runner.os }}-${{ hashFiles('**/package-lock.json') }}")
    lines.push('```')
  } else if (detection.isPaddock) {
    lines.push('This is a Paddock runner, but the cache helper or its token is not visible to this step, so the cache cannot be used from here.')
  } else {
    lines.push('No Paddock cache is visible in this job. Use `paddock-tech/cache` to enable the Paddock cache.')
  }

  lines.push('')
  lines.push('### Cost')
  lines.push('')
  if (run !== null) {
    const currency = usage?.currency ?? ''
    const costMicros = usage?.costMicros ?? run.costMicros
    const final = run.costFinal
    const costText = currency !== '' ? formatMicros(costMicros, currency) : `${costMicros} micro-units`
    const billedSeconds = usage?.billedSeconds ?? run.billedSeconds
    const parts = [`${costText} ${final ? '(final)' : '(provisional — still running)'}`]
    if (billedSeconds > 0) {
      parts.push(`billed ${formatSeconds(billedSeconds)}`)
    }
    lines.push(parts.join(' · ') + '.')
  } else if (!tokenConfigured) {
    lines.push('Provisional cost is not available in this job\'s environment. Set the `token` input (a Paddock API key) to show the per-second cost here, or open the job in Paddock.')
  } else if (apiReason !== null) {
    lines.push(`Cost is unavailable: ${escapeCell(apiReason)}.`)
  } else {
    lines.push('Cost is unavailable: this run was not found in Paddock yet. It appears once the run is recorded.')
  }

  const suggestion = usage?.suggestion ?? null
  if (suggestion !== null) {
    lines.push('')
    lines.push('### Right-size suggestion')
    lines.push('')
    if (suggestion.state === 'suggested' && suggestion.suggested) {
      const currency = usage?.currency ?? ''
      const head = `This job is running at ${suggestion.current.cpu} vCPU / ${suggestion.current.mem_gib} GiB. Based on recent peaks, ${suggestion.suggested.cpu} vCPU / ${suggestion.suggested.mem_gib} GiB would fit.`
      const saving =
        suggestion.savingMicros !== undefined && suggestion.savingMicros !== null
          ? ` Estimated saving over the measured window: ${currency !== '' ? formatMicros(suggestion.savingMicros, currency) : `${suggestion.savingMicros} micro-units`}.`
          : ''
      lines.push(head + saving)
      if (suggestion.label !== '') {
        lines.push('')
        lines.push(`Suggested label: \`${escapeCell(suggestion.label)}\``)
      }
    } else if (suggestion.state === 'sized_right') {
      lines.push(`This job is already sized right at ${suggestion.current.cpu} vCPU / ${suggestion.current.mem_gib} GiB.`)
    } else if (suggestion.state === 'need_runs') {
      lines.push(`Not enough measured runs yet to suggest a size (${suggestion.runsMissing} more needed).`)
    } else if (suggestion.state === 'auto') {
      lines.push('This job is auto-sized by Paddock, so no manual suggestion applies.')
    } else {
      lines.push(`Right-size suggestion state: ${escapeCell(suggestion.state)}.`)
    }
    if (suggestion.measurements) {
      const m = suggestion.measurements
      const peakText = `${(m.peakMemMiB / 1024).toFixed(1)} GiB`
      lines.push('')
      lines.push(`Measured over ${m.runs} recent runs: peak memory ${peakText}.`)
    }
  }

  lines.push('')
  const jobUrl = identity.jobId !== '' ? paddockJobUrl(apiBase, identity.jobId) : ''
  const links: string[] = []
  if (jobUrl !== '') {
    links.push(`[View this job in Paddock](${jobUrl})`)
  }
  if (githubUrl !== '') {
    links.push(`[GitHub job](${githubUrl})`)
  }
  if (links.length > 0) {
    lines.push(links.join(' · '))
  }

  return lines.join('\n') + '\n'
}

function gitHubIdentityOf(deps: Deps): GitHubIdentity {
  return githubIdentity(deps.env)
}

/**
 * Detects the runner, optionally reads the job's cost and suggestion from the
 * Paddock API, writes outputs and the job summary. Never throws and never
 * fails the step: on a non-Paddock runner it only reports is-paddock=false.
 */
export async function main(deps: Deps): Promise<void> {
  const inputs = readInputs(deps.actions)
  const detection = detectRunner(deps)
  const identity = gitHubIdentityOf(deps)
  const githubUrl = githubJobUrl(identity)

  maskSecrets(deps, [inputs.token, deps.env.FLEX_CACHE_TOKEN ?? ''])

  deps.actions.setOutput('is-paddock', detection.isPaddock ? 'true' : 'false')
  deps.actions.setOutput('runner-name', detection.runnerName)
  deps.actions.setOutput('image', detection.image)
  deps.actions.setOutput('shape-cpu', detection.shape !== undefined ? String(detection.shape.cpu) : '')
  deps.actions.setOutput('shape-mem-gib', detection.shape !== undefined ? String(detection.shape.memGiB) : '')
  deps.actions.setOutput('shape-disk-gib', detection.shape !== undefined ? String(detection.shape.diskGiB) : '')

  if (!detection.isPaddock) {
    deps.actions.notice('Paddock setup: not a Paddock runner — nothing to do.')
    if (detection.partialSignals.length > 0) {
      deps.actions.info(`Partial Paddock signals seen (not enough to confirm): ${detection.partialSignals.join(', ')}.`)
    }
    return
  }

  let run: RunRow | null = null
  let usage: UsageJob | null = null
  let apiReason: string | null = null
  if (inputs.token !== '') {
    const result = await fetchApiData(deps, inputs, identity)
    if (result.ok) {
      run = result.run
      usage = result.usage
    } else {
      apiReason = result.reason
      deps.actions.warning(`Paddock API lookup failed: ${result.reason}`)
    }
  }

  const jobUrl = identity.jobId !== '' ? paddockJobUrl(inputs.apiBase, identity.jobId) : ''
  deps.actions.setOutput('job-url', jobUrl)
  deps.actions.setOutput('cost-micros', run !== null ? String(usage?.costMicros ?? run.costMicros) : '')
  deps.actions.setOutput('cost-final', run !== null ? (run.costFinal ? 'true' : 'false') : '')
  const suggestion = usage?.suggestion ?? null
  deps.actions.setOutput(
    'suggested-label',
    suggestion !== null && suggestion.state === 'suggested' ? suggestion.label : '',
  )

  if (inputs.summary) {
    await deps.actions.summaryAdd(
      buildSummary({
        detection,
        identity,
        githubUrl,
        apiBase: inputs.apiBase,
        run,
        usage,
        tokenConfigured: inputs.token !== '',
        apiReason,
      }),
    )
  }

  deps.actions.info(
    `Paddock runner detected (${detection.signals.join(', ')}).` +
      (inputs.token === '' ? ' No API token configured: cost and suggestion sections are skipped.' : ''),
  )
}
