// Tests the GitHub/GitLab forge adapter: remote detection, CLI arguments,
// CI pipeline status normalization, and PR/MR + Issue list and detail parsers.
// Nothing here needs Herdr or network; the issue worktree test runs git in a temporary repository.
// Run: node tests/forge.test.mjs
import * as F from "../mods/git-changes/forge.js";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { console.log(`FAIL ${name}\n     ${e.message.split("\n").join("\n     ")}`); process.exitCode = 1; }
};

test("parseRemote recognizes GitHub and GitLab (cloud and self-hosted) SSH and HTTPS URLs", () => {
  assert.deepEqual(F.parseRemote("git@github.com:daniell0gda/herdr-git-changes.git"), {
    kind: "github", host: "github.com", repo: "daniell0gda/herdr-git-changes", cli: "gh", label: "PRs", singular: "PR",
  });
  assert.deepEqual(F.parseRemote("https://github.com/org/repo"), {
    kind: "github", host: "github.com", repo: "org/repo", cli: "gh", label: "PRs", singular: "PR",
  });
  assert.deepEqual(F.parseRemote("git@gitlab.company.internal:team/sub/service.git"), {
    kind: "gitlab", host: "gitlab.company.internal", repo: "team/sub/service", cli: "glab", label: "MRs", singular: "MR",
  });
  assert.equal(F.parseRemote("/tmp/local-bare-repo.git"), null);
  assert.equal(F.parseRemote("https://bitbucket.org/org/repo.git"), null);
});

test("detectForgeFromRemotes prefers origin over other remotes", () => {
  const out = [
    "upstream\thttps://gitlab.com/other/repo.git (fetch)",
    "origin\tgit@github.com:me/repo.git (fetch)",
  ].join("\n");
  assert.equal(F.detectForgeFromRemotes(out)?.kind, "github");
  assert.equal(F.detectForgeFromRemotes("local\t/tmp/bare.git (fetch)"), null);
});

test("CI status summarizes pass, fail, running and empty runs for GitHub and GitLab", () => {
  const ghPass = F.parseGitHubRuns(JSON.stringify([
    { workflowName: "CI", status: "completed", conclusion: "success", url: "https://gh/1" },
    { workflowName: "Lint", status: "completed", conclusion: "success", url: "https://gh/2" },
  ]));
  assert.equal(ghPass.state, "pass");
  assert.equal(ghPass.summary, "2/2 passed");

  const ghFail = F.parseGitHubRuns(JSON.stringify([
    { workflowName: "CI", status: "completed", conclusion: "failure", url: "https://gh/1" },
    { workflowName: "Lint", status: "completed", conclusion: "success", url: "https://gh/2" },
  ]));
  assert.equal(ghFail.state, "fail");
  assert.ok(ghFail.summary.includes("1 failed"));

  const glRun = F.parseGitLabPipeline(
    JSON.stringify([{ id: 42, status: "running", web_url: "https://gl/42" }]),
    JSON.stringify([{ id: 101, name: "test", status: "running", web_url: "https://gl/j1" }, { id: 102, name: "build", status: "success", web_url: "https://gl/j2" }]),
  );
  assert.equal(glRun.state, "running");
  assert.equal(glRun.jobs.length, 2);
  assert.equal(F.parseGitHubRuns("[]").state, "none");

  const ghChecks = F.parseGitHubCheckRuns(JSON.stringify({
    check_runs: [{ id: 55, name: "unit-tests", status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/999/job/55" }],
  }));
  assert.equal(ghChecks.state, "fail");
  assert.equal(ghChecks.jobs[0].runId, "999");
  assert.equal(ghChecks.jobs[0].name, "unit-tests");
  assert.equal(F.parseGitHubRuns(JSON.stringify([{ displayTitle: "(Unknown event)", status: "completed", conclusion: "failure" }])).state, "none");
});

test("GitHub PR list and detail normalize assignees, reviewers, checks, inline comments and files", () => {
  const list = F.parseGitHubReviews(JSON.stringify([{
    number: 12, title: "Add forge tab", state: "OPEN", isDraft: false,
    author: { login: "alice" }, assignees: [{ login: "bob" }],
    reviewRequests: [{ login: "carol" }], headRefName: "feat/forge", baseRefName: "main",
    statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
    comments: [{ body: "hi" }], url: "https://gh/pr/12",
  }]));
  assert.equal(list[0].number, 12);
  assert.equal(list[0].ciState, "pass");
  assert.deepEqual(list[0].assignees, ["bob"]);
  assert.deepEqual(list[0].reviewers, ["carol"]);

  const detail = F.parseGitHubReviewDetail(JSON.stringify({
    number: 12, title: "Add forge tab", body: "Details here", state: "OPEN",
    author: { login: "alice" }, assignees: [{ login: "bob" }],
    reviewRequests: [{ login: "carol" }],
    reviews: [{ author: { login: "dave" }, state: "APPROVED" }],
    labels: [{ name: "enhancement" }],
    comments: [{ author: { login: "bob" }, body: "Looks good", createdAt: "2026-01-01T10:00:00Z" }],
    files: [{ path: "mods/forge.js", additions: 50, deletions: 2 }],
    statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
  }), JSON.stringify([
    { user: { login: "carol" }, body: "Nit: rename", path: "mods/forge.js", line: 14, created_at: "2026-01-01T11:00:00Z" },
  ]));
  assert.equal(detail.comments.length, 2);
  assert.equal(detail.comments[1].path, "mods/forge.js");
  assert.equal(detail.comments[1].line, 14);
  assert.deepEqual(detail.reviewers, [{ login: "carol", state: "requested" }, { login: "dave", state: "approved" }]);
  assert.equal(detail.files[0].additions, 50);
});

test("GitLab MR and Issue parsers normalize into the same shape", () => {
  const mrs = F.parseGitLabReviews(JSON.stringify([{
    iid: 7, title: "Fix CI", state: "opened", draft: true,
    author: { username: "maciej" }, assignees: [{ username: "anna" }], reviewers: [{ username: "piotr" }],
    source_branch: "fix/ci", target_branch: "main", head_pipeline: { status: "failed" }, user_notes_count: 3,
  }]));
  assert.equal(mrs[0].number, 7);
  assert.equal(mrs[0].state, "draft");
  assert.equal(mrs[0].ciState, "fail");
  assert.deepEqual(mrs[0].reviewers, ["piotr"]);

  const mrDetail = F.parseGitLabReviewDetail(
    JSON.stringify({ iid: 7, title: "Fix CI", description: "Body", author: { username: "maciej" }, head_pipeline: { id: 9, status: "success" } }),
    JSON.stringify([{ notes: [{ system: true, body: "assigned" }, { system: false, author: { username: "piotr" }, body: "Please squash", position: { new_path: "a.js", new_line: 9 } }] }]),
  );
  assert.equal(mrDetail.comments.length, 1);
  assert.equal(mrDetail.comments[0].path, "a.js");
  assert.equal(mrDetail.comments[0].line, 9);

  const issues = F.parseGitHubIssues(JSON.stringify([{ number: 5, title: "Add issues", state: "OPEN", author: { login: "maciej" }, assignees: [], labels: [{ name: "feat" }], comments: [] }]));
  assert.equal(issues[0].kind, "issue");
  assert.deepEqual(issues[0].labels, ["feat"]);
});

// Async variant of `test`: the same report line, awaiting the body.
const atest = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { console.log(`FAIL ${name}\n     ${e.message.split("\n").join("\n     ")}`); process.exitCode = 1; }
};

// A fake exec that records every call and answers with the queued results, in order.
const scriptedExec = (...results) => {
  const calls = [];
  const fn = async (cli, args, opts) => {
    calls.push({ cli, args, opts });
    return results.shift() ?? { code: 0, stdout: "", stderr: "" };
  };
  return { fn, calls };
};
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const GH = { kind: "github", cli: "gh", repo: "o/r" };

test("issue branch and worktree names follow the repository rule issue/<number>_<slug>", () => {
  assert.equal(F.issueBranchName(11, "Start an agent on an issue, in a new worktree!"), "issue/11_start-an-agent-on-an-issue-in-a-new-work");
  assert.equal(F.issueBranchName(4, "Zażółć gęślą jaźń"), "issue/4_zazolc-gesla-jazn");
  assert.equal(F.issueBranchName(9, "🚀🚀"), "issue/9_work");
  assert.ok(F.issueBranchName(1, "x".repeat(200)).length <= "issue/1_".length + 40);
  assert.equal(F.issueWorktreePath("/Users/me/git/surrogo/", 11), "/Users/me/git/surrogo-issue-11");
  assert.equal(F.issueWorktreePath("/srv/repo", 3), "/srv/repo-issue-3");
});

test("the agent prompt carries the issue and the person's instructions, with a default", () => {
  const issue = { number: 11, title: "Start an agent", url: "https://github.com/o/r/issues/11", body: "Make it work" };
  const prompt = F.issuePrompt(issue, "Use the existing helpers.", "o/r");
  assert.ok(prompt.startsWith("Work on issue #11 of o/r: Start an agent"), prompt);
  assert.ok(prompt.includes("Issue: https://github.com/o/r/issues/11"));
  assert.ok(prompt.includes("Make it work"));
  assert.ok(prompt.endsWith("Instructions:\nUse the existing helpers."), prompt);
  assert.ok(F.issuePrompt({ number: 2, title: "t" }, "  ").includes("Keep the change small"), "empty instructions fall back to the default");
  assert.ok(F.issuePrompt({ number: 2, title: "t", body: "" }).includes("(no description)"));
});

test("agentTaskArgv adds -i for agy so Herdr's trailing task argument is accepted interactively", () => {
  assert.deepEqual(F.agentTaskArgv(["agy", "--dangerously-skip-permissions"]), ["agy", "--dangerously-skip-permissions", "-i"]);
  assert.deepEqual(F.agentTaskArgv(["/usr/local/bin/agy"]), ["/usr/local/bin/agy", "-i"]);
  assert.deepEqual(F.agentTaskArgv(["agy", "-i"]), ["agy", "-i"]);
  assert.deepEqual(F.agentTaskArgv(["agy", "--prompt-interactive"]), ["agy", "--prompt-interactive"]);
  assert.deepEqual(F.agentTaskArgv(["claude", "--permission-mode", "bypassPermissions"]), ["claude", "--permission-mode", "bypassPermissions"]);
  assert.deepEqual(F.agentTaskArgv(["codex", "--yolo"]), ["codex", "--yolo"]);
});

const MAIN_ONLY = "worktree /Users/me/git/surrogo\nHEAD 1\nbranch refs/heads/main\n";

await atest("the issue worktree is created after a fetch, from origin/HEAD, untracked, beside the main checkout", async () => {
  const ex = scriptedExec(ok(), ok("origin/main\n"), ok(MAIN_ONLY), { code: 1, stdout: "", stderr: "" }, ok());
  const made = await F.createIssueWorktree(ex.fn, { root: "/Users/me/git/surrogo", on: null, number: 11, title: "Start an agent" });
  assert.deepEqual(made, { branch: "issue/11_start-an-agent", path: "/Users/me/git/surrogo-issue-11", base: "origin/main", reused: false });
  assert.deepEqual(ex.calls.map((c) => c.args), [
    ["fetch", "origin"],
    ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    ["worktree", "list", "--porcelain"],
    ["show-ref", "--verify", "--quiet", "refs/heads/issue/11_start-an-agent"],
    ["worktree", "add", "--no-track", "-b", "issue/11_start-an-agent", "/Users/me/git/surrogo-issue-11", "origin/main"],
  ]);
  assert.ok(ex.calls.every((c) => c.cli === "git" && c.opts.cwd === "/Users/me/git/surrogo"));
  assert.equal(ex.calls[0].opts.timeout, 600000, "the fetch gets the long timeout");
});

await atest("an existing issue branch is checked out as it is, and an existing issue worktree is reused", async () => {
  const branchOnly = scriptedExec(ok(), ok("origin/main\n"), ok(MAIN_ONLY), ok(), ok());
  const reopened = await F.createIssueWorktree(branchOnly.fn, { root: "/Users/me/git/surrogo", on: null, number: 11, title: "Start an agent" });
  assert.equal(reopened.reused, false);
  assert.deepEqual(branchOnly.calls[4].args, ["worktree", "add", "/Users/me/git/surrogo-issue-11", "issue/11_start-an-agent"]);

  const again = scriptedExec(ok(), ok("origin/main\n"), ok(`${MAIN_ONLY}\nworktree /Users/me/git/surrogo-issue-11\nHEAD 2\nbranch refs/heads/issue/11_start-an-agent\n`));
  const made = await F.createIssueWorktree(again.fn, { root: "/Users/me/git/surrogo", on: null, number: 11, title: "Start an agent" });
  assert.deepEqual(made, { branch: "issue/11_start-an-agent", path: "/Users/me/git/surrogo-issue-11", base: "origin/main", reused: true });
  assert.equal(again.calls.length, 3, "nothing is created again");
});

await atest("a failing fetch, a missing origin/HEAD or a failing worktree add stop with the git error", async () => {
  const noFetch = scriptedExec({ code: 128, stdout: "", stderr: "fatal: 'origin' does not appear to be a git repository" });
  await assert.rejects(F.createIssueWorktree(noFetch.fn, { root: "/r", number: 1, title: "t" }), /does not appear to be a git repository/);
  assert.equal(noFetch.calls.length, 1, "nothing is created when the fetch fails");

  const noHead = scriptedExec(ok(), { code: 128, stdout: "", stderr: "fatal: ref refs/remotes/origin/HEAD is not a symbolic ref" });
  await assert.rejects(F.createIssueWorktree(noHead.fn, { root: "/r", number: 1, title: "t" }), /git remote set-head origin -a/);
  assert.equal(noHead.calls.length, 2, "no worktree is attempted without a base");

  const addFails = scriptedExec(ok(), ok("origin/main\n"), ok("worktree /r\nHEAD 1\nbranch refs/heads/main\n"), { code: 1, stdout: "", stderr: "" }, { code: 128, stdout: "", stderr: "fatal: '/r-issue-1' already exists" });
  await assert.rejects(F.createIssueWorktree(addFails.fn, { root: "/r", number: 1, title: "t" }), /already exists/);
});

// The real git and the real fetch: origin moves on after the clone, and the worktree must start at its new tip.
const realExec = (cli, args, opts = {}) => new Promise((resolve, reject) => {
  execFile(cli, args, { cwd: opts.cwd, timeout: opts.timeout ?? 20000 }, (err, stdout, stderr) => {
    if (err && typeof err.code !== "number") return reject(err);
    resolve({ code: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr) });
  });
});

await atest("against a real clone the issue worktree starts at the fetched origin/main and does not track it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-worktree-"));
  try {
    const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
    const commit = (cwd, message) => git(cwd, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", message);
    git(dir, "init", "--bare", "-b", "main", "origin.git");
    git(dir, "clone", "origin.git", "seed");
    commit(join(dir, "seed"), "first");
    git(join(dir, "seed"), "push", "origin", "main");
    git(dir, "clone", "origin.git", "work");
    commit(join(dir, "seed"), "second");
    git(join(dir, "seed"), "push", "origin", "main");
    const tip = git(join(dir, "seed"), "rev-parse", "HEAD");

    const made = await F.createIssueWorktree(realExec, { root: join(dir, "work"), on: null, number: 11, title: "Start an agent" });
    assert.equal(made.base, "origin/main");
    assert.equal(made.reused, false);
    assert.equal(git(made.path, "rev-parse", "HEAD"), tip, "the worktree starts at the fetched tip, not the stale local copy");
    assert.equal(git(made.path, "rev-parse", "--abbrev-ref", "HEAD"), made.branch);
    assert.notEqual(spawnSync("git", ["config", "--get", `branch.${made.branch}.merge`], { cwd: join(dir, "work"), encoding: "utf8" }).status, 0, "the issue branch has no upstream");

    const again = await F.createIssueWorktree(realExec, { root: join(dir, "work"), on: null, number: 11, title: "Start an agent" });
    assert.equal(again.reused, true);
    assert.equal(again.path, made.path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`${passed} passed`);
