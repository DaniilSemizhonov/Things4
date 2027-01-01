import { ItemView, Notice, type Plugin, type WorkspaceLeaf } from "obsidian";
import { t } from "./strings.ts";
import { SidebarSwitch } from "./sidebar-switch.ts";

type Side = "left" | "right";
const TYPES = { left: "things4-filters", right: "things4-backlog" } as const;
type Panels = Record<Side, HTMLElement>;

/** Reuses each planner's controls, so filters and drag operations share its state. */
export class PlannerSidebars {
  private panels = new Map<WorkspaceLeaf, Panels>();
  private active?: WorkspaceLeaf;
  private pending = new Map<Side, Promise<WorkspaceLeaf | undefined>>();
  private stopped = false;
  private switching: SidebarSwitch<Record<Side, { leaf: WorkspaceLeaf | null; collapsed: boolean }>>;

  constructor(private plugin: Plugin) {
    const workspace = plugin.app.workspace;
    const dock = (side: Side) => side === "left" ? workspace.leftSplit : workspace.rightSplit;
    this.switching = new SidebarSwitch({
      capture: () => ({
        left: { leaf: workspace.getMostRecentLeaf(workspace.leftSplit), collapsed: workspace.leftSplit.collapsed },
        right: { leaf: workspace.getMostRecentLeaf(workspace.rightSplit), collapsed: workspace.rightSplit.collapsed },
      }),
      show: async current => {
        for (const side of ["left", "right"] as const) {
          if (!current()) return;
          const leaf = await this.ensure(side);
          if (!current() || !leaf) return;
          this.render();
          await workspace.revealLeaf(leaf);
        }
      },
      restore: async (saved, current) => {
        for (const side of ["left", "right"] as const) {
          if (!current()) return;
          const previous = saved[side];
          if (previous.leaf && workspace.getLeavesOfType(previous.leaf.view.getViewType()).includes(previous.leaf)) {
            await workspace.revealLeaf(previous.leaf);
          }
          if (!current()) return;
          if (previous.collapsed) dock(side).collapse();
          else dock(side).expand();
        }
      },
      error: () => this.error(),
    });
    for (const side of ["left", "right"] as const) {
      plugin.registerView(TYPES[side], leaf => new SidebarView(leaf, side, this));
    }
    plugin.registerEvent(plugin.app.workspace.on("active-leaf-change", leaf => {
      if (leaf && this.panels.has(leaf)) {
        this.active = leaf;
        this.render();
        void this.switching.select(true);
      } else if (leaf && leaf.getRoot() !== workspace.leftSplit && leaf.getRoot() !== workspace.rightSplit &&
          !(leaf.view instanceof SidebarView)) {
        void this.switching.select(false);
      }
    }));
    plugin.register(() => {
      this.stopped = true;
      void this.switching.stop();
      this.panels.clear();
      this.render();
    });
  }

  attach(leaf: WorkspaceLeaf, panels: Panels) {
    this.panels.set(leaf, panels);
    this.active = leaf;
    this.render();
    this.plugin.app.workspace.onLayoutReady(() => {
      if (this.stopped || !this.panels.has(leaf)) return;
      if (this.plugin.app.workspace.getMostRecentLeaf() === leaf) void this.switching.select(true);
    });
    return () => {
      this.panels.delete(leaf);
      if (this.active === leaf) this.active = [...this.panels.keys()].at(-1);
      if (!this.panels.size) void this.switching.select(false);
      this.render();
    };
  }

  private error() {
    new Notice(t("sidebarError"));
  }

  async show(side: Side, owner?: WorkspaceLeaf) {
    try {
      if (owner && this.panels.has(owner)) this.active = owner;
      const leaf = await this.ensure(side);
      this.render();
      if (leaf && !this.stopped) await this.plugin.app.workspace.revealLeaf(leaf);
    } catch { this.error(); }
  }

  private ensure(side: Side): Promise<WorkspaceLeaf | undefined> {
    const workspace = this.plugin.app.workspace;
    if (this.stopped) return Promise.resolve(undefined);
    const pending = this.pending.get(side);
    if (pending) return pending;
    const existing = workspace.getLeavesOfType(TYPES[side])[0];
    if (existing) return Promise.resolve(existing);
    const operation = (async () => {
      const leaf = side === "left" ? workspace.getLeftLeaf(false) : workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: TYPES[side], active: false });
      return leaf;
    })();
    this.pending.set(side, operation);
    void operation.finally(() => this.pending.delete(side)).catch(() => undefined);
    return operation;
  }

  mount(view: SidebarView) {
    const panel = this.active && this.panels.get(this.active)?.[view.side];
    view.contentEl.empty();
    if (panel) {
      panel.hidden = false;
      view.contentEl.append(panel);
    } else {
      view.contentEl.createEl("p", { cls: "things4-empty", text: t("sidebarOpenPlanner") });
    }
  }

  private render() {
    for (const side of ["left", "right"] as const) {
      for (const leaf of this.plugin.app.workspace.getLeavesOfType(TYPES[side])) {
        if (leaf.view instanceof SidebarView) this.mount(leaf.view);
      }
    }
  }
}

class SidebarView extends ItemView {
  constructor(leaf: WorkspaceLeaf, readonly side: Side, private sidebars: PlannerSidebars) {
    super(leaf);
  }
  getViewType() { return TYPES[this.side]; }
  getDisplayText() { return `Things4 · ${t(this.side === "left" ? "filters" : "backlog")}`; }
  getIcon() { return this.side === "left" ? "list-filter" : "list-todo"; }
  async onOpen() {
    this.contentEl.addClass("things4", "things4-native-sidebar");
    this.sidebars.mount(this);
  }
  async onClose() { this.contentEl.empty(); }
}
