import { PROJECT_PALETTE, type ProjectColor } from "./appearance.ts";
import { IcsCalendar, type ImportedCalendar } from "./ics-import.ts";
import { text } from "./model.ts";
import { asFields } from "./series.ts";

type Settings = Pick<ImportedCalendar, "enabled" | "color">;
export type StoredCalendar = Omit<ImportedCalendar, "parsed">;

export function calendarLink(input: string): string | undefined {
  let url: URL;
  try {
    url = new URL(input.trim().replace(/^webcal:\/\//i, "https://"));
  } catch {
    return;
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
  url.hash = "";
  return url.href;
}

export class ExternalCalendars {
  private items = new Map<string, ImportedCalendar>();
  private readonly downloading = new Map<string, Promise<{ content: string; parsed: IcsCalendar }>>();
  private queue = Promise.resolve();
  private readonly parse: (content: string) => IcsCalendar;
  private readonly persist: (sources: StoredCalendar[]) => Promise<void>;
  private readonly loadRemote: (url: string) => Promise<string>;

  constructor(
    parse: (content: string) => IcsCalendar,
    persist: (sources: StoredCalendar[]) => Promise<void>,
    loadRemote: (url: string) => Promise<string>,
  ) {
    this.parse = parse;
    this.persist = persist;
    this.loadRemote = loadRemote;
  }

  load(value: unknown) {
    for (const raw of Array.isArray(value) ? value : []) {
      const source = asFields(raw);
      if (!source) continue;
      const id = text(source.id);
      const name = text(source.name);
      const content = text(source.content);
      if (!id || !name || !content) continue;
      try {
        this.items.set(id, {
          id, name, content, enabled: source.enabled !== false,
          color: typeof source.color === "string" && Object.hasOwn(PROJECT_PALETTE, source.color) ? source.color as ProjectColor : undefined,
          url: calendarLink(text(source.url)),
          fetchedAt: typeof source.fetchedAt === "number" && Number.isFinite(source.fetchedAt) ? source.fetchedAt : undefined,
          parsed: this.parse(content),
        });
      } catch {
        // A broken cache entry does not prevent tasks or other calendars from being read.
      }
    }
  }

  all(): ImportedCalendar[] {
    return [...this.items.values()];
  }

  snapshot(): StoredCalendar[] {
    return this.all().map(({ parsed: _parsed, ...source }) => source);
  }

  async importFile(name: string, content: string) {
    const parsed = this.parse(content);
    return this.enqueue(() => {
      const files = this.all().filter(item => !item.url);
      const existing = files.find(item => item.name === name) ?? files.find(item => item.content === content);
      return this.saveCalendar({ ...this.base(existing, name), content, parsed });
    });
  }

  async subscribe(link: string, label: string) {
    const url = calendarLink(link);
    if (!url) throw new Error("invalidCalendarLink");
    const { content, parsed } = await this.download(url);
    return this.enqueue(() => {
      const existing = this.all().find(item => item.url === url);
      return this.saveCalendar({
        ...this.base(existing, label.trim() || parsed.title || new URL(url).hostname),
        content, parsed, url, fetchedAt: Date.now(),
      });
    });
  }

  async refresh(id: string) {
    const calendar = this.items.get(id);
    if (!calendar?.url) throw new Error("missingCalendar");
    const { content, parsed } = await this.download(calendar.url);
    return this.enqueue(() => {
      const current = this.items.get(id);
      if (!current) throw new Error("missingCalendar");
      return this.saveCalendar({ ...current, content, parsed, fetchedAt: Date.now() });
    });
  }

  async update(id: string, settings: Partial<Settings>) {
    return this.enqueue(async () => {
      const calendar = this.items.get(id);
      if (!calendar) throw new Error("missingCalendar");
      await this.saveCalendar({ ...calendar, ...settings });
    });
  }

  async remove(id: string) {
    return this.enqueue(async () => {
      const items = new Map(this.items);
      items.delete(id);
      await this.save(items);
    });
  }

  private base(existing: ImportedCalendar | undefined, name: string) {
    return { id: existing?.id ?? crypto.randomUUID(), name: existing?.name ?? name, enabled: existing?.enabled ?? true, color: existing?.color };
  }

  private download(url: string) {
    const active = this.downloading.get(url);
    if (active) return active;
    const request = this.loadRemote(url)
      .catch(() => { throw new Error("icsDownloadFailed"); })
      .then(content => ({ content, parsed: this.parse(content) }))
      .finally(() => { this.downloading.delete(url); });
    this.downloading.set(url, request);
    return request;
  }

  private async saveCalendar(calendar: ImportedCalendar) {
    const items = new Map(this.items).set(calendar.id, calendar);
    await this.save(items);
    return calendar;
  }

  private async save(items: Map<string, ImportedCalendar>) {
    await this.persist([...items.values()].map(({ parsed: _parsed, ...source }) => source));
    this.items = items;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const queued = this.queue.then(operation);
    this.queue = queued.then(() => undefined, () => undefined);
    return queued;
  }
}
