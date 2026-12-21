// The panel, laid out like Zed's git panel: Changes, Repo and History tabs; a
// toolbar with View Diff, the tree/flat and one/two-column switches, and
// Stage All; the files grouped Conflicts, Tracked, Untracked, as a folder tree
// or a flat list, each with a staging checkbox, then the stashes; and at the
// bottom the branch with its remote button, the commit message, the Commit
// button and the last commit. Whatever you pick opens in the main area, in
// one diff tab per space (diff.js).
// Menus are popups of this same mod (menu.js); what's picked comes back
// through the shared "git-changes.pick" and runs here.
//
// Started as `herdr-app do mod.clone '{"name":"changes"}'` of Herdr's shipped
// Changes panel (Apache-2.0): location(), the folder watch and the context-keyed
// refresh are still its. Listens to herdr-git-graph's "git-graph.changed" so
// both panels refresh after either acts.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, InputState, Input, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, watchFolder, theme, settings, notify, shared, setShared, openOverlay, run, props, nextCommand, readTextFile, appHome, window as appWindow } from "herdr";
import * as G from "./git.js";
import * as Apps from "./apps.js";
import * as AI from "./aimsg.js";
import * as F from "./forge.js";
import * as Q from "./fleet.js";
import { icon, menuHeight, checkbox } from "./menu.js";
import { showInTab, shownIn, shownSource, getLayout, setLayout } from "./diff.js";
import { showForgeInTab, openExternal } from "./forge-view.js";
import { PREVIEW_WIDTH, previewHeight } from "./commit-preview.js";
import { NEW_BRANCH_WIDTH, NEW_BRANCH_HEIGHT } from "./new-branch.js";
import { History } from "./history.js";
import { ROW, OUTER, START, PAD, INDENT, ACTION, COUNT, COUNT_GAP, BRANCH, FOLDABLE, buildRows, buildBranchRows, filesInside, matchingPath, isFolded, stepIndex, zoneAt } from "./rows.js";

const PICKS_KEY = "repoPicks";
const readPicks = () => { try { return JSON.parse(localStorage.getItem(PICKS_KEY) ?? "{}"); } catch { return {}; } };
const savePick = (parent, repo) => {
  const picks = readPicks();
  if (repo) picks[parent] = repo; else delete picks[parent];
  localStorage.setItem(PICKS_KEY, JSON.stringify(picks));
};

/** The immediate subfolders of `folder` that are git repositories, for a folder that holds several. */
async function childRepos(folder) {
  const base = folder.replace(/[\\/]+$/, "");
  const scripts = [
    ["sh", ["-c", 'for d in */; do [ -e "${d}.git" ] && echo "${d%/}"; done; true']],
    ["powershell", ["-NoProfile", "-Command", "Get-ChildItem -Directory | Where-Object { Test-Path (Join-Path $_.FullName '.git') } | ForEach-Object Name"]],
  ];
  for (const [cmd, args] of scripts) {
    try {
      const r = await exec(cmd, args, { cwd: base, on: null });
      if (r.code !== 0) continue;
      return r.stdout.split(/\r?\n/).map((n) => n.trim()).filter(Boolean).sort((x, y) => x.localeCompare(y)).map((name) => ({ name, path: `${base}/${name}` }));
    } catch { /* try the next shell */ }
  }
  return [];
}

// The focused terminal's folder, or a repository picked inside it (see pickRepo).
// The panel and its diff tab are mod panes: focusing them reports the repository already shown,
// not the terminal's folder, so the parent is also found from the picked repository.
let chooserFor = null;
function location() {
  const loc = baseLocation();
  if (loc.on) return loc;
  if (chooserFor && loc.fromDiff) return { cwd: chooserFor, on: null };
  const picks = readPicks(), picked = picks[loc.cwd];
  if (picked) return { cwd: picked, on: null, parent: loc.cwd };
  const parent = Object.keys(picks).find((k) => picks[k] === loc.cwd);
  return parent ? { ...loc, parent } : loc;
}

// The focused terminal's folder, or `props.folder` when opened as a pane on one repository.
function baseLocation() {
  const fixed = props()?.folder;
  if (fixed) return { cwd: fixed, on: props()?.on ?? null };
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  // The diff tab is a mod pane with no folder: keep showing the repository it shows.
  if (pane?.mod === "git-changes") {
    const shown = shownSource(space?.id) ?? (shared("git-changes.forgeView") ?? {})[space?.id]?.source;
    if (shown) return { cwd: shown.root, on: shown.on ?? null, fromDiff: true };
  }
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => { const { cwd, on } = location(); return JSON.stringify({ cwd, on }); };
const itemKey = (it) => (it ? `${it.area}:${it.ref ?? it.hash ?? it.path ?? ""}` : "");
const repoRowKey = (shown) => (shown?.area === "base-file" ? `file:${shown.path}` : null);
const historyRowKey = (shown) => (shown?.area === "all" ? G.UNCOMMITTED : shown?.area === "commit" ? shown.hash : null);
const MOVES = { up: -1, down: 1 };
const FOLDS = { left: true, right: false };
const KEYBOARD_BACK_MS = 150;
const plain = (it) => JSON.parse(JSON.stringify(it));
const ROW_VIEWS = { section: "sectionRowView", folder: "folderRowView", file: "fileRowView", stash: "stashRowView" };
const ROW_ACTIONS = { section: "sectionAction", folder: "folderAction", file: "fileAction", stash: "stashAction" };
const FILE_OPENERS = { linux: "xdg-open", macos: "open", windows: "explorer" };
const OPEN_TIMEOUT = 10000;
const baseName = (path) => path.split("/").filter(Boolean).pop() ?? path;
const isTimeout = (e) => /time/i.test(String(e?.message ?? e));
const sumOf = (entries, field) => entries.reduce((n, e) => n + e[field], 0);
const failedRead = (error, base = null) => ({ base, error, entries: [], signature: error });

/** The branches HEAD may have started from, each with its distance to HEAD; counted one by one before git 2.41. */
async function baseCandidates(git) {
  const counted = await git(G.baseRefsArgs(true));
  if (counted.code === 0) return G.parseBaseRefs(counted.stdout);
  const plain = await git(G.baseRefsArgs(false));
  if (plain.code !== 0) return [];
  return Promise.all(G.parseBaseRefs(plain.stdout).map(async (base) => {
    const r = await git(G.aheadBehindArgs(base.ref));
    const [ahead, behind] = r.code === 0 ? G.parseAheadBehind(r.stdout) : [NaN, NaN];
    return { ...base, ahead, behind };
  }));
}

/** What the Repo tab lists: every file changed between base and head (auto-detected base..HEAD, or any two chosen branches). */
async function readBranchFiles(git, status, { baseOverride = null, headOverride = null } = {}) {
  let head = status.branch.oid;
  if (headOverride) {
    const resolved = await git(["rev-parse", "--verify", headOverride]);
    if (resolved.code !== 0) return failedRead(`Unknown branch ${headOverride}`);
    head = resolved.stdout.trim();
  }
  if (!head) return failedRead("No commits yet");
  const base = baseOverride || G.nearestBase(await baseCandidates(git), status.branch.head);
  if (!base) return failedRead("No main, master, develop or release branch to compare with");
  const found = await git(["merge-base", base, head]);
  if (found.code !== 0) return failedRead(`No commit in common with ${base}`, base);
  const mergeBase = found.stdout.trim();
  const [names, stats] = await Promise.all([git(G.baseNameStatusArgs(mergeBase, head)), git(G.baseNumstatArgs(mergeBase, head))]);
  if (names.code !== 0) throw new Error(G.gitError(names));
  const numstat = stats.code === 0 ? stats.stdout : "", entries = G.branchEntries(names.stdout, numstat);
  const label = headOverride ? `${base}..${headOverride}` : base;
  return { base: label, baseRef: base, headRef: headOverride || status.branch.head || "HEAD", mergeBase, head, entries: entries.slice(0, G.LIMIT), limited: entries.length > G.LIMIT,
    signature: [label, mergeBase, head, names.stdout, numstat].join("\x1f") };
}

export class Panel {
  init(cx) {
    this.uid = `gc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.listId = `gc-rows-${Math.random().toString(36).slice(2)}`;
    this.repoListId = `gc-repo-${Math.random().toString(36).slice(2)}`;
    this.changesScroll = VirtualListScrollHandle.new(); this.repoScroll = VirtualListScrollHandle.new();
    this.cursor = {};
    this.repo = null; this.repoModel = null;
    this.compareBase = null; this.compareHead = null;
    this.model = null; this.press = null; this.signature = null;
    this.entries = []; this.stashes = []; this.remotes = []; this.last = null;
    this.forge = null; this.showForge = localStorage.getItem("forgeTabs") !== "0";
    this.forgeState = "open"; this.forgeReviewer = false; this.forgeLabel = null; this.forgeCache = {}; this.forgeLoading = false; this.forgeError = null;
    this.fleetOk = null; this.forgeCursor = null; this.queuingKey = null;
    this.ci = null; this.ciKey = null; this.ciAt = 0; this.ciLoading = false;
    this.history = new History(); this.panelWidth = 400;
    this.branch = null;
    this.listMode = localStorage.getItem("list") === "flat" ? "flat" : "tree";
    this.folded = new Set(JSON.parse(localStorage.getItem("folded") ?? "[]"));
    this.tab = props()?.tab ?? localStorage.getItem("tab") ?? "changes";
    this.collapsed = JSON.parse(localStorage.getItem("collapsed") ?? "{}");
    this.signoff = localStorage.getItem("signoff") === "1";
    try { this.ai = AI.normalizeAi(JSON.parse(localStorage.getItem("ai") ?? "null")); } catch { this.ai = AI.normalizeAi(null); }
    this.aiBusy = false; this.aiOpen = false;
    this.message = ""; this.menuActions = {}; this.menuSerial = 0;
    this.pickSeen = shared("git-changes.pick")?.at; this.seenChange = shared("git-graph.changed");
    this.handle = cx.focus_handle();
    this.editor = TextareaState.new({ placeholder: "" });
    this.editor.set_auto_grow(3, 10);
    this.editor.on("change", (_e, cx) => {
      const had = Boolean(this.message.trim());
      this.message = this.editor.value();
      if (had !== Boolean(this.message.trim())) cx.notify();
    });
    this.editor.on("submit", (e, cx) => { if (e.secondary) this.commit(cx, false); });
    this.editor.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.editor.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.filter = "";
    this.filterBox = InputState.new({ placeholder: "Filter files" });
    this.filterBox.on("change", (_e, cx) => this.setFilter(this.filterBox.value(), cx));
    this.filterBox.on("focus", (_e, cx) => { this.filtering = true; cx.notify(); });
    this.filterBox.on("blur", (_e, cx) => { this.filtering = false; cx.notify(); });
    this.refresh(cx);
    cx.timer.every(10000, (cx) => this.refresh(cx));
    cx.spawn(async (cx) => { for (;;) { if (await nextCommand() === "focus") this.handle.focus(); cx.notify(); } });
  }

  // --- reading ----------------------------------------------------------------

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    cx.spawn(async (cx) => {
      try {
        while (this.watched === root) {
          await watchFolder(root);
          if (this.watched === root) this.refresh(cx);
        }
      } catch { this.watched = null; }
    });
  }

  reset() {
    this.menuActions = {}; this.armed = null;
    this.root = null; this.branch = null; this.entries = []; this.stashes = []; this.last = null; this.history.clear();
    this.forge = null; this.forgeReviewer = false; this.forgeLabel = null; this.forgeCache = {}; this.forgeLoading = false; this.forgeError = null;
    this.ci = null; this.ciKey = null; this.ciAt = 0; this.ciLoading = false;
    this.limited = false; this.model = null; this.signature = null; this.press = null;
    this.repo = null; this.repoModel = null; this.compareBase = null; this.compareHead = null;
  }

  /** Keeps the Repo tab's new read; false when it's the same as the last one. */
  takeRepo(next) {
    if (next.signature === this.repo?.signature) return false;
    this.repo = next; this.repoModel = null;
    return true;
  }

  refresh(cx) {
    const { cwd, on } = location(), context = key();
    if (context !== this.context) {
      this.context = context; this.contextVersion = (this.contextVersion ?? 0) + 1; this.reset();
      this.message = ""; this.editor.set_value(""); this.amend = false;
      this.error = null; this.note = null; this.watched = null; this.repos = null;
    }
    if (this.loading || this.busy) { this.again = true; return; }
    if (!cwd) return;
    this.loading = true; this.again = false;
    cx.spawn(async (cx) => {
      let changed = true;
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (key() !== context) return;
        if (top.code !== 0) {
          this.reset(); this.error = "Not a git repository";
          const repos = on ? [] : await childRepos(cwd);
          if (key() !== context) return;
          this.repos = repos; this.reposFolder = cwd;
          if (repos.length) this.error = "Pick a repository";
          return;
        }
        this.repos = null;
        const root = top.stdout.trim(), git = (args) => exec("git", [...G.READ, ...args], { cwd: root, on });
        const status = await git(G.STATUS);
        if (status.code !== 0) throw new Error(G.gitError(status));
        const s = G.parseStatus(status.stdout), hasHead = Boolean(s.branch.oid);
        const [stats, stash, remote, remoteUrls, last] = await Promise.all([
          hasHead ? git(["diff", "HEAD", ...G.NUMSTAT]).then((r) => [r]) : Promise.all([git(["diff", "--cached", ...G.NUMSTAT]), git(["diff", ...G.NUMSTAT])]),
          git(G.STASHES), git(["remote"]), git(["remote", "-v"]),
          hasHead ? git(G.historyArgs({ all: false, limit: 1 })) : null]);
        if (key() !== context) return;
        // The graph is read only while it shows; switching to it reads it.
        const historyMoved = this.tab === "history" && await this.history.read(git, { changes: s.entries.length, head: s.branch.oid, upstream: s.branch.upstream });
        if (key() !== context) return;
        const repoRead = this.tab === "repo" ? await readBranchFiles(git, s, { baseOverride: this.compareBase, headOverride: this.compareHead }) : null;
        if (key() !== context) return;
        const repoMoved = Boolean(repoRead) && this.takeRepo(repoRead);
        const signature = [status.stdout, ...stats.map((r) => r.stdout), stash.stdout, remote.stdout, remoteUrls.stdout, last?.stdout ?? "", Math.floor(Date.now() / 60000)].join("\x1f");
        if (!historyMoved && !repoMoved && signature === this.signature && this.root === root && !this.error) { changed = false; return; }
        this.signature = signature;
        const numstat = G.parseNumstat(...stats.filter((r) => r.code === 0).map((r) => r.stdout));
        this.entries = s.entries.slice(0, G.LIMIT).map((e) => ({ ...e, area: "file", add: 0, del: 0, ...(numstat[e.path] ?? {}) }));
        this.limited = s.entries.length > G.LIMIT;
        this.model = null;
        this.root = root; this.on = on; this.branch = s.branch; this.hasHead = hasHead;
        this.stashes = stash.code === 0 ? G.parseStashes(stash.stdout).map((x) => ({ ...x, area: "stash" })) : [];
        this.remotes = remote.code === 0 ? remote.stdout.split("\n").filter(Boolean) : [];
        this.forge = remoteUrls.code === 0 ? F.detectForgeFromRemotes(remoteUrls.stdout) : null;
        if ((!this.forge || !this.showForge) && (this.tab === "reviews" || this.tab === "issues")) this.tab = "changes";
        this.last = last?.code === 0 ? G.parseLog(last.stdout).map((c) => ({ ...c, area: "commit" }))[0] ?? null : null;
        this.error = null;
        this.watch(root, cx);
        if (this.forge && this.showForge) {
          this.refreshBranchCi(cx);
          if (this.tab === "reviews" || this.tab === "issues") this.loadForgeList(cx);
        }
      } catch (e) { if (key() === context) this.error = String(e?.message ?? e); }
      finally {
        this.loading = false; if (changed) cx.notify();
        if (this.again) this.refresh(cx);
      }
    });
  }

  // What the space's diff tab shows now, when it's this repository.
  shown() { return this.root ? shownIn(spaces().find((sp) => sp.active)?.id, this.root) : null; }

  rowsModel() {
    if (!this.model) this.model = buildRows({ entries: matchingPath(this.entries, this.filter), stashes: this.stashes, listMode: this.listMode, folded: this.folded, collapsed: this.collapsed });
    return this.model;
  }

  repoRowsModel() {
    if (!this.repoModel) this.repoModel = buildBranchRows({ entries: matchingPath(this.repo?.entries ?? [], this.filter), listMode: this.listMode, folded: this.folded });
    return this.repoModel;
  }

  setFilter(text, cx) {
    if (text === this.filter) return;
    this.filter = text; this.model = null; this.repoModel = null;
    cx.notify();
  }

  clearFilter(cx) { this.filterBox.set_value(""); this.setFilter("", cx); }

  pickBranch(fields, cx) {
    this.pick({ ...fields, base: this.repo.mergeBase, head: this.repo.head, baseName: this.repo.base }, cx);
  }

  // Show it in the main area: one diff tab per space, reused and renamed.
  pick(item, cx) {
    const space = spaces().find((sp) => sp.active);
    if (!space || !this.root) return;
    this.note = null;
    showInTab(space.id, item, { root: this.root, on: this.on ?? null });
    this.keepKeyboard(cx);
    cx.notify();
  }

  setTab(tab, cx) {
    if (this.tab === tab) return;
    this.tab = tab; localStorage.setItem("tab", tab);
    if (tab === "reviews" || tab === "issues") this.loadForgeList(cx);
    else this.refresh(cx);
    cx.notify();
  }

  toggleForgeTabs(cx) {
    this.showForge = !this.showForge;
    localStorage.setItem("forgeTabs", this.showForge ? "1" : "0");
    if (!this.showForge && (this.tab === "reviews" || this.tab === "issues")) { this.tab = "changes"; localStorage.setItem("tab", "changes"); }
    if (this.showForge && this.forge) this.refreshBranchCi(cx, true);
    cx.notify();
  }

  refreshBranchCi(cx, force = false) {
    if (!this.forge || !this.showForge || !this.branch?.head || this.branch.detached) {
      if (this.ci) { this.ci = null; this.ciKey = null; }
      return;
    }
    const ciKey = `${this.root}:${this.branch.head}:${this.branch.oid ?? ""}`;
    if (!force && this.ciKey === ciKey && Date.now() - this.ciAt < 60000) return;
    if (this.ciKey !== ciKey) { this.ci = null; this.ciKey = ciKey; this.ciAt = 0; }
    if (this.ciLoading && this.ciLoadingKey === ciKey) return;
    this.ciLoading = true; this.ciLoadingKey = ciKey;
    const { root, on, forge } = this, branch = this.branch.head, oid = this.branch.oid ?? null, context = this.context;
    cx.spawn(async (cx) => {
      try {
        const ci = await F.loadBranchCi(exec, forge, branch, { cwd: root, on }, oid);
        if (this.context !== context || this.ciKey !== ciKey) return;
        this.ci = ci; this.ciAt = Date.now();
      } catch {
        if (this.context === context && this.ciKey === ciKey) { this.ci = null; this.ciAt = Date.now(); }
      } finally {
        if (this.context === context && this.ciLoadingKey === ciKey) { this.ciLoading = false; cx.notify(); }
      }
    });
  }

  loadForgeList(cx, force = false) {
    const kind = this.tab === "issues" ? "issues" : "reviews";
    if (!this.forge || !this.root) return;
    Q.fleetAvailable(exec).then((ok) => { if (this.fleetOk !== ok) { this.fleetOk = ok; cx.notify(); } }, () => {});
    const cacheKey = this.forgeCacheKey(kind);
    if (!force && this.forgeCache[cacheKey]) { this.forgeError = null; return; }
    this.forgeLoading = true; this.forgeError = null;
    const { root, on, forge } = this, state = this.forgeState, context = this.context;
    const reviewer = kind === "reviews" && this.forgeReviewer;
    cx.spawn(async (cx) => {
      try {
        const items = kind === "reviews"
          ? await F.listReviews(exec, forge, state, { cwd: root, on }, { reviewer })
          : await F.listIssues(exec, forge, state, { cwd: root, on });
        if (this.context !== context) return;
        this.forgeCache[cacheKey] = items;
        this.forgeError = null;
      } catch (e) {
        if (this.context === context) this.forgeError = String(e?.message ?? e);
      } finally {
        if (this.context === context) { this.forgeLoading = false; cx.notify(); }
      }
    });
  }

  // Adds a list entry to the Herdr Fleet queue (its description is loaded first), without opening it.
  queueForge(item, cx, choice = "auto") {
    if (!item || !this.root || !this.forge) return;
    const { root, on, forge } = this, context = this.context;
    if (this.queuingKey === `${item.kind}-${item.number}`) return;
    this.queuingKey = `${item.kind}-${item.number}`;
    cx.spawn(async (cx) => {
      const res = await Q.enqueueItem(exec, forge, item, { cwd: root, on, choice });
      if (res.missing) this.fleetOk = false;
      notify({ ...Q.queueToast(res, item.number), timeout: res.ok ? 4000 : undefined });
      this.queuingKey = null;
      if (this.context === context) cx.notify();
    });
  }

  forgeMenu(item, cx) {
    const queueable = this.forgeState === "open";
    const noFleet = this.fleetOk === false;
    this.menu([
      { label: "Open", icon: "eye", run: (cx) => this.pickForge(item, cx) },
      { separator: true },
      ...(queueable ? [
        { label: noFleet ? `Add to queue (${Q.NOT_INSTALLED})` : "Add to queue", icon: "plus", disabled: noFleet, hint: "⌘⌥Q", run: (cx) => this.queueForge(item, cx) },
        ...(noFleet ? [] : Q.PRIORITIES.filter((p) => p.value !== null).map((p) => ({ label: `Add to queue · ${p.label}`, icon: "plus", hint: String(p.value), run: (cx) => this.queueForge(item, cx, p.id) }))),
      ] : []),
      { separator: true },
      ...(item.url ? [{ label: "Open in browser ↗", icon: "cloud", run: () => openExternal(item.url) }, { label: "Copy link", icon: "copy", copy: item.url }] : []),
    ], cx);
  }

  pickForge(item, cx) {
    this.forgeCursor = item;
    const space = spaces().find((sp) => sp.active);
    if (!space || !this.root || !this.forge) return;
    showForgeInTab(space.id, item, { root: this.root, on: this.on ?? null, forge: this.forge });
    cx.notify();
  }

  ciMenu(cx) {
    const ci = this.ci;
    const jobs = (ci?.jobs ?? []).map((j) => ({
      label: j.name,
      icon: j.state === "pass" ? "check" : j.state === "fail" ? "x" : j.state === "running" ? "refresh" : "commit",
      tone: j.state === "pass" ? "ansi2" : j.state === "fail" ? "ansi1" : j.state === "running" ? "ansi3" : "muted",
      hint: j.state,
      run: (cx) => this.pickForge({ kind: "ci", ...j }, cx),
    }));
    const firstUrl = (ci?.jobs ?? []).find((j) => j.state === "fail" && j.url)?.url ?? (ci?.jobs ?? []).find((j) => j.url)?.url;
    this.menu([
      ...(jobs.length ? jobs : [{ label: ci?.summary || "No CI runs", disabled: true }]),
      { separator: true },
      ...(firstUrl ? [{ label: "Open in browser ↗", icon: "cloud", run: () => openExternal(firstUrl) }] : []),
      { label: "Refresh CI status", icon: "refresh", run: (cx) => this.refreshBranchCi(cx, true) },
    ], cx);
  }

  // --- acting -----------------------------------------------------------------

  // Runs git commands in order, stopping at the first failure. `what` names the
  // work for the busy label and errors; remote work always toasts.
  act(cx, what, cmds, { done, remote, after } = {}) {
    if (!this.root || this.busy || this.context !== key()) return;
    const root = this.root, on = this.on, context = this.context, version = this.contextVersion;
    this.busy = what; this.note = null; this.armed = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of cmds) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error(G.gitError(r));
        }
        if (this.contextVersion === version && key() === context) after?.();
        if (done) notify({ title: done, level: "success", timeout: 3000 });
      } catch (e) {
        const message = String(e?.message ?? e);
        if (this.contextVersion === version && key() === context) this.note = `${what} failed: ${message}`;
        if (remote) notify({ title: `${what} failed`, body: message, level: "error" });
      } finally {
        this.busy = null;
        setShared("git-graph.changed", Date.now());
        this.refresh(cx); cx.notify();
      }
    });
    cx.notify();
  }

  fail(cx, message) { this.note = message; cx.notify(); }
  clearMessage() { this.message = ""; this.editor.set_value(""); this.amend = false; }
  mode() { return G.commitMode(this.entries); }
  suggestion() { return G.suggestMessage(this.entries); }

  setAi(patch, cx) {
    this.ai = AI.normalizeAi({ ...this.ai, ...patch });
    localStorage.setItem("ai", JSON.stringify(this.ai));
    cx.notify();
  }

  async loadCommitTemplate(root, on) {
    const cfg = await exec("git", [...G.READ, "config", "--get", "commit.template"], { cwd: root, on }).catch(() => null);
    const configured = cfg?.code === 0 ? cfg.stdout.trim() : "";
    const candidates = [
      ...(configured ? [configured.startsWith("/") ? configured : `${root}/${configured}`] : []),
      ...AI.TEMPLATE_PATHS.map((p) => `${root}/${p}`),
      ...(on ? [] : [`${appHome()}/mods/git-changes/commit-template.md`]),
    ];
    for (const path of candidates) {
      const text = await readTextFile(path, { on }).catch(() => null);
      if (text?.trim()) return text;
    }
    return "";
  }

  // Asks the chosen agent's CLI for a message from the staged diff (or every tracked
  // change when nothing is staged) and drops it into the box. Never commits.
  generateMessage(cx) {
    if (this.aiBusy || this.busy || this.loading || !this.root) return;
    const mode = this.mode();
    if (mode !== "staged" && mode !== "tracked") return this.fail(cx, "Stage the files to describe first");
    const root = this.root, on = this.on, context = this.context, version = this.contextVersion, hasHead = this.hasHead, ai = this.ai;
    const current = () => this.contextVersion === version && key() === context;
    this.aiBusy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        const diff = await exec("git", [...G.READ, ...AI.diffArgs(mode, hasHead)], { cwd: root, on });
        if (diff.code !== 0) throw new Error(G.gitError(diff));
        if (!diff.stdout.trim()) throw new Error("No changes to describe");
        const [log, templateText] = await Promise.all([
          hasHead ? exec("git", [...G.READ, "log", "-5", "--format=%s"], { cwd: root, on }).catch(() => null) : null,
          ai.template === "repo" ? this.loadCommitTemplate(root, on) : "",
        ]);
        const prompt = AI.buildPrompt(diff.stdout, { recent: log?.code === 0 ? log.stdout.trim() : "", template: ai.template ?? "", templateText });
        const r = await exec(AI.AGENTS[ai.agent].command, AI.agentArgs(ai, prompt), { cwd: root, on, timeout: 120000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ") || `${ai.agent} exited ${r.code}`);
        const text = AI.cleanMessage(r.stdout);
        if (!text) throw new Error(`${AI.AGENTS[ai.agent].label} returned nothing`);
        if (current() && !this.message.trim()) { this.message = text; this.editor.set_value(text); }
        else if (current()) notify({ title: "Generated message (box not empty, not applied)", body: text, level: "info", timeout: 8000 });
      } catch (e) {
        if (current()) this.note = `Generate message failed: ${String(e?.message ?? e)}`;
      } finally {
        this.aiBusy = false; cx.notify();
      }
    });
    cx.notify();
  }

  aiAgentMenu(cx) {
    this.menu(Object.entries(AI.AGENTS).map(([id, v]) => ({
      label: v.label, check: this.ai.agent === id,
      run: (cx) => this.setAi({ agent: id, model: "", effort: "" }, cx),
    })), cx);
  }

  aiModelMenu(cx) {
    this.menu(AI.AGENTS[this.ai.agent].models.map((m) => ({
      label: m || "default", check: this.ai.model === m,
      run: (cx) => this.setAi({ model: m }, cx),
    })), cx);
  }

  aiMenu(cx) {
    this.aiOpen = !this.aiOpen;
    cx.notify();
  }

  aiDrawer(t) {
    const a = AI.AGENTS[this.ai.agent], tpl = this.ai.template ?? "";
    const pill = (id, label, active, onClick) => div().id(id).h(20).px(6).flex().items_center().rounded(4).cursor_pointer().text_size(11)
      .text_color(active ? t.foreground : t.muted).when(active, (e) => e.bg(t.selected).border_1().border_color(t.accent + "66"))
      .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => onClick(cx)).child(label);
    const drop = (id, label, onClick) => h_flex().id(id).h(22).px(7).gap(4).items_center().rounded(5).border_1().border_color(t.border).bg(t.background)
      .cursor_pointer().text_size(11.5).text_color(t.foreground).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => onClick(cx))
      .child(div().truncate().child(label))
      .child(svg(icon("chevron-down")).size(10).flex_none().text_color(t.dim));
    return v_flex().id("ai-drawer").mx(10).p(8).gap(6).rounded(8).border_1().border_color(t.border).bg(t.raised)
      .child(h_flex().gap(6).items_center()
        .child(div().w(54).flex_none().text_size(11).text_color(t.dim).child("Agent"))
        .child(drop("ai-pick-agent", a.label, (cx) => this.aiAgentMenu(cx))))
      .when(a.models.length > 1, (e) => e.child(h_flex().gap(6).items_center()
        .child(div().w(54).flex_none().text_size(11).text_color(t.dim).child("Model"))
        .child(drop("ai-pick-model", this.ai.model || "default", (cx) => this.aiModelMenu(cx)))))
      .when(a.efforts.length > 1, (e) => e.child(h_flex().gap(6).items_center()
        .child(div().w(54).flex_none().text_size(11).text_color(t.dim).child("Effort"))
        .child(h_flex().gap(3).children(a.efforts.map((ef) => pill(`ai-eff-${ef || "def"}`, ef || "auto", this.ai.effort === ef, (cx) => this.setAi({ effort: ef }, cx)))))))
      .child(h_flex().gap(6).items_center()
        .child(div().w(54).flex_none().text_size(11).text_color(t.dim).child("Template"))
        .child(h_flex().gap(3).children(Object.entries(AI.TEMPLATES).map(([id, v]) => pill(`ai-tpl-${id || "def"}`, v.label, tpl === id, (cx) => this.setAi({ template: id }, cx))))));
  }

  commit(cx, push) {
    if (this.busy || this.loading) return;
    const message = this.message.trim() || (this.amend ? "" : this.suggestion());
    const c = G.commitArgs({ message, amend: this.amend, signoff: this.signoff, mode: this.mode() });
    if (c.error) return this.fail(cx, c.error);
    let cmds = c.cmds;
    if (push) {
      // An amended commit that was already pushed needs a lease to replace it.
      const p = G.pushArgs(this.branch ?? {}, this.remotes, { force: this.amend && Boolean(this.branch?.upstream) && this.branch.ahead === 0 });
      if (p.error) return this.fail(cx, p.error);
      cmds = [...cmds, ...p.cmds];
    }
    const label = this.amend ? "Amend" : "Commit";
    this.act(cx, push ? `${label} & push` : label, cmds, { remote: push, done: push ? `Committed and pushed ${this.branch.head}` : null, after: () => this.clearMessage() });
  }

  remote(cx, type, opts = {}) {
    const b = this.branch ?? {};
    if (type === "fetch") return this.act(cx, "Fetch", G.fetchArgs(), { remote: true, done: "Fetched" });
    if (type === "pull") {
      const p = G.pullArgs(b, opts);
      if (p.error) return this.fail(cx, p.error);
      return this.act(cx, "Pull", p.cmds, { remote: true, done: `Pulled ${b.upstream}` });
    }
    const p = G.pushArgs(b, this.remotes, opts);
    if (p.error) return this.fail(cx, p.error);
    this.act(cx, opts.force ? "Force push" : "Push", p.cmds, { remote: true, done: `Pushed ${b.head}${p.remote ? ` to ${p.remote}` : ""}` });
  }

  stash(cx, staged) {
    if (staged ? !this.entries.some((e) => e.staged !== "none") : !this.entries.length) return this.fail(cx, staged ? "Nothing staged to stash" : "Nothing to stash");
    this.act(cx, "Stash", G.stashPushArgs(this.message, { staged }), { after: () => this.clearMessage() });
  }

  uncommit(cx) {
    if (!this.last) return;
    const subject = this.last.subject;
    this.act(cx, "Uncommit", G.uncommitArgs(this.last.parents.length > 0), {
      after: () => { if (!this.message.trim()) { this.message = subject; this.editor.set_value(subject); } } });
  }

  toggleAmend(cx) {
    if (this.busy) return;
    this.amend = !this.amend;
    if (this.amend && !this.message.trim() && this.last) {
      // The whole last message, body too.
      const root = this.root, on = this.on, context = this.context, version = this.contextVersion;
      cx.spawn(async (cx) => {
        const r = await exec("git", [...G.READ, "log", "-1", "--format=%B"], { cwd: root, on });
        if (this.contextVersion === version && key() === context && r.code === 0 && this.amend && !this.message.trim()) { this.message = r.stdout.trim(); this.editor.set_value(this.message); }
        cx.notify();
      });
    }
    cx.notify();
  }

  // The section checkbox: all staged unstages them, else stages them all.
  toggleSection(list, cx) {
    const paths = list.map((e) => e.path);
    if (!paths.length) return;
    const all = list.every((e) => e.staged === "all");
    this.act(cx, all ? "Unstage" : "Stage", [all ? (this.hasHead ? ["restore", "--staged", "--", ...paths] : ["rm", "--cached", "-q", "-r", "--", ...paths]) : ["add", "-A", "--", ...paths]]);
  }

  setListMode(mode, cx) { this.listMode = mode; this.model = null; this.repoModel = null; localStorage.setItem("list", mode); cx.notify(); }
  fold(key, cx) {
    if (this.folded.has(key)) this.folded.delete(key); else this.folded.add(key);
    this.model = null; this.repoModel = null;
    localStorage.setItem("folded", JSON.stringify([...this.folded]));
    cx.notify();
  }
  collapseSection(area, cx) {
    this.collapsed[area] = !this.collapsed[area]; this.model = null;
    localStorage.setItem("collapsed", JSON.stringify(this.collapsed));
    cx.notify();
  }

  // Inline destructive buttons ask on the button itself: the first click arms it, the second runs it.
  arm(id, cx, then) {
    if (this.armed === id) { this.armed = null; then(); return; }
    this.armed = id;
    cx.timer.after(3000, (cx) => { if (this.armed === id) { this.armed = null; cx.notify(); } });
    cx.notify();
  }

  // --- menus ------------------------------------------------------------------

  menu(items, cx, width = 250, search = false) {
    if (!this.root || this.context !== key()) return;
    const root = this.root, on = this.on, context = this.context;
    const actions = this.menuActions = {}, serial = ++this.menuSerial;
    const build = (list, prefix) => list.filter(Boolean).map((it, i) => {
      if (it.separator) return { separator: true };
      // IDs never repeat in this panel, even when an old popup delivers late.
      const id = `${prefix}-${i}`;
      if (it.run) actions[id] = (cx) => {
        // Check at execution, not just receipt: takePick schedules another task.
        if (this.menuActions !== actions || this.root !== root || this.on !== on || this.context !== context || key() !== context) return;
        this.menuActions = {};
        it.run(cx);
      };
      const { run: _r, sub, ...rest } = it;
      return { ...rest, id, ...(sub ? { sub: build(sub, id) } : {}) };
    }).filter((it, i, a) => !(it.separator && (i === 0 || i === a.length - 1 || a[i - 1].separator)));
    const out = build(items, `m${serial}`);
    openOverlay({ mod: "git-changes", kind: "popup", at: "pointer", width, height: menuHeight(out, search), props: { role: "menu", owner: this.uid, items: out, search } });
    cx.notify();
  }

  takePick(cx) {
    const pick = shared("git-changes.pick");
    if (!pick || pick.owner !== this.uid || pick.at === this.pickSeen) return;
    this.pickSeen = pick.at;
    const fn = this.menuActions[pick.id];
    if (fn) cx.spawn(async (cx) => { fn(cx, pick); cx.notify(); });
  }

  fileMenu(e, cx) {
    const staged = e.staged === "all";
    this.menu([
      { label: staged ? "Unstage" : e.conflict ? "Mark resolved" : "Stage", icon: staged ? "minus" : "plus", run: (cx) => this.act(cx, staged ? "Unstage" : "Stage", G.toggleArgs(e, this.hasHead)) },
      { label: "Show diff", icon: "diff", run: (cx) => this.pick(e, cx) },
      this.openWithItem(e),
      { separator: true },
      ...this.folderItems(e.path.includes("/") ? e.path.slice(0, e.path.lastIndexOf("/")) : ""),
      { separator: true },
      { label: "Copy path", icon: "copy", copy: e.path },
      { label: "Copy full path", icon: "copy", copy: `${this.root}/${e.path}` },
      { separator: true },
      { label: e.untracked ? "Trash file" : "Discard changes", icon: e.untracked ? "trash" : "undo", danger: true, run: (cx) => this.act(cx, "Discard", G.discardArgs(e, this.hasHead)) },
    ], cx);
  }

  folderMenu(row, cx) {
    const staged = row.staged === "all";
    this.menu([
      { label: staged ? "Unstage folder" : "Stage folder", icon: staged ? "minus" : "plus", run: (cx) => this.toggleSection(filesInside(row), cx) },
      { separator: true },
      ...this.folderItems(row.path),
      { separator: true },
      { label: "Copy path", icon: "copy", copy: row.path },
      { label: "Copy full path", icon: "copy", copy: `${this.root}/${row.path}` },
    ], cx);
  }

  folderItems(relative) {
    const dir = relative ? `${this.root}/${relative}` : this.root, local = !this.on;
    return [
      { label: "Open folder", icon: "folder", hint: local ? "" : "this computer only", disabled: !local, run: (cx) => this.openFolder(dir, cx) },
      { label: "Open in terminal", icon: "folder", run: () => this.openInTerminal(dir) },
    ];
  }

  openWithItem(e) {
    const hint = this.on ? "this computer only" : appWindow().platform !== "linux" ? "Linux only" : "";
    return { label: "Open with…", icon: "file", hint, disabled: Boolean(hint) || e.status === "D", run: (cx) => this.openWith(`${this.root}/${e.path}`, cx) };
  }

  openWith(file, cx) {
    const context = this.context;
    cx.spawn(async (cx) => {
      try {
        const apps = await Apps.applicationsFor(file);
        if (this.context !== context) return;
        if (!apps.length) return this.fail(cx, "No application opens this file");
        this.menu(apps.map((app) => ({ label: app.name, icon: "file", hint: app.isDefault ? "default" : "", run: (cx) => this.launch(app, file, cx) })), cx);
      } catch (e) {
        if (this.context === context) this.fail(cx, `Open with failed: ${String(e?.message ?? e)}`);
      }
    });
  }

  launch(app, file, cx) {
    const context = this.context;
    cx.spawn(async (cx) => {
      try { await Apps.launch(app, file, (ms) => cx.sleep(ms)); } catch (e) {
        if (!isTimeout(e) && this.context === context) this.fail(cx, `Open with ${app.name} failed: ${String(e?.message ?? e)}`);
      }
    });
  }

  openFolder(dir, cx) {
    const platform = appWindow().platform, opener = FILE_OPENERS[platform], context = this.context;
    if (!opener || this.on) return this.fail(cx, "Open folder works on this computer only");
    cx.spawn(async (cx) => {
      try {
        const r = await exec(opener, [dir], { timeout: OPEN_TIMEOUT });
        if (r.code !== 0 && platform !== "windows") throw new Error(G.gitError(r));
      } catch (e) {
        if (isTimeout(e) || this.context !== context) return;
        this.note = `Open folder failed: ${String(e?.message ?? e)}`; cx.notify();
      }
    });
  }

  openInTerminal(dir) {
    const space = spaces().find((sp) => sp.active);
    run("tab.new", { ...(space ? { space: space.id } : {}), folder: dir, name: baseName(dir) });
  }

  stashMenu(s, cx) {
    this.menu([
      { label: "Apply", icon: "check", hint: "keep", run: (cx) => this.act(cx, "Apply stash", G.stashArgs("apply", s.ref)) },
      { label: "Pop", icon: "fetch", hint: "apply & drop", run: (cx) => this.act(cx, "Pop stash", G.stashArgs("pop", s.ref)) },
      { label: "Show diff", icon: "diff", run: (cx) => this.pick(s, cx) },
      { separator: true },
      { label: "Drop", icon: "trash", danger: true, run: (cx) => this.act(cx, "Drop stash", G.stashArgs("drop", s.ref)) },
    ], cx);
  }

  commitMenu(c, cx) {
    const head = this.last && c.hash === this.last.hash, current = this.branch?.head;
    const refs = c.refs ?? [], local = refs.filter((r) => r.kind === "branch" && r.name !== current);
    const remote = refs.filter((r) => r.kind === "remote" && !refs.some((b) => b.kind === "branch" && r.name.endsWith(`/${b.name}`)));
    this.menu([
      ...local.map((r) => ({ label: `Checkout ${r.name}`, icon: "branch", run: (cx) => this.act(cx, "Checkout", G.checkoutArgs(r.name), { done: `Switched to ${r.name}` }) })),
      ...remote.map((r) => ({ label: `Checkout ${r.name}`, icon: "cloud", hint: "track", run: (cx) => this.act(cx, "Checkout", G.checkoutRemoteArgs(r.name), { done: `Tracking ${r.name}` }) })),
      !head && { label: "Checkout this commit", icon: "commit", hint: "detached", run: (cx) => this.act(cx, "Checkout", G.detachArgs(c.hash), { done: `Checked out ${c.short}` }) },
      { separator: true },
      { label: "Show diff", icon: "diff", run: (cx) => this.pick(c, cx) },
      { label: "Preview commit", icon: "eye", run: (cx) => this.previewCommit(c, cx) },
      { label: "Copy hash", icon: "copy", hint: "⌘C", copy: c.hash },
      { label: "Copy short hash", icon: "copy", hint: c.short, copy: c.short },
      { label: "Copy message", icon: "copy", copy: c.subject },
      { separator: true },
      head && { label: "Uncommit", icon: "undo", hint: "keep changes staged", run: (cx) => this.uncommit(cx) },
      { label: "Revert commit", icon: "reset", run: (cx) => this.act(cx, "Revert", G.revertArgs(c.hash), { done: `Reverted ${c.short}` }) },
    ], cx, 270);
  }

  previewCommit(c, cx) {
    const root = this.root, on = this.on, context = this.context;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", [...G.READ, ...G.commitMessageArgs(c.hash)], { cwd: root, on });
        if (this.context !== context) return;
        if (r.code !== 0) throw new Error(G.gitError(r));
        const commit = G.parseCommitMessage(r.stdout);
        openOverlay({ mod: "git-changes", kind: "dialog", width: PREVIEW_WIDTH, height: previewHeight(commit, this.windowHeight), props: { role: "commit", commit } });
      } catch (e) {
        if (this.context === context) this.fail(cx, `Preview failed: ${String(e?.message ?? e)}`);
      }
    });
  }

  optionsMenu(cx) {
    const any = this.entries.length > 0, tracked = this.entries.some((e) => !e.untracked), untracked = this.entries.some((e) => e.untracked);
    this.menu([
      { label: "Stage all", icon: "plus", disabled: !any, run: (cx) => this.act(cx, "Stage", G.stageAllArgs()) },
      { label: "Unstage all", icon: "minus", disabled: !this.entries.some((e) => e.staged !== "none"), run: (cx) => this.act(cx, "Unstage", G.unstageAllArgs(this.hasHead)) },
      { separator: true },
      { label: "Stash all", icon: "stash", disabled: !any, run: (cx) => this.stash(cx, false) },
      { label: "Stash staged", icon: "stash", disabled: !this.entries.some((e) => e.staged !== "none"), run: (cx) => this.stash(cx, true) },
      { label: "Pop latest stash", icon: "fetch", disabled: !this.stashes.length, run: (cx) => this.act(cx, "Pop stash", G.stashArgs("pop", "stash@{0}")) },
      { separator: true },
      { label: "Discard tracked changes", icon: "undo", danger: true, disabled: !tracked, run: (cx) => this.act(cx, "Discard", G.discardTrackedArgs(this.hasHead)) },
      { label: "Trash untracked files", icon: "trash", danger: true, disabled: !untracked, run: (cx) => this.act(cx, "Trash", G.trashUntrackedArgs()) },
      ...(this.forge ? [{ separator: true }, { label: this.showForge ? `Hide ${this.forge.label} & Issues tabs` : `Show ${this.forge.label} & Issues tabs`, icon: "cloud", run: (cx) => this.toggleForgeTabs(cx) }] : []),
    ], cx);
  }

  remoteMenu(cx) {
    const b = this.branch ?? {}, has = this.remotes.length > 0, onBranch = !b.detached && Boolean(b.head);
    this.menu([
      { label: "Fetch", icon: "refresh", disabled: !has, run: (cx) => this.remote(cx, "fetch") },
      { label: "Pull", icon: "fetch", hint: b.behind ? `↓${b.behind}` : "", disabled: !b.upstream, run: (cx) => this.remote(cx, "pull") },
      { label: "Pull (rebase)", icon: "fetch", disabled: !b.upstream, run: (cx) => this.remote(cx, "pull", { rebase: true }) },
      { separator: true },
      { label: b.upstream ? "Push" : "Publish branch", icon: "push", hint: b.ahead ? `↑${b.ahead}` : "", disabled: !has || !onBranch, run: (cx) => this.remote(cx, "push") },
      { label: "Force push (with lease)", icon: "push", danger: true, disabled: !has || !onBranch, run: (cx) => this.remote(cx, "push", { force: true }) },
    ], cx);
  }

  commitOptions(cx) {
    const remote = this.remotes.length > 0 && this.branch && !this.branch.detached;
    this.menu([
      { label: "Amend last commit", check: Boolean(this.amend), disabled: !this.last, run: (cx) => this.toggleAmend(cx) },
      { label: "Signoff", check: this.signoff, run: () => { this.signoff = !this.signoff; localStorage.setItem("signoff", this.signoff ? "1" : "0"); } },
      { separator: true },
      { label: this.amend ? "Amend & push" : "Commit & push", icon: "push", disabled: !remote, run: (cx) => this.commit(cx, true) },
      { label: "Stash all", icon: "stash", disabled: !this.entries.length, run: (cx) => this.stash(cx, false) },
      { separator: true },
      { label: "Uncommit last commit", icon: "undo", hint: "keep changes", disabled: !this.last, run: (cx) => this.uncommit(cx) },
    ], cx);
  }

  branchMenu(cx) {
    if (!this.root) return;
    const root = this.root, on = this.on, current = this.branch?.head;
    cx.spawn(async (cx) => {
      const r = await exec("git", [...G.READ, ...G.BRANCHES], { cwd: root, on });
      const branches = r.code === 0 ? G.parseBranches(r.stdout) : [];
      this.menu([
        ...branches.map((b) => ({ filterable: true, label: b.name, check: b.name === current, sub: this.branchActions(b, current),
          run: (cx) => b.name !== current && this.act(cx, "Switch branch", G.checkoutArgs(b.name), { done: `Switched to ${b.name}` }) })),
        { separator: true },
        current && { label: "Copy branch name", icon: "copy", copy: current },
      ], cx, 280, true);
    });
  }

  /** Asks for a name, then makes a branch starting at `from`; the dialog answers through the same pick channel as the menus. */
  newBranchDialog(from, cx) {
    if (!this.root || this.context !== key()) return;
    const root = this.root, on = this.on, context = this.context;
    const id = `m${++this.menuSerial}-new-branch`;
    const actions = this.menuActions = {};
    actions[id] = (cx, pick) => {
      if (this.menuActions !== actions || this.root !== root || this.on !== on || this.context !== context || key() !== context) return;
      this.menuActions = {};
      const name = String(pick?.name ?? "").trim();
      if (!name) return;
      const checkout = Boolean(pick.checkout);
      this.act(cx, "New branch", G.newBranchArgs(name, from, checkout), { done: checkout ? `Created and switched to ${name}` : `Created ${name}` });
    };
    openOverlay({ mod: "git-changes", kind: "dialog", width: NEW_BRANCH_WIDTH, height: NEW_BRANCH_HEIGHT, props: { role: "branch-new", owner: this.uid, id, from } });
    cx.notify();
  }

  /** The right-click menu of one branch in the switcher: what git can do with it from the checked-out branch. */
  branchActions(b, current) {
    const n = b.name, here = n === current, detached = !current || Boolean(this.branch?.detached), cur = current ?? "current";
    const u = here ? null : G.updateBranchArgs(b);
    return [
      { label: "Checkout", icon: "branch", disabled: here, run: (cx) => this.act(cx, "Switch branch", G.checkoutArgs(n), { done: `Switched to ${n}` }) },
      { label: `Checkout and rebase onto ${cur}`, icon: "branch", disabled: here || detached, run: (cx) => this.act(cx, "Rebase", G.checkoutRebaseArgs(n, current), { done: `Rebased ${n} onto ${current}` }) },
      { label: `New branch from ${n}…`, icon: "plus", run: (cx) => this.newBranchDialog(n, cx) },
      { separator: true },
      here
        ? { label: "Update (pull)", icon: "arrow-down-to-line", run: (cx) => this.remote(cx, "pull") }
        : { label: "Update (fast-forward)", icon: "arrow-down-to-line", disabled: Boolean(u.error), hint: u.error ? "no upstream" : "", run: (cx) => this.act(cx, `Update ${n}`, u.cmds, { remote: true, done: `Updated ${n}` }) },
      { label: "Push", icon: "push", disabled: !here, hint: here ? "" : "check out first", run: (cx) => this.remote(cx, "push") },
      { separator: true },
      { label: `Rebase ${cur} onto ${n}`, icon: "rows", disabled: here || detached, run: (cx) => this.act(cx, "Rebase", G.rebaseArgs(n), { done: `Rebased ${current} onto ${n}` }) },
      { label: `Merge ${n} into ${cur}`, icon: "commit", disabled: here || detached, run: (cx) => this.act(cx, "Merge", G.mergeArgs(n), { done: `Merged ${n} into ${current}` }) },
      { separator: true },
      { label: "Copy branch name", icon: "copy", copy: n },
      { label: "Delete branch", icon: "trash", danger: true, disabled: here, run: (cx) => this.act(cx, "Delete branch", G.deleteBranchArgs(n), { done: `Deleted ${n}` }) },
    ];
  }

  // --- keyboard ---------------------------------------------------------------

  changesKeys() {
    const { rows, byKey } = this.rowsModel();
    return { tab: "changes", rows, byKey, scroll: this.changesScroll, keyOf: itemKey,
      open: (row, cx) => this[ROW_ACTIONS[row.type]](row, "body", cx) };
  }

  repoKeys() {
    const { rows, byKey } = this.repoRowsModel();
    return { tab: "repo", rows, byKey, scroll: this.repoScroll, keyOf: repoRowKey,
      open: (row, cx) => this.repoRowClicked(row.key, cx) };
  }

  historyKeys() {
    const h = this.history;
    return { tab: "history", rows: h.commits.map((c) => ({ key: c.hash, type: "commit" })), byKey: h.index, scroll: h.scroll,
      keyOf: historyRowKey, open: (row, cx) => this.pickCommit(h.find(row.key), 1, cx) };
  }

  keyboardList() {
    if (this.tab === "history") return this.historyKeys();
    return this.tab === "repo" ? this.repoKeys() : this.changesKeys();
  }

  /** The highlighted row: the last one clicked or reached by the keyboard, until the diff tab shows something else; then the row the diff tab shows. */
  selectedKey(list, shownItem = this.shown()) {
    const shown = list.keyOf(shownItem), cursor = this.cursor[list.tab];
    return cursor?.shown === shown && list.byKey.has(cursor.key) ? cursor.key : shown;
  }

  remember(list, key) { this.cursor[list.tab] = { key, shown: list.keyOf(this.shown()) }; }

  /** None while the message box has the keyboard; only ↑ and ↓ while the filter has it, so ← → move its caret. */
  listTakes(keystroke) { return !this.typing && (!this.filtering || keystroke in MOVES); }

  /** Handles ↑ ↓ (select the row above or below), ← → (fold or unfold a group or folder) and ↩ (open the row); false for any other key. */
  navigate(key, cx) {
    if (!(key in MOVES || key in FOLDS || key === "enter")) return false;
    const list = this.keyboardList();
    if (!this.root || !list.rows.length) return false;
    const at = list.rows.findIndex((r) => r.key === this.selectedKey(list)), row = list.rows[at];
    if (key in MOVES) this.moveTo(list, stepIndex(at, MOVES[key], list.rows.length), cx);
    else if (key === "enter" || (FOLDABLE.has(row?.type) && isFolded(row) !== FOLDS[key])) this.openRow(list, row, cx);
    return true;
  }

  /** Selects the row at `index` and scrolls to it; a file, stash or commit also opens in the diff tab. */
  moveTo(list, index, cx) {
    const row = list.rows[index];
    if (FOLDABLE.has(row.type)) this.remember(list, row.key);
    else this.openRow(list, row, cx);
    list.scroll.scroll_to_item(index);
    cx.notify();
  }

  /** Takes the keyboard back from the diff tab, which takes it when it opens or is selected. */
  keepKeyboard(cx) {
    this.handle.focus();
    cx.timer.after(KEYBOARD_BACK_MS, () => this.handle.focus());
  }

  openRow(list, row, cx) {
    if (!row) return;
    list.open(row, cx);
    this.remember(list, row.key);
    cx.notify();
  }

  // --- drawing ----------------------------------------------------------------

  iconButton(id, name, tip, onClick, t, { danger, disabled, label, active, size = 22 } = {}) {
    const armed = this.armed === id;
    return h_flex().id(id).h(size).min_w(size).px(label || armed ? 6 : 4).gap(4).flex_none().items_center().justify_center().rounded(5)
      .text_color(disabled ? t.dim : armed || danger ? t.ansi1 : t.muted).text_size(12).tooltip(tip)
      .when(armed, (e) => e.bg(t.ansi1 + "22")).when(Boolean(active) && !disabled, (e) => e.bg(t.selected).text_color(t.accent))
      .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover).text_color(danger || armed ? t.ansi1 : t.foreground)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); if (!disabled) onClick(cx); })
      .child(svg(icon(name)).size(13).flex_none())
      .when(Boolean(label || armed), (e) => e.child(armed ? "Sure?" : label));
  }

  // Connected icon toggles: one cell per choice, the chosen one highlighted.
  pills(id, choices, value, onPick, t) {
    return h_flex().p(2).gap(2).flex_none().rounded(7).border_1().border_color(t.border).children(choices.map(([v, name, tip]) =>
      h_flex().id(`${id}-${v}`).size(20).items_center().justify_center().rounded(5).cursor_pointer().tooltip(tip)
        .text_color(value === v ? t.accent : t.muted).when(value === v, (e) => e.bg(t.selected)).hover((s) => s.bg(value === v ? t.selected : t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); if (value !== v) onPick(v, cx); })
        .child(svg(icon(name)).size(12))));
  }

  // A button with a dropdown half, like Zed's "Push ⌄" and "Commit ⌄".
  split(id, text, t, { primary, enabled, onClick, onMenu, tip, iconName }) {
    const fg = !enabled ? t.dim : primary ? t.solid_foreground : t.foreground, bg = primary && enabled ? t.solid : t.raised;
    return h_flex().id(id).h(26).flex_none().items_center().rounded(6).border_1().border_color(primary && enabled ? t.solid : t.border).bg(bg).text_color(fg).text_size(12)
      .child(h_flex().id(`${id}-main`).h_full().px(10).gap(5).items_center().rounded_l(6).tooltip(tip)
        .when(enabled, (e) => e.cursor_pointer().hover((s) => s.bg(primary ? t.solid : t.hover).opacity(0.88)))
        .on_click((_e, cx) => { if (enabled) onClick(cx); })
        .when(Boolean(iconName), (e) => e.child(svg(icon(iconName)).size(12).flex_none()))
        .child(text))
      .child(div().w(1).h(14).bg(primary && enabled ? t.solid_foreground + "44" : t.border))
      .child(h_flex().id(`${id}-menu`).h_full().px(5).items_center().rounded_r(6).cursor_pointer().hover((s) => s.bg(primary && enabled ? t.solid : t.hover).opacity(0.88))
        .on_click((_e, cx) => onMenu(cx))
        .child(svg(icon("chevron-down")).size(12).text_color(primary && enabled ? t.solid_foreground : t.muted)));
  }

  actionIcon(id, name, tip, t, { danger, armed } = {}) {
    return h_flex().id(id).size(ACTION).flex_none().items_center().justify_center().rounded(5).tooltip(armed ? "Click again to confirm" : tip)
      .text_color(armed ? t.ansi1 : t.dim).when(armed, (e) => e.bg(t.ansi1 + "22"))
      .hover((s) => s.bg(t.hover).text_color(danger || armed ? t.ansi1 : t.foreground))
      .child(svg(icon(name)).size(13).flex_none());
  }

  rowBody(key, t, { selected = false, gap = 8, depth = 0, tip } = {}) {
    return h_flex().id(`in-${key}`).flex_1().min_w(0).h_full().pl(START + depth * INDENT).pr(PAD).gap(gap).items_center().rounded(6).cursor_pointer()
      .border_1().border_color(selected ? t.accent : t.background + "00").when(selected, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .when(Boolean(tip), (el) => el.tooltip(tip));
  }

  sectionRowView(row, t, selected) {
    return this.rowBody(row.key, t, { selected, gap: COUNT_GAP })
      .child(svg(icon(row.folded ? "chevron-right" : "chevron-down")).size(12).flex_none().text_color(t.dim))
      .child(div().flex_1().text_size(12).text_color(t.muted).child(row.title))
      .when(row.area !== "stash", (e) => e.child(checkbox(`check-${row.area}`, row.staged, t)))
      .child(div().w(COUNT).flex_none().px(4).rounded(4).bg(t.raised).text_size(10.5).text_color(t.muted).text_center().child(String(row.count)));
  }

  folderRowView(row, t, selected) {
    return this.rowBody(row.key, t, { selected, gap: 6, depth: row.depth, tip: row.path })
      .when(row.area !== BRANCH, (el) => el.child(checkbox(`stage-dir-${row.key}`, row.staged, t)))
      .child(svg(icon(row.open ? "chevron-down" : "chevron-right")).size(11).flex_none().text_color(t.dim))
      .child(svg(icon("folder")).size(13).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(row.name))
      .when(!row.open, (el) => el.child(div().text_size(10.5).text_color(t.dim).child(String(row.files))));
  }

  fileRowView(row, t, selected) {
    const e = row.entry, armed = this.armed === `discard-${e.path}`, staging = row.area !== BRANCH;
    const color = e.conflict || e.status === "D" ? t.ansi1 : e.untracked || e.status === "A" ? t.ansi2 : t.blocked;
    return this.rowBody(row.key, t, { selected, depth: row.depth, tip: e.from ? `${e.from} → ${e.path}` : e.path })
      .when(staging, (el) => el.child(checkbox(`stage-${e.path}`, e.staged, t)))
      .child(div().w(10).flex_none().text_size(11).text_color(color).child(e.untracked ? "U" : e.status))
      .child(h_flex().flex_1().min_w(0).items_center()
        .child(div().max_w(240).min_w(0).truncate().text_color(e.status === "D" ? t.muted : t.foreground).when(e.status === "D", (el) => el.line_through()).child(row.name))
        .when(this.listMode === "flat", (el) => el.child(div().pl(6).min_w(0).flex_1().truncate().text_size(11).text_color(t.dim).child(row.dir))))
      .when(armed, (el) => el.child(div().text_size(11).text_color(t.ansi1).child("Sure?")))
      .when(!armed && !e.untracked, (el) => el
        .child(div().text_size(11).text_color(t.ansi2).child(`+${e.add}`))
        .child(div().text_size(11).text_color(t.ansi1).child(`−${e.del}`)))
      .when(staging, (el) => el.child(this.actionIcon(`discard-${e.path}`, e.untracked ? "trash" : "undo", e.untracked ? "Trash file" : "Discard changes", t, { danger: true, armed })));
  }

  stashRowView(row, t, selected) {
    const s = row.stash;
    return this.rowBody(row.key, t, { selected })
      .child(svg(icon("stash")).size(13).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().child(s.subject || s.ref))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(s.when))
      .child(this.actionIcon(`apply-${s.ref}`, "check", "Apply (keep the stash)", t))
      .child(this.actionIcon(`pop-${s.ref}`, "fetch", "Pop (apply and drop)", t))
      .child(this.actionIcon(`drop-${s.ref}`, "trash", "Drop", t, { danger: true, armed: this.armed === `drop-${s.ref}` }));
  }

  listRow(row, t, selectedKey, height) {
    return h_flex().id(`row-${row.key}`).w_full().h(height).flex_none().px(OUTER)
      .child(this[ROW_VIEWS[row.type]](row, t, row.key === selectedKey));
  }

  pressed(e) {
    this.press = e.local_position && e.bounds ? { x: e.local_position.x, width: e.bounds.width } : null;
  }

  rowClicked(key, cx) {
    const row = this.rowsModel().byKey.get(key), press = this.press, zoom = settings().zoom ?? 1;
    this.press = null;
    if (!row) return;
    this[ROW_ACTIONS[row.type]](row, press ? zoneAt(row, press.x / zoom, press.width / zoom) : "body", cx);
    this.remember(this.changesKeys(), key);
  }

  sectionAction(row, zone, cx) {
    if (zone === "stage") this.toggleSection(row.list, cx); else this.collapseSection(row.area, cx);
  }

  folderAction(row, zone, cx) {
    if (zone === "stage") this.toggleSection(filesInside(row), cx); else this.fold(`${row.area}:${row.path}`, cx);
  }

  fileAction(row, zone, cx) {
    const e = row.entry;
    if (zone === "stage") this.act(cx, e.staged === "all" ? "Unstage" : "Stage", G.toggleArgs(e, this.hasHead));
    else if (zone === "discard") this.arm(`discard-${e.path}`, cx, () => this.act(cx, "Discard", G.discardArgs(e, this.hasHead)));
    else this.pick(e, cx);
  }

  stashAction(row, zone, cx) {
    const ref = row.stash.ref;
    if (zone === "apply") this.act(cx, "Apply stash", G.stashArgs("apply", ref));
    else if (zone === "pop") this.act(cx, "Pop stash", G.stashArgs("pop", ref));
    else if (zone === "drop") this.arm(`drop-${ref}`, cx, () => this.act(cx, "Drop stash", G.stashArgs("drop", ref)));
    else this.pick(row.stash, cx);
  }

  rowMenu(key, cx) {
    const row = this.rowsModel().byKey.get(key);
    if (row?.type === "file") this.fileMenu(row.entry, cx);
    else if (row?.type === "folder") this.folderMenu(row, cx);
    else if (row?.type === "stash") this.stashMenu(row.stash, cx);
  }

  fileList(t, selectedKey) {
    const { rows } = this.rowsModel(), zoom = settings().zoom ?? 1;
    const rowPx = Math.max(1, Math.round(ROW * zoom)), height = rowPx / zoom;
    return div().id("git-changes-rows").flex_1().min_h(0).relative().py(4)
      .on_mouse_down("left", (e) => this.pressed(e))
      .child(v_virtual_list(this.listId, rows.length, rowPx, (i) => rows[i].key,
        (range) => rows.slice(range.start, range.end).map((row) => this.listRow(row, t, selectedKey, height)))
        .on_item_click((key, cx) => this.rowClicked(key, cx))
        .on_item_secondary_click((key, _e, cx) => this.rowMenu(key, cx))
        .track_scroll(this.changesScroll)
        .size_full())
      .child(Scrollbar.vertical(this.listId).viewport_from_layout().absolute().inset_0());
  }

  repoRowClicked(key, cx) {
    const row = this.repoRowsModel().byKey.get(key);
    if (row?.type === "folder") this.fold(`${BRANCH}:${row.path}`, cx);
    else if (row?.type === "file") this.pickBranch({ ...row.entry, area: "base-file" }, cx);
    if (row) this.remember(this.repoKeys(), key);
  }

  repoRowMenu(key, cx) {
    const row = this.repoRowsModel().byKey.get(key);
    if (!row) return;
    const path = row.type === "file" ? row.entry.path : row.path;
    const folder = row.type === "file" ? row.dir : row.path;
    this.menu([
      row.type === "file" && { label: "Show diff", icon: "diff", run: (cx) => this.repoRowClicked(key, cx) },
      row.type === "file" && this.openWithItem(row.entry),
      { separator: true },
      ...this.folderItems(folder),
      { separator: true },
      { label: "Copy path", icon: "copy", copy: path },
      { label: "Copy full path", icon: "copy", copy: `${this.root}/${path}` },
    ], cx);
  }

  repoList(t, selectedKey) {
    const { rows } = this.repoRowsModel(), zoom = settings().zoom ?? 1;
    const rowPx = Math.max(1, Math.round(ROW * zoom)), height = rowPx / zoom;
    return div().id("git-changes-repo-rows").flex_1().min_h(0).relative().py(4)
      .child(v_virtual_list(this.repoListId, rows.length, rowPx, (i) => rows[i].key,
        (range) => rows.slice(range.start, range.end).map((row) => this.listRow(row, t, selectedKey, height)))
        .on_item_click((key, cx) => this.repoRowClicked(key, cx))
        .on_item_secondary_click((key, _e, cx) => this.repoRowMenu(key, cx))
        .track_scroll(this.repoScroll)
        .size_full())
      .child(Scrollbar.vertical(this.repoListId).viewport_from_layout().absolute().inset_0());
  }

  repoView(t, shown) {
    const view = v_flex().id("git-changes-repo").flex_1().min_h(0), notice = (text) => view.child(div().p(12).text_color(t.dim).child(text));
    if (!this.repo) return notice("Loading the branch's changes…");
    if (this.repo.error) return notice(this.repo.error);
    if (!this.repo.entries.length) return notice(`No commits since ${this.repo.base}`);
    if (!this.repoRowsModel().rows.length) return notice(this.noMatchText());
    return view.child(this.repoList(t, this.selectedKey(this.repoKeys(), shown)));
  }

  /** Picks which repository to show for the folder in focus (null goes back to the list). */
  pickRepo(path, cx) {
    const parent = path ? this.reposFolder : location().parent;
    savePick(parent, path);
    chooserFor = path ? null : parent;
    this.refresh(cx);
    cx.notify();
  }

  repoChoice(t, label, path) {
    return div().id(`repo-${label}`).h(26).px(8).flex().items_center().rounded(4).cursor_pointer().text_size(12).text_color(t.foreground)
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.pickRepo(path, cx)).child(label);
  }

  noMatchText() { return `No files match “${this.filter.trim()}”`; }

  filterBar(t) {
    return h_flex().id("filter").h(26).flex_none().mx(8).my(6).pl(8).pr(2).gap(6).items_center().rounded(6).border_1()
      .border_color(this.filtering ? t.accent : t.border).bg(t.background).cursor_text()
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.filterBox.focus(); })
      .child(svg(icon("search")).size(12).flex_none().text_color(this.filtering ? t.accent : t.dim))
      .child(Input.new(this.filterBox).flex_1().min_w(0).text_size(12).text_color(t.foreground))
      .when(Boolean(this.filter), (e) => e.child(this.iconButton("clear-filter", "x", "Clear the filter · Esc", (cx) => this.clearFilter(cx), t, { size: 20 })));
  }

  emptyNotice(t) {
    return v_flex().flex_none().py(18).gap(4).items_center().text_color(t.dim)
      .child(div().child("No changes to commit"))
      .when(this.branch?.ahead > 0, (e) => e.child(div().text_size(11).child(`${this.branch.ahead} commit${this.branch.ahead > 1 ? "s" : ""} to push`)));
  }

  changesView(t, shown) {
    const list = v_flex().id("git-changes-list").flex_1().min_h(0);
    if (!this.root) return list.p(6).child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? "Loading changes…" : "No folder")))
      .children((this.repos ?? []).map((r) => this.repoChoice(t, r.name, r.path)));
    const unmatched = this.entries.length > 0 && !matchingPath(this.entries, this.filter).length;
    return list.when(this.entries.length === 0, (e) => e.child(this.emptyNotice(t)))
      .when(unmatched, (e) => e.child(div().p(12).text_color(t.dim).child(this.noMatchText())))
      .when(this.rowsModel().rows.length > 0, (e) => e.child(this.fileList(t, this.selectedKey(this.changesKeys(), shown))));
  }

  // A row of the graph picked: the uncommitted row shows every change.
  pickCommit(c, _clicks, cx) { this.pick(c.uncommitted ? { area: "all" } : c, cx); }

  historyView(t, shown) {
    return this.history.view(t, {
      selected: this.selectedKey(this.historyKeys(), shown),
      panelWidth: this.panelWidth, loading: this.loading,
      onPick: (c, clicks, cx) => { this.pickCommit(c, clicks, cx); this.remember(this.historyKeys(), c.hash); },
      onMenu: (c, cx) => (c.uncommitted ? this.optionsMenu(cx) : this.commitMenu(c, cx)),
      onMore: (cx) => { this.history.more(); this.refresh(cx); cx.notify(); },
    });
  }

  tabs(t) {
    const tab = (id, label) => div().id(`tab-${id}`).flex_1().h_full().flex().items_center().justify_center().cursor_pointer().text_size(12.5)
      .text_color(this.tab === id ? t.foreground : t.muted).when(this.tab === id, (e) => e.border_b(2).border_color(t.accent)).hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => this.setTab(id, cx)).child(label);
    return h_flex().h(34).flex_none().border_b(1).border_color(t.border)
      .child(tab("changes", this.entries.length ? `Changes (${this.entries.length})` : "Changes"))
      .child(tab("repo", "Repo"))
      .child(tab("history", "History"))
      .when(Boolean(this.forge && this.showForge), (e) => e
        .child(tab("reviews", this.forge.label))
        .child(tab("issues", "Issues")));
  }

  // The reviewer filter applies to PR/MR lists only, so it gets its own cache entry.
  forgeCacheKey(kind = this.tab === "issues" ? "issues" : "reviews") {
    const scope = kind === "reviews" && this.forgeReviewer ? "reviewer" : "all";
    return `${this.root}:${kind}:${this.forgeState}:${scope}`;
  }

  forgeRawItems() {
    return this.forgeCache[this.forgeCacheKey()] ?? [];
  }

  forgeItems() {
    let list = this.forgeRawItems();
    if (this.forgeLabel) list = list.filter((it) => (it.labels ?? []).includes(this.forgeLabel));
    const q = this.filter.trim().toLowerCase();
    if (!q) return list;
    return list.filter((it) => `#${it.number} ${it.title} ${it.author} ${(it.labels ?? []).join(" ")}`.toLowerCase().includes(q));
  }

  forgeLabelMenu(cx) {
    const counts = new Map();
    for (const it of this.forgeRawItems()) for (const l of it.labels ?? []) counts.set(l, (counts.get(l) ?? 0) + 1);
    const labels = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    this.menu([
      { label: "All labels", check: !this.forgeLabel, run: () => { this.forgeLabel = null; } },
      ...(labels.length ? [{ separator: true }, ...labels.map(([l, n]) => ({
        label: l, hint: String(n), check: this.forgeLabel === l,
        run: () => { this.forgeLabel = this.forgeLabel === l ? null : l; },
      }))] : []),
    ], cx);
  }

  forgeToolbar(t) {
    const segment = (id, text, state) => {
      const on = this.forgeState === state;
      return div().id(id).h(20).px(8).flex().items_center().rounded(5).text_size(11.5).cursor_pointer()
        .text_color(on ? t.foreground : t.muted).when(on, (e) => e.bg(t.raised).border_1().border_color(t.border))
        .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => { if (!on) { this.forgeState = state; this.forgeLabel = null; this.loadForgeList(cx); cx.notify(); } }).child(text);
    };
    const count = this.forgeItems().length;
    return h_flex().h(32).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(h_flex().p(2).gap(2).rounded(7).border_1().border_color(t.border)
        .child(segment("forge-open", "Open", "open"))
        .child(segment("forge-closed", "Closed", "closed")))
      .when(this.tab !== "issues", (e) => e.child(div().id("forge-reviewer-filter").h(22).px(7).flex().items_center().rounded(5).border_1()
        .border_color(this.forgeReviewer ? t.accent + "66" : t.border).bg(this.forgeReviewer ? t.accent + "1a" : t.background)
        .cursor_pointer().text_size(11).text_color(this.forgeReviewer ? t.accent : t.muted).hover((s) => s.bg(t.hover))
        .tooltip("Show only the PRs/MRs where you are a reviewer")
        .on_click((_e, cx) => { this.forgeReviewer = !this.forgeReviewer; this.loadForgeList(cx); cx.notify(); })
        .child("Reviewing me")))
      .child(h_flex().id("forge-label-filter").h(22).px(7).gap(4).items_center().rounded(5).border_1()
        .border_color(this.forgeLabel ? t.accent + "66" : t.border).bg(this.forgeLabel ? t.accent + "1a" : t.background)
        .cursor_pointer().text_size(11).text_color(this.forgeLabel ? t.accent : t.muted).hover((s) => s.bg(t.hover))
        .tooltip("Filter by label")
        .on_click((_e, cx) => this.forgeLabelMenu(cx))
        .child(svg(icon("tag")).size(11).flex_none())
        .child(div().max_w(80).truncate().child(this.forgeLabel || "Label")))
      .child(div().flex_1().text_right().text_size(11).text_color(t.dim).child(this.forgeLoading ? "Loading…" : `${count}`))
      .child(this.iconButton("refresh-forge", "refresh", "Refresh", (cx) => this.loadForgeList(cx, true), t, { disabled: this.forgeLoading }));
  }

  forgeView(t) {
    if (this.forgeError) return div().flex_1().p(12).text_size(12).text_color(t.ansi1).child(this.forgeError);
    const items = this.forgeItems();
    if (this.forgeLoading && !items.length) return div().flex_1().p(12).text_size(12).text_color(t.dim).child(`Loading ${this.tab === "issues" ? "issues" : this.forge?.label ?? "PRs"}…`);
    if (!items.length) return div().flex_1().p(12).text_size(12).text_color(t.dim).child(`No ${this.forgeState} ${this.tab === "issues" ? "issues" : this.forge?.label ?? "PRs"}${this.forgeReviewer && this.tab !== "issues" ? " where you are a reviewer" : ""}.`);
    const prefix = this.tab === "reviews" && this.forge?.singular === "MR" ? "!" : "#";
    const ciDot = (state) => (state === "pass" ? { text: "✓", color: t.ansi2 } : state === "fail" ? { text: "✗", color: t.ansi1 } : state === "running" ? { text: "●", color: t.ansi3 ?? t.accent } : null);
    return v_flex().id(`gc-forge-list-${this.tab}`).flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(4)
      .children(items.map((it) => {
        const dot = it.kind === "review" ? ciDot(it.ciState) : null;
        const meta = [
          it.author ? `@${it.author}` : "",
          it.head ? it.head : "",
          it.assignees?.length ? `→ ${it.assignees.map((a) => `@${a}`).join(", ")}` : "",
          it.commentCount ? `💬 ${it.commentCount}` : "",
        ].filter(Boolean).join(" · ");
        const linkedReviews = it.kind === "issue" ? it.linkedReviews : null;
        const linkedReviewBadges = it.kind !== "issue" || linkedReviews === undefined ? null
          : !Array.isArray(linkedReviews) ? [div().px(5).py(1).rounded(4).bg(t.background).text_size(10).text_color(t.dim).child("PR?")]
            : !linkedReviews.length ? null
              : linkedReviews.slice(0, 3).map((pr, pi) => {
                const isOpen = ["open", "opened"].includes(String(pr.state).toLowerCase());
                const status = isOpen ? (pr.draft ? "draft" : "open") : String(pr.state || "closed").toLowerCase();
                const label = `${this.forge?.singular ?? "PR"} #${pr.number} · ${status}`;
                const color = t.ansi3 ?? t.accent;
                return div().id(`forge-issue-${it.number}-pr-${pi}`).px(5).py(1).rounded(4).bg(isOpen ? color + "22" : t.background)
                  .text_size(10).text_color(isOpen ? color : t.muted).cursor_pointer()
                  .tooltip(pr.title || label)
                  .on_click((event, cx) => { cx.stop_propagation(); openExternal(pr.url); })
                  .child(label);
              });
        if (Array.isArray(linkedReviewBadges) && linkedReviews.length > 3) {
          linkedReviewBadges.push(div().text_size(10).text_color(t.dim).child(`+${linkedReviews.length - 3}`));
        }
        return v_flex().id(`forge-${it.kind}-${it.number}`).px(8).py(6).gap(2).rounded(6).cursor_pointer().border_1().border_color(t.border).bg(t.raised)
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.pickForge(it, cx))
          .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.forgeCursor = it; this.forgeMenu(it, cx); })
          .child(h_flex().gap(6).items_center()
            .child(div().flex_none().text_size(11.5).font_semibold().text_color(it.draft ? t.dim : t.accent).child(`${prefix}${it.number}`))
            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(it.title))
            .when(Boolean(dot), (e) => e.child(div().flex_none().text_size(11).text_color(dot.color).child(dot.text))))
          .when(Boolean(meta), (e) => e.child(div().truncate().text_size(11).text_color(t.dim).child(meta)))
          .when(Boolean(linkedReviewBadges), (e) => e.child(h_flex().gap(4).pt(2).flex_wrap().children(linkedReviewBadges)))
          .when(Boolean(it.labels?.length), (e) => e.child(h_flex().gap(4).flex_wrap().pt(2)
            .children(it.labels.slice(0, 5).map((l, li) => div().id(`forge-${it.kind}-${it.number}-lbl-${li}`).px(5).py(1).rounded(4)
              .bg(this.forgeLabel === l ? t.accent + "33" : t.accent + "1a").text_size(10.5).text_color(t.accent).cursor_pointer()
              .on_click((_e, cx) => { cx.stop_propagation(); this.forgeLabel = this.forgeLabel === l ? null : l; cx.notify(); })
              .child(l)))));
      }));
  }

  ciChip(t) {
    const ci = this.ci;
    if (!this.forge || !this.showForge || !ci || ci.state === "none") return null;
    const color = ci.state === "pass" ? t.ansi2 : ci.state === "fail" ? t.ansi1 : t.ansi3 ?? t.accent;
    const glyph = ci.state === "pass" ? "✓" : ci.state === "fail" ? "✗" : "●";
    return h_flex().id("gc-ci-chip").h(22).px(6).gap(4).flex_none().items_center().rounded(5).border_1().border_color(color + "55").bg(color + "18")
      .cursor_pointer().text_size(11).text_color(color).tooltip(`CI: ${ci.summary}`)
      .hover((s) => s.bg(color + "2a"))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.ciMenu(cx); })
      .child(glyph).child("CI");
  }

  lineCounts(entries, t) {
    return h_flex().pl(4).gap(4).items_center().text_size(11)
      .child(div().text_color(t.ansi2).child(`+${sumOf(entries, "add")}`))
      .child(div().text_color(t.ansi1).child(`−${sumOf(entries, "del")}`));
  }

  viewSwitches(t) {
    return [
      this.pills("list", [["tree", "list-tree", "Folder tree"], ["flat", "list", "Flat list"]], this.listMode, (m, cx) => this.setListMode(m, cx), t),
      this.pills("layout", [["unified", "rows", "Diff in one column"], ["split", "columns", "Diff in two columns: before | after"]], getLayout(), (m, cx) => { setLayout(m); cx.notify(); }, t),
    ];
  }

  compareMenu(which, cx) {
    if (!this.root) return;
    const { root, on } = this;
    cx.spawn(async (cx) => {
      const r = await exec("git", [...G.READ, "for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads", "refs/remotes"], { cwd: root, on });
      const refs = r.code === 0 ? r.stdout.split("\n").map((s) => s.trim()).filter((s) => s && !s.endsWith("/HEAD")).slice(0, 35) : [];
      const current = which === "base" ? this.compareBase : this.compareHead;
      const pick = (val, cx) => {
        if (which === "base") this.compareBase = val;
        else this.compareHead = val;
        this.repo = null; this.repoModel = null;
        this.refresh(cx); cx.notify();
      };
      this.menu([
        { label: which === "base" ? "Auto base" : "Current (HEAD)", check: !current, run: (cx) => pick(null, cx) },
        { separator: true },
        ...refs.map((ref) => ({ label: ref, check: current === ref, run: (cx) => pick(ref, cx) })),
      ], cx);
    });
  }

  repoToolbar(t) {
    const repo = this.repo, entries = repo?.entries ?? [], any = entries.length > 0 && Boolean(repo.mergeBase);
    const chip = (id, label, tip, which) => h_flex().id(id).h(22).px(6).gap(3).flex_none().items_center().rounded(5).border_1().border_color(t.border).bg(t.background)
      .cursor_pointer().text_size(11).text_color(t.foreground).hover((s) => s.bg(t.hover)).tooltip(tip)
      .on_click((_e, cx) => this.compareMenu(which, cx))
      .child(div().max_w(90).truncate().child(label))
      .child(svg(icon("chevron-down")).size(10).flex_none().text_color(t.dim));
    return v_flex().flex_none().border_b(1).border_color(t.border)
      .child(h_flex().h(30).px(8).gap(4).items_center()
        .child(div().text_size(11).text_color(t.dim).child("Compare:"))
        .child(chip("repo-base", this.compareBase || repo?.baseRef || "base", "Choose base branch", "base"))
        .child(div().text_size(11).text_color(t.dim).child("→"))
        .child(chip("repo-head", this.compareHead || "HEAD", "Choose target branch", "head"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(11).text_color(t.dim).child(`${entries.length} ${entries.length === 1 ? "file" : "files"}`)))
      .child(h_flex().h(30).px(8).gap(4).items_center().border_t(1).border_color(t.border)
        .child(this.iconButton("view-diff-base", "diff", repo?.base ? `Show every change (${repo.base}) in the main area` : "Show every change of the branch",
          (cx) => this.pickBranch({ area: "base" }, cx), t, { label: "View Diff", disabled: !any }))
        .when(any, (e) => e.child(this.lineCounts(entries, t)))
        .child(div().flex_1())
        .children(this.viewSwitches(t))
        .child(this.iconButton("refresh-repo", "refresh", "Refresh", (cx) => this.refresh(cx), t, { disabled: Boolean(this.busy) })));
  }

  toolbar(t) {
    const busy = Boolean(this.busy), any = this.entries.length > 0, allStaged = any && this.entries.every((e) => e.staged === "all");
    if (this.tab === "reviews" || this.tab === "issues") return this.forgeToolbar(t);
    if (this.tab === "repo") return this.repoToolbar(t);
    if (this.tab === "history") {
      const h = this.history, n = h.base.length;
      const segment = (id, text, on, all) => div().id(id).h(20).px(8).flex().items_center().rounded(5).text_size(11.5).cursor_pointer()
        .text_color(on ? t.foreground : t.muted).when(on, (e) => e.bg(t.raised).border_1().border_color(t.border))
        .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => { if (!on) { h.setAll(all); this.refresh(cx); cx.notify(); } }).child(text);
      return h_flex().h(32).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(h_flex().p(2).gap(2).rounded(7).border_1().border_color(t.border)
          .child(segment("history-all", "All branches", h.all, true)).child(segment("history-current", "Current", !h.all, false)))
        .child(this.iconButton("history-remotes", "cloud", h.remotes ? "Showing every remote branch: click to show only the upstream" : "Showing only the upstream: click to show every remote branch",
          (cx) => { h.setRemotes(!h.remotes); this.refresh(cx); cx.notify(); }, t, { active: h.remotes, disabled: !h.all }))
        .child(div().flex_1().text_right().text_size(11).text_color(t.dim).child(n ? `${n}${h.hasMore ? "+" : ""}` : ""))
        .child(this.iconButton("refresh-h", "refresh", "Refresh", (cx) => this.refresh(cx), t, { disabled: busy }));
    }
    return h_flex().h(32).flex_none().px(8).gap(4).items_center().border_b(1).border_color(t.border)
      .child(this.iconButton("view-diff", "diff", "Show every change in the main area", (cx) => this.pick({ area: "all" }, cx), t, { label: "View Diff", disabled: !any }))
      .when(any, (e) => e.child(this.lineCounts(this.entries, t)))
      .child(div().flex_1())
      .children(this.viewSwitches(t))
      .child(this.iconButton("options", "sliders", "More", (cx) => this.optionsMenu(cx), t))
      .child(this.iconButton("stage-all", allStaged ? "minus" : "plus", allStaged ? "Unstage everything" : "Stage everything",
        (cx) => this.act(cx, allStaged ? "Unstage" : "Stage", allStaged ? G.unstageAllArgs(this.hasHead) : G.stageAllArgs()), t, { label: allStaged ? "Unstage All" : "Stage All", disabled: busy || !any }));
  }

  branchRow(t) {
    const b = this.branch, busy = Boolean(this.busy), action = G.remoteAction(b, this.remotes, this.hasHead);
    const name = b.detached ? `detached ${b.oid?.slice(0, 7) ?? ""}` : b.head;
    const ci = this.ciChip(t);
    return h_flex().h(34).flex_none().px(10).gap(6).items_center()
      .child(h_flex().id("branch").min_w(0).gap(5).items_center().cursor_pointer().text_size(12).tooltip(b.upstream ? `Tracking ${b.upstream}` : "No upstream")
        .on_click((_e, cx) => this.branchMenu(cx))
        .child(svg(icon("branch")).size(13).flex_none().text_color(t.muted))
        .child(div().flex_none().text_color(t.muted).child(this.root.split("/").pop()))
        .child(div().flex_none().text_color(t.dim).child("/"))
        .child(div().min_w(0).truncate().hover((s) => s.text_color(t.accent)).child(name))
        .child(svg(icon("chevron-down")).size(11).flex_none().text_color(t.dim)))
      .child(div().flex_1())
      .when(Boolean(ci), (e) => e.child(ci))
      .when(Boolean(action), (e) => e.child(this.split("remote", busy && /Push|Pull|Fetch/.test(this.busy) ? `${this.busy}…` : action.count ? `${action.count} ${action.label}` : action.label, t, {
        enabled: !busy, iconName: action.count ? null : action.type === "pull" ? "fetch" : action.type === "push" ? "push" : "refresh",
        tip: action.type === "push" ? (b.upstream ? `Push to ${b.upstream}` : "Push and set upstream") : action.type === "pull" ? `Pull ${b.upstream} (fast-forward only)` : "Fetch from every remote",
        onClick: (cx) => this.remote(cx, action.type), onMenu: (cx) => this.remoteMenu(cx),
      })));
  }

  editorBox(t) {
    const hint = this.amend ? "" : this.suggestion();
    return div().id("commit-editor").relative().mx(10).min_h(70).px(10).py(8).rounded(8).border_1().border_color(this.typing ? t.accent : t.border).bg(t.background).cursor_text()
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.editor.focus(); })
      .when(!this.message, (e) => e.child(div().absolute().top(8).left(10).right(10).truncate().text_size(12).text_color(t.dim)
        .font_family("JetBrains Mono").child(hint || (this.amend ? "Amend message (empty keeps the last one)" : "Enter commit message"))))
      .child(Textarea.new(this.editor).w_full().text_size(12).text_color(t.foreground).font_family("JetBrains Mono"));
  }

  footer(t) {
    const busy = Boolean(this.busy) || this.loading, mode = this.mode();
    const hasMessage = Boolean(this.message.trim() || this.suggestion());
    const canCommit = !busy && (this.amend ? Boolean(this.last) : hasMessage && (mode === "staged" || mode === "tracked"));
    const label = this.busy && /Commit|Amend/.test(this.busy) ? "Committing…" : this.amend ? "Amend" : mode === "tracked" ? "Commit Tracked" : "Commit";
    const tip = this.amend ? "Replace the last commit" : mode === "tracked" ? "Nothing staged: commit every tracked change (git commit -a)" : mode === "conflict" ? "Resolve the conflicts first" : "Commit the staged changes · ⌘↩";
    return v_flex().flex_none().gap(8).pt(2).pb(8)
      .child(this.editorBox(t))
      .when(this.aiOpen, (e) => e.child(this.aiDrawer(t)))
      .child(h_flex().px(10).gap(6).items_center()
        .when(this.amend, (e) => e.child(div().px(6).py(1).rounded(4).bg(t.accent + "22").text_size(11).text_color(t.accent).child("amend")))
        .when(this.signoff, (e) => e.child(div().px(6).py(1).rounded(4).bg(t.raised).text_size(11).text_color(t.muted).child("signoff")))
        .child(div().flex_1())
        .child(this.iconButton("ai-message", "sparkles", `Generate a message with ${AI.AGENTS[this.ai.agent].label}${this.ai.model ? ` (${this.ai.model})` : ""}`, (cx) => this.generateMessage(cx), t, { label: this.aiBusy ? "Writing…" : null, disabled: this.aiBusy || busy || (mode !== "staged" && mode !== "tracked") }))
        .child(this.iconButton("ai-settings", "sliders", `AI settings (${AI.AGENTS[this.ai.agent].label}${this.ai.model ? ` · ${this.ai.model}` : ""})`, (cx) => this.aiMenu(cx), t, { active: this.aiOpen }))
        .child(this.split("commit", label, t, { primary: true, enabled: canCommit, tip, onClick: (cx) => this.commit(cx, false), onMenu: (cx) => this.commitOptions(cx) })));
  }

  // A short hash that copies the full one when clicked, and says so for a moment.
  copyHash(c, cx) {
    cx.write_to_clipboard(c.hash);
    this.copied = c.hash;
    notify({ title: "Copied commit hash", body: c.hash, level: "success", timeout: 2000 });
    cx.timer.after(1500, (cx) => { if (this.copied === c.hash) { this.copied = null; cx.notify(); } });
    cx.notify();
  }

  hashChip(c, t) {
    const done = this.copied === c.hash;
    return h_flex().id(`hash-${c.hash}`).flex_none().h(20).px(5).gap(4).items_center().rounded(5).cursor_pointer()
      .font_family(settings().font_family ?? "JetBrains Mono").text_size(11).text_color(done ? t.ansi2 : t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(`Copy ${c.hash}`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.copyHash(c, cx); })
      .child(c.short)
      .child(svg(icon(done ? "check" : "copy")).size(11).flex_none());
  }
  lastCommit(t, shownKey) {
    const c = this.last;
    return h_flex().id("last-commit").h(30).flex_none().px(10).gap(6).items_center().border_t(1).border_color(t.border).text_size(12).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(`${c.short} · ${c.author} · ${c.when}`)
      .on_click((_e, cx) => this.pick(c, cx))
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.commitMenu(c, cx); })
      .child(this.hashChip(c, t))
      .child(div().flex_1().min_w(0).truncate().text_color(itemKey(c) === shownKey ? t.accent : t.muted).child(c.subject))
      .child(this.iconButton("uncommit", "undo", "Uncommit (keep the changes staged)", (cx) => this.arm("uncommit", cx, () => this.uncommit(cx)), t, { disabled: Boolean(this.busy) }))
      .child(this.iconButton("history", "history", "History", (cx) => this.setTab("history", cx), t));
  }

  render(cx) {
    if (key() !== this.context) this.refresh(cx);
    const changed = shared("git-graph.changed");
    if (changed !== this.seenChange) { this.seenChange = changed; if (!this.busy) this.refresh(cx); }
    this.windowHeight = window.viewport_size().height;
    this.takePick(cx);
    const t = theme(), shown = this.shown(), shownKey = itemKey(shown);
    const history = this.tab === "history" && Boolean(this.root), repo = this.tab === "repo" && Boolean(this.root);
    const forgeTab = (this.tab === "reviews" || this.tab === "issues") && Boolean(this.root && this.forge && this.showForge);
    const limited = this.tab === "repo" ? Boolean(this.repo?.limited) : this.limited;
    const graph = history && (this.history.commits.length
      ? this.historyView(t, shown)
      : div().flex_1().p(12).text_color(t.dim).child(this.hasHead ? "Loading history…" : "No commits yet"));
    return v_flex().id("git-changes").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_mouse_down("left", () => this.handle.focus())
      .on_size_change((size, cx) => {
        const width = Math.round(size.width / (settings().zoom ?? 1));
        if (width !== this.panelWidth) { this.panelWidth = width; cx.notify(); }
      })
      .on_key_down((e, cx) => {
        if (e.keystroke === "cmd-enter" || e.keystroke === "ctrl-enter") { this.commit(cx, false); cx.stop_propagation(); }
        // ⌘C on the panel (not while typing) copies the selected commit's hash.
        else if ((e.keystroke === "cmd-c" || e.keystroke === "ctrl-shift-c") && !this.typing && !this.filtering && this.shown()?.area === "commit") { this.copyHash(this.shown(), cx); cx.stop_propagation(); }
        else if ((e.keystroke === "cmd-alt-q" || e.keystroke === "ctrl-alt-q") && (this.tab === "reviews" || this.tab === "issues") && !this.typing && !this.filtering) {
          if (this.fleetOk === false) notify(Q.queueToast({ ok: false, missing: true }, this.forgeCursor?.number));
          else this.queueForge(this.forgeCursor, cx);
          cx.stop_propagation();
        }
        else if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
        else if (e.key === "escape" && this.filtering) { this.filtering = false; this.clearFilter(cx); this.handle.focus(); cx.stop_propagation(); }
        else if (this.listTakes(e.keystroke) && this.navigate(e.keystroke, cx)) cx.stop_propagation();
      })
      .when(Boolean(location().parent), (e) => e.child(this.repoChoice(t, "‹ All repositories", null)))
      .child(this.tabs(t))
      .when(Boolean(this.root), (e) => e.child(this.toolbar(t)))
      .when(Boolean(this.root) && !history, (e) => e.child(this.filterBar(t)))
      .when(history, (e) => e.child(v_flex().flex_1().min_h(0).child(graph)))
      .when(repo, (e) => e.child(this.repoView(t, shown)))
      .when(forgeTab, (e) => e.child(this.forgeView(t)))
      .when(!history && !repo && !forgeTab, (e) => e.child(this.changesView(t, shown)))
      .when(limited, (e) => e.child(div().px(12).py(4).text_size(11).text_color(t.dim).child(`Showing the first ${G.LIMIT.toLocaleString()} files`)))
      .when(Boolean(this.note), (e) => e.child(div().id("note").px(10).py(6).flex_none().border_t(1).border_color(t.border).text_size(11).text_color(t.ansi1).cursor_pointer().tooltip("Click to dismiss")
        .on_click((_e, cx) => { this.note = null; cx.notify(); }).child(this.note)))
      .when(Boolean(this.root && this.branch), (e) => e.child(v_flex().flex_none().border_t(1).border_color(t.border).bg(t.chrome)
        .child(this.branchRow(t))
        .child(this.footer(t))
        .when(Boolean(this.last), (e) => e.child(this.lastCommit(t, shownKey)))));
  }
}
