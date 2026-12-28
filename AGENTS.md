# AGENTS.md

Conventions for agents editing this skills repository.

## Layout

- Put one skill in each `skills/<name>/` directory, with a `SKILL.md` and
  optional `references/` directory.
- Skills follow the [Agent Skills specification](https://agentskills.io/specification.md).
- Frontmatter begins with `name`, then `description`, whose text must include
  "Use when". `metadata` values must be strings only.

## Validation

Before every commit, run:

```sh
npx prettier@3.10.3 --check .
npx skill-check@1.2.0 check ./skills --no-security-scan --strict
node --test tests/*.test.mjs
python3 -I -m py_compile skills/elron/scripts/elron.py
node scripts/evals.mjs --check
```

CI (`.github/workflows/ci.yml`) runs the same five commands on every pull
request, and the `main` ruleset requires that `check` job. CI sets
`NPM_CONFIG_MIN_RELEASE_AGE=7`, so `npx` skips any release younger than seven
days; pin a tool only to a version at least that old.

The last command accepts a skill only when every case in its `evals/` has passed
every one of at least three runs in both Claude and Codex since it, or the skill,
last changed. The cases call a model, so CI can't run them: it reads the results
saved in `evals.json`. Save them with `node scripts/evals.mjs <skill>`; the top of
that script explains its options and what it needs for Codex.

- When a case fails, fix the skill, or the test if the test is wrong. Don't run
  it again hoping for a pass, loosen a check to get one, or edit `evals.json` by
  hand, except to delete the entry of a case you meant to remove.
- Codex has no runner of its own for these cases, so running only Claude is fine
  for a contributor. Open the pull request and say so: the check stays red until
  the maintainer adds the Codex results.
- Files that several cases share go directly in `evals/`, like
  `letterboxd-diary`'s `feed.xml`. Every folder there has to be a case.

Fix formatting with `npx prettier@3.10.3 --write .`. Code fences are left as
written (`embeddedLanguageFormatting: off` in `.prettierrc`).

- A skill body must stay within 500 lines and 5,000 words.
- Every local reference link must resolve. Do not use `#anchor` targets.

## Merging and repo hygiene

- **Only the maintainer merges.** The `main` ruleset restricts updates to the
  maintainer (see [`.github/rulesets/README.md`](./.github/rulesets/README.md)).
  Agents open pull requests and get them green; they never merge or enable
  auto-merge.
- **This repo is public, so everything written here is published.** Files,
  commits, branch names, pull request titles and descriptions, and comments
  must not mention the maintainer's private repositories, internal tooling,
  automation, or plans. Describe the change itself and nothing about where it
  came from.

## Style

- Wrap prose at roughly 80 columns; Prettier normalises the rest.
- Keep skill bodies to plain HTML, CSS and DOM unless a skill explicitly
  concerns a particular tool.
- Give every external rule a `Source:` tail and an entry in
  `references/sources.md`.
- Record an OS build and date with device-verified findings.

## Keeping skills current

- When present, a skill's `references/maintenance.md` is its procedure for
  amending the skill.
- Bump `metadata.version` for every content change.
- When a change affects how a skill loads or answers, add or update its cases in
  `skills/<name>/evals/`; `letterboxd-diary` shows the layout.
- Pull requests from copies in other repositories are welcome. Keep each PR
  to one finding.

## Adding a skill

1. Copy its complete folder into `skills/`.
2. Add test cases in its `evals/` folder.
3. Add a Reference bullet to the README: `[**name**](./skills/name/SKILL.md) — <Gerund> …`,
   one clause, no full stop.
4. Run the validation commands above and commit the change.

`CLAUDE.md` contains `@AGENTS.md`; keep this file as the one source of truth.
