---

name: lapdog-ci
description: Runs a pull request's Checks on this machine with `lapdog-ci checks`, posting each result to GitHub as a Commit Status, and shows a PR's UI changes as Storybook screenshots with `lapdog-ci screens`. Use after every commit on a PR branch; when a `lapdog/<check>` status failed; when GitHub Actions can't run (minutes or spending limit used up, jobs waiting for a runner, a required check stuck on "Expected — Waiting for status to be reported"); when a change touches UI and needs before and after screenshots, including Storybook screenshots that differ between CI and local; or when setting up Lapdog or adding or changing a Check.
---

# lapdog

In a repo set up with `lapdog-ci init`, a plain `git push` pushes the current branch to `origin`, runs every Check in `lapdog.yml`, and posts one Commit Status, `lapdog/<check>`, per Check to the pushed commit. If any Check fails, `git push` exits 1 and prints why (the commit stays on `origin`). You can also invoke the Runner directly through the package manager: `pnpm exec lapdog-ci checks` or `npx --no -- lapdog-ci checks`.

`lapdog-ci screens` screenshots every Storybook story at the PR's base and head commits and comments the changed ones on the PR. See [Show UI changes](#show-ui-changes).

## Set up a repo

Finish all of these after installing Lapdog, without waiting to be asked:

1. Read `package.json` and every workflow in `.github/workflows` that runs on pull requests or pushes.
2. Write `lapdog.yml` at the repository root, or complete the one already there. Add one Check for each command those jobs run to verify the code, including commands that are not `package.json` scripts. With no workflow, use the scripts that only verify, such as lint, type check, test, and build. Leave out dependency installs, and anything that cannot or should not run on this machine after each commit: deploys, publishes, and steps that need a CI secret. Set `cloud_ci_branches` to the long-lived branches whose workflows run tests on push, or `[]` if there are none (leave it unset if cloud CI verifies the default branch). If there is no cloud CI, recommend adding some and note the trade-off (no neutral machine, no third-party proof, no automatic post-merge check), without blocking setup. See [Add or change a Check](#add-or-change-a-check).
3. Commit it with the other setup changes on a feature branch.
4. Run `git push` (or `lapdog-ci checks`) and fix what fails until it exits 0. Once results upload from this repo (the Run prints `uploaded …: <url>`), or when the user asks for uploads to be required, add `cloud: true` to `lapdog.yml` so teammates who forgot to sign in are refused instead of leaving results only on their machine. Being signed in isn't enough on its own: without the Lapdog GitHub App installed, teammates would have to sign in and still nothing would upload. On a public repo, ask the user before adding `cloud: true`, because outside contributors would be refused until they sign in or pass `--no-cloud`.
5. Open a pull request with `gh pr create --repo <owner>/<repo> --head <branch>`, taking `<owner>/<repo>` from `git config --get remote.origin.url`. Without `--repo`, `gh` targets a fork's parent. Pass this body with `--body-file`:

   ```markdown
   - Each `lapdog/<check>` status here ran on the author's own machine, not in cloud CI.
   - It is posted with the author's own `gh` login.
   - This is trust, not enforcement: anyone with write access can post any status.
   - Cloud CI verifies: <list branches from `cloud_ci_branches`, or the default branch if unset, or "none (`cloud_ci_branches: []`; recommended to add cloud CI on long-lived branches)">.
   - Merging adds Lapdog's setup. It changes no branch rule.
   ```

6. Give the user the pull request link, and tell them which workflow commands you left without a Check, and why.

## Run after each commit

```sh
git commit -am "Reject empty password"
git push
```

Use a plain `git push` — do not specify `origin` on a feature branch (the `pre-push` guard refuses `git push origin` so Checks aren't bypassed). Exit 0 means every Check passed. Wait for the push to finish: it exits once every Check has finished or hit its timeout.

After merging a pull request into a default branch that has no cloud CI (not listed in `cloud_ci_branches`), switch to it, pull, and run Checks on the merged commit:

```sh
git switch <default-branch> && git pull && lapdog-ci checks
```

## Fix a failed Check

1. Read the failure preview in the output, or the full log it names: `.git/lapdog/attachments/checks/<id>/<check>.log`.
2. Fix the code and commit. A new commit is a new SHA, so every Check runs again.
3. Run `git push` again, or `git push -o only=<check> -o force` (or `lapdog-ci checks --only <check>`) to rerun a single Check and the Checks it depends on.

## Add or change a Check

Edit `lapdog.yml` at the repository root, commit, and run `lapdog-ci checks`:

```yaml
timeout: 600 # seconds per Check; optional; default 60
jobs: 3 # Checks at once; optional; default all at once
cloud: true # refuse to run signed out; optional; default false
checks:
  - name: lint # posts Commit Status lapdog/lint
    command: pnpm lint
  - name: unit
    command: pnpm test
    depends_on: [lint] # optional; runs only after lint passes
    run_if_changed: ["src/**"] # optional; reuses an earlier pass when no matching file changed since
  - name: example
    command: pnpm install --frozen-lockfile && pnpm test
    copy: examples/app # optional; runs in a fresh copy of only this folder's committed files
```

A `copy` Check runs outside the worktree; reach the repository's scripts through `$LAPDOG_ROOT`.

Leave `run_if_changed` off end-to-end tests, or list the application code they depend on too: Lapdog reuses an earlier pass when no matching file changed, and cannot detect a breakage from an unlisted file.

An invalid file exits 1 with one line per problem, each naming the fix.

## Show UI changes

Run this after committing a change to a component, a style, or a story. It builds Storybook at both commits, each in its own Git worktree, and renders both with the same Chromium on this machine, so fonts and operating system never cause a diff.

1. Once per machine: `pnpm exec lapdog-ci screens --install-browser`. Add `--with-deps` on Linux when Chromium is missing system libraries.
2. Commit, then check your own change: `pnpm exec lapdog-ci screens --dry-run`. It prints the path of `comment.md`; read it and look at the before, after and diff PNGs beside it.
3. Push, open the PR, and run it again without `--dry-run`. It uploads the PNGs to GitHub and posts or updates one PR comment.

The defaults fit npm with Storybook in `.storybook`. Point it at the repo's own commands otherwise:

```sh
pnpm exec lapdog-ci screens \
  --storybook-config apps/web/.storybook \
  --storybook-output apps/web/storybook-static \
  --install-command 'pnpm install --frozen-lockfile' \
  --build-command 'pnpm --dir apps/web build-storybook'
```

- **Committed revisions only.** Uncommitted edits never appear; commit before each run.
- **Stories that load data.** Point `--story-selector` at an element that appears only once the story is ready, or the screenshot catches it half-rendered.
- **No Storybook, no screens.** It compares stories only. It does not replace a pixel-exact screenshot test.

## When GitHub Actions can't run

Minutes or spending limit used up, or jobs waiting for a runner: run the same verification here with `lapdog-ci checks`, or `lapdog-ci checks --from-workflow <workflow file>` in a repo without `lapdog.yml`. A required check stuck on "Expected" passes only when a status with its exact name is posted, so tell the user to require `lapdog/<check>` in branch protection.

## Gotchas

- **Commit first.** The Run needs a Clean Tree: any uncommitted or untracked file stops it before anything runs.
- **It pushes.** On a feature branch, `lapdog-ci checks` pushes the current branch (never with force). On branches listed in `cloud_ci_branches` (the default branch when unset), it refuses to run. When the default branch is not listed, `lapdog-ci checks` runs without pushing and stops if `HEAD` is not on GitHub yet.
- **It posts with your `gh` login.** Run `gh auth login` once on the machine.
- **When `cloud: true` refuses a Run.** If Lapdog exits 1 saying `lapdog.yml sets cloud: true, and you are not signed in to Lapdog Cloud`, ask the user to run `lapdog-ci auth login` and never pass `--no-cloud` (or `git push -o no-cloud`) unless the user explicitly asks you to.
- **Same commit, same results.** Final results on this SHA are reused, including failures. A reused failure still exits 1. Commit a fix or use `lapdog-ci checks --only <name> --force` to retry a Check and its dependencies.
- **A killed Run leaves `running…`.** SIGKILL (tool aborts send it), a crash, or power loss cannot post `interrupted`, so the Check stays pending on GitHub. Run `lapdog-ci checks` again: pending Checks rerun. Never post Commit Statuses by hand.
- **It waits its turn.** Runs serialize on a lock file — `~/.cache/lapdog.lock` by default; `$LAPDOG_LOCK` or `--lock` moves it, `--no-lock` skips the wait. Two worktrees running `lapdog-ci checks` at once run one after the other; Ctrl-C while waiting exits 130 without touching the other Run.

Run `lapdog-ci checks --help` for options, examples, and exit codes. The full behavior is in the [usage contract](https://github.com/lapdog-ci/lapdog-ci/blob/main/docs/context/usage.md).

In a repo without `lapdog.yml`, run its GitHub Actions workflow through `act` (`>= 0.2.99`) and Docker with `lapdog-ci checks --from-workflow .github/workflows/ci.yml`. Each runnable job posts `lapdog/<workflow file>/<job id>`, and jobs that need secrets, macOS/Windows runners, or exclude forks are reported as `not run` with their reason.

For one-off commands, use `lapdog-ci run --name <name> -- <argv...>` on a clean tree. Look up a result with `lapdog-ci run --name <name>`, or replay it with `lapdog-ci run --commit <ref> --name <name> --force`. When signed in (`lapdog-ci auth login`), fresh runs upload their record and output log unless `--no-upload` is passed.

To share a commit's results as a link, run `lapdog-ci share` (or `lapdog-ci share --commit <ref>`). When signed in, it reuses your live link for the commit and keeps its expiry; pass `--force` to create a new link.
