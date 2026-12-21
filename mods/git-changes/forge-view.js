// Full detail view for a GitHub/GitLab PR, MR, or Issue in Herdr's main area.
// Follows the same shared-state single-tab-per-space pattern as diff.js.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, TextView, TextareaState, Textarea } from "gpui-base";
import { exec, theme, props, shared, setShared, spaces, panes, run, notify, window as appWindow } from "herdr";
import * as F from "./forge.js";
import * as Q from "./fleet.js";
import { icon } from "./menu.js";
import { loadProviders } from "./comments.js";

const VIEW_KEY = "git-changes.forgeView";

function liveTab(spaceId, id) {
  return id && spaces().find((s) => s.id === spaceId)?.tabs.some((t) => t.id === id) ? id : null;
}

export function forgeTabName(item, forge) {
  if (item.kind === "ci") return `CI: ${item.name || "Job"}`;
  const prefix = item.kind === "review" ? (forge?.singular === "MR" ? "!" : "#") : "#";
  const tag = item.kind === "review" ? (forge?.singular || "PR") : "Issue";
  return `${tag} ${prefix}${item.number}`;
}

export function showForgeInTab(spaceId, item, source) {
  const views = shared(VIEW_KEY) ?? {};
  const old = views[spaceId], tab = liveTab(spaceId, old?.tab);
  const opening = !tab && old?.opening && Date.now() - old.opening < 1500;
  const live = new Set(spaces().map((sp) => sp.id));
  const kept = Object.fromEntries(Object.entries(views).filter(([id]) => live.has(id)));
  const name = forgeTabName(item, source.forge);
  setShared(VIEW_KEY, { ...kept, [spaceId]: { item, source, at: Date.now(), tab, opening: tab ? null : opening ? old.opening : Date.now() } });
  if (tab) { run("tab.rename", { id: tab, name }); run("tab.select", { id: tab }); }
  else if (!opening) run("tab.new", { space: spaceId, name, mod: "git-changes", props: { role: "forge", space: spaceId } });
}

/** Opens an http(s) link in the browser; any other link, such as a CI check's own scheme, is ignored. */
export function openExternal(url) {
  if (!/^https?:\/\//i.test(String(url ?? ""))) return;
  const cmd = appWindow().platform === "macos" ? "open" : "xdg-open";
  exec(cmd, [url]).catch(() => null);
}

const stateTone = (state, t) => {
  const s = String(state || "").toLowerCase();
  if (["open", "opened", "pass", "approved"].includes(s)) return t.ansi2;
  if (["fail", "changes_requested", "closed"].includes(s)) return t.ansi1;
  if (["merged"].includes(s)) return t.ansi5 ?? t.accent;
  if (["running", "draft", "commented"].includes(s)) return t.ansi3 ?? t.accent;
  return t.muted;
};

const shortDate = (iso) => (iso ? String(iso).slice(0, 16).replace("T", " ") : "");

export class ForgeView {
  init(cx) {
    this.space = props().space;
    this.uid = `gcf-${Math.random().toString(36).slice(2)}`;
    this.subtab = "overview";
    this.detail = null;
    this.error = null;
    this.loading = false;
    this.posting = false;
    this.acting = null;         // "approve" or "merge" while the CLI runs
    this.confirmMerge = false;  // the squash merge waits for a second click
    this.commentBox = TextareaState.new({ placeholder: "Write a comment…", rows: 3 });
    this.commentBox.on("submit", (e, cx) => { if (e.secondary) this.submitComment(cx); });
    this.agents = null;          // AI CLIs that can start on an issue, loaded when an issue opens
    this.agentKey = null;        // the one picked for the next start
    this.starting = false;
    this.instructionBox = TextareaState.new({ placeholder: "Instructions for the agent (optional)", rows: 3 });
    this.fleetOk = null;         // whether the `fleet` CLI is installed, asked when an item opens
    this.queuing = false;
    this.queuePriority = "auto";
    this.automations = ["manual"];
    this.automation = "manual";
    this.handle = cx.focus_handle();
    this.fileDiffs = null;
    this.loadingDiff = false;
    this.expandedFiles = new Set();
    this.sync(cx);
  }

  entry() { return (shared(VIEW_KEY) ?? {})[this.space]; }

  claim() {
    const e = this.entry();
    if (!e || e.tab) return;
    const space = spaces().find((s) => s.id === this.space);
    if (!space) return;
    const tabMap = new Map(space.tabs.map((t) => [t.id, t]));
    const mine = panes().filter((p) => p.mod === "git-changes" && tabMap.has(p.tab));
    const tab = (mine.find((p) => tabMap.get(p.tab).active) ?? mine[0])?.tab;
    if (tab) setShared(VIEW_KEY, { ...(shared(VIEW_KEY) ?? {}), [this.space]: { ...e, tab, opening: null } });
  }

  sync(cx) {
    const e = this.entry();
    const id = e ? `${e.at}` : null;
    if (id === this.seen) return;
    this.seen = id;
    if (!e) { this.item = null; this.detail = null; return; }
    if (!e.tab) cx.spawn(async () => this.claim());
    this.item = e.item;
    this.source = e.source;
    this.subtab = "overview";
    this.confirmMerge = false;
    this.detail = null;
    this.error = null;
    this.fileDiffs = null;
    this.loadingDiff = false;
    this.expandedFiles = new Set();
    this.reload(cx);
    if (e.item?.kind === "issue") this.loadAgents(cx);
    this.loadFleet(cx);
  }

  loadFleet(cx) {
    this.fleetOk = null;
    cx.spawn(async (cx) => {
      this.fleetOk = await Q.fleetAvailable(exec);
      if (this.fleetOk) {
        this.automations = await Q.listAutomations(exec);
        if (!this.automations.includes(this.automation)) this.automation = "manual";
      }
      cx.notify();
    });
  }

  loadAgents(cx) {
    const on = this.source?.on ?? null;
    cx.spawn(async (cx) => {
      const agents = await loadProviders(on).catch(() => []);
      this.agents = agents;
      this.agentKey = agents.some((a) => a.key === this.agentKey) ? this.agentKey : agents[0]?.key ?? null;
      cx.notify();
    });
  }

  reload(cx) {
    if (!this.item || !this.source?.forge) return;
    const seen = this.seen, item = this.item, { root, on, forge } = this.source;
    this.loading = true;
    this.error = null;
    this.fileDiffs = null;
    this.loadingDiff = false;
    cx.spawn(async (cx) => {
      try {
        const opts = { cwd: root, on };
        const detail = item.kind === "ci"
          ? { ...item, log: await F.loadJobLog(exec, forge, item, opts) }
          : item.kind === "review"
            ? await F.loadReviewDetail(exec, forge, item.number, opts)
            : await F.loadIssueDetail(exec, forge, item.number, opts);
        if (seen !== this.seen) return;
        this.detail = detail;
      } catch (e) {
        if (seen === this.seen) this.error = String(e?.message ?? e);
      } finally {
        if (seen === this.seen) { this.loading = false; cx.notify(); }
      }
    });
  }

  pill(text, color, t) {
    return div().px(7).py(1).rounded(99).bg(color + "22").text_size(11).font_semibold().text_color(color).child(text);
  }

  metaRow(label, values, t) {
    if (!values.length) return null;
    return h_flex().gap(6).items_center().flex_wrap()
      .child(div().text_size(11.5).text_color(t.dim).child(`${label}:`))
      .children(values.map((v) => div().px(6).py(1).rounded(4).bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(v.color ?? t.foreground).child(v.text)));
  }

  header(t) {
    const d = this.detail ?? this.item, forge = this.source?.forge;
    const prefix = d.kind === "review" && forge?.singular === "MR" ? "!" : "#";
    const heading = d.kind === "ci" ? (d.name || "CI Job") : `${prefix}${d.number} ${d.title || ""}`;
    const subBtn = (id, label) => div().id(`gc-forge-tab-${id}`).h(22).px(8).flex().items_center().rounded(5).cursor_pointer().text_size(11.5)
      .text_color(this.subtab === id ? t.foreground : t.muted)
      .when(this.subtab === id, (e) => e.bg(t.selected))
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => {
        this.subtab = id;
        if (id === "files") this.loadDiff(cx);
        cx.notify();
      })
      .child(label);
    return v_flex().flex_none().border_b(1).border_color(t.border)
      .child(h_flex().h(40).px(12).gap(8).items_center()
        .child(this.pill(d.state || "open", stateTone(d.state, t), t))
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(heading))
        .when(d.kind === "review" && Boolean(this.detail?.files?.length), (e) => e.child(h_flex().p(2).gap(2).rounded(7).border_1().border_color(t.border)
          .child(subBtn("overview", "Overview"))
          .child(subBtn("files", `Files (${this.detail.files.length})`))))
        .when(Boolean(d.url), (e) => e.child(h_flex().id("gc-forge-open").h(24).px(8).items_center().rounded(5).cursor_pointer().text_size(11.5).text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Open in browser")
          .on_click(() => openExternal(d.url)).child("Open ↗")))
        .child(h_flex().id("gc-forge-refresh").size(24).items_center().justify_center().rounded(5).cursor_pointer().text_color(t.muted).tooltip("Refresh")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.reload(cx); cx.notify(); })
          .child(svg(icon("refresh")).size(13)))
        .child(h_flex().id("gc-forge-close").size(24).items_center().justify_center().rounded(5).cursor_pointer().text_color(t.muted).tooltip("Close")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => { const tab = this.entry()?.tab; if (tab) run("tab.close", { id: tab }); })
          .child(svg(icon("x")).size(13))))
      .child(h_flex().h(24).px(12).gap(10).items_center().text_size(11).text_color(t.dim)
        .child(div().child(d.author ? `by @${d.author}` : ""))
        .when(Boolean(d.head && d.base), (e) => e.child(div().text_color(t.muted).child(`${d.head} → ${d.base}`)))
        .child(div().flex_1().min_w(0).truncate().text_right().child(this.loading ? "Loading…" : `${forge?.repo ?? ""} ${shortDate(d.updatedAt)}`)));
  }

  checksSection(checks, t) {
    if (!checks?.length) return null;
    const summary = F.summarizeChecks(checks);
    return v_flex().gap(6).p(10).rounded(8).border_1().border_color(t.border).bg(t.raised)
      .child(h_flex().gap(8).items_center()
        .child(div().font_semibold().text_size(12).child("CI Checks"))
        .child(this.pill(summary.summary, stateTone(summary.state, t), t)))
      .children(checks.map((c, i) => h_flex().id(`${this.uid}-chk-${i}`).gap(8).items_center().text_size(12)
        .when(Boolean(c.url), (e) => e.cursor_pointer().hover((s) => s.text_color(t.accent)).on_click(() => openExternal(c.url)))
        .child(div().w(14).text_color(stateTone(c.state, t)).child(c.state === "pass" ? "✓" : c.state === "fail" ? "✗" : c.state === "running" ? "●" : "·"))
        .child(div().flex_1().min_w(0).truncate().child(c.name))
        .child(div().text_size(11).text_color(t.dim).child(c.state))));
  }

  commentsSection(comments, t) {
    if (!comments?.length) return div().text_size(12).text_color(t.dim).child("No comments yet.");
    return v_flex().gap(8)
      .child(div().font_semibold().text_size(12).text_color(t.muted).child(`Comments (${comments.length})`))
      .children(comments.map((c, i) => v_flex().p(10).gap(6).rounded(8).border_1().border_color(t.border).bg(t.raised)
        .child(h_flex().gap(8).items_center().text_size(11.5)
          .child(div().font_semibold().text_color(t.accent).child(c.author ? `@${c.author}` : "comment"))
          .when(Boolean(c.path), (e) => e.child(div().px(6).py(1).rounded(4).bg(t.background).border_1().border_color(t.border).text_size(11).text_color(t.muted)
            .child(c.line ? `${c.path}:${c.line}` : c.path)))
          .child(div().flex_1().text_right().text_size(11).text_color(t.dim).child(shortDate(c.createdAt))))
        .child(TextView.markdown(`${this.uid}-c-${i}`, c.body || "_(empty)_").selectable().w_full())));
  }

  loadDiff(cx) {
    if (this.fileDiffs || this.loadingDiff || !this.item || this.item.kind !== "review" || !this.source?.forge) return;
    const inline = {};
    for (const f of this.detail?.files ?? []) if (f.patch) inline[f.path] = f.patch;
    if (Object.keys(inline).length) { this.fileDiffs = inline; return; }
    const seen = this.seen, number = this.item.number, { root, on, forge } = this.source;
    this.loadingDiff = true;
    cx.spawn(async (cx) => {
      try {
        const diffs = await F.loadReviewDiff(exec, forge, number, { cwd: root, on });
        if (seen === this.seen) this.fileDiffs = diffs;
      } catch {
        if (seen === this.seen) this.fileDiffs = {};
      } finally {
        if (seen === this.seen) { this.loadingDiff = false; cx.notify(); }
      }
    });
  }

  diffPatchView(patch, t) {
    if (this.loadingDiff) return div().px(10).py(8).text_size(11.5).text_color(t.dim).child("Loading diff…");
    if (!patch) return div().px(10).py(8).text_size(11.5).text_color(t.dim).child("No text diff available.");
    const lines = patch.split("\n");
    return v_flex().w_full().py(4).bg(t.background).font_family("JetBrains Mono").text_size(11.5)
      .children(lines.map((line) => {
        const isAdd = line.startsWith("+") && !line.startsWith("+++");
        const isDel = line.startsWith("-") && !line.startsWith("---");
        const isHunk = line.startsWith("@@");
        const row = div().w_full().px(10).py(1);
        if (isAdd) return row.bg(t.ansi2 + "18").text_color(t.ansi2).child(line);
        if (isDel) return row.bg(t.ansi1 + "18").text_color(t.ansi1).child(line);
        if (isHunk) return row.bg(t.accent + "14").text_color(t.accent).child(line);
        return row.text_color(t.muted).child(line || " ");
      }));
  }

  filesSection(files, t) {
    return v_flex().p(12).gap(4)
      .children(files.map((f, i) => {
        const open = this.expandedFiles.has(f.path);
        const patch = f.patch || this.fileDiffs?.[f.path] || "";
        return v_flex().rounded(5).border_1().border_color(t.border).bg(t.raised).overflow_hidden()
          .child(h_flex().id(`${this.uid}-f-${i}`).h(26).px(8).gap(8).items_center().cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              if (open) this.expandedFiles.delete(f.path);
              else { this.expandedFiles.add(f.path); this.loadDiff(cx); }
              cx.notify();
            })
            .child(div().w(10).text_size(10).text_color(t.dim).child(open ? "▾" : "▸"))
            .child(svg(icon("file")).size(13).flex_none().text_color(t.muted))
            .child(div().flex_1().min_w(0).truncate().text_size(12).child(f.path))
            .when(f.additions > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.additions}`)))
            .when(f.deletions > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.deletions}`))))
          .when(open, (e) => e.child(div().border_t(1).border_color(t.border).child(this.diffPatchView(patch, t))));
      }));
  }

  // Starting an agent is offered on open issues of a known repository.
  canStartAgent(d) {
    return d?.kind === "issue" && d.state === "open" && Boolean(this.source?.forge);
  }

  agentSection(t) {
    const chip = (a) => h_flex().id(`${this.uid}-agent-${a.key}`).h(24).px(10).items_center().rounded(6).cursor_pointer()
      .text_size(11.5).border_1().border_color(this.agentKey === a.key ? t.accent + "66" : t.border)
      .bg(this.agentKey === a.key ? t.accent + "1a" : t.background)
      .text_color(this.agentKey === a.key ? t.accent : t.foreground).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.agentKey = a.key; cx.notify(); })
      .child(a.name);
    const agent = (this.agents ?? []).find((a) => a.key === this.agentKey);
    return v_flex().p(12).gap(8).rounded(8).border_1().border_color(t.border).bg(t.raised)
      .child(div().font_semibold().text_size(12).text_color(t.muted).child("Work on this issue"))
      .child(this.agents === null
        ? div().text_size(11.5).text_color(t.dim).child("Looking for agents…")
        : this.agents.length === 0
          ? div().text_size(11.5).text_color(t.dim).child("No AI CLI is installed on this machine.")
          : h_flex().gap(6).children(this.agents.map(chip)))
      .when(this.agents?.length > 0, (e) => e
        .child(div().p(6).rounded(6).border_1().border_color(t.border).bg(t.background)
          .child(Textarea.new(this.instructionBox).w_full().h(64).text_size(12).text_color(t.foreground)))
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
            .child(agent ? `${agent.name} works in a new worktree next to the repository` : "Pick an agent"))
          .child(h_flex().id(`${this.uid}-start-agent`).h(24).px(10).items_center().rounded(6)
            .cursor_pointer().text_size(11.5).font_semibold()
            .bg(agent && !this.starting ? t.accent : t.raised).text_color(agent && !this.starting ? t.background : t.dim)
            .hover((s) => s.opacity(0.9))
            .on_click((_e, cx) => this.startAgent(cx))
            .child(this.starting ? "Starting…" : "Start agent"))));
  }

  // Creates the issue's worktree and opens the chosen agent there, as a tab in the repository's space.
  startAgent(cx) {
    const agent = (this.agents ?? []).find((a) => a.key === this.agentKey);
    if (this.starting || !agent || !this.detail || !this.source?.forge) return;
    const { root, on, forge } = this.source, issue = this.detail, space = this.space;
    const instructions = this.instructionBox.value();
    this.starting = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const made = await F.createIssueWorktree(exec, { root, on, number: issue.number, title: issue.title });
        const task = F.issuePrompt(issue, instructions, forge.repo);
        run("tab.new", { space, folder: made.path, name: `#${issue.number} ${agent.name}`, argv: F.agentTaskArgv(agent.run), task, focus: true });
        notify({ title: "Agent started", body: `${agent.name} on ${made.branch}`, level: "success" });
      } catch (e) {
        notify({ title: "Could not start the agent", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.starting = false; cx.notify();
      }
    });
  }

  // Queueing is offered on open issues and PRs/MRs of a known repository. It only needs `fleet`.
  canQueue(d) {
    return (d?.kind === "issue" || d?.kind === "review") && d.state === "open" && Boolean(this.source?.forge);
  }

  queueSection(t) {
    const chip = (p) => h_flex().id(`${this.uid}-prio-${p.id}`).h(22).px(8).items_center().rounded(6).cursor_pointer()
      .text_size(11).border_1().border_color(this.queuePriority === p.id ? t.accent + "66" : t.border)
      .bg(this.queuePriority === p.id ? t.accent + "1a" : t.background)
      .text_color(this.queuePriority === p.id ? t.accent : t.foreground).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.queuePriority = p.id; cx.notify(); })
      .child(p.label);
    const autoChip = (id) => h_flex().id(`${this.uid}-auto-${id}`).h(22).px(8).items_center().rounded(6).cursor_pointer()
      .text_size(11).border_1().border_color(this.automation === id ? t.accent + "66" : t.border)
      .bg(this.automation === id ? t.accent + "1a" : t.background)
      .text_color(this.automation === id ? t.accent : t.foreground).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.automation = id; cx.notify(); })
      .child(id);
    const missing = this.fleetOk === false, ready = this.fleetOk === true && !this.queuing;
    return v_flex().p(12).gap(8).rounded(8).border_1().border_color(t.border).bg(t.raised)
      .child(div().font_semibold().text_size(12).text_color(t.muted).child("Queue for later"))
      .when(!missing && this.automations.length > 1, (e) => e.child(h_flex().gap(6).items_center().flex_wrap()
        .child(div().text_size(11).text_color(t.dim).child("Automation"))
        .children(this.automations.map(autoChip))))
      .when(!missing, (e) => e.child(h_flex().gap(6).items_center()
        .child(div().text_size(11).text_color(t.dim).child(this.automation === "manual" ? "Priority" : "Priority (overrides the automation's)"))
        .children(Q.PRIORITIES.map(chip))))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(missing ? t.ansi3 ?? t.dim : t.dim)
          .child(missing ? `${Q.NOT_INSTALLED}: queueing is unavailable, you can still start an agent` : this.fleetOk === null ? "Looking for fleet…" : "Adds it to the Herdr Fleet queue; no agent starts now (⌘⌥Q)"))
        .child(h_flex().id(`${this.uid}-add-queue`).h(24).px(10).items_center().rounded(6)
          .when(ready, (e) => e.cursor_pointer().hover((s) => s.opacity(0.9)))
          .text_size(11.5).font_semibold().bg(ready ? t.accent : t.raised).text_color(ready ? t.background : t.dim)
          .on_click((_e, cx) => this.addToQueue(cx))
          .child(this.queuing ? "Adding…" : "Add to queue")));
  }

  addToQueue(cx) {
    if (this.queuing || this.fleetOk !== true || !this.detail || !this.source?.forge || !this.canQueue(this.detail)) {
      if (this.fleetOk === false) notify(Q.queueToast({ ok: false, missing: true }, this.detail?.number));
      return;
    }
    const { root, on, forge } = this.source, d = this.detail;
    this.queuing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const res = await Q.enqueueItem(exec, forge, d, { cwd: root, on, detail: d, choice: this.queuePriority, automation: this.automation });
      if (res.missing) this.fleetOk = false;
      notify({ ...Q.queueToast(res, d.number), timeout: res.ok ? 4000 : undefined });
      this.queuing = false; cx.notify();
    });
  }

  // Approve and squash merge are offered on open PRs/MRs only: a draft shows as "draft" and cannot merge.
  canAct(d) {
    return d?.kind === "review" && ["open", "opened"].includes(d.state) && Boolean(this.source?.forge);
  }

  actionBar(d, t) {
    const busy = this.acting;
    const button = (id, text, { primary = false, onClick }) => h_flex().id(`${this.uid}-${id}`).h(24).px(10).items_center().rounded(6).cursor_pointer()
      .text_size(11.5).font_semibold().border_1().border_color(primary ? t.accent : t.border)
      .bg(primary ? t.accent : t.raised).text_color(primary ? t.background : t.foreground)
      .hover((s) => s.opacity(0.9)).on_click((_e, cx) => { if (!this.acting) onClick(cx); })
      .child(text);
    return h_flex().id(`${this.uid}-actions`).gap(8).items_center()
      .when(this.source?.forge?.kind === "gitlab", (e) => e.child(button("approve", busy === "approve" ? "Approving…" : "Approve", { onClick: (cx) => this.approve(cx) })))
      .when(!this.confirmMerge, (e) => e.child(button("merge", "Squash & merge…", {
        primary: true, onClick: (cx) => { this.confirmMerge = true; cx.notify(); },
      })))
      .when(this.confirmMerge, (e) => e
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(`Squash into ${d.base || "the target branch"}?`))
        .child(button("merge-confirm", busy === "merge" ? "Merging…" : "Confirm squash merge", {
          primary: true, onClick: (cx) => this.squashMerge(cx),
        }))
        .child(button("merge-cancel", "Cancel", { onClick: (cx) => { this.confirmMerge = false; cx.notify(); } })));
  }

  // Runs one forge action, then reloads the detail and reports the CLI's own result or error.
  runAction(cx, action, label, run) {
    if (this.acting || !this.item || !this.source?.forge) return;
    const { root, on, forge } = this.source, item = this.item;
    const ref = forge.kind === "gitlab" ? "!" : "#";
    // The head shown on screen; the forge refuses the action if the branch has moved since.
    const headSha = this.detail?.headSha ?? "";
    this.acting = action;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await run(exec, forge, item.number, { cwd: root, on }, headSha);
        notify({ title: label, body: `${forge.singular} ${ref}${item.number}`, level: "success" });
        this.reload(cx);
      } catch (e) {
        notify({ title: `${label} failed`, body: String(e?.message ?? e), level: "error" });
      } finally {
        this.acting = null; this.confirmMerge = false; cx.notify();
      }
    });
  }

  approve(cx) { this.runAction(cx, "approve", "Approved", F.approveReview); }

  squashMerge(cx) { this.runAction(cx, "merge", "Squash merged", F.squashMergeReview); }

  submitComment(cx) {
    const body = this.commentBox.value().trim();
    if (!body || this.posting || !this.item || !this.source?.forge) return;
    const { root, on, forge } = this.source, item = this.item;
    this.posting = true;
    cx.spawn(async (cx) => {
      try {
        await F.postComment(exec, forge, item, body, { cwd: root, on });
        this.commentBox.set_value("");
        this.reload(cx);
      } catch (e) {
        notify({ title: "Comment failed", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.posting = false; cx.notify();
      }
    });
    cx.notify();
  }

  commentComposer(t) {
    return v_flex().gap(6).p(10).rounded(8).border_1().border_color(t.border).bg(t.raised)
      .child(div().p(6).rounded(6).border_1().border_color(t.border).bg(t.background)
        .child(Textarea.new(this.commentBox).w_full().h(64).text_size(12).text_color(t.foreground)))
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().text_size(11).text_color(t.dim).child("⌘↩ to post comment"))
        .child(h_flex().id(`${this.uid}-post`).h(24).px(10).items_center().rounded(6).cursor_pointer().text_size(11.5).font_semibold()
          .bg(t.accent).text_color(t.background).hover((s) => s.opacity(0.9))
          .on_click((_e, cx) => this.submitComment(cx))
          .child(this.posting ? "Posting…" : "Comment")));
  }

  overviewBody(d, t) {
    const metas = [
      this.metaRow("Assignees", (d.assignees ?? []).map((a) => ({ text: `@${a}` })), t),
      this.metaRow("Reviewers", (d.reviewers ?? []).map((r) => ({ text: `@${r.login}${r.state ? ` (${r.state})` : ""}`, color: stateTone(r.state, t) })), t),
      this.metaRow("Labels", (d.labels ?? []).map((l) => ({ text: l, color: t.accent })), t),
    ].filter(Boolean);
    return v_flex().p(14).gap(12)
      .when(metas.length > 0, (e) => e.child(v_flex().gap(6).children(metas)))
      .when(this.canAct(d), (e) => e.child(this.actionBar(d, t)))
      .child(v_flex().p(12).rounded(8).border_1().border_color(t.border).bg(t.raised)
        .child(TextView.markdown(`${this.uid}-body`, d.body?.trim() || "_No description provided._").selectable().w_full()))
      .when(this.canStartAgent(d), (e) => e.child(this.agentSection(t)))
      .when(this.canQueue(d), (e) => e.child(this.queueSection(t)))
      .when(Boolean(d.checks?.length), (e) => e.child(this.checksSection(d.checks, t)))
      .child(this.commentsSection(d.comments, t))
      .child(this.commentComposer(t));
  }

  ciBody(d, t) {
    const text = d.log ? `\`\`\`\n${d.log}\n\`\`\`` : (d.summary || "_No log output available here. Click **Open ↗** to inspect in the browser._");
    return v_flex().p(14).gap(12)
      .child(v_flex().p(12).rounded(8).border_1().border_color(t.border).bg(t.raised)
        .child(TextView.markdown(`${this.uid}-cilog`, text).selectable().w_full()));
  }

  render(cx) {
    this.sync(cx);
    const t = theme();
    const root = v_flex().id("git-changes-forge").track_focus(this.handle).size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(12.5)
      .on_mouse_down("left", () => this.handle.focus())
      .on_key_down((e, cx) => {
        if (e.keystroke === "cmd-alt-q" || e.keystroke === "ctrl-alt-q") { this.addToQueue(cx); cx.stop_propagation(); }
      });
    if (!this.item) return root.child(div().p(16).text_color(t.dim).child("Pick a PR/MR or Issue in the panel to inspect it here."));
    return root.child(this.header(t))
      .when(Boolean(this.error), (e) => e.child(div().p(12).text_color(t.ansi1).child(this.error)))
      .when(!this.detail && this.loading, (e) => e.child(div().p(16).text_color(t.dim).child("Loading details…")))
      .when(Boolean(this.detail), (e) => e.child(v_flex().id(`${this.uid}-scroll`).flex_1().min_h(0).overflow_y_scrollbar()
        .child(this.detail.kind === "ci" ? this.ciBody(this.detail, t) : this.subtab === "files" && this.detail.files?.length ? this.filesSection(this.detail.files, t) : this.overviewBody(this.detail, t))));
  }
}
