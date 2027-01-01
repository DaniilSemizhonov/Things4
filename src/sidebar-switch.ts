/** Serializes asynchronous tab reveals and cancels outdated navigation. */
type SidebarActions<T> = {
  capture: () => T;
  show: (current: () => boolean) => Promise<void>;
  restore: (saved: T, current: () => boolean) => Promise<void>;
  error: () => void;
};

export class SidebarSwitch<T> {
  private saved?: T;
  private generation = 0;
  private queue = Promise.resolve();
  private stopped = false;
  private actions: SidebarActions<T>;

  constructor(actions: SidebarActions<T>) { this.actions = actions; }

  select(calendar: boolean) {
    if (this.stopped) return this.queue;
    const generation = ++this.generation;
    const current = () => generation === this.generation;
    const next = this.queue.then(async () => {
      if (!current()) return;
      if (calendar) {
        this.saved ??= this.actions.capture();
        await this.actions.show(current);
      } else if (this.saved !== undefined) {
        const saved = this.saved;
        await this.actions.restore(saved, current);
        if (current()) this.saved = undefined;
      }
    });
    this.queue = next.catch(() => this.actions.error());
    return this.queue;
  }

  stop() {
    const restored = this.select(false);
    this.stopped = true;
    return restored;
  }
}
