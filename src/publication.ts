import { type App, Modal, Setting, requestUrl } from "obsidian";
import { locale } from "./strings.ts";

export type PublicationConfig = { url: string; key: string; project: string; link: string };
const ru = () => locale() === "ru";
export const publicationLabel = () => ru() ? "Публикация календаря" : "Publish calendar";

export function readPublication(value: unknown): PublicationConfig | undefined {
  if (!value || typeof value !== "object") return;
  const data = value as Record<string, unknown>;
  if (typeof data.url !== "string" || typeof data.key !== "string" ||
      typeof data.project !== "string" || typeof data.link !== "string") return;
  try {
    const url = new URL(data.url);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") return;
    if (data.key.length < 32) return;
    return { url: url.origin, key: data.key, project: data.project, link: data.link };
  } catch { return; }
}

export class Publication {
  private queue = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  status = "";
  constructor(
    public config: PublicationConfig | undefined,
    private save: (config: PublicationConfig | undefined) => Promise<void>,
    private content: (project: string) => Promise<string>,
  ) {}

  schedule() {
    if (this.timer) clearTimeout(this.timer);
    if (!this.config || this.stopped) return;
    this.timer = setTimeout(() => { void this.publish().catch(() => undefined); }, 2000);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private enqueue(action: () => Promise<void>) {
    const next = this.queue.then(async () => {
      if (this.stopped) return;
      try { await action(); }
      catch {
        this.status = ru() ? "Не удалось связаться с сервером или сохранить настройки. Повторите публикацию." : "Could not reach the server or save settings. Retry publication.";
        throw new Error(this.status);
      }
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  publish(config?: PublicationConfig) {
    return this.enqueue(async () => {
      const current = config ?? this.config;
      if (!current) return;
      const response = await requestUrl({
        url: `${current.url}/api/calendar`, method: "PUT",
        headers: { Authorization: `Bearer ${current.key}`, "Content-Type": "text/calendar; charset=utf-8" },
        body: await this.content(current.project), throw: false,
      });
      if (response.status !== 200 || !/^\/cal\/[a-f0-9]{64}\.ics$/.test(response.json.path)) throw new Error();
      const updated = { ...current, link: current.url + response.json.path };
      await this.save(updated);
      this.config = updated;
      this.status = `${ru() ? "Опубликовано" : "Published"}: ${new Date().toLocaleString()}`;
    });
  }

  revoke() {
    return this.enqueue(async () => {
      if (!this.config) return;
      const response = await requestUrl({
        url: `${this.config.url}/api/calendar`, method: "DELETE",
        headers: { Authorization: `Bearer ${this.config.key}` }, throw: false,
      });
      if (response.status !== 204) throw new Error();
      // Stop automatic publishing even if saving local settings fails.
      this.config = undefined;
      await this.save(undefined);
      this.status = ru() ? "Ссылка отозвана" : "Link revoked";
    });
  }
}

export function openPublication(app: App, publication: Publication, projects: string[]) {
  const modal = new Modal(app);
  modal.setTitle(publicationLabel());
  const { contentEl } = modal;
  contentEl.createEl("p", { text: ru()
    ? "Markdown — источник расписания. Сервер хранит последний снимок; приложения обновляют подписку по своему расписанию. Ключ публикации сохраняется в данных плагина. Любой, у кого есть ссылка, может читать календарь."
    : "Markdown is the source of your schedule. The server keeps the latest snapshot; calendar apps choose when to refresh. The publishing key is stored in plugin data. Anyone with the subscription link can read the calendar." });
  let url = publication.config?.url ?? "";
  let key = publication.config?.key ?? "";
  let project = publication.config?.project ?? "";
  new Setting(contentEl).setName(ru() ? "HTTPS-адрес сервера" : "Server HTTPS address").addText(input =>
    input.setValue(url).setPlaceholder("https://calendar.example.com").onChange(value => { url = value; }));
  new Setting(contentEl).setName(ru() ? "Ключ публикации" : "Publishing key").addText(input => {
    input.inputEl.type = "password";
    input.setValue(key).onChange(value => { key = value; });
  });
  new Setting(contentEl).setName(ru() ? "Проект" : "Project").addDropdown(input => {
    input.addOption("", ru() ? "Все проекты" : "All projects");
    for (const name of new Set([...projects, ...(project ? [project] : [])])) input.addOption(name, name);
    input.setValue(project).onChange(value => { project = value; });
  });
  const link = contentEl.createEl("input", { type: "text" });
  link.readOnly = true;
  link.style.width = "100%";
  link.setAttribute("aria-label", ru() ? "Ссылка подписки" : "Subscription URL");
  const status = contentEl.createEl("p");
  const refresh = () => { link.value = publication.config?.link ?? ""; status.setText(publication.status); };
  const buttons = new Setting(contentEl);
  let busy = false;
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    try { await action(); } catch (error) { publication.status = String(error instanceof Error ? error.message : error); }
    finally { busy = false; refresh(); }
  };
  buttons.addButton(button => button.setButtonText(ru() ? "Опубликовать" : "Publish").setCta().onClick(() => run(async () => {
    const config = readPublication({ url: url.trim(), key: key.trim(), project, link: "" });
    if (!config) throw new Error(ru() ? "Нужны HTTPS-адрес без пути и ключ не короче 32 символов." : "Use an HTTPS origin and a key of at least 32 characters.");
    if (publication.config && config.url !== publication.config.url) throw new Error(ru() ? "Сначала отзовите старую ссылку." : "Revoke the previous link first.");
    await publication.publish(config);
  })));
  buttons.addButton(button => button.setButtonText(ru() ? "Отозвать ссылку" : "Revoke link").onClick(() => run(() => publication.revoke())));
  refresh();
  modal.open();
}
