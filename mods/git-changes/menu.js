// The dropdowns and right-click menus, opened as a popup with props
// { role: "menu", owner, items }. Choosing posts { owner, id } to the shared
// "git-changes.pick", which the panel that opened it acts on: the git work
// runs there, not in this popup (a closed popup's tasks are cancelled).
// A danger item asks once more in place before it's posted.
// The look (popover, 28px rows, arrow keys) follows herdr-git-graph's menu.js
// (https://github.com/rabeeh-ta/herdr-git-graph, MIT).
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, notify, setShared, theme } from "herdr";
import { BOX } from "./rows.js";

export const icon = (name) => `mods/git-changes/icons/${name}.svg`;
export const SEARCH_ROW = 36, MENU_MAX = 480;
/** `search` adds the filter box row on top and caps a long list, which then scrolls. */
const listHeight = (items) => items.reduce((h, it) => h + (it.separator ? 9 : 28), 10);
// An item's `sub` (its right-click menu) opens in the same popup, with a back row on top, so the popup fits the tallest of them.
export const menuHeight = (items, search = false) => {
  const height = Math.max(listHeight(items) + (search ? SEARCH_ROW : 0), ...items.map((it) => (it.sub ? listHeight(it.sub) + 37 : 0)));
  return search ? Math.min(MENU_MAX, height) : height;
};

/** `state` "all" shows a tick, "some" a dash, anything else an empty box. */
export function checkbox(id, state, t) {
  const on = state === "all", some = state === "some";
  return h_flex().id(id).size(BOX).flex_none().items_center().justify_center().rounded(3).border_1()
    .border_color(on || some ? t.accent : t.input).when(on, (e) => e.bg(t.accent)).text_size(10).text_color(on ? t.accent_foreground : t.accent)
    .hover((s) => s.border_color(t.accent))
    .child(on ? "✓" : some ? "−" : "");
}

export class Menu {
  init(cx) {
    this.items = props().items ?? [];
    this.at = -1; this.confirming = -1;
    this.handle = cx.focus_handle();
    this.query = "";
    if (props().search) {
      // Typing and Enter go to the box; arrows / Esc still reach the menu's key handler.
      this.box = InputState.new({ placeholder: "Search branches" });
      this.box.on("change", (_e, cx) => { this.query = this.box.value().trim().toLowerCase(); this.at = this.visible()[0] ?? -1; cx.notify(); });
      this.box.on("submit", (_e, cx) => this.choose(this.at, cx));
      this.box.focus();
    } else this.handle.focus();
  }

  /** Indices of the items on show; while searching, only the filterable ones whose label matches. */
  visible() {
    const all = this.items.map((_, i) => i);
    return this.query ? all.filter((i) => this.items[i].filterable && this.items[i].label.toLowerCase().includes(this.query)) : all;
  }

  /** Right-click: swap the list for the item's own menu, headed by a way back. */
  openSub(i, cx) {
    const it = this.items[i];
    if (!it?.sub || this.top) return;
    this.top = { items: this.items, at: i };
    this.items = [{ label: it.label, icon: "chevron-right", back: true }, { separator: true }, ...it.sub];
    this.at = -1; this.confirming = -1; this.query = "";
    this.handle.focus(); cx.notify();
  }

  back(cx) {
    if (!this.top) return false;
    this.items = this.top.items; this.at = this.top.at; this.top = null; this.confirming = -1;
    this.query = this.box ? this.box.value().trim().toLowerCase() : "";
    if (this.box) this.box.focus(); else this.handle.focus();
    cx.notify();
    return true;
  }

  choose(i, cx) {
    const it = this.items[i], { overlay, owner } = props();
    if (!it || it.separator || it.disabled) return;
    if (it.back) { this.back(cx); return; }
    if (it.copy !== undefined) {
      cx.write_to_clipboard(it.copy);
      notify({ title: "Copied", body: it.copy, level: "success", timeout: 2000 });
    } else if (it.danger && this.confirming !== i) {
      this.confirming = i; this.at = i; cx.notify(); return;
    } else setShared("git-changes.pick", { owner, id: it.id, at: Date.now() });
    closeOverlay(overlay);
  }

  move(step) {
    const vis = this.visible(), n = vis.length;
    if (!n) return;
    const from = vis.indexOf(this.at);
    for (let k = 1; k <= n; k++) {
      const i = vis[(from + step * k + n * 2) % n];
      if (!this.items[i].separator && !this.items[i].disabled) { this.at = i; return; }
    }
  }

  render() {
    const t = theme(), searching = Boolean(this.box) && !this.top;
    return v_flex().id("git-changes-menu").track_focus(this.handle).w_full().min_h(0).when(searching, (e) => e.h_full()).p(5).bg(t.popover).text_size(12.5)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.move(1);
        else if (e.key === "up") this.move(-1);
        else if ((e.key === "enter" || e.key === "space") && !searching) this.choose(this.at, cx);
        else if (e.key === "right" && !searching && this.items[this.at]?.sub) this.openSub(this.at, cx);
        else if (e.key === "left" && this.back(cx)) { /* back to the list */ }
        else if (e.key === "escape") { if (!this.back(cx)) closeOverlay(props().overlay); }
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .when(searching, (e) => e.child(h_flex().h(30).flex_none().mb(5).px(8).gap(7).items_center().rounded(6).border_1().border_color(t.accent).bg(t.background)
        .child(svg(icon("search")).size(12).flex_none().text_color(t.accent))
        .child(Input.new(this.box).flex_1().min_w(0).text_size(12).text_color(t.foreground))))
      .child(v_flex().id("git-changes-menu-list").flex_1().min_h(0).when(searching, (e) => e.overflow_y_scrollbar()).children(this.visible().map((i) => {
        const it = this.items[i];
        if (it.separator) return div().mx(7).my(4).h(1).flex_none().bg(t.border);
        const confirm = this.confirming === i, color = it.disabled ? t.dim : it.danger ? t.ansi1 : t.foreground;
        const iconColor = it.disabled ? t.dim : it.tone ? (t[it.tone] ?? t.muted) : it.danger ? t.ansi1 : t.muted;
        return h_flex().id(`gcm-${i}`).h(28).flex_none().px(8).gap(9).rounded(6).items_center().text_color(color)
          .when(!it.disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
          .when(i === this.at || confirm, (el) => el.bg(confirm ? t.ansi1 + "22" : t.selected))
          .on_click((_e, cx) => this.choose(i, cx))
          .when(Boolean(it.sub), (el) => el.on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openSub(i, cx); }))
          .child(it.check !== undefined
            ? div().w(14).flex_none().text_color(t.accent).child(it.check ? "✓" : "")
            : svg(icon(it.icon ?? "commit")).size(14).flex_none().text_color(iconColor))
          .child(div().flex_1().min_w(0).truncate().child(confirm ? `Click again: ${it.label}` : it.label))
          .when(Boolean(it.hint), (el) => el.child(div().flex_none().text_size(11).text_color(it.tone ? iconColor : t.dim).child(it.hint)));
      })));
  }
}
