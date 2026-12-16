# Paddock setup

`paddock-tech/setup` is the companion step for jobs running on Paddock runners. It answers one question — *is this a Paddock runner, and what did it cost?* — and writes the answer where your team already looks: the GitHub job summary.

```yaml
jobs:
  build:
    runs-on: flex/cpu=4/mem=16gi
    steps:
      - uses: paddock-tech/setup@v1
        with:
          token: ${{ secrets.PADDOCK_TOKEN }}   # optional, see below
```

On a Paddock runner the step writes a summary with:

- the runner name and image (from the runner's own `.setup_info`),
- the machine shape, when the runner reports one,
- a cache hint: ready (with a `paddock-tech/cache` snippet) when the cache helper and its token are visible to the step,
- the provisional per-second cost and, when Paddock has a right-size suggestion for this job, the suggested label and estimated saving.

### When to use it

Add it as the first step of jobs on `flex/…` (or `paddock/…`) labels — exactly the jobs you pay Paddock for. It costs one step, a few milliseconds, and no money: usage is still billed by the second of runner time, never by the action.

It is also safe to add to jobs that sometimes run elsewhere (for example `runs-on: [self-hosted, flex/…]` matrices). See the next section.

### What happens on a runner that is not Paddock's

Nothing. The step detects that this is not a Paddock runner, sets the `is-paddock` output to `false`, prints one notice line (`Paddock setup: not a Paddock runner — nothing to do.`) and exits successfully. It never writes a job summary, never calls the Paddock API, never fails the step, and never fails your job — on GitHub-hosted runners, on other self-hosted runners, or anywhere else.

Detection is read-only and local: the step looks for the files a Paddock runner image publishes to steps (`/etc/flex/job.env` and `/usr/local/bin/flex-entrypoint`). A single incidental signal (for example one `FLEX_*` variable that a workflow happened to set) is reported as *partial* and does not count as Paddock — so a stray variable in your own workflow cannot make the step claim a runner is Paddock's.

### Inputs

| Input | Default | Description |
|---|---|---|
| `token` | _(empty)_ | Optional Paddock API key (`flex_…`). Enables the cost and right-size sections. Without it those sections say they are unavailable. |
| `api-base` | `https://app.paddock.tech` | Paddock API base URL. |
| `summary` | `true` | Write the job summary section. |

### Outputs

| Output | Meaning |
|---|---|
| `is-paddock` | `true` when this job is running on a Paddock runner, otherwise `false`. |
| `runner-name` | The runner name GitHub reports, when it does. |
| `image` | The runner image from `.setup_info`, when present. |
| `shape-cpu`, `shape-mem-gib`, `shape-disk-gib` | The detected machine shape, when the runner reports one. Empty otherwise. |
| `cost-micros` | Provisional cost so far in micro-units of the account currency, when the API answered. Empty otherwise. |
| `cost-final` | `true` when `cost-micros` is the final bill, `false` while the job is still running, empty when unknown. |
| `suggested-label` | Paddock's right-size suggestion for this job (for example `flex/cpu=4/mem=12gi`), when one exists. |
| `job-url` | Link to this job in Paddock (`/jobs/run?id=<github job id>`), when the job id is known. |

### Privacy: what this action sends, and where

- **Without a `token`, the action sends nothing anywhere.** It reads only the local environment and files the runner publishes to steps, and writes the job summary and outputs.
- **With a `token`, it makes two read-only `GET` requests** to your configured `api-base`: the account's run list (`/api/v1/jobs`) to find this run's provisional cost, and this job's usage record (`/api/v1/usage/job`) for cost and the right-size suggestion. Nothing else is sent. No telemetry, no analytics, no third party.
- **Secrets are never logged.** The `token` input and the runner's cache token are registered with GitHub's log masking, and every code path that can print an error prints fixed text instead. The cache token is only checked for presence — its value is never read into output, and it is cleared from the step environment before the summary is built.
- **Every number is sourced.** The cost and suggestion lines come from the API answer; the runner and cache lines come from the runner's own files. When a datum is not available, the summary says so instead of estimating it — there are no invented prices, shapes, or savings anywhere in this action.

The API key only needs read access to your own account's usage. Create one under account settings → API keys, store it as a repository secret, and pass it as shown above.

## Development

```sh
bun install
bun test
bun run build   # writes dist/main.js; commit it — the action runs from dist
```

CI runs `actionlint` over `action.yml` and the workflows, and `bun test` (including a check that the committed `dist/` matches `src/`).

## License

Apache-2.0. See [LICENSE](LICENSE).
