// Runs the skills' test cases and keeps the results in evals.json, so CI can
// refuse a skill whose tests haven't fully passed. CI itself can't run a model.
//
//   node scripts/evals.mjs --check       # verify only; runs nothing
//   node scripts/evals.mjs <skill>...    # run the cases with no full pass
//
// Options for a run:
//   --app claude|codex   one app only
//   --case <name>        one case only
//   --runs <number>      more than the minimum of 3
//   --all                also run the cases that already have a full pass
//   --retry              run a failed case again although nothing has changed
//
// Claude Code has a runner built in and Codex doesn't. For Codex, set
// CODEX_EVALS to a program that takes `<skill folder> --case <name> --runs <n>
// --json <file>`, runs the case that many times and writes
// {"<name>": {"passed": n, "runs": n}}.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const apps = ["claude", "codex"];
const minimumRuns = 3;
const casesAtOnce = 3;

// Ignored by git, so CI wouldn't have them.
const isStray = (path) =>
  path.startsWith("evals/results/") ||
  path
    .split("/")
    .some((part) => part === ".DS_Store" || part === "__pycache__");

const missingIsEmpty = (error) => {
  if (error.code === "ENOENT") return [];
  throw error;
};

async function folders(path) {
  const found = await readdir(path, { withFileTypes: true }).catch(
    missingIsEmpty,
  );
  return found
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

const allSkills = (skillsDir) => folders(skillsDir);

const allCases = async (skillDir) =>
  (await folders(join(skillDir, "evals"))).filter(
    (name) => !isStray(`evals/${name}/`),
  );

async function isWhole(skillDir, name) {
  const files = await skillFiles(join(skillDir, "evals", name));
  return (
    files.includes("prompt.md") &&
    files.includes("case.yaml") &&
    files.some((path) => /^graders\/[^/]+\.md$/.test(path))
  );
}

async function skillFiles(dir) {
  const found = await readdir(dir, { recursive: true, withFileTypes: true });
  return found
    .filter((entry) => !entry.isDirectory())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      if (!entry.isFile()) throw new Error(`${path}: a skill can't hold links`);
      return relative(dir, path).split(sep).join("/");
    })
    .sort();
}

// Changes with anything the case was tested against: the skill, the data its
// cases share and the case itself, but not the skill's other cases.
export async function caseFingerprint(skillDir, name) {
  const others = (await allCases(skillDir)).filter((other) => other !== name);
  const hash = createHash("sha256");
  for (const path of await skillFiles(skillDir)) {
    if (isStray(path)) continue;
    if (others.some((other) => path.startsWith(`evals/${other}/`))) continue;
    const content = await readFile(join(skillDir, path));
    hash.update(`${path}\0${content.length}\0`);
    hash.update(content);
  }
  return hash.digest("hex");
}

export function resultProblem(result, fingerprint) {
  if (!result) return "has never been run";
  if (result.fingerprint !== fingerprint) return "has changed since it was run";
  const { passed, runs } = result;
  if (!Number.isInteger(runs) || !Number.isInteger(passed)) {
    return "has a result that can't be read";
  }
  if (runs < minimumRuns) return `was run ${runs} times, not ${minimumRuns}`;
  if (passed !== runs) return `passed ${passed} of ${runs}`;
  return null;
}

async function readResults(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  const results = JSON.parse(text);
  if (results?.version !== 1 || typeof results.skills !== "object") {
    throw new Error(`${path}: expected version 1 and a skills map`);
  }
  return results.skills;
}

/**
 * What stops the check from passing. A gap with an `app` can be closed by
 * running the case; the others need a change to the files.
 */
export async function findGaps({ skillsDir, resultsPath, skills }) {
  const results = await readResults(resultsPath);
  const present = await allSkills(skillsDir);
  const gaps = [];
  for (const skill of skills ??
    new Set([...present, ...Object.keys(results)])) {
    const skillDir = join(skillsDir, skill);
    const cases = await allCases(skillDir);
    if (present.includes(skill) && cases.length === 0) {
      gaps.push({ skill, problem: "has no test cases" });
    }
    // Otherwise deleting a failing case would be a silent way past the check.
    for (const name of Object.keys(results[skill] ?? {})) {
      if (cases.includes(name)) continue;
      const problem =
        "was removed: if that's intended, delete its entry from evals.json " +
        "and say why in the pull request";
      gaps.push({ skill, name, problem });
    }
    for (const name of cases) {
      if (!(await isWhole(skillDir, name))) {
        const problem = "is missing its prompt, case.yaml or graders";
        gaps.push({ skill, name, problem });
        continue;
      }
      const fingerprint = await caseFingerprint(skillDir, name);
      for (const app of apps) {
        const result = results[skill]?.[name]?.[app];
        const problem = resultProblem(result, fingerprint);
        const failed = /^(passed|was run) /.test(problem ?? "");
        if (problem) gaps.push({ skill, name, app, problem, failed });
      }
    }
  }
  return gaps;
}

const describe = ({ skill, name, app, problem }) =>
  `${name ? `${skill}/${name}` : skill} ${problem}${app ? ` in ${app}` : ""}`;

/** What a command printed. A failed case also exits non-zero, so that says little. */
function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (text) => (output += text));
    }
    child.on("error", reject);
    child.on("close", () => resolve(output));
  });
}

/** Passes and runs for each case in a result file of `claude plugin eval`. */
export function readClaude(result) {
  return Object.fromEntries(
    result.cases.map(({ name, arms }) => {
      const passed = arms.with.filter(
        (each) =>
          each.passed &&
          !each.error &&
          !each.skippedPaidGraders &&
          each.graders.length > 0 &&
          each.graders.every((grader) => grader.passed),
      );
      return [name, { passed: passed.length, runs: arms.with.length }];
    }),
  );
}

/** One case's passes and runs in one app, and what the app printed. */
async function runCase(app, skillDir, name, runs) {
  const out = await mkdtemp(join(tmpdir(), "evals-"));
  const file = join(out, "result.json");
  let output = "";
  try {
    if (app === "claude") {
      output = await run(
        "claude",
        [
          ...["plugin", "eval", ".", "--trust-plugin", "--scaffold"],
          ...["--model", "opus", "--judge-model", "opus"],
          ...["--runs", String(runs), "-j", "3"],
          ...["--case", name, "--ablation", "none", "--no-publish"],
          ...["--output-dir", join(out, "report"), "--json", file],
        ],
        skillDir,
      );
      const result = JSON.parse(await readFile(file, "utf8"));
      return { ...readClaude(result)[name], output };
    }
    if (!process.env.CODEX_EVALS) throw new Error("CODEX_EVALS isn't set");
    output = await run(process.env.CODEX_EVALS, [
      ...[skillDir, "--case", name, "--runs", String(runs), "--json", file],
    ]);
    return { ...JSON.parse(await readFile(file, "utf8"))[name], output };
  } catch (error) {
    throw new Error(
      `no result from ${app}: ${error.message}\n${output.slice(-2000)}`,
      { cause: error },
    );
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

async function save(resultsPath, { skill, name, app }, result) {
  const skills = await readResults(resultsPath);
  skills[skill] ??= {};
  skills[skill][name] = { ...skills[skill][name], [app]: result };
  const sorted = (map) =>
    Object.fromEntries(
      Object.entries(map).sort(([a], [b]) => (a < b ? -1 : 1)),
    );
  skills[skill][name] = sorted(skills[skill][name]);
  skills[skill] = sorted(skills[skill]);
  await writeFile(
    resultsPath,
    `${JSON.stringify({ version: 1, skills: sorted(skills) }, null, 2)}\n`,
  );
}

/** Run cases a few at a time, saving each result, failed ones included. */
export async function record({
  skillsDir,
  resultsPath,
  todo,
  runs = minimumRuns,
  runner = runCase,
}) {
  const queue = [...todo];
  const errors = [];
  let saving = Promise.resolve();
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { skill, name, app } = next;
      const skillDir = join(skillsDir, skill);
      try {
        const fingerprint = await caseFingerprint(skillDir, name);
        const { output, ...counts } = await runner(app, skillDir, name, runs);
        if ((await caseFingerprint(skillDir, name)) !== fingerprint) {
          throw new Error("changed while it was being tested");
        }
        const date = new Date().toISOString().slice(0, 10);
        const { passed, runs: done } = counts;
        const result = { fingerprint, passed, runs: done, date };
        if (next.failed) result.retried = true;
        saving = saving.then(() => save(resultsPath, next, result));
        await saving;
        console.log(`${skill}/${name} in ${app}: ${passed} of ${done}`);
        if (passed !== done) console.log(output);
      } catch (error) {
        errors.push(`${skill}/${name} in ${app}: ${error.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: casesAtOnce }, work));
  if (errors.length > 0) throw new Error(errors.join("\n"));
}

async function main(args) {
  const options = { app: null, case: null, runs: String(minimumRuns) };
  const flags = new Set();
  const skills = [];
  while (args.length > 0) {
    const arg = args.shift();
    if (["--app", "--case", "--runs"].includes(arg)) {
      options[arg.slice(2)] = args.shift();
    } else if (["--all", "--check", "--retry"].includes(arg)) flags.add(arg);
    else skills.push(arg);
  }
  const paths = {
    skillsDir: join(root, "skills"),
    resultsPath: join(root, "evals.json"),
  };
  if (flags.has("--check")) {
    const gaps = await findGaps(paths);
    for (const gap of gaps) console.error(describe(gap));
    if (gaps.length > 0) {
      console.error(
        `\nEvery case needs to pass all of at least ${minimumRuns} runs in ` +
          "Claude and in Codex. See Validation in AGENTS.md.",
      );
      return 1;
    }
    console.log("Every case has a full pass in Claude and Codex");
    return 0;
  }
  const present = await allSkills(paths.skillsDir);
  const unknown = skills.filter((name) => !present.includes(name));
  if (unknown.length > 0) throw new Error(`no skill ${unknown.join(", ")}`);
  if (skills.length === 0) throw new Error("name at least one skill");
  if (options.app !== null && !apps.includes(options.app)) {
    throw new Error(`--app must be ${apps.join(" or ")}`);
  }
  const runs = Number(options.runs);
  if (!Number.isInteger(runs) || runs < minimumRuns) {
    throw new Error(`--runs must be ${minimumRuns} or more`);
  }
  const wanted = ({ name, app }) =>
    (options.case === null || options.case === name) &&
    (options.app === null || !app || options.app === app);
  const gaps = (await findGaps({ ...paths, skills })).filter(wanted);
  const failed = gaps.filter((gap) => gap.failed);
  if (failed.length > 0 && !flags.has("--retry")) {
    throw new Error(
      `${failed.map(describe).join("\n")}\n\nNothing has changed since, so ` +
        "find the cause and fix it. If it wasn't the skill or its test, such " +
        "as a lost connection, use --retry, which the saved result will show.",
    );
  }
  const todo = gaps.filter((gap) => gap.app);
  if (flags.has("--all")) {
    for (const skill of skills) {
      const skillDir = join(paths.skillsDir, skill);
      for (const name of await allCases(skillDir)) {
        for (const app of apps) {
          const known = gaps.some(
            (gap) =>
              gap.skill === skill &&
              gap.name === name &&
              (!gap.app || gap.app === app),
          );
          if (!known && wanted({ name, app })) todo.push({ skill, name, app });
        }
      }
    }
  }
  await record({ ...paths, todo, runs });
  const left = (await findGaps({ ...paths, skills })).filter(wanted);
  for (const gap of left) console.error(describe(gap));
  return left.length > 0 ? 1 : 0;
}

const invokedPath = process.argv[1]
  ? await realpath(process.argv[1]).catch(() => null)
  : null;

if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
