import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  caseFingerprint,
  findGaps,
  readClaude,
  record,
  resultProblem,
} from "../scripts/evals.mjs";

async function fixture(t, cases = ["loads"]) {
  const base = await mkdtemp(join(tmpdir(), "evals-test-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  const skillDir = join(base, "skills", "demo");
  const paths = {
    skillsDir: join(base, "skills"),
    resultsPath: join(base, "evals.json"),
  };
  const put = async (path, text) => {
    await mkdir(dirname(join(skillDir, path)), { recursive: true });
    await writeFile(join(skillDir, path), text);
  };
  await put("SKILL.md", "do it well");
  for (const name of cases) {
    await put(`evals/${name}/prompt.md`, "do it");
    await put(`evals/${name}/case.yaml`, `name: ${name}`);
    await put(`evals/${name}/graders/01.md`, "PASS if done");
  }
  const pass = async () => ({ passed: 3, runs: 3, output: "" });
  return {
    paths,
    skillDir,
    put,
    remove: (path) => rm(join(skillDir, path), { recursive: true }),
    results: async () =>
      JSON.parse(await readFile(paths.resultsPath, "utf8")).skills,
    gaps: async () =>
      (await findGaps(paths)).map((gap) =>
        [gap.name ?? gap.skill, gap.app ?? gap.problem].join(" "),
      ),
    run: async (runner = pass) => {
      const todo = (await findGaps(paths)).filter((gap) => gap.app);
      await record({ ...paths, todo, runner });
    },
  };
}

test("only a full pass of three or more current runs is accepted", () => {
  const full = { fingerprint: "a", passed: 3, runs: 3 };
  assert.equal(resultProblem(full, "a"), null);
  assert.equal(resultProblem({ ...full, passed: 6, runs: 6 }, "a"), null);
  for (const bad of [
    undefined,
    { ...full, fingerprint: "b" },
    { ...full, passed: 2 },
    { ...full, passed: 4 },
    { ...full, passed: 1, runs: 1 },
    { ...full, passed: 0, runs: 0 },
    { ...full, passed: "3" },
    { fingerprint: "a", passed: 3 },
    { fingerprint: "a" },
  ]) {
    assert.notEqual(resultProblem(bad, "a"), null, JSON.stringify(bad));
  }
});

test("each case needs a full pass in both apps", async (t) => {
  const { gaps, run } = await fixture(t);
  assert.deepEqual(await gaps(), ["loads claude", "loads codex"]);
  await run(async (app) => ({
    passed: app === "claude" ? 3 : 2,
    runs: 3,
    output: "",
  }));
  assert.deepEqual(await gaps(), ["loads codex"]);
  await run();
  assert.deepEqual(await gaps(), []);
});

test("a change needs the tests it touches run again", async (t) => {
  const { gaps, put, run } = await fixture(t, ["loads", "stays-out"]);
  await run();
  await put("evals/loads/graders/01.md", "PASS if done well");
  assert.deepEqual(await gaps(), ["loads claude", "loads codex"]);
  await run();
  await put("SKILL.md", "do it better");
  assert.equal((await gaps()).length, 4);
  await run();
  await put("evals/shared.json", "{}");
  assert.equal((await gaps()).length, 4);
});

test("a removed case is a gap until its result is deleted", async (t) => {
  const { gaps, paths, remove, results, run } = await fixture(t, [
    "loads",
    "stays-out",
  ]);
  await run();
  await remove("evals/stays-out");
  assert.match((await gaps()).join(), /^stays-out was removed/);
  await run();
  assert.match((await gaps()).join(), /^stays-out was removed/);
  const skills = await results();
  delete skills.demo["stays-out"];
  await writeFile(paths.resultsPath, JSON.stringify({ version: 1, skills }));
  assert.deepEqual(await gaps(), []);
});

test("a skill with no cases, or no longer there, is a gap", async (t) => {
  const { gaps, remove, run } = await fixture(t);
  await run();
  await remove("evals");
  const found = await gaps();
  assert.ok(found.includes("demo has no test cases"));
  assert.match(found.join(), /loads was removed/);
  await remove(".");
  assert.match((await gaps()).join(), /^loads was removed/);
});

test("a case without its prompt, case.yaml or graders is a gap", async (t) => {
  const { gaps, put, remove, run } = await fixture(t);
  await run();
  await put("evals/new/prompt.md", "do it");
  assert.match((await gaps()).join(), /^new is missing/);
  await remove("evals/new");
  await remove("evals/loads/graders");
  assert.match((await gaps()).join(), /^loads is missing/);
});

test("files that git ignores don't count", async (t) => {
  const { gaps, put, run } = await fixture(t);
  await run();
  await put(".DS_Store", "x");
  await put("evals/results/one/report.html", "x");
  await put("scripts/__pycache__/a.pyc", "x");
  assert.deepEqual(await gaps(), []);
});

test("a failed case run again unchanged is marked as retried", async (t) => {
  const { results, run } = await fixture(t);
  await run(async () => ({ passed: 2, runs: 3, output: "" }));
  await run();
  assert.equal((await results()).demo.loads.codex.retried, true);
});

test("the fingerprint can't be fooled by moving text between files", async (t) => {
  const { put, remove, skillDir } = await fixture(t);
  await put("a", "bc");
  const before = await caseFingerprint(skillDir, "loads");
  await remove("a");
  await put("ab", "c");
  assert.notEqual(await caseFingerprint(skillDir, "loads"), before);
});

test("a case that changes while it runs is not saved", async (t) => {
  const { gaps, put, run } = await fixture(t);
  await assert.rejects(
    run(async () => {
      await put("SKILL.md", String(Math.random()));
      return { passed: 3, runs: 3, output: "" };
    }),
    /changed while it was being tested/,
  );
  assert.equal((await gaps()).length, 2);
});

test("a Claude run counts only when every grader ran and passed", () => {
  const good = { passed: true, error: null, graders: [{ passed: true }] };
  const runs = [
    good,
    { ...good, passed: false },
    { ...good, error: "timed out" },
    { ...good, skippedPaidGraders: true },
    { ...good, graders: [{ passed: true }, { passed: false }] },
    { ...good, graders: [] },
  ];
  assert.deepEqual(
    readClaude({ cases: [{ name: "loads", arms: { with: runs } }] }),
    { loads: { passed: 1, runs: 6 } },
  );
});
