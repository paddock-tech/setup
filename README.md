# Paddock setup

`paddock-tech/setup` is an optional step for jobs on Paddock runners. It writes to the job summary which runner the job got and, with an API key, what it has cost so far.

```yaml
jobs:
  build:
    runs-on: paddock/cpu=4/mem=16gi
    steps:
      - uses: paddock-tech/setup@v1
        with:
          token: ${{ secrets.PADDOCK_TOKEN }}   # optional, see below
```

On a Paddock runner the step writes a summary with:

- the runner name and image,
- with an API key: the job's cost so far, a link to the job in Paddock, the job's machine size and, when Paddock has one, a right-size suggestion.

Runners do not yet tell a step their size, so without an API key the size reads "unavailable".

A step cannot ask GitHub for its own job id. In a run with several jobs the action matches this job by name; if a job has a `name:` or a matrix that makes the match uncertain, it shows no cost rather than another job's.

### When to use it

Add it as a step of a job on a `paddock/…` label. The action adds no fee; the time it runs is billed like the rest of the job.

### What happens on a runner that is not Paddock's

Nothing. The step sets the `is-paddock` output to `false`, prints one notice line (`Paddock setup: not a Paddock runner — nothing to do.`) and succeeds. It writes no job summary and calls no API.

Detection is read-only and local: the step looks for files that only the Paddock runner image has (`/usr/local/bin/flex-entrypoint`, or `/etc/flex/job.env` on runners that write it). A `FLEX_*` variable set by a workflow does not count.

### Inputs

| Input | Default | Description |
|---|---|---|
| `token` | _(empty)_ | Optional Paddock API key (`flex_…`). Adds the cost, the Paddock link and the right-size suggestion. |
| `api-base` | `https://app.paddock.tech` | Paddock API base URL. |
| `summary` | `true` | Write the job summary section. |

### Outputs

| Output | Meaning |
|---|---|
| `is-paddock` | `true` when this job is running on a Paddock runner, otherwise `false`. |
| `runner-name` | The runner name GitHub reports, when it does. |
| `image` | The runner image from `.setup_info`, when present. |
| `shape-cpu`, `shape-mem-gib`, `shape-disk-gib` | The machine size, when the runner reports one. Empty today: runners do not report it. |
| `cost-micros` | This job's cost so far in micro-units of the account currency, when the API answered. Empty otherwise. |
| `cost-final` | `true` when `cost-micros` is the final bill, `false` while the job is still running, empty when unknown. |
| `suggested-label` | Paddock's right-size suggestion for this job (for example `paddock/cpu=4/mem=12gi`), when one exists. |
| `job-url` | Link to this job in Paddock, when the API found it. |

### Privacy: what this action sends, and where

- **Without a `token`, the action sends nothing anywhere.** It reads only the local environment and files the runner publishes to steps, and writes the job summary and outputs.
- **With a `token`, it makes two read-only `GET` requests** to `api-base`: the list of this repository's jobs (`/api/v1/jobs`) to find this job and its cost, and that job's history (`/api/v1/usage/job`) for the size and right-size suggestion. Nothing else is sent.
- **Secrets are not logged.** The `token` input and the runner's cache token are registered with GitHub's log masking, and errors print fixed text.
- **No estimates of its own.** Costs and suggestions come from the API; when something is not available, the summary says so.

An API key with read access is enough. An account administrator creates it in [the console](https://app.paddock.tech/account/keys); store it as a repository secret.

## Development

```sh
bun install
bun test
bun run build   # writes dist/main.js; commit it — the action runs from dist
```

CI runs `actionlint` over the workflows, and `bun test` (including a check that the committed `dist/` matches `src/`).

## License

Apache-2.0. See [LICENSE](LICENSE).
