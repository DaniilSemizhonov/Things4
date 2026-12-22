import { Calendar, type EventInput } from "@fullcalendar/core";
import russian from "@fullcalendar/core/locales/ru";
import dayGrid from "@fullcalendar/daygrid";
import interaction, { Draggable } from "@fullcalendar/interaction";
import list from "@fullcalendar/list";
import timeGrid from "@fullcalendar/timegrid";
import { ItemView, Menu, type Modal, type WorkspaceLeaf } from "obsidian";
import { editSchedule, editTask, resolveEdit } from "./dialogs.ts";
import { interval, intervalBetween, isCompleted, type Patch, type Schedule, schedulePatch } from "./model.ts";
import { type TaskCommands, type TaskEntry, type TaskIndex } from "./store.ts";
import { locale, t } from "./strings.ts";

export const PLANNER = "things4-planner";

export class Planner extends ItemView {
  private calendar?: Calendar;
  private draggable?: Draggable;
  private sizeObserver?: ResizeObserver;
  private draft?: Modal;
  private gesture?: TaskEntry;
  private externalGesture?: TaskEntry;
  private unsubscribe?: () => void;
  private frame?: number;
  private readonly ids = new WeakMap<TaskEntry["file"], string>();
  private readonly visible = new Map<string, TaskEntry>();
  private nextId = 0;
  private updateTasks?: () => void;

  constructor(leaf: WorkspaceLeaf, private index: TaskIndex, private commands: TaskCommands) {
    super(leaf);
  }

  getViewType() { return PLANNER; }
  getDisplayText() { return "Things4"; }
  getIcon() { return "calendar-days"; }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass("things4");
    const toolbar = root.createDiv("things4-toolbar");
    toolbar.createEl("button", { text: t("create"), cls: "mod-cta" }).onclick = () => this.create();
    toolbar.createEl("button", { text: t("undo") }).onclick = () => void undoLast(this.app, this.commands);
    const layout = root.createDiv("things4-layout");
    const left = layout.createEl("details", { cls: "things4-panel things4-filters", attr: { open: "" } });
    left.createEl("summary", { text: t("filters") });
    const search = left.createEl("input", { type: "search", placeholder: t("search"), attr: { "aria-label": t("search") } });
    const project = filterSelect(left, "project");
    const status = filterSelect(left, "status");
    const priority = filterSelect(left, "priority");
    const completed = left.createEl("label");
    const showCompleted = completed.createEl("input", { type: "checkbox" });
    completed.appendText(t("completed"));
    const calendarEl = layout.createDiv("things4-calendar");
    const right = layout.createEl("details", { cls: "things4-panel things4-right", attr: { open: "" } });
    right.createEl("summary", { text: t("backlog") });
    const backlog = right.createDiv("things4-backlog");

    this.calendar = new Calendar(calendarEl, {
      plugins: [dayGrid, interaction, list, timeGrid],
      locale: locale() === "ru" ? russian : "en",
      timeZone: "UTC",
      now: localNow,
      initialView: "timeGridWeek",
      firstDay: 1,
      views: { timeGridThree: { type: "timeGrid", duration: { days: 3 }, buttonText: t("three") } },
      headerToolbar: { left: "prev,next today", center: "title", right: "timeGridDay,timeGridThree,timeGridWeek,dayGridMonth,listWeek" },
      buttonText: { today: t("today"), day: t("day"), week: t("week"), month: t("month"), list: t("agenda") },
      allDayText: t("allDay"),
      nowIndicator: true,
      selectable: true,
      selectMinDistance: 5,
      editable: true,
      eventInteractive: true,
      eventResizableFromStart: true,
      droppable: true,
      slotDuration: "00:30",
      snapDuration: "00:15",
      scrollTime: "08:00",
      height: "100%",
      forceEventDuration: true,
      displayEventEnd: true,
      eventTimeFormat: { hour: "2-digit", minute: "2-digit", hour12: false },
      slotLabelFormat: { hour: "2-digit", minute: "2-digit", hour12: false },
      events: (_range, success) => success(this.events()),
      eventDidMount: ({ el, event }) => {
        const entry = this.visible.get(event.id);
        if (entry) {
          el.title = this.hint(entry);
          el.addEventListener("contextmenu", mouse => this.openMenu(entry, mouse));
        }
      },
      eventClick: ({ event, jsEvent }) => {
        const entry = this.visible.get(event.id);
        if (entry) this.openMenu(entry, jsEvent);
      },
      selectAllow: ({ start, end }) => end.valueOf() - start.valueOf() <= 86_400_000,
      dateClick: ({ dateStr, allDay }) => {
        const date = dateStr.slice(0, 10);
        this.create(allDay ? { kind: "day", date } : interval(date, dateStr.slice(11, 16), 30));
      },
      select: ({ startStr, endStr, allDay }) => {
        this.calendar?.unselect();
        const date = startStr.slice(0, 10);
        this.create(allDay ? { kind: "day", date } :
          intervalBetween(date, startStr.slice(11, 16), endStr.slice(0, 10), endStr.slice(11, 16)));
      },
      eventDragStart: ({ event }) => { this.gesture = this.visible.get(event.id); },
      eventResizeStart: ({ event }) => { this.gesture = this.visible.get(event.id); },
      eventDrop: ({ event, revert }) => {
        const entry = this.gesture;
        const start = event.startStr;
        const allDay = event.allDay;
        revert();
        if (entry) this.relocate(entry, start, allDay);
      },
      eventResize: ({ event, revert }) => {
        const entry = this.gesture;
        const start = event.startStr;
        const end = event.endStr;
        const allDay = event.allDay;
        revert();
        if (entry && !allDay && end) {
          this.run(entry, () => schedulePatch(intervalBetween(start.slice(0, 10), start.slice(11, 16), end.slice(0, 10), end.slice(11, 16))));
        }
      },
      eventDragStop: ({ jsEvent }) => {
        const entry = this.gesture;
        const point = "changedTouches" in jsEvent ? (jsEvent as unknown as TouchEvent).changedTouches[0] : jsEvent;
        const target = point && calendarEl.ownerDocument.elementFromPoint(point.clientX, point.clientY);
        if (entry && target && right.contains(target)) this.move(entry, { kind: "backlog" });
      },
      drop: ({ draggedEl, dateStr, allDay }) => {
        const entry = this.externalGesture;
        this.externalGesture = undefined;
        if (entry && this.ids.get(entry.file) === draggedEl.dataset.task) this.relocate(entry, dateStr, allDay);
      },
    });

    this.draggable = new Draggable(backlog, {
      itemSelector: "[data-task]",
      eventData: el => {
        this.externalGesture = this.visible.get(el.dataset.task ?? "");
        return { create: false };
      },
    });
    this.updateTasks = () => {
      const entries = this.index.all().sort((a, b) => a.task.title.localeCompare(b.task.title) || a.file.path.localeCompare(b.file.path));
      project.fill(entries.flatMap(({ task }) => task.projects));
      status.fill(entries.map(({ task }) => task.status));
      priority.fill(entries.map(({ task }) => task.priority));
      const query = search.value.trim().toLocaleLowerCase();
      this.visible.clear();
      for (const entry of entries) {
        const { task } = entry;
        if ((!showCompleted.checked && isCompleted(task)) ||
            (project.value && !task.projects.includes(project.value)) ||
            (status.value && task.status !== status.value) ||
            (priority.value && task.priority !== priority.value) ||
            (query && ![task.title, task.due, ...task.tags, ...task.projects].some(value => value.toLocaleLowerCase().includes(query)))) continue;
        let id = this.ids.get(entry.file);
        if (!id) {
          id = String(++this.nextId);
          this.ids.set(entry.file, id);
        }
        this.visible.set(id, entry);
      }
      this.renderBacklog(backlog);
      this.calendar?.refetchEvents();
    };
    for (const control of [search, project.select, status.select, priority.select, showCompleted]) {
      control.addEventListener("input", () => this.updateTasks?.());
    }
    this.updateTasks();
    this.calendar.render();
    this.sizeObserver = new ResizeObserver(() => this.calendar?.updateSize());
    this.sizeObserver.observe(calendarEl);
    const win = root.ownerDocument.defaultView ?? window;
    this.unsubscribe = this.index.subscribe(() => {
      if (this.frame !== undefined) return;
      this.frame = win.requestAnimationFrame(() => {
        this.frame = undefined;
        this.updateTasks?.();
      });
    });
  }

  onResize() { this.calendar?.updateSize(); }

  async onClose() {
    this.unsubscribe?.();
    this.updateTasks = undefined;
    if (this.frame !== undefined) {
      (this.contentEl.ownerDocument.defaultView ?? window).cancelAnimationFrame(this.frame);
      this.frame = undefined;
    }
    this.draggable?.destroy();
    this.sizeObserver?.disconnect();
    this.draft?.close();
    this.calendar?.destroy();
    this.calendar = undefined;
    this.contentEl.empty();
  }

  private events(): EventInput[] {
    const events: EventInput[] = [];
    for (const [id, entry] of this.visible) {
      const { task } = entry;
      const schedule = task.schedule;
      if (schedule.kind === "backlog") continue;
      const allDay = schedule.kind === "day";
      const color = projectColor(task.projects[0]);
      events.push({
        id, allDay,
        title: task.title + (task.warnings.length ? " ⚠" : ""),
        start: allDay ? schedule.date : `${schedule.date}T${schedule.start}`,
        end: allDay ? undefined : `${schedule.endDate}T${schedule.end}`,
        durationEditable: !allDay,
        backgroundColor: color,
        borderColor: color,
        classNames: isCompleted(task) ? ["things4-done"] : [],
      });
    }
    return events;
  }

  private renderBacklog(el: HTMLElement) {
    el.empty();
    for (const [id, entry] of this.visible) {
      if (entry.task.schedule.kind !== "backlog") continue;
      const button = el.createEl("button", { cls: "things4-task", text: entry.task.title, attr: { "data-task": id } });
      if (isCompleted(entry.task)) button.addClass("things4-done");
      if (entry.task.warnings.length) button.createEl("span", { text: " ⚠", attr: { "aria-label": entry.task.warnings.map(t).join("; ") } });
      button.title = this.hint(entry);
      button.style.setProperty("--things4-task-color", projectColor(entry.task.projects[0]));
      button.addEventListener("click", event => this.openMenu(entry, event));
      button.addEventListener("contextmenu", event => this.openMenu(entry, event));
    }
    if (!el.childElementCount) el.createEl("p", { cls: "things4-empty", text: t("empty") });
  }

  private hint({ task }: TaskEntry) {
    return [task.title, ...task.projects, task.due && `${t("due")}: ${task.due}`, ...task.warnings.map(t)].filter(Boolean).join("\n");
  }

  private openMenu(entry: TaskEntry, event: MouseEvent) {
    event.preventDefault();
    const menu = new Menu();
    menu.addItem(item => item.setTitle(t("edit")).setIcon("pencil").onClick(() => {
      editTask(this.app, entry, entry.task.schedule, (_title, patch, body) => this.save(entry, patch, body));
    }));
    menu.addItem(item => item.setTitle(t("schedule")).setIcon("calendar-clock").onClick(() => {
      editSchedule(this.app, entry, patch => this.save(entry, patch));
    }));
    if (entry.task.schedule.kind !== "backlog" || entry.task.warnings.includes("invalidDate")) {
      menu.addItem(item => item.setTitle(t("unschedule")).setIcon("calendar-x").onClick(() => {
        this.move(entry, { kind: "backlog" });
      }));
    }
    const done = isCompleted(entry.task);
    menu.addItem(item => item.setTitle(t(done ? "reopen" : "complete")).setIcon(done ? "rotate-ccw" : "check").onClick(() => {
      const current = entry.fields.status;
      void this.save(entry, { status: typeof current === "boolean" ? !done : done ? "todo" : "done" });
    }));
    menu.addItem(item => item.setTitle(t("openNote")).setIcon("file-text").onClick(() => this.app.workspace.getLeaf("tab").openFile(entry.file)));
    if (event.clientX || event.clientY) menu.showAtMouseEvent(event);
    else {
      const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
      menu.showAtPosition({ x: bounds.left, y: bounds.bottom });
    }
  }

  private create(schedule: Schedule = { kind: "backlog" }) {
    if (this.draft) return;
    this.draft = createTask(this.app, this.commands, schedule);
    this.draft.onClose = () => { this.draft = undefined; };
  }

  private relocate(entry: TaskEntry, start: string, allDay: boolean) {
    this.run(entry, () => {
      const date = start.slice(0, 10);
      const schedule: Schedule = allDay ? { kind: "day", date } : interval(date, start.slice(11, 16), entry.task.duration ?? 30);
      return this.movePatch(entry, schedule);
    });
  }

  private move(entry: TaskEntry, schedule: Schedule) {
    void this.save(entry, this.movePatch(entry, schedule));
  }

  private movePatch(entry: TaskEntry, schedule: Schedule) {
    const previous = entry.task.schedule;
    const retained = entry.fields.duration == null && previous.kind === "timed" ? previous.duration : undefined;
    return schedulePatch(schedule, retained);
  }

  private run(entry: TaskEntry, patch: () => Patch) {
    void resolveEdit(this.app, conflict => this.commands.edit(entry, patch(), undefined, conflict?.current));
  }

  private save(entry: TaskEntry, patch: Patch, body?: string) {
    return resolveEdit(this.app, conflict => this.commands.edit(entry, patch, body, conflict?.current));
  }
}

export function createTask(app: ItemView["app"], commands: TaskCommands, schedule: Schedule = { kind: "backlog" }) {
  return editTask(app, undefined, schedule, (title, patch, body) => resolveEdit(app, () => commands.create(title, patch, body ?? "")));
}

export function undoLast(app: ItemView["app"], commands: TaskCommands) {
  const undo = commands.undoAction();
  return resolveEdit(app, conflict => undo(conflict?.current));
}

function filterSelect(parent: HTMLElement, label: string) {
  const select = parent.createEl("label", { text: t(label) }).createEl("select");
  return {
    select,
    get value() { return select.value; },
    fill(values: string[]) {
      const selected = select.value;
      select.empty();
      select.createEl("option", { value: "", text: t("all") });
      for (const value of [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b))) {
        select.createEl("option", { value, text: value });
      }
      select.value = values.includes(selected) ? selected : "";
    },
  };
}

function localNow(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()));
}

function projectColor(project?: string): string {
  if (!project) return "var(--interactive-accent)";
  const colors = ["--color-blue", "--color-cyan", "--color-green", "--color-orange", "--color-purple", "--color-red"];
  let hash = 0;
  for (const letter of project) hash = (Math.imul(hash, 31) + (letter.codePointAt(0) ?? 0)) >>> 0;
  return `var(${colors[hash % colors.length]})`;
}
