import { type App, Modal, Notice } from "obsidian";
import { collectionUrl } from "./caldav.ts";
import { calendarError } from "./calendar-ui.ts";
import type { SyncConflict, SyncSummary } from "./calendar-sync.ts";
import { t } from "./strings.ts";

export function openCalDav(app: App, current: { url: string; user: string } | undefined,
  sync: (url: string, user: string, password: string) => Promise<SyncSummary>) {
  const modal = new Modal(app);
  modal.setTitle(t("caldavSync"));
  modal.contentEl.createEl("p", { text: t("caldavHint") });
  const form = modal.contentEl.createEl("form", { cls: "things4-form" });
  const input = (key: string, type: string, value: string) =>
    form.createEl("label", { text: t(key) }).createEl("input", { type, value, attr: { required: "" } });
  const url = input("caldavUrl", "url", current?.url ?? "");
  const user = input("caldavUser", "text", current?.user ?? "");
  const password = input("caldavPassword", "password", "");
  password.autocomplete = "off";
  const actions = form.createDiv("things4-actions");
  actions.createEl("button", { text: t("cancel"), type: "button" }).onclick = () => modal.close();
  const submit = actions.createEl("button", { text: t("syncNow"), type: "submit", cls: "mod-cta" });
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const collection = collectionUrl(url.value);
    if (!collection || !user.value.trim() || user.value.includes(":")) {
      new Notice(t("invalidDavSetup"));
      return;
    }
    submit.disabled = true;
    try {
      const { changed, skipped, conflicts } = await sync(collection, user.value.trim(), password.value);
      new Notice(`${t("davChangedCount")}: ${changed} · ${t("davSkippedCount")}: ${skipped} · ${t("davConflictCount")}: ${conflicts}`);
      modal.close();
    } catch (error) {
      calendarError(error);
    } finally {
      password.value = "";
      submit.disabled = false;
    }
  };
  modal.open();
}

export function chooseCalendarVersion(app: App, conflict: SyncConflict): Promise<"local" | "remote" | undefined> {
  return new Promise(resolve => {
    const modal = new Modal(app);
    modal.setTitle(`${t("davConflict")}: ${conflict.name}`);
    for (const [label, value] of [["davObsidian", conflict.local], ["davCalendar", conflict.remote]] as const) {
      modal.contentEl.createEl("h4", { text: t(label) });
      modal.contentEl.createEl("p", { text: value ? `${value.title}\n${value.start} → ${value.end}` : t("davNoEvent") });
    }
    const actions = modal.contentEl.createDiv("things4-actions");
    const button = (label: string, value?: "local" | "remote") => {
      actions.createEl("button", { text: t(label), type: "button" }).onclick = () => {
        resolve(value);
        modal.close();
      };
    };
    button("davKeepLocal", "local");
    button("davKeepRemote", "remote");
    button("davDefer");
    modal.onClose = () => resolve(undefined);
    modal.open();
  });
}
