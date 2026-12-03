// Tests the GitHub/GitLab forge adapter: remote detection, CLI arguments,
// CI pipeline status normalization, and PR/MR + Issue list and detail parsers.
// Nothing here needs Herdr, git or network. Run: node tests/forge.test.mjs
import * as F from "../mods/git-changes/forge.js";
import assert from "node:assert/strict";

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

test("parseUnifiedDiff splits a PR diff by file path", () => {
  const raw = [
    "diff --git a/src/a.js b/src/a.js",
    "index 111..222 100644",
    "--- a/src/a.js",
    "+++ b/src/a.js",
    "@@ -1,2 +1,2 @@",
    "-old",
    "+new",
    "diff --git a/src/b.js b/src/b.js",
    "--- a/src/b.js",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-gone",
  ].join("\n");
  const diffs = F.parseUnifiedDiff(raw);
  assert.equal(diffs["src/a.js"], "@@ -1,2 +1,2 @@\n-old\n+new");
  assert.equal(diffs["src/b.js"], "@@ -1 +0,0 @@\n-gone");
});

await atest("the worktree is created from origin/HEAD, on the issue branch, next to the repository", async () => {
  const ex = scriptedExec(ok("origin/main\n"), ok(""));
  const made = await F.createIssueWorktree(ex.fn, { root: "/Users/me/git/surrogo", on: null, number: 11, title: "Start an agent" });
  assert.deepEqual(made, { branch: "issue/11_start-an-agent", path: "/Users/me/git/surrogo-issue-11", base: "origin/main" });
  assert.deepEqual(ex.calls[0].args, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  assert.deepEqual(ex.calls[1].args, ["worktree", "add", "-b", "issue/11_start-an-agent", "/Users/me/git/surrogo-issue-11", "origin/main"]);
  assert.equal(ex.calls[1].cli, "git");
  assert.equal(ex.calls[1].opts.cwd, "/Users/me/git/surrogo");
});

await atest("a missing origin/HEAD and a failing git worktree add stop before anything is created", async () => {
  const noHead = scriptedExec({ code: 128, stdout: "", stderr: "fatal: ref refs/remotes/origin/HEAD is not a symbolic ref" });
  await assert.rejects(F.createIssueWorktree(noHead.fn, { root: "/r", number: 1, title: "t" }), /git remote set-head origin -a/);
  assert.equal(noHead.calls.length, 1, "no worktree is attempted without a base");

  const exists = scriptedExec(ok("origin/main\n"), { code: 128, stdout: "", stderr: "fatal: a branch named 'issue/1_t' already exists" });
  await assert.rejects(F.createIssueWorktree(exists.fn, { root: "/r", number: 1, title: "t" }), /already exists/);
});

// A fake exec that records every call and answers with the given result.
const recordingExec = (result = { code: 0, stdout: "[]", stderr: "" }) => {
  const calls = [];
  const fn = async (cli, args, opts) => { calls.push({ cli, args, opts }); return result; };
  return { fn, calls };
};
const GL = { kind: "gitlab", cli: "glab", repo: "g/r" };

test("the reviewer filter is server-side on both forges, with a page of 100", () => {
  assert.deepEqual(F.reviewListArgs(GL, "open", { reviewer: true }),
    ["mr", "list", "--reviewer=@me", "--per-page", "100", "--output", "json"]);
  assert.deepEqual(F.reviewListArgs(GL, "closed", { reviewer: true }),
    ["mr", "list", "--closed", "--reviewer=@me", "--per-page", "100", "--output", "json"]);
  const gh = F.reviewListArgs(GH, "open", { reviewer: true });
  assert.deepEqual(gh.slice(0, 6), ["pr", "list", "--state", "open", "--limit", "100"]);
  assert.deepEqual(gh.slice(6, 8), ["--search", "review-requested:@me"]);
  // Without the filter the lists keep their previous arguments.
  assert.deepEqual(F.reviewListArgs(GL), ["mr", "list", "--output", "json"]);
  assert.ok(!F.reviewListArgs(GH).includes("--search"));
  assert.equal(F.reviewListArgs(GH)[F.reviewListArgs(GH).indexOf("--limit") + 1], "30");
});

await atest("listReviews sends the reviewer filter to the CLI and keeps the working directory", async () => {
  const rec = recordingExec();
  await F.listReviews(rec.fn, GL, "open", { cwd: "/repo" }, { reviewer: true });
  assert.deepEqual(rec.calls[0].args, ["mr", "list", "--reviewer=@me", "--per-page", "100", "--output", "json"]);
  assert.equal(rec.calls[0].cli, "glab");
  assert.equal(rec.calls[0].opts.cwd, "/repo");
});

const SHA = "9f1c2ab7e0d4c5b6a7f8e9d0c1b2a3f4e5d6c7b8";

await atest("approve runs gh pr review --approve on GitHub and glab mr approve --sha on GitLab", async () => {
  const gl = recordingExec();
  await F.approveReview(gl.fn, GL, 12, { cwd: "/repo" }, SHA);
  assert.deepEqual(gl.calls[0].args, ["mr", "approve", "12", "--sha", SHA]);
  assert.equal(gl.calls[0].cli, "glab");

  const gh = recordingExec();
  await F.approveReview(gh.fn, GH, 34, { cwd: "/repo" }, SHA);
  assert.deepEqual(gh.calls[0].args, ["pr", "review", "34", "--approve"]);
  assert.equal(gh.calls[0].cli, "gh");
});

await atest("squash merge is bound to the reviewed head commit on both forges", async () => {
  const gl = recordingExec();
  await F.squashMergeReview(gl.fn, GL, 12, { cwd: "/repo" }, SHA);
  assert.deepEqual(gl.calls[0].args, ["mr", "merge", "12", "--squash", "--sha", SHA, "--yes"]);

  const gh = recordingExec();
  await F.squashMergeReview(gh.fn, GH, 34, { cwd: "/repo" }, SHA);
  assert.deepEqual(gh.calls[0].args, ["pr", "merge", "34", "--squash", "--match-head-commit", SHA]);
});

await atest("merge and GitLab approve refuse to run without the head commit", async () => {
  const rec = recordingExec();
  await assert.rejects(F.squashMergeReview(rec.fn, GH, 34, {}), /head commit is not known/);
  await assert.rejects(F.squashMergeReview(rec.fn, GL, 34, {}, "  "), /head commit is not known/);
  await assert.rejects(F.approveReview(rec.fn, GL, 34, {}), /head commit is not known/);
  assert.equal(rec.calls.length, 0, "no CLI call happens without a head commit");
});

await atest("the detail parsers keep the head commit: headRefOid on GitHub, sha on GitLab", async () => {
  const gh = F.parseGitHubReviewDetail(JSON.stringify({ number: 3, title: "t", state: "OPEN", isDraft: false, headRefName: "f", baseRefName: "main", headRefOid: SHA }));
  assert.equal(gh.headSha, SHA);
  const gl = F.parseGitLabReviewDetail(JSON.stringify({ iid: 7, title: "t", state: "opened", sha: SHA, source_branch: "f", target_branch: "main" }));
  assert.equal(gl.headSha, SHA);
});

await atest("a refused merge throws the CLI's own message; a missing CLI gets the install hint", async () => {
  const failed = recordingExec({ code: 1, stdout: "", stderr: "Pull request is not mergeable: the head commit changed" });
  await assert.rejects(F.squashMergeReview(failed.fn, GH, 34, {}, SHA), /not mergeable/);

  const missing = async () => { const e = new Error("spawn gh ENOENT"); e.code = "ENOENT"; throw e; };
  await assert.rejects(F.approveReview(missing, GH, 1, {}), /gh CLI not found/);
});

console.log(`${passed} passed`);
