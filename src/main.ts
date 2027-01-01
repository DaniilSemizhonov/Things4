import { Notice, Platform, Plugin, requestUrl, TFile } from "obsidian";
import { type ProjectColor, readProjectColors } from "./appearance.ts";
import { CalDav, collectionUrl } from "./caldav.ts";
import { syncId } from "./caldav-events.ts";
import { chooseCalendarVersion, openCalDav } from "./caldav-ui.ts";
import { syncCalendar } from "./calendar-sync.ts";
import { addCalendar, type CalendarActions, calendarError } from "./calendar-ui.ts";
import { readTimeZone, zoneName } from "./clock.ts";
import { ExternalCalendars, type StoredCalendar } from "./external-calendars.ts";
import { exportCalendar } from "./ics-export.ts";
import { IcsCalendar } from "./ics-import.ts";
import { createTask, PLANNER, Planner, undoLast } from "./planner.ts";
import { type CalendarPreferences, readPreferences } from "./preferences.ts";
import { asFields } from "./series.ts";
import { Things4Settings } from "./settings.ts";
import { TaskCommands, TaskIndex } from "./store.ts";
import { t } from "./strings.ts";
import { timezoneComponent } from "./timezone-data.ts";
import { Publication, openPublication, publicationLabel, readPublication, type PublicationConfig } from "./publication.ts";
import { PlannerSidebars } from "./sidebar.ts";

type CalDavState = { url: string; user: string; scope: string; zone: string; links: unknown };

export default class Things4 extends Plugin {
  private index?: TaskIndex;
  private preferences = readPreferences(undefined);
  private projectColors = readProjectColors(undefined);
  private savedCalendars: StoredCalendar[] = [];
  private dav?: CalDavState;
  private syncing = false;
  private dataQueue = Promise.resolve();
  private publicationConfig?: PublicationConfig;
  private publication?: Publication;
  private sidebars?: PlannerSidebars;

  async onload() {
    const external = new ExternalCalendars(
      content => new IcsCalendar(content, timezoneComponent),
      sources => this.queueData(async () => {
        await this.writeData(this.preferences, this.projectColors, sources);
        this.savedCalendars = sources;
      }),
      async url => {
        const response = await requestUrl({ url, method: "GET", throw: false });
        if (response.status < 200 || response.status >= 300) throw new Error("icsDownloadFailed");
        return response.text;
      },
    );
    try {
      const data = asFields(await this.loadData());
      this.publicationConfig = readPublication(data?.publication);
      this.preferences = readPreferences(data);
      this.projectColors = readProjectColors(data?.projectColors);
      external.load(data?.externalCalendars);
      this.savedCalendars = external.snapshot();
      const dav = asFields(data?.calDav);
      if (typeof dav?.url === "string" && collectionUrl(dav.url) === dav.url && typeof dav.user === "string" && typeof dav.scope === "string") {
        this.dav = { url: dav.url, user: dav.user, scope: dav.scope, zone: zoneName(readTimeZone(dav.zone)), links: dav.links };
      }
    } catch (error) {
      console.error("Things4: could not read plugin data", error);
    }
    const index = this.index = new TaskIndex(this.app);
    const commands = new TaskCommands(this.app, index, () => this.preferences.taskFolder);
    const publication = this.publication = new Publication(this.publicationConfig,
      config => this.queueData(async () => {
        await this.saveData({ ...await this.loadData(), publication: config });
        this.publicationConfig = config;
      }),
      async project => {
        if (!publicationReady) throw new Error("Index not ready");
        return exportCalendar(index.all().filter(entry => !project || entry.task.projects.includes(project)), {
        timeZone: this.preferences.timeZone, timezoneComponent, deadlineLabel: t("due"),
        });
      });
    let publicationReady = false;
    this.register(index.subscribe(() => { if (publicationReady) publication.schedule(); }));
    this.registerInterval(window.setInterval(() => { if (publicationReady) publication.schedule(); }, 300_000));
    const publish = () => openPublication(this.app, publication,
      [...new Set(index.all().flatMap(entry => entry.task.projects))].sort());
    let settings: Things4Settings;
    const refreshViews = () => {
      settings.refreshCalendars();
      for (const { view } of this.app.workspace.getLeavesOfType(PLANNER)) {
        if (view instanceof Planner) view.refreshAppearance();
      }
    };
    const connect = () => addCalendar(this.app, {
      importFile: async (name, content) => {
        const calendar = await external.importFile(name, content);
        refreshViews();
        return calendar;
      },
      subscribe: async (url, name) => {
        const calendar = await external.subscribe(url, name);
        refreshViews();
        return calendar;
      },
    });
    const exportIcs = () => void this.exportIcs(index);
    const openSync = () => openCalDav(this.app, this.dav, (url, user, password) => this.syncCalDav(index, commands, url, user, password));
    const calendarActions: CalendarActions = {
      all: () => external.all(), connect, exportIcs,
      update: async (id, change) => { await external.update(id, change); refreshViews(); },
      refresh: async id => { await external.refresh(id); refreshViews(); },
      remove: async id => { await external.remove(id); refreshViews(); },
      openSync, syncScope: () => this.dav?.scope,
      publish,
    };
    settings = new Things4Settings(this.app, this, () => this.preferences, change => this.savePreferences(change),
      index, commands, calendarActions, () => this.projectColors);
    this.register(() => settings.hide());
    this.sidebars = Platform.isMobile ? undefined : new PlannerSidebars(this);
    this.registerView(PLANNER, leaf => new Planner(leaf, index, commands,
      () => this.preferences, () => this.projectColors, (project, color) => this.saveProjectColor(project, color), calendarActions, this.sidebars));
    this.addSettingTab(settings);
    this.addRibbonIcon("calendar-days", t("open"), () => void this.openPlanner());
    this.addCommand({ id: "open", name: t("open"), callback: () => void this.openPlanner() });
    this.addCommand({ id: "new-task", name: t("create"), callback: () => createTask(this.app, commands) });
    this.addCommand({ id: "undo", name: t("undo"), callback: () => void undoLast(this.app, commands) });
    this.addCommand({ id: "rebuild-index", name: t("rebuild"), callback: () => void index.rebuild() });
    this.addCommand({ id: "connect-calendar", name: t("connectCalendar"), callback: connect });
    this.addCommand({ id: "export-ics", name: t("exportIcs"), callback: exportIcs });
    this.addCommand({ id: "caldav-sync", name: t("caldavSync"), callback: openSync });
    this.addCommand({ id: "publish-calendar", name: publicationLabel(), callback: publish });

    const { vault, workspace } = this.app;
    this.registerEvent(vault.on("create", file => { if (file instanceof TFile) void index.refresh(file); }));
    this.registerEvent(vault.on("modify", file => { if (file instanceof TFile) void index.refresh(file); }));
    this.registerEvent(vault.on("rename", file => { if (file instanceof TFile) index.rename(file); else void index.rebuild(); }));
    this.registerEvent(vault.on("delete", file => { if (file instanceof TFile) index.remove(file); else void index.rebuild(); }));
    workspace.onLayoutReady(() => void index.rebuild().then(() => {
      publicationReady = true;
      publication.schedule();
    }));
  }

  onunload() {
    this.publication?.stop();
    this.index?.stop();
    this.index = undefined;
  }

  private savePreferences(change: Partial<CalendarPreferences>) {
    return this.queueData(async () => {
      const preferences = { ...this.preferences, ...change };
      await this.writeData(preferences);
      this.preferences = preferences;
      this.publication?.schedule();
      for (const { view } of this.app.workspace.getLeavesOfType(PLANNER)) {
        if (view instanceof Planner) view.updatePreferences(preferences);
      }
    });
  }

  private saveProjectColor(project: string, color?: ProjectColor) {
    return this.queueData(async () => {
      const current = new Map(this.projectColors);
      if (color) current.set(project, color);
      else current.delete(project);
      await this.writeData(this.preferences, current);
      this.projectColors = current;
      for (const { view } of this.app.workspace.getLeavesOfType(PLANNER)) {
        if (view instanceof Planner) view.refreshAppearance();
      }
    });
  }

  private queueData(save: () => Promise<void>) {
    const saved = this.dataQueue.then(save);
    this.dataQueue = saved.catch(() => undefined);
    return saved;
  }

  private writeData(preferences: CalendarPreferences, projectColors = this.projectColors, sources = this.savedCalendars,
    dav = this.dav) {
    return this.saveData({
      ...preferences,
      projectColors: Object.fromEntries(projectColors),
      externalCalendars: sources,
      calDav: dav,
      publication: this.publicationConfig,
    });
  }

  private async syncCalDav(index: TaskIndex, commands: TaskCommands, url: string, user: string, password: string) {
    if (this.syncing) throw new Error("davBusy");
    this.syncing = true;
    try {
      const client = new CalDav(url, user, password, async (address, method, headers, body) =>
        requestUrl({ url: address, method, headers, body, throw: false }));
      const objects = await client.list();
      const scope = await syncId(`${url}\n${user}`);
      const old = this.dav?.scope === scope ? this.dav : undefined;
      const state: CalDavState = { url, user, scope, zone: old?.zone ?? zoneName(this.preferences.timeZone), links: old?.links ?? [] };
      const save = (links: unknown) => this.queueData(async () => {
        const updated = { ...state, links };
        await this.writeData(this.preferences, this.projectColors, this.savedCalendars, updated);
        this.dav = updated;
      });
      if (!old) await save(state.links);
      await index.rebuild();
      return await syncCalendar({
        scope, zone: state.zone, entries: index.all(), previous: state.links,
        exists: path => Boolean(this.app.vault.getAbstractFileByPath(path)),
        client: { list: async () => objects, put: (...args) => client.put(...args), remove: object => client.remove(object) },
        edit: (entry, patch) => commands.syncEdit(entry, patch),
        create: (title, patch) => commands.create(title, patch, ""),
        save, resolve: conflict => chooseCalendarVersion(this.app, conflict),
      });
    } finally {
      this.syncing = false;
    }
  }

  private async exportIcs(index: TaskIndex) {
    try {
      await index.rebuild();
      const now = new Date();
      const content = await exportCalendar(index.all(), {
        timeZone: this.preferences.timeZone, timezoneComponent, deadlineLabel: t("due"), now: now.getTime(),
      });
      const name = `Things4-${now.toISOString().slice(0, 19).replace(/:/g, "-")}-${crypto.randomUUID().slice(0, 8)}.ics`;
      await this.app.vault.create(name, content);
      new Notice(`${t("icsExported")}: ${name}`);
    } catch (error) {
      calendarError(error);
    }
  }

  private async openPlanner() {
    const workspace = this.app.workspace;
    const existing = workspace.getLeavesOfType(PLANNER)[0];
    if (existing) {
      await workspace.revealLeaf(existing);
      await this.sidebars?.show("left", existing);
      await this.sidebars?.show("right", existing);
      return;
    }
    const leaf = workspace.getLeaf("tab");
    await leaf.setViewState({ type: PLANNER, active: true });
    await workspace.revealLeaf(leaf);
    await this.sidebars?.show("left", leaf);
    await this.sidebars?.show("right", leaf);
  }
}
