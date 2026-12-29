# Cron Backstop

GitHub starts scheduled workflows late, and sometimes never. Cron Backstop watches your GitHub Actions cron jobs and starts the ones GitHub has not started in time.

Your workflow files stay as they are. GitHub's own scheduler stays in charge. If you stop running Cron Backstop, nothing breaks.

![Audit of a public repository where every scheduled run started late](docs/audit.png)

This is an early version. Starting a missed run once, including across restarts, has been tested on real GitHub. Cancelling GitHub's own late run has not, because GitHub never sent one during the test. Please open an issue if you see it misbehave.

## Run it

You need Node 24 or newer.

```sh
git clone https://github.com/Galaxy-ghost/cron-backstop.git
cd cron-backstop
npm install
GITHUB_TOKEN=$(gh auth token) npm start
```

Open http://127.0.0.1:8787, enter a repository, and press **Cover** on a workflow.

To check a repository without covering anything. This only reads, and works on private repositories your token can see:

```sh
GITHUB_TOKEN=$(gh auth token) npm run audit -- CoderLine/alphaTab --days 14
```

For daily use, create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for the repositories you cover, with these permissions:

| Permission | Audit | Cover |
|---|---|---|
| Contents | read | read |
| Actions | read | read and write |

It never needs write access to your code.

## What happens when a run is due

1. Cron Backstop waits for the grace period you set, 15 minutes by default.
2. If GitHub has started the workflow by then, or someone started it by hand, it does nothing.
3. If not, it re-reads the workflow file to make sure the schedule still stands. Then it asks GitHub to start the workflow through `workflow_dispatch`. It asks once per due time and never repeats the request. If GitHub's answer is lost and no run appears within 10 minutes, it alerts you instead.
4. It records how the run ended and alerts you if it failed.
5. If GitHub's own run turns up hours later, it records that too. It can cancel that run so the work is not done twice.

It only works while it is running. After downtime it looks at the latest due time only, and if the next one is closer it alerts you instead of starting an old job.

A cancelled run may already have worked for up to about a minute, because Cron Backstop checks once a minute. If a double run would do damage, add a check inside the job.

## Before you cover a workflow

- The file needs `workflow_dispatch:` under `on:`.
- Some workflows check `github.event_name == 'schedule'`. A run started from outside takes the other branch and can finish green without doing anything. The audit page lists those lines. Set the workflow's inputs so it does the same work, or change the lines.
- The wait must be shorter than the time between two runs.
- A workflow that GitHub still owes a run costs one API request a minute when you chose to cancel late runs. A token allows 5,000 requests an hour, so plan for about 80 of those at a time.

## Settings

| Setting | Meaning |
|---|---|
| `GITHUB_TOKEN` | Required. |
| `ALERT_WEBHOOK_URL` | Slack or Discord webhook. Alerts always go to the log as well. |
| `ADMIN_PASSWORD` | Required with `--public-host`, or when `--host` is not a loopback address. Put HTTPS in front of it. |
| `--host`, `--port` | Where to listen. Default `127.0.0.1:8787`. |
| `--public-host` | Host name people use to reach it. Other names are refused. |
| `--db` | SQLite file. Default `data/cron-backstop.db`. |
| `--days`, `--grace` | Audit window in days, and the delay in minutes that still counts as on time. |

## How delays are measured

GitHub does not say which due time a late run belongs to. The audit uses the most recent due times that can explain the runs, and pairs them in order. The real worst delay can be longer than shown but not shorter. A due time counts as never started once a later one has run, or after 24 hours. The audit starts from the last change to the cron lines. It cannot see periods when a workflow was switched off, or runs that were deleted. Both show as never started.

## Tests

```sh
npm run typecheck
GITHUB_TOKEN=$(gh auth token) npm test
```

`npm run e2e` starts real runs. Create a private repository with this file as `.github/workflows/tick.yml`, then set `E2E_REPO=owner/name`:

```yaml
name: Tick
on:
  schedule:
    - cron: "*/5 * * * *"
  workflow_dispatch:
    inputs:
      note:
        required: false
jobs:
  tick:
    runs-on: ubuntu-latest
    steps:
      - run: echo "started by ${{ github.event_name }}"
```

## License

[AGPL-3.0](LICENSE)
