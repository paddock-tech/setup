import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildSummary,
  detectRunner,
  fetchApiData,
  formatMicros,
  main,
  parseJobEnv,
  parseSetupInfo,
  type Actions,
  type Deps,
  type FetchFn,
} from './run'

interface FakeActions {
  api: Actions
  outputs: Record<string, string>
  failures: string[]
  warnings: string[]
  notices: string[]
  infos: string[]
  summaries: string[]
  secrets: string[]
}

function fakeActions(inputs: Record<string, string> = {}): FakeActions {
  const outputs: Record<string, string> = {}
  const failures: string[] = []
  const warnings: string[] = []
  const notices: string[] = []
  const infos: string[] = []
  const summaries: string[] = []
  const secrets: string[] = []
  const api: Actions = {
    getInput: (name) => inputs[name] ?? '',
    setOutput: (name, value) => {
      outputs[name] = value
    },
    setFailed: (message) => {
      failures.push(message)
    },
    warning: (message) => {
      warnings.push(message)
    },
    info: (message) => {
      infos.push(message)
    },
    notice: (message) => {
      notices.push(message)
    },
    summaryAdd: async (message) => {
      summaries.push(message)
    },
    setSecret: (value) => {
      secrets.push(value)
    },
  }
  return { api, outputs, failures, warnings, notices, infos, summaries, secrets }
}

interface TestDeps {
  deps: Deps
}

function makeDeps(overrides: Partial<Deps> = {}): TestDeps {
  const files = new Map<string, string>()
  const base: Deps = {
    env: {},
    readFile: (path) => files.get(path),
    fileExists: (path) => files.has(path),
    fetch: async () => {
      throw new Error('no network in tests')
    },
    actions: fakeActions({}).api,
    now: () => new Date('2026-12-16T10:00:00Z'),
    timeoutMs: 1000,
  }
  return { deps: { ...base, ...overrides } }
}

const noFetch: FetchFn = async () => {
  throw new Error('fetch must not be called')
}

function githubEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_REPOSITORY: 'acme/web',
    GITHUB_WORKFLOW: 'CI',
    GITHUB_JOB: 'build',
    GITHUB_RUN_ID: '123456789',
    GITHUB_RUN_ATTEMPT: '1',
    RUNNER_NAME: 'flex-runner-7',
    RUNNER_OS: 'Linux',
    IMAGE_OS: 'ubuntu24',
    ...overrides,
  }
}

const jobEnvText = [
  'FLEX_RELAY_URL=https://relay.paddock.tech/',
  'FLEX_RELAY_CA_FILE=',
  'FLEX_CACHE_HELPER=/usr/local/bin/paddock-cache',
  'FLEX_CACHE_TOKEN=fct-MARKER-9f2c-never-print',
  '',
].join('\n')

const setupInfoText = JSON.stringify({
  groups: [
    {
      name: 'Runner Image',
      lines: ['Image: ubuntu-24.04', 'Version: ubuntu-24.04-20261216.1', 'Provisioner: Flex', 'Details: https://app.paddock.tech/images#ubuntu-24.04-20261216.1'],
    },
  ],
})

describe('detectRunner', () => {
  test('a full Paddock job env is detected with a ready cache', () => {
    const { deps } = makeDeps({
      env: {
        ...githubEnv(),
        FLEX_RELAY_URL: 'https://relay.paddock.tech/',
        FLEX_CACHE_TOKEN: 'fct-MARKER-9f2c-never-print',
        FLEX_CACHE_HELPER: '/usr/local/bin/paddock-cache',
      },
      readFile: (path) => (path === '/etc/flex/job.env' ? jobEnvText : path.endsWith('.setup_info') ? setupInfoText : undefined),
      fileExists: (path) => path === '/usr/local/bin/flex-entrypoint' || path === '/usr/local/bin/paddock-cache',
    })
    const detection = detectRunner(deps)
    expect(detection.isPaddock).toBe(true)
    expect(detection.cacheReady).toBe(true)
    expect(detection.cacheHelper).toBe('/usr/local/bin/paddock-cache')
    expect(detection.image).toBe('ubuntu-24.04')
    expect(detection.runnerName).toBe('flex-runner-7')
    expect(detection.relayUrl).toBe('https://relay.paddock.tech/')
    expect(detection.signals).toContain('/etc/flex/job.env')
    expect(detection.signals).toContain('/usr/local/bin/flex-entrypoint')
  })

  test('a GitHub-hosted job env is not Paddock', () => {
    const { deps } = makeDeps({
      env: githubEnv(),
      readFile: () => undefined,
      fileExists: () => false,
    })
    const detection = detectRunner(deps)
    expect(detection.isPaddock).toBe(false)
    expect(detection.cacheReady).toBe(false)
    expect(detection.image).toBe('')
    expect(detection.shape).toBeUndefined()
  })

  test('a partial env (only FLEX_* variables) is not confirmed as Paddock', () => {
    const { deps } = makeDeps({
      env: { ...githubEnv(), FLEX_RELAY_URL: 'https://relay.example/', FLEX_CACHE_TOKEN: 'tok' },
      readFile: () => undefined,
      fileExists: () => false,
    })
    const detection = detectRunner(deps)
    expect(detection.isPaddock).toBe(false)
    expect(detection.partialSignals).toContain('env FLEX_RELAY_URL')
    expect(detection.partialSignals).toContain('env FLEX_CACHE_TOKEN')
    expect(detection.cacheReady).toBe(false)
  })

  test('the entrypoint alone confirms Paddock', () => {
    const { deps } = makeDeps({
      env: githubEnv(),
      readFile: () => undefined,
      fileExists: (path) => path === '/usr/local/bin/flex-entrypoint',
    })
    const detection = detectRunner(deps)
    expect(detection.isPaddock).toBe(true)
    expect(detection.signals).toEqual(['/usr/local/bin/flex-entrypoint'])
  })

  test('only .setup_info is a partial signal, never confirmation', () => {
    const { deps } = makeDeps({
      env: githubEnv(),
      readFile: (path) => (path.endsWith('.setup_info') ? setupInfoText : undefined),
      fileExists: () => false,
    })
    const detection = detectRunner(deps)
    expect(detection.isPaddock).toBe(false)
    expect(detection.image).toBe('ubuntu-24.04')
    expect(detection.partialSignals).toContain('.setup_info')
  })

  test('shape comes from FLEX_SHAPE_* env when present, and is absent otherwise', () => {
    const withShape = makeDeps({
      env: { ...githubEnv(), FLEX_SHAPE_CPU: '4', FLEX_SHAPE_MEM_GIB: '16', FLEX_SHAPE_DISK_GIB: '60' },
      readFile: () => jobEnvText,
      fileExists: () => true,
    }).deps
    expect(detectRunner(withShape).shape).toEqual({ cpu: 4, memGiB: 16, diskGiB: 60 })

    const withoutShape = makeDeps({
      env: githubEnv(),
      readFile: () => jobEnvText,
      fileExists: () => true,
    }).deps
    expect(detectRunner(withoutShape).shape).toBeUndefined()
  })

  test('the cache token is never surfaced in detection output', () => {
    const { deps } = makeDeps({
      env: { ...githubEnv(), FLEX_CACHE_TOKEN: 'tok-MARKER-9f2c-never-print' },
      readFile: () => jobEnvText,
      fileExists: () => true,
    })
    const detection = detectRunner(deps)
    const serialized = JSON.stringify(detection)
    expect(serialized).not.toContain('MARKER')
    expect(detection.cacheTokenPresent).toBe(true)
  })
})

describe('parsers', () => {
  test('parseJobEnv reads KEY=value lines and ignores blanks and comments', () => {
    expect(parseJobEnv(jobEnvText)).toMatchObject({
      FLEX_RELAY_URL: 'https://relay.paddock.tech/',
      FLEX_CACHE_HELPER: '/usr/local/bin/paddock-cache',
    })
    expect(parseJobEnv('# comment\n\nA=1\nB=\n')).toEqual({ A: '1', B: '' })
  })

  test('parseSetupInfo reads the image and version from the Runner Image group', () => {
    expect(parseSetupInfo(setupInfoText)).toEqual({ image: 'ubuntu-24.04', version: 'ubuntu-24.04-20261216.1' })
    expect(parseSetupInfo('not json')).toEqual({ image: '', version: '' })
    expect(parseSetupInfo('{}')).toEqual({ image: '', version: '' })
    expect(parseSetupInfo(JSON.stringify({ groups: [{ name: 'Other', lines: ['Image: x'] }] }))).toEqual({ image: '', version: '' })
  })
})

describe('formatMicros', () => {
  test('formats USD and EUR with integer arithmetic', () => {
    expect(formatMicros(0, 'USD')).toBe('$0.00')
    expect(formatMicros(1_234_567, 'USD')).toBe('$1.23')
    expect(formatMicros(1_500_000, 'EUR')).toBe('€1.50')
    expect(formatMicros(-250_000, 'USD')).toBe('-$0.25')
    expect(formatMicros(987_654_321, 'USD')).toBe('$987.65')
  })
})

const runRowJson = {
  id: 987654321,
  run_id: 123456789,
  run_attempt: 1,
  workflow_file: '.github/workflows/ci.yml',
  job: 'build',
  billed_seconds: 612,
  cost_micros: 1_234_567,
  cost_final: false,
}

const usageJobJson = {
  currency: 'USD',
  cost_micros: 1_234_567,
  billed_seconds: 612,
  shape: { cpu: 4, mem_gib: 16, disk_gib: 60 },
  suggestion: {
    state: 'suggested',
    runs_missing: 0,
    current: { cpu: 8, mem_gib: 32 },
    suggested: { cpu: 4, mem_gib: 12 },
    held_by: '',
    saving_micros: 500_000,
    label: 'paddock/cpu=4/mem=12gi',
    measurements: {
      runs: 12,
      since: '2026-12-01T00:00:00Z',
      peak_mem_mib: 9_800,
      peak_run_id: 4242,
      cpu_at_mem_peak_milli: 1_700,
      cpu_rule: 'cut',
    },
    computed_at: '2026-12-16T10:00:00Z',
  },
}

function jsonFetch(bodies: Record<string, { status: number; body: unknown }>, calls: string[] = []): FetchFn {
  return async (url) => {
    calls.push(url)
    for (const [prefix, answer] of Object.entries(bodies)) {
      if (url.startsWith(prefix)) {
        return { status: answer.status, json: async () => answer.body }
      }
    }
    return { status: 404, json: async () => ({}) }
  }
}

describe('fetchApiData', () => {
  const identity = {
    serverUrl: 'https://github.com',
    repository: 'acme/web',
    workflow: 'CI',
    job: 'build',
    runId: '123456789',
    runAttempt: '1',
  }

  test('finds this run in the list and reads the usage job', async () => {
    const calls: string[] = []
    const { deps } = makeDeps({
      fetch: jsonFetch(
        {
          'https://app.paddock.tech/api/v1/jobs?': { status: 200, body: { jobs: [runRowJson] } },
          'https://app.paddock.tech/api/v1/usage/job?': { status: 200, body: usageJobJson },
        },
        calls,
      ),
    })
    const result = await fetchApiData(deps, { token: 'flex_test', apiBase: 'https://app.paddock.tech', summary: true }, identity)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.run?.id).toBe(987654321)
      expect(result.run?.costFinal).toBe(false)
      expect(result.usage?.suggestion?.label).toBe('paddock/cpu=4/mem=12gi')
      expect(result.usage?.suggestion?.suggested).toEqual({ cpu: 4, mem_gib: 12 })
    }
    expect(calls.some((url) => url.includes('repo=acme%2Fweb'))).toBe(true)
    // The usage endpoint keys on the workflow file and the job name Paddock stored,
    // not on GITHUB_WORKFLOW (a display name).
    expect(calls.some((url) => url.includes('workflow=.github%2Fworkflows%2Fci.yml') && url.includes('job=build'))).toBe(true)
  })

  const matrix = [
    { ...runRowJson, id: 1, job: 'test (a)', cost_micros: 1 },
    { ...runRowJson, id: 2, job: 'build', cost_micros: 2 },
    { ...runRowJson, id: 3, job: 'build', run_attempt: 2, cost_micros: 3 },
  ]
  const matrixFetch = () => jsonFetch({ 'https://app.paddock.tech/api/v1/jobs?': { status: 200, body: { jobs: matrix } } })
  const inputs = { token: 'flex_test', apiBase: 'https://app.paddock.tech', summary: true }

  test('in a run with several jobs it takes this job of this attempt', async () => {
    const result = await fetchApiData(makeDeps({ fetch: matrixFetch() }).deps, inputs, identity)
    expect(result.ok && result.run?.id).toBe(2)
  })

  test('when it cannot tell which job this is, it shows no cost rather than another job\'s', async () => {
    const result = await fetchApiData(makeDeps({ fetch: matrixFetch() }).deps, inputs, { ...identity, job: 'test' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toContain('several jobs')
    }
  })

  test('a run list without this run is ok with run null', async () => {
    const { deps } = makeDeps({
      fetch: jsonFetch({ 'https://app.paddock.tech/api/v1/jobs?': { status: 200, body: { jobs: [{ ...runRowJson, run_id: 1 }] } } }),
    })
    const result = await fetchApiData(deps, { token: 'flex_test', apiBase: 'https://app.paddock.tech', summary: true }, identity)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.run).toBeNull()
      expect(result.usage).toBeNull()
    }
  })

  test('a 401 is a reason, never a throw, and carries no token', async () => {
    const { deps } = makeDeps({
      fetch: jsonFetch({ 'https://app.paddock.tech/api/v1/jobs?': { status: 401, body: {} } }),
    })
    const result = await fetchApiData(deps, { token: 'flex_SECRET-401', apiBase: 'https://app.paddock.tech', summary: true }, identity)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toContain('401')
      expect(result.reason).not.toContain('SECRET')
    }
  })

  test('a network failure is a reason, never a throw', async () => {
    const { deps } = makeDeps({ fetch: noFetch })
    const result = await fetchApiData(deps, { token: 'flex_test', apiBase: 'https://app.paddock.tech', summary: true }, identity)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toContain('could not be reached')
    }
  })

  test('missing GitHub identity is a reason before any call', async () => {
    const { deps } = makeDeps({ fetch: noFetch })
    const result = await fetchApiData(
      deps,
      { token: 'flex_test', apiBase: 'https://app.paddock.tech', summary: true },
      { ...identity, repository: '' },
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toContain('identity')
    }
  })
})

describe('main', () => {
  test('on a GitHub-hosted runner it sets is-paddock=false, notices, and writes no summary', async () => {
    const actions = fakeActions({})
    const { deps } = makeDeps({
      env: githubEnv(),
      readFile: () => undefined,
      fileExists: () => false,
      actions: actions.api,
      fetch: noFetch,
    })
    await main(deps)
    expect(actions.outputs['is-paddock']).toBe('false')
    expect(actions.failures).toEqual([])
    expect(actions.notices.length).toBe(1)
    expect(actions.notices[0]).toContain('not a Paddock runner')
    expect(actions.summaries).toEqual([])
  })

  test('on a Paddock runner without a token it reports identity and skips cost honestly', async () => {
    const actions = fakeActions({ token: '', summary: 'true' })
    const { deps } = makeDeps({
      env: { ...githubEnv(), FLEX_RELAY_URL: 'https://relay.paddock.tech/', FLEX_CACHE_TOKEN: 'fct-x' },
      readFile: (path) => (path === '/etc/flex/job.env' ? jobEnvText : path.endsWith('.setup_info') ? setupInfoText : undefined),
      fileExists: (path) => path === '/usr/local/bin/flex-entrypoint' || path === '/usr/local/bin/paddock-cache',
      actions: actions.api,
      fetch: noFetch,
    })
    await main(deps)
    expect(actions.outputs['is-paddock']).toBe('true')
    expect(actions.outputs['runner-name']).toBe('flex-runner-7')
    expect(actions.outputs['image']).toBe('ubuntu-24.04')
    expect(actions.outputs['job-url']).toBe('')
    expect(actions.summaries.length).toBe(1)
    const summary = actions.summaries[0]
    expect(summary).toContain('## Paddock runner')
    expect(summary).toContain('ubuntu-24.04')
    // The step cannot know whether the Paddock cache service is on: it says nothing about it.
    expect(summary.toLowerCase()).not.toContain('cache')
    expect(summary).toContain('Provisional cost is not available')
    expect(summary).not.toContain('View this job in Paddock')
    expect(summary).toContain('[GitHub run](https://github.com/acme/web/actions/runs/123456789)')
    expect(summary).not.toContain('MARKER')
    expect(actions.failures).toEqual([])
  })

  test('with a token it shows the provisional cost, the suggestion and the saving', async () => {
    const actions = fakeActions({ token: 'flex_SECRET-token', summary: 'true', 'api-base': 'https://app.paddock.tech' })
    const { deps } = makeDeps({
      env: { ...githubEnv(), FLEX_RELAY_URL: 'https://relay.paddock.tech/', FLEX_CACHE_TOKEN: 'fct-x' },
      readFile: (path) => (path === '/etc/flex/job.env' ? jobEnvText : path.endsWith('.setup_info') ? setupInfoText : undefined),
      fileExists: (path) => path === '/usr/local/bin/flex-entrypoint' || path === '/usr/local/bin/paddock-cache',
      actions: actions.api,
      fetch: jsonFetch({
        'https://app.paddock.tech/api/v1/jobs?': { status: 200, body: { jobs: [runRowJson] } },
        'https://app.paddock.tech/api/v1/usage/job?': { status: 200, body: { ...usageJobJson, cost_micros: 99_000_000, billed_seconds: 90_000 } },
      }),
    })
    await main(deps)
    expect(actions.outputs['is-paddock']).toBe('true')
    expect(actions.summaries[0]).not.toContain('$99.00')
    expect(actions.outputs['cost-micros']).toBe('1234567')
    expect(actions.outputs['cost-final']).toBe('false')
    expect(actions.outputs['suggested-label']).toBe('paddock/cpu=4/mem=12gi')
    expect(actions.outputs['job-url']).toBe('https://app.paddock.tech/jobs/run?id=987654321')
    expect(actions.summaries.length).toBe(1)
    const summary = actions.summaries[0]
    expect(summary).toContain('[View this job in Paddock](https://app.paddock.tech/jobs/run?id=987654321)')
    expect(summary).toContain('$1.23')
    expect(summary).toContain('(provisional')
    expect(summary).toContain('paddock/cpu=4/mem=12gi')
    expect(summary).toContain('$0.50')
    expect(summary).not.toContain('SECRET')
    expect(summary).not.toContain('MARKER')
    expect(actions.failures).toEqual([])
    expect(actions.secrets).toContain('flex_SECRET-token')
  })

  test('an API refusal is a warning and an honest unavailable line, never a failure', async () => {
    const actions = fakeActions({ token: 'flex_bad', summary: 'true', 'api-base': 'https://app.paddock.tech' })
    const { deps } = makeDeps({
      env: { ...githubEnv(), FLEX_RELAY_URL: 'https://relay.paddock.tech/', FLEX_CACHE_TOKEN: 'fct-x' },
      readFile: (path) => (path === '/etc/flex/job.env' ? jobEnvText : path.endsWith('.setup_info') ? setupInfoText : undefined),
      fileExists: (path) => path === '/usr/local/bin/flex-entrypoint' || path === '/usr/local/bin/paddock-cache',
      actions: actions.api,
      fetch: jsonFetch({ 'https://app.paddock.tech/api/v1/jobs?': { status: 401, body: {} } }),
    })
    await main(deps)
    expect(actions.failures).toEqual([])
    expect(actions.warnings.length).toBe(1)
    expect(actions.outputs['cost-micros']).toBe('')
    expect(actions.summaries[0]).toContain('Cost is unavailable')
    expect(actions.summaries[0]).not.toContain('flex_bad')
  })

  test('summary=false writes no summary but still sets outputs', async () => {
    const actions = fakeActions({ token: '', summary: 'false' })
    const { deps } = makeDeps({
      env: { ...githubEnv(), FLEX_RELAY_URL: 'https://relay.paddock.tech/', FLEX_CACHE_TOKEN: 'fct-x' },
      readFile: (path) => (path === '/etc/flex/job.env' ? jobEnvText : undefined),
      fileExists: (path) => path === '/usr/local/bin/flex-entrypoint',
      actions: actions.api,
      fetch: noFetch,
    })
    await main(deps)
    expect(actions.outputs['is-paddock']).toBe('true')
    expect(actions.summaries).toEqual([])
    expect(actions.failures).toEqual([])
  })

  test('a sized_right suggestion never offers a label', async () => {
    const actions = fakeActions({ token: 'flex_test', summary: 'true', 'api-base': 'https://app.paddock.tech' })
    const sizedRight = { ...usageJobJson, suggestion: { ...usageJobJson.suggestion, state: 'sized_right', label: '', suggested: null } }
    const { deps } = makeDeps({
      env: { ...githubEnv(), FLEX_RELAY_URL: 'https://relay.paddock.tech/', FLEX_CACHE_TOKEN: 'fct-x' },
      readFile: (path) => (path === '/etc/flex/job.env' ? jobEnvText : undefined),
      fileExists: (path) => path === '/usr/local/bin/flex-entrypoint',
      actions: actions.api,
      fetch: jsonFetch({
        'https://app.paddock.tech/api/v1/jobs?': { status: 200, body: { jobs: [runRowJson] } },
        'https://app.paddock.tech/api/v1/usage/job?': { status: 200, body: sizedRight },
      }),
    })
    await main(deps)
    expect(actions.outputs['suggested-label']).toBe('')
    expect(actions.summaries[0]).toContain('already sized right')
  })
})

describe('buildSummary honesty', () => {
  test('never invents a cost number without an API answer', () => {
    const { deps } = makeDeps({
      env: githubEnv(),
      readFile: () => jobEnvText,
      fileExists: () => true,
    })
    const detection = detectRunner(deps)
    const text = buildSummary({
      detection,
      identity: {
        serverUrl: 'https://github.com',
        repository: 'acme/web',
        workflow: 'CI',
        job: 'build',
        runId: '123456789',
        runAttempt: '1',
      },
      githubUrl: '',
      apiBase: 'https://app.paddock.tech',
      run: null,
      usage: null,
      tokenConfigured: false,
      apiReason: null,
    })
    expect(text).toContain('Provisional cost is not available')
    expect(text).not.toMatch(/[$€]\d/)
    expect(text).not.toContain('micro-units')
  })
})

describe('action.yml', () => {
  const root = new URL('..', import.meta.url).pathname

  function parse(text: string): { inputs: string[]; outputs: string[]; runs: Record<string, string> } {
    const inputs: string[] = []
    const outputs: string[] = []
    const runs: Record<string, string> = {}
    let section = ''
    for (const line of text.split('\n')) {
      const top = line.match(/^([a-z-]+):\s*$/)
      if (top) {
        section = top[1]
        continue
      }
      if (section === 'inputs' || section === 'outputs') {
        const name = line.match(/^  ([A-Za-z0-9_-]+):\s*$/)
        if (name) {
          ;(section === 'inputs' ? inputs : outputs).push(name[1])
        }
      }
      if (section === 'runs') {
        const field = line.match(/^  ([a-z-]+):\s*(.+)$/)
        if (field) {
          runs[field[1]] = field[2].trim()
        }
      }
    }
    return { inputs, outputs, runs }
  }

  test('declares exactly the three inputs and the outputs of the contract', () => {
    const { inputs, outputs, runs } = parse(readFileSync(`${root}action.yml`, 'utf8'))
    expect(inputs).toEqual(['token', 'api-base', 'summary'])
    expect(outputs).toEqual([
      'is-paddock',
      'runner-name',
      'image',
      'shape-cpu',
      'shape-mem-gib',
      'shape-disk-gib',
      'cost-micros',
      'cost-final',
      'suggested-label',
      'job-url',
    ])
    expect(runs.using).toBe('node24')
    expect(runs.main).toBe('dist/main.js')
  })

  test('dist is what bun build produces from src', () => {
    const out = mkdtempSync(join(tmpdir(), 'paddock-setup-dist-'))
    const result = spawnSync('bun', ['build', './src/main.ts', '--target=node', '--format=cjs', '--outdir', out], {
      cwd: root,
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(readFileSync(join(out, 'main.js'), 'utf8')).toBe(readFileSync(join(root, 'dist', 'main.js'), 'utf8'))
  })
})
