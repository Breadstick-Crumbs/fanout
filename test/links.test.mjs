// Linked repos: two throwaway repos standing in for an extractor (etl) that writes a payload and a tools repo
// (tss) whose schema accepts it, each with a session in its own worktree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { judgePrompt } from "../skills/fanout/claims.mjs";
import { fillCheck } from "../skills/fanout/links.mjs";

const FANOUT = join(import.meta.dirname, "../skills/fanout/fanout.mjs");
const dir = mkdtempSync(join(tmpdir(), "fanout-links-"));
// A fake claude for the same-work check (as in claims.test.mjs; names here may carry a repo: etl:payload).
const judgeLog = join(dir, "judge.jsonl"), fake = join(dir, "judge.mjs"), noCodex = join(dir, "no-codex.mjs");
writeFileSync(fake, `
import { readFileSync, appendFileSync } from "node:fs";
if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
const p = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(judgeLog)}, JSON.stringify({ p }) + "\\n");
const task = p.match(/^New task: (.*)$/m)[1], w = process.env.FAKE_SAME_IF;
const sessions = [...p.matchAll(/^- ([\\w.:-]+)(?: \\(repository [\\w.-]+\\))?: (.*)$/gm)].map(([, name, t]) => ({ name, reason: "r", same: !!w && task.includes(w) && t.includes(w) }));
console.log(JSON.stringify({ result: JSON.stringify({ sessions }), total_cost_usd: 0.01 }));
`);
writeFileSync(noCodex, "process.exit(1);");

let n = 0;
// Each test gets its own links file and its own pair of repos.
function setup() {
  const links = join(dir, `links-${++n}.json`);
  const env = (extra = {}) => ({ ...process.env, FANOUT_LINKS: links, FANOUT_CLAUDE_BIN: `node "${fake}"`, FANOUT_CODEX_BIN: `node "${noCodex}"`, FAKE_SAME_IF: "", FANOUT_CLAIM_JUDGE: "off", ...extra });
  const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const repo = (name, files, branch) => {
    const r = join(dir, `${name}-${n}`);
    execFileSync("git", ["init", "-q", "-b", "main", r]);
    g(r, "config", "user.email", "t@t"); g(r, "config", "user.name", "t");
    for (const [f, c] of Object.entries(files)) writeFileSync(join(r, f), c);
    g(r, "add", "-A"); g(r, "commit", "-qm", "init");
    const wt = `${r}-${branch}`;
    g(r, "worktree", "add", "-q", "-b", branch, wt);
    return { root: r, wt };
  };
  const etl = repo("etl", { "payload.json": JSON.stringify({ fields: { area: 10, floors: 2 } }), "notes.md": "x\n" }, "rename");
  const tss = repo("tss", {
    "schema.json": JSON.stringify({ allowed: ["area", "floors"] }),
    // The contract check: every field etl's payload sends must be one tss accepts.
    "check.mjs": `import { readFileSync } from "node:fs";
const allowed = JSON.parse(readFileSync(new URL("./schema.json", import.meta.url), "utf8")).allowed;
const bad = Object.keys(JSON.parse(readFileSync(process.argv[2], "utf8")).fields).filter((f) => !allowed.includes(f));
if (bad.length) { console.log("not ok - fields tss doesn't accept: " + bad.join(", ")); process.exit(1); }
console.log("ok - payload fits the schema");
`,
  }, "tool");
  const fan = (cwd, args, extra) => spawnSync(process.execPath, [FANOUT, ...args], { cwd, encoding: "utf8", env: env(extra) });
  const hook = (cwd, extra) => {
    const r = spawnSync(process.execPath, [FANOUT, "notice"], { cwd, encoding: "utf8", env: env(extra), input: JSON.stringify({ cwd, tool_name: "Read", tool_input: { file_path: join(cwd, "schema.json") } }) });
    return r.stdout.trim() ? JSON.parse(r.stdout).reason : "";
  };
  const commit = (cwd, file, content, msg = "change") => { writeFileSync(join(cwd, file), content); g(cwd, "add", "-A"); g(cwd, "commit", "-qm", msg); };
  const link = () => {
    assert.equal(fan(tss.wt, ["link", `etl=${etl.wt}`, `tss=${tss.root}`]).status, 0);
    const c = fan(tss.root, ["contract", "payload", "--repo", "etl", "--files", "payload.json", "--used-by", "tss", "--check", 'node "{tss}/check.mjs" "{etl}/payload.json"']);
    assert.equal(c.status, 0, c.stderr);
  };
  return { links, etl, tss, fan, hook, commit, link, g };
}

test("fanout link and contract write one small file; any worktree of a repo counts as that repo", () => {
  const { links, etl, tss, fan, link } = setup();
  link();
  const j = JSON.parse(readFileSync(links, "utf8"));
  const grp = Object.values(j.groups)[0];
  assert.deepEqual(Object.keys(grp.repos).sort(), ["etl", "tss"]);
  assert.ok(!grp.repos.etl.endsWith("-rename"), "the main checkout is stored, not the worktree named");
  assert.deepEqual(grp.contracts, [{ name: "payload", repo: "etl", files: ["payload.json"], usedBy: ["tss"], check: 'node "{tss}/check.mjs" "{etl}/payload.json"' }]);
  const shown = fan(etl.wt, ["links"]).stdout;
  assert.match(shown, /this repo is etl/);
  assert.match(shown, /contract payload: etl's payload\.json, used by tss/);
  // A check naming a repo that isn't linked is refused, so a typo doesn't run against nothing.
  const bad = fan(tss.root, ["contract", "x", "--repo", "etl", "--files", "a", "--check", "node {tsss}/c.mjs"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /no repo named tsss/);
  assert.equal(fan(tss.root, ["unlink", "etl"]).status, 0);
  assert.match(fan(tss.root, ["links"]).stdout, /No linked repos/);
});

test("a session in the using repo is told, with the diff, when a branch of the owning repo changes the contract", () => {
  const { etl, tss, hook, commit, link } = setup();
  link();
  assert.equal(hook(tss.wt), "", "nothing yet");
  commit(etl.wt, "notes.md", "y\n");
  assert.equal(hook(tss.wt), "", "a change outside the contract isn't news");
  commit(etl.wt, "payload.json", JSON.stringify({ fields: { area_m2: 10, floors: 2 } }), "rename area");
  const told = hook(tss.wt);
  assert.match(told, /in linked repo etl, branch rename committed a change to payload\.json \(contract "payload", which this repo uses\)/);
  assert.match(told, /\+\{"fields":\{"area_m2":10/);
  assert.equal(hook(tss.wt), "", "told once per change");
  assert.match(hook(tss.root), /in linked repo etl, branch rename/, "each session of the repo is told on its own");
});

test("merged work counts too: new commits on the owning repo's base that change the contract", () => {
  const { etl, tss, hook, commit, link } = setup();
  link();
  hook(tss.wt); // first look: etl's main as it is now
  commit(etl.root, "payload.json", JSON.stringify({ fields: { area: 10, floors: 2, rooms: 4 } }), "add rooms");
  assert.match(hook(tss.wt), /new commits on main of linked repo etl changed payload\.json/);
});

test("notices across repos work without claims in either repo (one checkout each)", () => {
  const { etl, tss, hook, commit, link, g } = setup();
  link();
  g(tss.root, "config", "fanout.claims", "false");
  hook(tss.root);
  commit(etl.wt, "payload.json", "{}", "empty it");
  assert.match(hook(tss.root), /linked repo etl, branch rename/);
});

test("bare fanout shows the linked repos' sessions and which branch changes a contract", () => {
  const { etl, tss, fan, commit, link } = setup();
  link();
  fan(etl.wt, ["claim", "rename", "rename the area field to area_m2"]);
  commit(etl.wt, "payload.json", JSON.stringify({ fields: { area_m2: 10 } }), "rename area");
  const out = fan(tss.wt, []).stdout;
  assert.match(out, /linked repo etl \(.*, base main\):/);
  assert.match(out, /^ {2}rename: 1 file\(s\) changed \[claimed: rename, rename the area field to area_m2\]/m);
  assert.match(out, /CONTRACT payload: etl's branch rename changes payload\.json, used by tss/);
});

test("the same-work check includes the linked repos' live claims", () => {
  const { etl, tss, fan, link } = setup();
  link();
  assert.equal(fan(etl.wt, ["claim", "endpoint", "add the technical sheet endpoint to tss"]).status, 0);
  const same = fan(tss.wt, ["claim", "tool", "add the technical sheet endpoint"], { FANOUT_CLAIM_JUDGE: "", FAKE_SAME_IF: "endpoint" });
  assert.equal(same.status, 1, same.stdout + same.stderr);
  assert.match(same.stderr, /same work as:\n {2}etl:endpoint \(repo etl, branch rename/);
  const p = readFileSync(judgeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1).p;
  assert.match(p, /^- etl:endpoint \(repository etl\): add the technical sheet endpoint to tss$/m);
  assert.match(p, /two halves of one change across repositories .* are DIFFERENT work/);
  // A new session is told about them at start.
  const start = spawnSync(process.execPath, [FANOUT, "session-start"], { cwd: tss.root, encoding: "utf8", env: { ...process.env, FANOUT_LINKS: join(dir, `links-${n}.json`) }, input: JSON.stringify({ cwd: tss.root }) });
  assert.match(JSON.parse(start.stdout).hookSpecificOutput.additionalContext, /etl:endpoint \(repo etl, branch rename\): add the technical sheet endpoint/);
});

test("judgePrompt says nothing about linked repos when there are none", () => {
  const p = judgePrompt("a", [{ name: "x", task: "b" }]);
  assert.doesNotMatch(p, /linked|repository [a-z]/);
  assert.equal(fillCheck('node "{tss}/c.mjs" {etl}/p {nope}', { tss: "C:\\a b", etl: "/e" }), 'node "C:/a b/c.mjs" /e/p {nope}');
});

test("fanout done runs the contract check across repos and blames the branch that broke it", () => {
  const { etl, tss, fan, hook, commit, link } = setup();
  link();
  // tss's session changes something harmless; etl's renames a field tss doesn't accept.
  commit(tss.wt, "README.md", "tools\n");
  commit(etl.wt, "payload.json", JSON.stringify({ fields: { area_m2: 10, floors: 2 } }), "rename area");
  const done = fan(tss.wt, ["done", "--json"]);
  const j = JSON.parse(done.stdout);
  assert.equal(j.result, "broke_other", done.stdout);
  assert.equal(j.culprit, "etl:rename");
  assert.equal(done.status, 3);
  assert.ok(j.contracts.some((l) => /^CONTRACT OK payload with etl's main$/.test(l)));
  assert.ok(j.contracts.some((l) => /^CONTRACT BROKE payload: .* with etl's branch rename \(it passes with etl's main\)/.test(l)));
  assert.ok(j.contracts.some((l) => /fields tss doesn't accept: area_m2/.test(l)), "the failing output comes along");
  // The session on etl's branch hears it at its next tool call.
  const told = hook(etl.wt);
  assert.match(told, /the contract check "payload" fails in linked repo tss with your branch rename/);
  assert.match(told, /area_m2/);
  assert.equal(hook(etl.wt), "", "once");
  // Nothing left behind: no scratch worktree in either repo.
  for (const r of [etl.root, tss.root]) assert.equal(execFileSync("git", ["worktree", "list"], { cwd: r, encoding: "utf8" }).trim().split("\n").length, 2);
});

test("fanout done says when this branch is the one that breaks the contract", () => {
  const { tss, fan, commit, link } = setup();
  link();
  commit(tss.wt, "schema.json", JSON.stringify({ allowed: ["area"] }), "drop floors");
  const j = JSON.parse(fan(tss.wt, ["done", "--json"]).stdout);
  assert.equal(j.result, "broke");
  assert.ok(j.contracts.some((l) => /^CONTRACT BROKE payload: .* with this branch \(tool\) and etl's main; it passes with tss's main/.test(l)), j.contracts.join("\n"));
  assert.ok(existsSync(tss.wt));
});

test("a linked repo is measured against origin's branch when local main is only behind it, or the --base given", () => {
  const { links, etl, tss, fan, hook, commit, link, g } = setup();
  link();
  // etl gets an origin whose main is ahead of the local main, with a contract change already merged there.
  const origin = `${etl.root}-origin`;
  execFileSync("git", ["clone", "-q", "--bare", etl.root, origin]);
  g(etl.root, "remote", "add", "origin", origin);
  const up = `${etl.root}-up`;
  execFileSync("git", ["clone", "-q", origin, up]);
  g(up, "config", "user.email", "t@t"); g(up, "config", "user.name", "t");
  commit(up, "payload.json", JSON.stringify({ fields: { area: 10, floors: 2, rooms: 3 } }), "merged long ago");
  g(up, "push", "-q", "origin", "main");
  g(etl.root, "fetch", "-q", "origin");
  g(etl.root, "remote", "set-head", "origin", "main");
  g(etl.wt, "merge", "-q", "origin/main"); // the session's branch starts from origin/main, as sessions do
  hook(tss.wt);
  commit(etl.wt, "notes.md", "z\n");
  assert.equal(hook(tss.wt), "", "origin/main's contract change isn't this branch's: local main is just behind");
  assert.match(fan(tss.wt, ["links"]).stdout, /etl {2}.*\(base origin\/main\)/);
  // --base sets it by hand.
  assert.equal(fan(tss.wt, ["link", `etl=${etl.root}`, "--base", "etl=main"]).status, 0);
  assert.equal(JSON.parse(readFileSync(links, "utf8")).groups[Object.keys(JSON.parse(readFileSync(links, "utf8")).groups)[0]].bases.etl, "main");
  assert.match(fan(tss.wt, ["links"]).stdout, /\(base main, set\)/);
  assert.equal(fan(tss.wt, ["link", `etl=${etl.root}`, "--base", "etl=nope"]).status, 1);
});
