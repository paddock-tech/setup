import { existsSync, readFileSync } from 'node:fs'
import * as core from '@actions/core'
import { main, maskSecrets, type Deps, type FetchFn } from './run'

const fetchFn: FetchFn = (url, init) => {
  const { signal, ...rest } = init
  return globalThis.fetch(url, { ...rest, signal }) as ReturnType<FetchFn>
}

function makeDeps(): Deps {
  return {
    env: process.env,
    readFile: (path) => {
      try {
        return existsSync(path) ? readFileSync(path, 'utf8') : undefined
      } catch {
        return undefined
      }
    },
    fileExists: (path) => {
      try {
        return existsSync(path)
      } catch {
        return false
      }
    },
    fetch: fetchFn,
    actions: {
      getInput: (name) => core.getInput(name),
      setOutput: (name, value) => core.setOutput(name, value),
      setFailed: (message) => core.setFailed(message),
      warning: (message) => core.warning(message),
      info: (message) => core.info(message),
      notice: (message) => core.notice(message),
      summaryAdd: async (message) => {
        await core.summary.addRaw(message, true).write()
      },
      setSecret: (value) => core.setSecret(value),
    },
    now: () => new Date(),
    timeoutMs: 15_000,
  }
}

void (async () => {
  try {
    await main(makeDeps())
  } catch {
    const deps = makeDeps()
    for (const name of ['INPUT_TOKEN', 'FLEX_CACHE_TOKEN']) {
      const value = deps.env[name]
      if (value) {
        maskSecrets(deps, [value])
      }
    }
    core.warning('Paddock setup step failed; continuing.')
  }
})()
