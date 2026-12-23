import { type App, Notice, type Plugin, PluginSettingTab, Setting } from "obsidian";
import type { ProjectColors } from "./appearance.ts";
import { type CalendarActions, mountCalendarControls } from "./calendar-ui.ts";
import { DEVICE_ZONE, zoneName, zoneOptions } from "./clock.ts";
import { editExceptions, editSchedule, resolveEdit } from "./dialogs.ts";
import { type CalendarPreferences, DEFAULT_TASK_FOLDER, GRID_STEPS, readTaskFolder, SNAP_STEPS, WEEKDAYS } from "./preferences.ts";
import { asFields, frequencyOf } from "./series.ts";
import type { TaskCommands, TaskIndex } from "./store.ts";
import { locale, t } from "./strings.ts";

export class Things4Settings extends PluginSettingTab {
  private updateCalendarList?: () => void;
  private stopSeriesUpdates?: () => void;

  constructor(
    app: App,
    plugin: Plugin,
    private getPreferences: () => CalendarPreferences,
    private updatePreferences: (change: Partial<CalendarPreferences>) => Promise<void>,
    private index: TaskIndex,
    private commands: TaskCommands,
    private calendars: CalendarActions,
    private getProjectColors: () => ProjectColors,
  ) {
    super(app, plugin);
  }

  display() {
    this.hide();
    this.containerEl.empty();
    const weekday = new Intl.DateTimeFormat(locale(), { weekday: "long", timeZone: "UTC" });
    const minutes = new Intl.NumberFormat(locale(), { style: "unit", unit: "minute" });
    this.dropdown("firstDay", "firstDayHint", WEEKDAYS, day => weekday.format(Date.UTC(2027, 0, 3 + day)));
    this.dropdown("gridMinutes", "gridMinutesHint", GRID_STEPS, step => minutes.format(step));
    this.dropdown("snapMinutes", "snapMinutesHint", SNAP_STEPS, step => minutes.format(step));
    const zones = zoneOptions(this.getPreferences().timeZone);
    this.dropdown("timeZone", "timeZoneHint", zones, zone => zone === DEVICE_ZONE ? `${t("deviceZone")} (${zoneName(zone)})` : zone);
    this.taskFolderSetting();

    new Setting(this.containerEl).setName(t("series")).setHeading();
    this.seriesSettings(this.containerEl.createDiv());
    new Setting(this.containerEl).setName(t("externalCalendars")).setHeading();
    const calendars = this.containerEl.createDiv("things4-settings-calendars");
    this.updateCalendarList = mountCalendarControls(this.app, calendars, this.calendars, this.getProjectColors);
  }

  refreshCalendars() {
    this.updateCalendarList?.();
  }

  hide() {
    this.stopSeriesUpdates?.();
    this.stopSeriesUpdates = undefined;
    this.updateCalendarList = undefined;
  }

  private seriesSettings(list: HTMLElement) {
    const render = () => {
      list.empty();
      const entries = this.index.all().filter(entry => frequencyOf(entry.fields.recurrence))
        .sort((left, right) => left.task.title.localeCompare(right.task.title));
      if (!entries.length) list.createEl("p", { cls: "things4-empty", text: t("empty") });
      for (const entry of entries) {
        const row = new Setting(list).setName(entry.task.title).setDesc(t(frequencyOf(entry.fields.recurrence)!));
        row.addButton(button => button.setButtonText(t("seriesSchedule")).onClick(() => {
          editSchedule(this.app, entry, patch =>
            resolveEdit(this.app, conflict => this.commands.edit(entry, patch, undefined, conflict?.current)));
        }));
        if (Object.keys(asFields(entry.fields.recurrenceOverrides) ?? {}).length) {
          row.addButton(button => button.setButtonText(t("exceptions")).onClick(() => {
            editExceptions(this.app, entry, dates => resolveEdit(this.app, conflict =>
              this.commands.editOccurrences(entry, Object.fromEntries(dates.map(date => [date, undefined])), conflict?.current)));
          }));
        }
      }
    };
    render();
    const win = list.ownerDocument.defaultView ?? window;
    let frame: number | undefined;
    const unsubscribe = this.index.subscribe(() => {
      if (frame !== undefined) return;
      frame = win.requestAnimationFrame(() => { frame = undefined; render(); });
    });
    this.stopSeriesUpdates = () => {
      unsubscribe();
      if (frame !== undefined) win.cancelAnimationFrame(frame);
    };
  }

  private taskFolderSetting() {
    const setting = new Setting(this.containerEl).setName(t("taskFolder")).setDesc(t("taskFolderHint"));
    const form = setting.controlEl.createEl("form", { cls: "things4-folder-setting" });
    const input = form.createEl("input", { type: "text", value: this.getPreferences().taskFolder,
      placeholder: DEFAULT_TASK_FOLDER, attr: { "aria-label": t("taskFolder") } });
    const save = form.createEl("button", { text: t("save"), type: "submit" });
    form.onsubmit = async event => {
      event.preventDefault();
      if (save.disabled) return;
      const taskFolder = readTaskFolder(input.value);
      if (!taskFolder) {
        new Notice(t("invalidTaskFolder"));
        return;
      }
      if (taskFolder !== "/" && this.app.vault.getAbstractFileByPath(taskFolder) && !this.app.vault.getFolderByPath(taskFolder)) {
        new Notice(t("taskFolderConflict"));
        return;
      }
      save.disabled = true;
      try {
        await this.updatePreferences({ taskFolder });
        input.value = taskFolder;
        new Notice(t("taskFolderSaved"));
      } catch (error) {
        console.error("Things4: could not save task folder", error);
        new Notice(t("settingsError"));
      } finally {
        save.disabled = false;
      }
    };
  }

  private dropdown<K extends keyof CalendarPreferences>(
    key: K, description: string, options: readonly CalendarPreferences[K][],
    label: (option: CalendarPreferences[K]) => string,
  ) {
    new Setting(this.containerEl).setName(t(key)).setDesc(t(description)).addDropdown(control => {
      control.selectEl.setAttribute("aria-label", t(key));
      for (const option of options) control.addOption(String(option), label(option));
      control.setValue(String(this.getPreferences()[key]));
      control.onChange(async value => {
        const selected = options.find(option => String(option) === value);
        if (selected === undefined) return;
        control.setDisabled(true);
        try {
          await this.updatePreferences({ [key]: selected });
        } catch (error) {
          console.error("Things4: could not save preferences", error);
          control.setValue(String(this.getPreferences()[key]));
          new Notice(t("settingsError"));
        } finally {
          control.setDisabled(false);
        }
      });
    });
  }
}
