// The name dialog for a new branch, opened from a branch's right-click menu with props
// { role: "branch-new", owner, id, from }. Create posts { owner, id, name, checkout } to the
// shared "git-changes.pick", which the panel that opened it acts on (the git work runs there).
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, setShared, theme } from "herdr";
import { checkbox } from "./menu.js";

export const NEW_BRANCH_WIDTH = 380, NEW_BRANCH_HEIGHT = 178;

export class NewBranch {
  init() {
    this.from = props().from;
    this.checkout = true;
    this.box = InputState.new({ placeholder: "Branch name" });
    this.box.on("change", (_e, cx) => cx.notify());
    this.box.on("submit", (_e, cx) => this.create(cx));
    this.box.focus();
  }

  name() { return this.box.value().trim(); }

  create(cx) {
    const name = this.name();
    if (!name) return;
    const { overlay, owner, id } = props();
    setShared("git-changes.pick", { owner, id, name, checkout: this.checkout, at: Date.now() });
    closeOverlay(overlay);
  }

  toggle(cx) { this.checkout = !this.checkout; cx.notify(); }

  button(id, label, primary, run, t) {
    const off = primary && !this.name();
    return div().id(id).px(12).h(28).flex_none().rounded(6).flex().items_center().text_size(12.5)
      .border_1().border_color(primary ? t.accent : t.border)
      .when(primary, (e) => e.bg(t.accent).text_color(t.accent_foreground))
      .when(off, (e) => e.opacity(0.5))
      .when(!off, (e) => e.cursor_pointer().on_click((_e, cx) => run(cx)))
      .child(label);
  }

  render() {
    const t = theme();
    return v_flex().id("git-changes-new-branch").size_full().min_h(0).p(16).gap(12).bg(t.popover).text_color(t.foreground).text_size(12.5)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); } })
      .child(div().text_size(14).font_semibold().truncate().child(`New branch from ${this.from}`))
      .child(h_flex().h(30).flex_none().px(8).items_center().rounded(6).border_1().border_color(t.accent).bg(t.background)
        .child(Input.new(this.box).flex_1().min_w(0).text_size(12).text_color(t.foreground)))
      .child(h_flex().id("gcnb-checkout").gap(8).items_center().cursor_pointer().on_click((_e, cx) => this.toggle(cx))
        .child(checkbox("gcnb-checkout-box", this.checkout ? "all" : "none", t))
        .child(div().child("Checkout to this new branch")))
      .child(h_flex().gap(8).justify_end()
        .child(this.button("gcnb-cancel", "Cancel", false, () => closeOverlay(props().overlay), t))
        .child(this.button("gcnb-create", "Create", true, (cx) => this.create(cx), t)));
  }
}
