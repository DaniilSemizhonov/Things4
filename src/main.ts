import { Plugin, TFile } from "obsidian";
import { createTask, PLANNER, Planner, undoLast } from "./planner.ts";
import { TaskCommands, TaskIndex } from "./store.ts";
import { t } from "./strings.ts";

export default class Things4 extends Plugin {
  private index?: TaskIndex;

  async onload() {
    const index = this.index = new TaskIndex(this.app);
    const commands = new TaskCommands(this.app, index);
    this.registerView(PLANNER, leaf => new Planner(leaf, index, commands));
    this.addRibbonIcon("calendar-days", t("open"), () => void this.openPlanner());
    this.addCommand({ id: "open", name: t("open"), callback: () => void this.openPlanner() });
    this.addCommand({ id: "new-task", name: t("create"), callback: () => createTask(this.app, commands) });
    this.addCommand({ id: "undo", name: t("undo"), callback: () => void undoLast(this.app, commands) });
    this.addCommand({ id: "rebuild-index", name: t("rebuild"), callback: () => void index.rebuild() });

    const { vault, workspace } = this.app;
    this.registerEvent(vault.on("create", file => { if (file instanceof TFile) void index.refresh(file); }));
    this.registerEvent(vault.on("modify", file => { if (file instanceof TFile) void index.refresh(file); }));
    this.registerEvent(vault.on("rename", file => { if (file instanceof TFile) index.rename(file); else void index.rebuild(); }));
    this.registerEvent(vault.on("delete", file => { if (file instanceof TFile) index.remove(file); else void index.rebuild(); }));
    workspace.onLayoutReady(() => void index.rebuild());
  }

  onunload() {
    this.index?.stop();
  }

  private async openPlanner() {
    const workspace = this.app.workspace;
    const existing = workspace.getLeavesOfType(PLANNER)[0];
    if (existing) {
      await workspace.revealLeaf(existing);
      return;
    }
    const leaf = workspace.getLeaf("tab");
    await leaf.setViewState({ type: PLANNER, active: true });
    await workspace.revealLeaf(leaf);
  }
}
