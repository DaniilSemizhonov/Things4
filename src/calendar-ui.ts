import { type App, Modal, Notice } from "obsidian";
import { PROJECT_PALETTE, type ProjectColor, type ProjectColors, taskColor } from "./appearance.ts";
import { type CalendarEvent, type ImportedCalendar, MAX_ICS_BYTES } from "./ics-import.ts";
import { locale, t } from "./strings.ts";
import { chooseProjectColor, iconButton } from "./workspace-ui.ts";

export type CalendarActions = {
  all: () => ImportedCalendar[];
  connect: () => void;
  exportIcs: () => void;
  update: (id: string, settings: { enabled?: boolean; color?: ProjectColor }) => Promise<void>;
  refresh: (id: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  openSync: () => void;
  publish: () => void;
  syncScope: () => string | undefined;
};

export function sourceColor(source: ImportedCalendar, colors: ProjectColors) {
  return source.color ? PROJECT_PALETTE[source.color] : taskColor(colors, `ICS:${source.name}`);
}

export function mountCalendarControls(app: App, parent: HTMLElement, actions: CalendarActions, colors: () => ProjectColors) {
  const controls = parent.createDiv("things4-calendar-controls");
  controls.createEl("button", { text: t("connectCalendar"), type: "button" }).onclick = actions.connect;
  controls.createEl("button", { text: t("exportIcs"), type: "button" }).onclick = actions.exportIcs;
  controls.createEl("button", { text: t("caldavSync"), type: "button" }).onclick = actions.openSync;
  controls.createEl("button", { text: locale() === "ru" ? "Публикация календаря" : "Publish calendar", type: "button" }).onclick = actions.publish;
  const list = parent.createDiv("things4-calendar-list");
  const failed = new Set<string>();
  const refreshing = new Set<string>();
  const formatter = new Intl.DateTimeFormat(locale(), { dateStyle: "short", timeStyle: "short" });
  const render = () => {
    list.empty();
    for (const source of actions.all()) {
      const row = list.createDiv("things4-calendar-source");
      const title = row.createEl("label");
      const toggle = title.createEl("input", { type: "checkbox" });
      toggle.checked = source.enabled;
      title.createEl("span", { cls: "things4-swatch" }).style.setProperty("--things4-task-color", sourceColor(source, colors()));
      title.createEl("span", { text: source.name });
      toggle.onchange = async () => {
        try {
          await actions.update(source.id, { enabled: toggle.checked });
        } catch (error) {
          toggle.checked = source.enabled;
          calendarError(error);
        }
      };
      iconButton(row, "palette", "calendarColor").onclick = () => {
        chooseProjectColor(app, source.name, source.color, color => actions.update(source.id, { color }), "calendarColor");
      };
      if (source.url) {
        const refresh = iconButton(row, "refresh-cw", "refreshCalendar");
        refresh.disabled = refreshing.has(source.id);
        refresh.onclick = async () => {
          refresh.disabled = true;
          refreshing.add(source.id);
          failed.delete(source.id);
          try {
            await actions.refresh(source.id);
          } catch (error) {
            failed.add(source.id);
            calendarError(error);
          } finally {
            refreshing.delete(source.id);
            render();
          }
        };
        if (source.fetchedAt) {
          const updated = `${t("lastCalendarRefresh")}: ${formatter.format(source.fetchedAt)}`;
          row.createEl("small", { text: failed.has(source.id) ? `${t("icsDownloadFailed")} · ${updated}` : updated });
        }
      }
      const remove = iconButton(row, "x", "removeCalendar");
      remove.onclick = async () => {
        remove.disabled = true;
        try {
          await actions.remove(source.id);
        } catch (error) {
          remove.disabled = false;
          calendarError(error);
        }
      };
    }
  };
  render();
  return render;
}

export function calendarError(error: unknown) {
  const key = error instanceof Error ? error.message : "";
  const message = t(key);
  new Notice(message === key ? t("calendarError") : message);
}

export function addCalendar(app: App, actions: {
  importFile: (name: string, content: string) => Promise<ImportedCalendar>;
  subscribe: (url: string, name: string) => Promise<ImportedCalendar>;
}) {
  const modal = new Modal(app);
  modal.setTitle(t("connectCalendar"));
  const fileForm = modal.contentEl.createEl("form", { cls: "things4-form" });
  const file = fileForm.createEl("label", { text: t("icsFile") }).createEl("input", {
    type: "file", attr: { accept: ".ics,text/calendar", required: "" },
  });
  const upload = fileForm.createEl("button", { text: t("importIcs"), type: "submit" });
  const linkForm = modal.contentEl.createEl("form", { cls: "things4-form" });
  const name = linkForm.createEl("label", { text: t("calendarName") }).createEl("input", { type: "text" });
  const url = linkForm.createEl("label", { text: t("calendarLink") }).createEl("input", {
    type: "text", placeholder: "webcal://…", attr: { inputmode: "url", required: "" },
  });
  const subscribe = linkForm.createEl("button", { text: t("subscribeIcs"), type: "submit" });
  const run = async (action: () => Promise<ImportedCalendar>) => {
    if (upload.disabled) return;
    upload.disabled = subscribe.disabled = true;
    try {
      const calendar = await action();
      new Notice(`${t("calendarAdded")}: ${calendar.name}${calendar.parsed.skipped ? ` · ${t("icsSkipped")}: ${calendar.parsed.skipped}` : ""}`);
      modal.close();
    } catch (error) {
      calendarError(error);
    } finally {
      upload.disabled = subscribe.disabled = false;
    }
  };
  fileForm.onsubmit = event => {
    event.preventDefault();
    void run(async () => {
      const selected = file.files?.[0];
      if (!selected) throw new Error("invalidIcs");
      if (selected.size > MAX_ICS_BYTES) throw new Error("icsTooLarge");
      return actions.importFile(selected.name, await selected.text());
    });
  };
  linkForm.onsubmit = event => {
    event.preventDefault();
    void run(() => actions.subscribe(url.value, name.value));
  };
  modal.open();
}

export function showCalendarEvent(app: App, calendar: ImportedCalendar, event: CalendarEvent, time: string) {
  const modal = new Modal(app);
  modal.setTitle(event.title || t("untitledCalendarEvent"));
  modal.contentEl.createEl("p", { text: calendar.name });
  if (time) modal.contentEl.createEl("p", { text: time });
  if (event.location) modal.contentEl.createEl("p", { text: event.location });
  modal.contentEl.createEl("small", { text: t("calendarReadOnly") });
  modal.open();
}
