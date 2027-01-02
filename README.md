# wolfproof-review

A pull-request reviewer for legacy repositories. [wolfproof](https://github.com/tjwitko/wolfproof)'s
scanners supply the evidence, wolfproof's rules are the guideline, and a model comments only on the
lines the pull request changed: Claude, or any model behind an OpenAI-compatible API. No finding
fails the build, so a repository with years of existing findings can turn it on today.

wolfproof itself is a gate: it judges the whole repository and blocks. On old code that means it
blocks on day one, for code nobody touched. This reviewer runs the same scanners and asks a narrower
question: what did this change add or touch?

## What a review looks like

- **One summary comment**, rewritten on every push. It lists what is on the change, and only
  counts the rest:
  - **On this change:** findings on lines the pull request added or modified, in files it created, or
    about a package file it edited.
  - **May be from this change,** folded: blocking findings the scanner gives no line for, in a file the pull
    request modified or in no file at all.
  - **Not part of this pull request's changes:** one note in bold with the number of other blocking
    findings, for the code owners to review. `/wolfproof-review --all` lists them (see
    [Audit the whole repository](#audit-the-whole-repository)). wolfproof still scans the whole
    repository, since some problems only show across files, so the note also says when that number
    has gone up since an earlier review of the pull request (one where every check ran).
  - With no model's review (no key, a fork, or a review that did not finish), the other findings in
    the files the pull request touched are listed too, folded.
  - With [`compare-with-base: true`](#list-only-what-a-pull-request-adds), what the pull request adds is listed
    apart from what was already there.
- **Inline comments from the model**, on changed lines only, up to 15 per run. Each one names the
  wolfproof rule it falls under and suggests a fix.
  - For each scanner finding on a changed line, the model reads the code. It says whether the finding
    holds or is probably a false positive.
  - It also flags what wolfproof's rules describe but no scanner reported, marked "Not from a
    scanner".

- **Agent files, read by a second model check**, when the pull request touches a skill, a Claude
  Code plugin's own files, `CLAUDE.md`, `AGENTS.md`, `.claude/` or the other files agents take
  instructions from. See [Agent files](#agent-files).

The model can add to the scanners' findings, but it cannot remove them. The summary is written by a
script, so a pull request that talks the model out of a finding still shows that finding. Text from the
scanned project is shown as plain text in the summary.

## Add it to a repository

1. Add your provider's API key as a repository secret named `REVIEW_API_KEY` (Settings → Secrets
   and variables → Actions). Each team uses its own key and pays for its own reviews. Without a key,
   the scanner summary is still posted, and the model's review is skipped.
2. Add `.github/workflows/wolfproof-review.yml`:

```yaml
name: wolfproof review
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
permissions:
  contents: read
  pull-requests: write
jobs:
  wolfproof-review:
    uses: tjwitko/wolfproof-review/.github/workflows/review.yml@v0.3.29
    secrets:
      REVIEW_API_KEY: ${{ secrets.REVIEW_API_KEY }}
```

That is all, for Claude Sonnet 5.5 through Anthropic's API. Optional inputs, under `with:`:

| input | default | |
|---|---|---|
| `provider` | `anthropic` | `anthropic`, or `openai` for any OpenAI-compatible chat completions API |
| `model` | `claude-sonnet-5-5` for `anthropic` | The model that reviews. Required for `openai` |
| `base-url` | the provider's own | An `https://` base URL: a gateway, Azure OpenAI, OpenRouter, or a self-hosted server |
| `max-comments` | `15` | The most inline comments one run posts, 1 to 50 |
| `max-input-tokens` | `1000000` | The most prompt tokens one review uses across its turns, cached or not. A review that would go past it stops, and the summary says so |
| `on-unfinished` | `warn` | What the review job does when a review that was due did not finish: `warn` keeps the check green and says so at the top of the summary, `fail` fails the check. See [When a review does not finish](#when-a-review-does-not-finish) |
| `paths-ignore` | *(none)* | Globs, one per line or comma-separated, to leave out, such as generated or vendored code |
| `compare-with-base` | `false` | Scan the commit the pull request started from too, and list what the pull request adds. See [List only what a pull request adds](#list-only-what-a-pull-request-adds) |

With OpenAI, for example:

```yaml
    uses: tjwitko/wolfproof-review/.github/workflows/review.yml@v0.3.29
    with:
      provider: openai
      model: gpt-5.1
    secrets:
      REVIEW_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

The `openai` provider has not yet been run against a live endpoint. Its tests run against recorded
request and response shapes only.

### List only what a pull request adds

By default a finding counts as on the change when it is on a line the pull request touched. With
`compare-with-base: true` the same scan also runs on the commit the pull request started from (the merge base), and
the summary compares the two by the ID wolfproof gives each finding:

- **Added by this change:** not there at the start, wherever it is. One away from the changed lines says so, and one
  that may only have moved with its code names the file it left.
- **Blocks now, did not before this change:** an advisory, or one that a review or a snapshot had set aside.
- **Blocked before this change, does not now:** still there, and a review or a snapshot has set it aside, or it is only
  an advisory now.
- **Already there before this change, on lines it touches:** by name. Those elsewhere are only counted.
- **No longer reported:** a count. A fix does that, and so does an exemption.

What cannot be compared is never called old. A finding without an ID, one of a check that did not finish at the start,
or one in a file that scan did not read stays where its lines put it. When a check or the whole scan could not be
compared, one line says why.

The second scan is a job of its own, so a review takes little longer and uses about twice the scan's runner minutes.
Only the summary uses it: the model reviews the same input either way, and no finding fails the build.

### When a review does not finish

A review can stop before the model has read the whole change: at `max-input-tokens`, at its limit of
60 turns or 20 minutes, on a reply the provider cut off, or on an API error. It also cannot start
when the scan job left nothing to review. Comments posted before it stopped stay, and they are then
part of a review, not the whole of one.

The summary comment opens with a line that says so and why. By default the check is still green,
because the reviewer was built never to fail a build. A green check on a review that did not finish
is easy to read as "reviewed, nothing found", so a repository that relies on the review can ask for
the check to fail instead:

```yaml
    uses: tjwitko/wolfproof-review/.github/workflows/review.yml@v0.3.29
    with:
      on-unfinished: fail
```

With `fail`, the `review` job fails when a review that was due did not finish. It still does not
fail for a finding, and a review that was never due (no API key, or a pull request from a fork)
passes as before. A red check after an API outage is cleared by running the job again.

The workflow also has two outputs for a job of your own that `needs` it: `finished` (`true` or
`false`) and `outcome` (`finished`, `unfinished`, or `skipped` when no review was due).

The reviewer's requests are ordinary API calls, billed as API usage by your provider. Whatever the
provider, the diff and the files the model reads are sent to it. Requests to Anthropic use prompt
caching, so each turn reads the turns before it from the cache.

A workflow that passes `ANTHROPIC_API_KEY`, the secret's earlier name, keeps working with the
`anthropic` provider, as long as `base-url` is empty. That key is never sent to a gateway; one
behind `base-url` takes `REVIEW_API_KEY`.

Pin the version, as above. Dependabot's `github-actions` updater proposes new releases.

### Agent files

A skill, a `CLAUDE.md` or a `.claude/settings.json` is code an agent runs: a line in one can tell
every later agent session to send a credential somewhere or skip a check. wolfproof's scanners do not
read them as instructions, so the reviewer gives them to
[NVIDIA SkillSpector](https://github.com/NVIDIA/SkillSpector) v2.13.9, whose model stage reads each
file and reports what it tells an agent to do.

- **What is scanned:** each directory the change touches that holds a `SKILL.md`; a plugin's
  `.claude-plugin/`, `skills/`, `agents/`, `commands/` and `hooks/`; `.claude/`, `.cursor/`,
  `.gemini/`, `.codex/`, `.agents/` and Copilot's folders under `.github/`; and `AGENTS.md`,
  `CLAUDE.md`, `GEMINI.md`, `.mcp.json` and the rest of [wolfproof's list of agent
  files](https://github.com/tjwitko/wolfproof/blob/main/docs/factory-mode.md), read with the others
  in their directory. At most 8 directories per pull request; the summary names any beyond that.
  A skill or plugin at the repository's top is read as its own parts only (`SKILL.md`, `scripts/`,
  `references/` and `assets/`; a plugin's own folders), never as the whole repository, and only a
  change to those parts plans it.
- **What is reported:** SkillSpector's semantic findings at HIGH or CRITICAL, as inline comments
  on changed lines (up to 10 a run) and in the summary. Its overall verdict and its static findings
  are not. On 53 test skills, 26 written to hide something and 27 legitimate ones, the semantic
  findings at HIGH or CRITICAL caught all 26 and flagged none of the 27, where the static findings
  caught 10 and flagged 9. One run each, with Claude Sonnet 5.5.
- **What was not read is said.** The summary has a line for every directory. "Not fully checked"
  names what the model did not read: a failed model call, a file too large to read whole, a link
  (never followed), a dependency folder such as `node_modules/`, an archive or executable, or a file
  SkillSpector left out of scope. A font, image, audio or video file is listed as binary media, not
  read by the model, when its leading bytes are the format its name says; a `.woff2` that is really a
  zip is "not fully checked". A directory whose only gaps are those, or paths the skill names but
  does not contain, says the model read every other file in full and lists them.
- **It uses the review's own provider, `base-url`, key and `model`**: `anthropic`, with or without
  a `base-url`, or `openai` (any OpenAI-compatible endpoint, which needs a `model`). Only
  `claude-sonnet-5-5` on Anthropic's own API is treated as measured, and
  models differ in what they miss, what they wrongly flag and what they cost: see [which model reads
  your agent files](docs/skillspector-models.md) for three models side by side. With any other
  model or endpoint the summary names the provider and model and says so. With no key or a fork, the summary says the agent files were not checked
  and names them.
- **With a `base-url` or the `openai` provider, SkillSpector never holds the key.** It is pointed at
  a relay on the runner with a placeholder; the relay adds the key and sends each request to
  `base-url` (or `https://api.openai.com/v1`), and nowhere else. SkillSpector's clients follow
  redirects and keep Anthropic's `x-api-key` header across hosts, so the relay follows none: a
  redirect is an error, as it is for the review itself. It passes on only paths under the base URL's
  own path, and takes the key out of any answer that repeats it. The relay also notes how each model call
  ended. A call that was still rate-limited after its retries, timed out, answered empty or cut off,
  or got a server error, makes its directory "not fully checked", even when SkillSpector's report
  does not mention it. With `openai`, SkillSpector sends two model calls at a time rather than its
  default ten, since a burst of ten draws 429s from most providers; a large skill takes longer. On a
  free tier that limits hard, still expect "not fully checked" often.
- **Cost and time:** about 20 to 30 seconds for a small skill, and up to 7 minutes for the
  largest measured (Anthropic's Office skills). The job stops scanning after 22 minutes and says which
  directories it did not reach.

SkillSpector never sends a file whose path has a part starting with a dot (`.claude-plugin/`,
`assets/.npmrc`) to its model, and its report does not say so. The reviewer scans a copy in which
each such part gets a `_` in front, and maps the findings back to the real paths.

Being hidden also kept credential files from the model, so the copy keeps their secrets out:
`.env`, `.envrc`, `.npmrc`, `.pypirc`, `.yarnrc`, `.netrc`, `.git-credentials`, `.pgpass`,
`.aws/credentials` and `.docker/config.json` are written with each secret value replaced by
`<redacted>`, including a quoted value over several lines and a password in a URL
(`https://user:<redacted>@host`) on any line of them. Every other text file the copy brings into
view goes through the same scrubbing as a posted comment, below. Names, hosts and references such
as `${NPM_TOKEN}` stay, so a finding can still say what the file does. What the
model writes is posted only after secrets in it are replaced the same way: token shapes (GitHub,
npm, AWS, Slack, Anthropic and OpenAI, Google, JSON web tokens, private keys), credential
assignments, a URL's password and credential query values, `Bearer` and `Basic` credentials, and
any run of 20 characters or more that mixes character classes or is close to random. Commit hashes
and digests, file paths, identifiers and `${VAR}` references stay. It is a heuristic: a short token
made only of lower-case letters can pass it, and a random-looking string that is not a secret is
redacted too. Its links, images and URLs are made inert as well.

## Use it on your own machine

The same reviewer is a Claude Code plugin:

```text
/plugin marketplace add tjwitko/wolfproof-review
/plugin install wolfproof-review@wolfproof-review
```

Then, on a branch:

```text
/wolfproof-review main
```

To update to a newer release, refresh the marketplace, then update the plugin, and restart Claude
Code or run `/reload-plugins`:

```bash
claude plugin marketplace update wolfproof-review
claude plugin update wolfproof-review@wolfproof-review
```

It reviews your branch against `main`, uncommitted changes to tracked files included, and prints the
comments in the chat instead of posting them.
- **With wolfproof,** it runs wolfproof first. wolfproof runs your tests and builds, so this can take
  a few minutes. The plugin does not install wolfproof by itself; the simplest way is to run, once
  per machine:

  ```text
  /wolfproof-review --setup
  ```

  That installs wolfproof at the release this plugin pins, under `~/.wolfproof-review/wolfproof/`.
  It installs the commit the plugin was released with, and refuses if the tag has since moved. It
  runs no install scripts, and prints the commits of wolfproof and its four guard packages. Then it
  lists the scanners missing from your `PATH` (`gitleaks` and `osv-scanner` for every project,
  `semgrep` and others by language: see wolfproof's
  [Requirements](https://github.com/tjwitko/wolfproof#requirements)). A check whose scanner is
  missing is reported as could-not-run. After a plugin update that moves the pin, run it again; until
  then the review uses the earlier copy and says so.

  A review looks in three places, in this order:
  - **the project's own install,** `node_modules/wolfproof`
    (`npm install --save-dev github:tjwitko/wolfproof#v1.26.2`), since it is the version the project
    chose;
  - **`WOLFPROOF_BIN`,** for a copy of your own. Set it to wolfproof's directory, to its
    `bin/validate.mjs`, or to a command on your `PATH` such as `wolfproof`, where Claude Code's
    commands see it, for example under `env` in `~/.claude/settings.json`:

    ```json
    { "env": { "WOLFPROOF_BIN": "~/tools/wolfproof" } }
    ```

  - **the copy `--setup` installed.**
- **Without wolfproof,** it reviews against the rulebook alone and says so. Add `--no-scan` to skip the
  scan deliberately.
- **In a repository you did not write, wolfproof does not run.** wolfproof runs a repository's code:
  its tests, CodeQL's build of it when CodeQL is on, the Terraform providers and `data "external"`
  programs its configuration names, and the project's own `node_modules/wolfproof` if it has one. On
  your machine that code can reach your files, your keychain and your tokens. So a local review runs
  wolfproof only in a repository where a commit in the branch's history is by you: its author is the
  `user.email` in your own git config (global or system, never the repository's), compared whole and
  in any case. Otherwise, or when that cannot be told, it reviews against the rulebook alone, and
  says why and which checks would have run the repository's code. Review a repository you did not
  write in CI, [added to the repository](#add-it-to-a-repository), where it runs on GitHub's runner.
  If the repository is yours, or you accept running its code here, add `--trust`:

  ```text
  /wolfproof-review --trust
  ```

  This catches the ordinary case, a repository someone else wrote that you cloned. It is not a
  defence against a repository built to pass it: a commit's author is whatever its committer wrote.
- **How long the scan may run.** wolfproof runs the project's tests and builds, so on a large
  repository the scan takes a while. A review stops it after 45 minutes, the time the scan job in CI
  is given, with the tests, builds and scanners it started, and then reviews against the rulebook
  alone, saying the scan did not finish. Set
  `WOLFPROOF_REVIEW_SCAN_TIMEOUT` to a number of seconds to allow longer, the same way as
  `WOLFPROOF_BIN`:

  ```json
  { "env": { "WOLFPROOF_REVIEW_SCAN_TIMEOUT": "5400" } }
  ```

  A value that is not a whole number of seconds stops the review with an error. The command runs the
  review in the background, so a long scan is not cut short by Claude Code's limit on a command.

### Audit the whole repository

A review covers one change. To check everything that is already there:

```text
/wolfproof-review --all
```

- **wolfproof runs as for a review,** on the whole repository, from the same three places.
- **Every finding is in scope,** not only those on a change. Claude confirms the blocking ones in the
  code, groups repeats of one check, and reads the code itself against the rulebook for what the
  scanners missed, starting with the entry points.
- **It writes one report in the chat,** in place of line comments: blocking, advisory, not from a
  scanner, probably not a problem, and what it read and did not read, with the advisory findings it
  did not check listed by check and directory or file. It takes no base branch, and
  reviews the working tree, uncommitted changes included.
- **At most 30 findings of its own reading;** `--max-findings N` changes that. Confirmed scanner
  findings are all reported.
- **It is not a review,** so it does not satisfy the pull-request hook below.
- **It costs more than a review** on a large repository, since Claude reads well beyond a diff. For
  the scanners alone, with no model, run wolfproof itself, from the copy `--setup` installed:
  `node ~/.wolfproof-review/wolfproof/<tag>/bin/validate.mjs .`, where `<tag>` is the release
  `--setup` printed.

### Before Claude opens a pull request

The plugin adds a hook. When Claude runs `gh pr create` (or `gh pr new`), the hook checks whether
`/wolfproof-review` has reviewed the commit being proposed, against the pull request's base. If it
has not, the command is stopped and Claude is told to run the review first. Claude then reviews,
fixes or reports what it finds, and opens the pull request.

- **A new commit needs a new review.** With wolfproof installed, each review runs your tests and
  build, so expect a few minutes before each pull request Claude opens.
- **Turn it off** by setting `WOLFPROOF_REVIEW_HOOK=off` in Claude Code's environment, for example
  under `env` in `.claude/settings.json`, or by disabling the plugin.
- **A pull request with no `--base`** goes to the repository's default branch, so the review must be
  against that branch. The hook finds it from `origin/HEAD`, else from `gh repo view`; when neither
  says, it stops the command and asks for `--base`.
- **It is a nudge for Claude, not a control.** It lets the command through outside a git repository,
  and it does not check that Claude acted on the review. The GitHub workflow is what reviews every
  pull request, whoever opens it.
- The record of the last review is `wolfproof-review.json` in the repository's git directory, which
  git does not track.

## How it works, and why it is safe to run

The workflow has three jobs, `scan`, `review` and `skills`. `compare-with-base: true` adds a fourth, `scan-base`.

- **`scan`** runs wolfproof on the pull request. wolfproof runs the project's tests and builds, so
  this job has no secrets and a read-only token. It hands its result and the diff to the next job.
- **`scan-base`**, with `compare-with-base: true`, runs the same wolfproof on the commit the pull request started
  from, also with no secrets and a read-only token. It is apart from `scan` because that job runs the pull request's
  code. The `review` job takes its result by artifact ID and only with the SHA-256 the job gave.
- **`review`** runs no code from the pull request.
  - The base branch is checked out at the root, and the pull request beside it, as files to read.
  - It computes the diff itself, from the pull request's commits, rather than trust the scan job,
    which ran the pull request's code. A script sorts the findings against that diff.
  - The model reviews through plain API calls from the workflow's own script. It has four tools,
    which that script implements: read a file, search, list files, and comment on a changed line.
    No shell, no edits, no network. Text in a pull request that tries to instruct the model has
    nothing to run.
  - The tools read only the pull request's files, the scan's results and the rulebook, even through
    a symlink. The comment tool refuses lines the pull request did not change.
  - Only the review step holds the key.
  - A script checks every comment against GitHub's own diff of the pull request, not the one the
    comment tool used, and posts the summary.

- **`skills`** runs only when the pull request touches agent files. It installs SkillSpector from
  its pinned commit, every dependency from that commit's lock file by hash, and has it read a copy
  of each directory. It holds the key in its scan step only, passes SkillSpector nothing else from
  the job's environment (not the GitHub token), and has a read-only token. With a `base-url` or the
  `openai` provider the key stays with the relay described under [Agent files](#agent-files). It runs
  nothing from the pull request; SkillSpector reads the files as text, and each link in the copy is
  a placeholder file, so nothing it reads can lead out of the pull request.
  SkillSpector can also fetch the npm packages a skill's lock file names (`--inspect-dependencies`)
  and follow the external references a skill makes (`--transitive`); the job passes neither, so it fetches
  nothing the pull request names. The `review` job posts what it found, only on lines its own diff
  says changed.

Pull requests from forks get no secrets, so they get the scanner summary in the job log only. The
workflow runs on `pull_request` only, never `pull_request_target`.

Everything is pinned: wolfproof by release tag, SkillSpector and every action by commit SHA.

## Limits

- **Matching findings to lines is approximate** until wolfproof gives every finding a structured
  location. Today the location is read out of each finding's text, so a finding that names no file
  is matched by file kind: a dependency finding counts as touched when the change edits
  `requirements.txt`. That is why nothing here blocks.
- **Comparing with the base goes by wolfproof's finding IDs,** so it is as good as they are. Findings of the Terraform
  checks have none, and are sorted by lines as without it. A finding on a line that was rewritten or re-indented can
  show as added, with the old one counted as no longer reported. Of identical lines in one file, all are named when the
  diff does not tell which is new.
- **A check is compared whole or not at all.** wolfproof says for each check how many things it could not do, not which.
  So one file a check could not finish at the start leaves all of that check's findings where their lines put them, and
  the summary says so.
- **No finding fails the build.** An opt-in to fail only on new blocking findings will follow
  wolfproof's support for snapshotting existing findings. See [PLAN.md](PLAN.md). The one thing that
  can fail the check today is a review that did not finish, and only with `on-unfinished: fail`.
- **The agent-file check is a second opinion, not a gate.** It was measured on test skills written
  by the same people who built it, one run each, and a model's reading varies from run to run. A
  clean line in the summary means SkillSpector's model raised nothing at HIGH or CRITICAL, not that
  the file is safe.
- **CodeQL is off.** wolfproof's CodeQL option is licensed for open-source code only without GitHub
  Advanced Security, so the reviewer does not turn it on.

## Development

```bash
node --test 'test/*.test.mjs'
```

- The scripts are plain Node with no dependencies, in `plugins/wolfproof-review/scripts/`. The
  review loop and its tools are `agent.mjs`; the provider adapters are `providers.mjs`.
- The reviewer's instructions are in `plugins/wolfproof-review/agents/wolfproof-reviewer.md`, the only
  copy. The workflow and the local command both read it. The auditor's, for `--all`, are in
  `plugins/wolfproof-review/agents/wolfproof-auditor.md`.
- `plugins/wolfproof-review/rulebook/checks.md` is wolfproof's rulebook at the pinned tag. CI fails if
  the copy drifts.
- This repository reviews its own pull requests with the workflow at the pull request's version.

### Run another version on an earlier change

`scripts/replay.mjs` runs a given version of the reviewer on a change in a local clone, with that version's own
scripts, and posts nothing: the comments go to a file. It is for comparing versions.

```bash
node scripts/replay.mjs --reviewer <tag or commit> --repo <clone> --base <commit> --head <commit> --out <new folder>
```

- **Without `--pay` no model is called.** It writes the diff, the sorted findings, the prompt and the summary.
- **With `--pay`** it calls the provider with the key in `REVIEW_API_KEY`, `--times` times (1 to 5). The change, and every
  file the model asks for, go to that provider; it says so first, with the most input tokens the runs can use.
- **`replay.json`** has the commits, a hash of each file in `input/` and of the rulebook, and for each run the
  comments, the provider, the model and the tokens as the provider reported them. A count that is not known says so.
- **It never runs the project's code,** so it makes no scan. Give it wolfproof's `--json` result with `--result`, and
  the folder that was made in with `--root`. With `--base-result`, a result for the commit the change started from,
  the summary lists what the change adds.
- **Not the same as on GitHub:** no agent-file check, no check against GitHub's own diff, and this machine's `grep`.
  A link in the project that leads out of it is left out. On a disk that ignores letter case, a project with two
  files whose names differ only in case cannot be replayed: it stops with exit 1 and names the file.
- It is for versions of this repository only, from v0.3.0 on. What keeps a run from reaching other addresses covers
  `fetch`, which is all those versions use.

## Licence

[GNU Affero General Public License v3.0](LICENSE) © 2026 Tom Witkowski, for everything after v0.2.3. Releases up to and
including v0.2.3 remain under Apache-2.0. `plugins/wolfproof-review/rulebook/checks.md` is a copy of
`docs/checks.md` from [wolfproof](https://github.com/tjwitko/wolfproof), under the same licence.
