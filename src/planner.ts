import { Calendar, type EventInput } from "@fullcalendar/core";
import russian from "@fullcalendar/core/locales/ru";
import dayGrid from "@fullcalendar/daygrid";
import interaction, { Draggable } from "@fullcalendar/interaction";
import list from "@fullcalendar/list";
import luxonPlugin from "@fullcalendar/luxon3";
import timeGrid from "@fullcalendar/timegrid";
import { ItemView, Menu, type Modal, type WorkspaceLeaf } from "obsidian";
import { compareGroups, GROUP_MODES, groupKey, type GroupMode, PROJECT_PALETTE, type ProjectColor, type ProjectColors, taskColor } from "./appearance.ts";
import { calendarError, showCalendarEvent } from "./calendar-ui.ts";
import { calendarZone, dateInZone, DEVICE_ZONE, offsetLabel, zoneName } from "./clock.ts";
import { editExceptions, editOccurrenceSchedule, editSchedule, editTask, resolveEdit } from "./dialogs.ts";
import type { CalendarEvent, ImportedCalendar } from "./ics-import.ts";
import { interval, intervalBetween, isCompleted, type Patch, type Schedule, schedulePatch } from "./model.ts";
import { calendarOptions, type CalendarPreferences } from "./preferences.ts";
import { asFields, frequencyOf, type Occurrence, occurrencesInRange, type Scheduled } from "./series.ts";
import { type TaskCommands, type TaskEntry, type TaskIndex } from "./store.ts";
import { locale, t } from "./strings.ts";
import { chooseProjectColor, iconButton, workspaceUI } from "./workspace-ui.ts";

export const PLANNER = "things4-planner";
type PlannerItem = { entry: TaskEntry; occurrence?: Occurrence };
type ExternalEvent = { source: ImportedCalendar; event: CalendarEvent };
type CalendarActions = {
  all: () => ImportedCalendar[];
  connect: () => void;
  exportIcs: () => void;
  update: (id: string, settings: { enabled?: boolean; color?: ProjectColor }) => Promise<void>;
  refresh: (id: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  openSync: () => void;
  syncScope: () => string | undefined;
};

export class Planner extends ItemView {
  private calendar?: Calendar;
  private draggable?: Draggable;
  private sizeObserver?: ResizeObserver;
  private draft?: Modal;
  private gesture?: PlannerItem;
  private externalGesture?: TaskEntry;
  private unsubscribe?: () => void;
  private frame?: number;
  private readonly ids = new WeakMap<TaskEntry["file"], string>();
  private readonly visible = new Map<string, TaskEntry>();
  private readonly calendarItems = new Map<string, PlannerItem>();
  private readonly externalEvents = new Map<string, ExternalEvent>();
  private readonly failedRefresh = new Set<string>();
  private nextId = 0;
  private grouping: GroupMode = "project";
  private readonly folded = new Set<string>();
  private updateTasks?: () => void;
  private updateZoneBadge?: (zone: string) => void;
  private viewZone = DEVICE_ZONE;
  private headingFormat?: Intl.DateTimeFormat;
  private zoneTimer?: number;

  constructor(
    leaf: WorkspaceLeaf, private index: TaskIndex, private commands: TaskCommands,
    private getPreferences: () => CalendarPreferences, private getProjectColors: () => ProjectColors,
    private setProjectColor: (project: string, color?: ProjectColor) => Promise<void>,
    private external: CalendarActions,
  ) {
    super(leaf);
  }

  getViewType() { return PLANNER; }
  getDisplayText() { return "Things4"; }
  getIcon() { return "calendar-days"; }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass("things4");
    const ui = workspaceUI(root, {
      create: () => this.create(),
      undo: () => void undoLast(this.app, this.commands),
      navigate: direction => this.calendar?.[direction](),
      view: view => this.calendar?.changeView(view),
    });
    const { filters: left, search, right, calendarEl } = ui;
    const preferences = this.getPreferences();
    this.updateZoneBadge = zone => ui.setTimeZone(offsetLabel(Date.now(), zone), zoneName(zone));
    this.setCalendarZone(preferences.timeZone);
    calendarEl.style.setProperty("--things4-slot-height", `${preferences.gridMinutes * 1.2}px`);
    left.createEl("h4", { text: t("projects") });
    const projectList = left.createDiv("things4-projects");
    let activeProject = "";
    const status = filterSelect(left, "status");
    const priority = filterSelect(left, "priority");
    const completed = left.createEl("label");
    const showCompleted = completed.createEl("input", { type: "checkbox" });
    completed.appendText(t("completed"));
    const seriesPanel = left.createEl("details", { cls: "things4-series" });
    seriesPanel.createEl("summary", { text: t("series") });
    const seriesList = seriesPanel.createDiv("things4-series-list");
    const calendars = left.createEl("details", { cls: "things4-series", attr: { open: "" } });
    calendars.createEl("summary", { text: t("externalCalendars") });
    const controls = calendars.createDiv("things4-calendar-controls");
    controls.createEl("button", { text: t("connectCalendar"), type: "button" }).onclick = this.external.connect;
    controls.createEl("button", { text: t("exportIcs"), type: "button" }).onclick = this.external.exportIcs;
    controls.createEl("button", { text: t("caldavSync"), type: "button" }).onclick = this.external.openSync;
    const calendarList = calendars.createDiv("things4-calendar-list");
    const tabs = right.createDiv({ cls: "things4-group-tabs", attr: { role: "group", "aria-label": t("groupBy") } });
    const backlog = right.createDiv("things4-backlog things4-panel-scroll");
    const grouping = GROUP_MODES.map(mode => {
      const tab = tabs.createEl("button", { text: t(mode === "project" ? "projects" : mode === "tag" ? "tagGroup" : "priority"), type: "button" });
      tab.onclick = () => {
        this.grouping = mode;
        for (const [key, button] of grouping) button.setAttribute("aria-pressed", String(key === mode));
        this.renderBacklog(backlog, ui.total);
      };
      tab.setAttribute("aria-pressed", String(mode === this.grouping));
      return [mode, tab] as const;
    });
    this.calendar = new Calendar(calendarEl, {
      plugins: [dayGrid, interaction, list, luxonPlugin, timeGrid],
      locale: locale() === "ru" ? russian : "en",
      timeZone: calendarZone(preferences.timeZone),
      initialView: root.clientWidth > 0 && root.clientWidth < 630 ? "timeGridThree" : "timeGridWeek",
      ...calendarOptions(preferences),
      views: { timeGridThree: { type: "timeGrid", duration: { days: 3 } } },
      headerToolbar: false,
      datesSet: ({ view }) => {
        ui.setDate(view.title, view.type);
        this.updateZoneBadge?.(this.viewZone);
      },
      dayHeaderContent: ({ date, text, view }) => {
        if (!view.type.startsWith("timeGrid")) return text;
        const label = root.ownerDocument.createElement("span");
        label.className = "things4-day-heading";
        const parts = this.headingFormat?.formatToParts(date);
        label.createEl("span", { cls: "things4-weekday", text: parts?.find(part => part.type === "weekday")?.value });
        label.createEl("span", { cls: "things4-day-number", text: parts?.find(part => part.type === "day")?.value });
        return { domNodes: [label] };
      },
      allDayText: t("allDay"),
      nowIndicator: true,
      selectable: true,
      selectMinDistance: 5,
      editable: true,
      eventInteractive: true,
      eventResizableFromStart: true,
      droppable: true,
      scrollTime: "08:00",
      height: "100%",
      forceEventDuration: true,
      displayEventEnd: true,
      slotEventOverlap: false,
      eventMinHeight: 18,
      dayMaxEvents: true,
      eventTimeFormat: { hour: "2-digit", minute: "2-digit", hour12: false },
      slotLabelFormat: { hour: "2-digit", minute: "2-digit", hour12: false },
      events: ({ start, end, startStr, endStr }, success) => success([
        ...this.events(startStr.slice(0, 10), endStr.slice(0, 10), showCompleted.checked),
        ...this.importedEvents(start, end),
      ]),
      eventContent: ({ event, timeText, view }) => {
        const item = this.calendarItems.get(event.id);
        if (!item && !this.externalEvents.has(event.id)) return { domNodes: [root.ownerDocument.createTextNode(event.title)] };
        const content = root.ownerDocument.createElement("div");
        content.className = "things4-event-face";
        const time = !event.allDay && !view.type.startsWith("list") ? timeText : "";
        if (item) this.taskFace(content, item, time);
        else {
          const row = content.createEl("span", { cls: "things4-task-line" });
          row.createEl("span", { cls: "things4-swatch", attr: { "aria-hidden": "true" } });
          row.createEl("span", { cls: "things4-task-title", text: event.title });
          if (time) content.createEl("small", { cls: "things4-task-time", text: time });
        }
        return { domNodes: [content] };
      },
      eventDidMount: ({ el, event }) => {
        const item = this.calendarItems.get(event.id);
        if (item) {
          el.title = this.hint(item);
          el.addEventListener("contextmenu", mouse => {
            const current = this.calendarItems.get(event.id);
            if (current) this.openMenu(current, mouse);
          });
        }
        const external = this.externalEvents.get(event.id);
        if (external) el.title = `${event.title}\n${external.source.name}\n${t("calendarReadOnly")}`;
      },
      eventClick: ({ event, jsEvent }) => {
        const item = this.calendarItems.get(event.id);
        if (item) {
          this.openMenu(item, jsEvent);
          return;
        }
        const external = this.externalEvents.get(event.id);
        if (external) {
          const date = event.start && this.calendar?.formatDate(event.start, event.allDay
            ? { year: "numeric", month: "short", day: "numeric" }
            : { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
          showCalendarEvent(this.app, external.source, external.event, date ?? "");
        }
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
      eventDragStart: ({ event }) => { this.gesture = this.calendarItems.get(event.id); },
      eventResizeStart: ({ event }) => { this.gesture = this.calendarItems.get(event.id); },
      eventDrop: ({ event, revert }) => {
        const item = this.gesture;
        const start = event.startStr;
        const allDay = event.allDay;
        revert();
        if (item) this.relocate(item, start, allDay);
      },
      eventResize: ({ event, revert }) => {
        const item = this.gesture;
        const start = event.startStr;
        const end = event.endStr;
        const allDay = event.allDay;
        revert();
        if (item && !allDay && end) {
          this.move(item, () => intervalBetween(start.slice(0, 10), start.slice(11, 16), end.slice(0, 10), end.slice(11, 16)));
        }
      },
      eventDragStop: ({ jsEvent }) => {
        const item = this.gesture;
        const point = "changedTouches" in jsEvent ? (jsEvent as unknown as TouchEvent).changedTouches[0] : jsEvent;
        const target = point && calendarEl.ownerDocument.elementFromPoint(point.clientX, point.clientY);
        if (item && target && right.contains(target)) this.move(item, () => ({ kind: "backlog" }));
      },
      drop: ({ draggedEl, dateStr, allDay }) => {
        const entry = this.externalGesture;
        this.externalGesture = undefined;
        if (entry && this.ids.get(entry.file) === draggedEl.dataset.task) this.relocate({ entry }, dateStr, allDay);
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
      const projects = new Map<string, number>();
      for (const { task } of entries) {
        for (const project of new Set(task.projects)) projects.set(project, (projects.get(project) ?? 0) + 1);
      }
      if (activeProject && !projects.has(activeProject)) activeProject = "";
      this.renderProjects(projectList, projects, activeProject, entries.length, project => {
        activeProject = project;
        this.updateTasks?.();
      });
      status.fill(entries.map(({ task }) => task.status));
      priority.fill(entries.map(({ task }) => task.priority));
      const query = search.value.trim().toLocaleLowerCase();
      this.visible.clear();
      for (const entry of entries) {
        const { task } = entry;
        if ((!showCompleted.checked && isCompleted(task)) ||
            (activeProject && !task.projects.includes(activeProject)) ||
            (status.value && task.status !== status.value) ||
            (priority.value && task.priority !== priority.value) ||
            (query && !matchesSearch(task, query))) continue;
        let id = this.ids.get(entry.file);
        if (!id) {
          id = String(++this.nextId);
          this.ids.set(entry.file, id);
        }
        this.visible.set(id, entry);
      }
      this.renderBacklog(backlog, ui.total);
      this.renderSeries(seriesList);
      this.renderCalendars(calendarList);
      this.calendar?.refetchEvents();
    };
    for (const control of [search, status.select, priority.select, showCompleted]) {
      control.addEventListener("input", () => this.updateTasks?.());
    }
    this.updateTasks();
    this.calendar.render();
    this.sizeObserver = new ResizeObserver(() => {
      ui.syncLayout();
      this.calendar?.updateSize();
    });
    this.sizeObserver.observe(calendarEl);
    this.sizeObserver.observe(root);
    const win = root.ownerDocument.defaultView ?? window;
    this.zoneTimer = win.setInterval(() => this.updateZoneBadge?.(this.viewZone), 60_000);
    this.unsubscribe = this.index.subscribe(() => {
      if (this.frame !== undefined) return;
      this.frame = win.requestAnimationFrame(() => {
        this.frame = undefined;
        this.updateTasks?.();
      });
    });
  }

  onResize() { this.calendar?.updateSize(); }

  refreshAppearance() { this.updateTasks?.(); }

  updatePreferences(preferences: CalendarPreferences) {
    const calendar = this.calendar;
    if (!calendar) return;
    const options = calendarOptions(preferences);
    calendar.batchRendering(() => {
      if (preferences.timeZone !== this.viewZone) {
        const shownDate = dateInZone(calendar.getDate().getTime(), this.viewZone);
        this.setCalendarZone(preferences.timeZone);
        calendar.setOption("timeZone", calendarZone(preferences.timeZone));
        if (shownDate) calendar.gotoDate(shownDate);
      }
      calendar.el.style.setProperty("--things4-slot-height", `${preferences.gridMinutes * 1.2}px`);
      calendar.setOption("firstDay", options.firstDay);
      calendar.setOption("slotDuration", options.slotDuration);
      calendar.setOption("snapDuration", options.snapDuration);
    });
  }

  async onClose() {
    this.unsubscribe?.();
    this.updateTasks = undefined;
    this.updateZoneBadge = undefined;
    const win = this.contentEl.ownerDocument.defaultView ?? window;
    if (this.frame !== undefined) {
      win.cancelAnimationFrame(this.frame);
      this.frame = undefined;
    }
    if (this.zoneTimer !== undefined) {
      win.clearInterval(this.zoneTimer);
      this.zoneTimer = undefined;
    }
    this.draggable?.destroy();
    this.sizeObserver?.disconnect();
    this.draft?.close();
    this.calendar?.destroy();
    this.calendar = undefined;
    this.contentEl.empty();
  }

  private setCalendarZone(zone: string) {
    this.viewZone = zone;
    this.headingFormat = new Intl.DateTimeFormat(locale(), { weekday: "short", day: "numeric", timeZone: zoneName(zone) });
    this.updateZoneBadge?.(zone);
  }

  private events(start: string, end: string, showCompleted: boolean): EventInput[] {
    this.calendarItems.clear();
    const events: EventInput[] = [];
    for (const [id, entry] of this.visible) {
      const { task } = entry;
      const schedule = task.schedule;
      if (schedule.kind === "backlog") continue;
      if (!entry.series.rule) {
        events.push(this.calendarEvent(id, { entry }, schedule));
        continue;
      }
      for (const occurrence of occurrencesInRange(schedule, entry.series, start, end, task.duration)) {
        if (showCompleted || !occurrence.done) {
          events.push(this.calendarEvent(`${id}:${occurrence.originalDate}`, { entry, occurrence }, occurrence.schedule));
        }
      }
    }
    return events;
  }

  private calendarEvent(id: string, item: PlannerItem, schedule: Scheduled): EventInput {
    this.calendarItems.set(id, item);
    const { task } = item.entry;
    const allDay = schedule.kind === "day";
    const color = taskColor(this.getProjectColors(), task.projects[0]);
    return {
      id, allDay,
      title: task.title,
      start: allDay ? schedule.date : `${schedule.date}T${schedule.start}`,
      end: allDay ? undefined : `${schedule.endDate}T${schedule.end}`,
      durationEditable: !allDay,
      display: "block",
      backgroundColor: `color-mix(in srgb, ${color} var(--things4-calendar-tint, 31%), var(--background-primary, white))`,
      borderColor: color,
      textColor: "var(--text-normal, #252b37)",
      classNames: ["things4-calendar-task", ...(isCompleted(task) || item.occurrence?.done ? ["things4-done"] : [])],
    };
  }

  private importedEvents(start: Date, end: Date): EventInput[] {
    this.externalEvents.clear();
    const events: EventInput[] = [];
    for (const source of this.external.all()) {
      if (!source.enabled) continue;
      const color = this.calendarColor(source);
      for (const event of source.parsed.inRange(start, end, this.viewZone)) {
        const id = `ics:${JSON.stringify([source.id, event.id])}`;
        this.externalEvents.set(id, { source, event });
        events.push({
          id, title: event.title || t("untitledCalendarEvent"), start: event.start, end: event.end,
          allDay: event.allDay, editable: false, display: "block", classNames: ["things4-calendar-task", "things4-calendar-import"],
          backgroundColor: `color-mix(in srgb, ${color} 20%, var(--background-primary, white))`,
          borderColor: color,
        });
      }
    }
    return events;
  }

  private renderCalendars(list: HTMLElement) {
    list.empty();
    for (const source of this.external.all()) {
      const row = list.createDiv("things4-calendar-source");
      const title = row.createEl("label");
      const toggle = title.createEl("input", { type: "checkbox" });
      toggle.checked = source.enabled;
      const dot = title.createEl("span", { cls: "things4-swatch" });
      dot.style.setProperty("--things4-task-color", this.calendarColor(source));
      title.createEl("span", { text: source.name });
      toggle.onchange = async () => {
        try {
          await this.external.update(source.id, { enabled: toggle.checked });
        } catch (error) {
          toggle.checked = source.enabled;
          calendarError(error);
        }
      };
      iconButton(row, "palette", "calendarColor").onclick = () => {
        chooseProjectColor(this.app, source.name, source.color,
          color => this.external.update(source.id, { color }), "calendarColor");
      };
      if (source.url) {
        const refresh = iconButton(row, "refresh-cw", "refreshCalendar");
        refresh.onclick = async () => {
          refresh.disabled = true;
          this.failedRefresh.delete(source.id);
          try {
            await this.external.refresh(source.id);
          } catch (error) {
            this.failedRefresh.add(source.id);
            calendarError(error);
            this.renderCalendars(list);
          }
        };
        if (source.fetchedAt) {
          const formatter = new Intl.DateTimeFormat(locale(), { dateStyle: "short", timeStyle: "short" });
          const updated = `${t("lastCalendarRefresh")}: ${formatter.format(source.fetchedAt)}`;
          row.createEl("small", { text: this.failedRefresh.has(source.id) ? `${t("icsDownloadFailed")} · ${updated}` : updated });
        }
      }
      const remove = iconButton(row, "x", "removeCalendar");
      remove.onclick = async () => {
        remove.disabled = true;
        try {
          await this.external.remove(source.id);
        } catch (error) {
          remove.disabled = false;
          calendarError(error);
        }
      };
    }
  }

  private calendarColor(source: ImportedCalendar) {
    return source.color ? PROJECT_PALETTE[source.color] : taskColor(this.getProjectColors(), `ICS:${source.name}`);
  }

  private renderBacklog(el: HTMLElement, total: HTMLElement) {
    el.empty();
    const groups = new Map<string, Array<[string, TaskEntry]>>();
    const mode = this.grouping;
    let count = 0;
    for (const [id, entry] of this.visible) {
      if (entry.task.schedule.kind !== "backlog") continue;
      const key = groupKey(entry.task, mode);
      const bucket = groups.get(key) ?? [];
      bucket.push([id, entry]);
      groups.set(key, bucket);
      count++;
    }
    total.setText(String(count));
    for (const [key, entries] of [...groups].sort(([a], [b]) => compareGroups(mode, a, b))) {
      const foldKey = `${mode}:${key}`;
      const group = el.createEl("details", { cls: "things4-group" });
      group.open = !this.folded.has(foldKey);
      group.ontoggle = () => {
        if (group.open) this.folded.delete(foldKey);
        else this.folded.add(foldKey);
      };
      const header = group.createEl("summary");
      if (mode === "project") {
        const dot = header.createEl("span", { cls: "things4-swatch" });
        dot.style.setProperty("--things4-task-color", taskColor(this.getProjectColors(), key));
      }
      const title = key ? (mode === "tag" ? `#${key}` : key) :
        t(mode === "project" ? "inbox" : mode === "tag" ? "noTags" : "noPriority");
      header.createEl("span", { text: title, cls: "things4-group-title" });
      header.createEl("small", { cls: "things4-count", text: String(entries.length) });
      const cards = group.createDiv("things4-card-list");
      for (const [id, entry] of entries) {
        const button = this.taskButton(cards, entry);
        button.dataset.task = id;
      }
    }
    if (!count) el.createEl("p", { cls: "things4-empty", text: t("emptyBacklog") });
  }

  private renderProjects(list: HTMLElement, projects: Map<string, number>, active: string, count: number, select: (key: string) => void) {
    const focus = (list.ownerDocument.activeElement as HTMLElement | null)?.dataset.project;
    list.empty();
    for (const [key, size] of [["", count] as const, ...[...projects].sort(([a], [b]) => a.localeCompare(b))]) {
      const row = list.createDiv("things4-project-row");
      const button = row.createEl("button", { type: "button", cls: "things4-project-select", attr: {
        "aria-pressed": String(active === key), "data-project": key,
      } });
      const dot = button.createEl("span", { cls: "things4-swatch" });
      dot.style.setProperty("--things4-task-color", key ? taskColor(this.getProjectColors(), key) : "var(--interactive-accent)");
      button.createEl("span", { text: key || t("allProjects") });
      button.createEl("small", { text: String(size), cls: "things4-count" });
      button.onclick = () => select(key);
      if (key) {
        const color = iconButton(row, "palette", "projectColor");
        color.setAttribute("aria-label", `${t("projectColor")}: ${key}`);
        color.onclick = () => chooseProjectColor(this.app, key, this.getProjectColors().get(key),
          next => this.setProjectColor(key, next));
      }
      if (focus === key && !list.closest("[hidden]")) button.focus();
    }
  }

  private renderSeries(list: HTMLElement) {
    list.empty();
    for (const entry of this.visible.values()) {
      if (!frequencyOf(entry.fields.recurrence)) continue;
      this.taskButton(list, entry);
    }
    if (!list.childElementCount) list.createEl("p", { cls: "things4-empty", text: t("empty") });
  }

  private taskButton(list: HTMLElement, entry: TaskEntry): HTMLButtonElement {
    const button = list.createEl("button", { cls: "things4-task", type: "button", attr: { "aria-label": entry.task.title } });
    if (isCompleted(entry.task)) button.addClass("things4-done");
    const face = button.createEl("span", { cls: "things4-task-face" });
    this.taskFace(face, { entry });
    if (entry.task.due) {
      button.createEl("small", { cls: "things4-due", text: entry.task.due.slice(5), attr: { "aria-hidden": "true" } });
    }
    button.title = this.hint({ entry });
    button.style.setProperty("--things4-task-color", taskColor(this.getProjectColors(), entry.task.projects[0]));
    button.onclick = event => this.openMenu({ entry }, event);
    button.oncontextmenu = event => this.openMenu({ entry }, event);
    return button;
  }

  private taskFace(face: HTMLElement, { entry, occurrence }: PlannerItem, time = "") {
    const done = isCompleted(entry.task) || occurrence?.done;
    const row = face.createEl("span", { cls: "things4-task-line" });
    row.createEl("span", { cls: "things4-status-mark", text: done ? "✓" : "", attr: { "aria-hidden": "true" } });
    row.createEl("span", { cls: "things4-task-title", text: entry.task.title });
    if (occurrence) row.createEl("span", { cls: "things4-task-symbol", text: "↻", attr: { "aria-hidden": "true" } });
    const progress = subtaskProgress(entry.task.subtasks);
    if (progress) row.createEl("small", { cls: "things4-subtask-progress", text: progress, attr: { "aria-label": `${t("subtasks")}: ${progress}` } });
    const messages = warnings(entry);
    if (messages.length) row.createEl("span", { cls: "things4-task-symbol", text: "⚠", attr: { "aria-label": messages.map(t).join("; ") } });
    if (time) face.createEl("small", { cls: "things4-task-time", text: time });
  }

  private hint({ entry, occurrence }: PlannerItem) {
    const { task } = entry;
    const progress = subtaskProgress(task.subtasks);
    const frequency = frequencyOf(entry.fields.recurrence);
    return [task.title, progress && `${t("subtasks")}: ${progress}`, ...task.projects,
      frequency && t(frequency), occurrence && `${t("originalDate")}: ${occurrence.originalDate}`,
      task.due && `${t("due")}: ${task.due}`, ...warnings(entry).map(t)].filter(Boolean).join("\n");
  }

  private openMenu({ entry, occurrence }: PlannerItem, event: MouseEvent) {
    event.preventDefault();
    const menu = new Menu();
    const recurring = frequencyOf(entry.fields.recurrence);
    if (occurrence) {
      const date = occurrence.originalDate;
      menu.addItem(item => item.setTitle(t("occurrenceSchedule")).setIcon("calendar-clock").onClick(() => {
        editOccurrenceSchedule(this.app, entry, occurrence, patch => this.saveOccurrences(entry, { [date]: patch }));
      }));
      menu.addItem(item => item.setTitle(t(occurrence.done ? "reopenOccurrence" : "completeOccurrence")).setIcon("check").onClick(() => {
        void this.saveOccurrences(entry, { [date]: { done: occurrence.done ? undefined : true } });
      }));
      menu.addItem(item => item.setTitle(t("skip")).setIcon("calendar-x").onClick(() => {
        void this.saveOccurrences(entry, { [date]: { skip: true } });
      }));
      menu.addSeparator();
    }
    menu.addItem(item => item.setTitle(t(recurring ? "editSeries" : "edit")).setIcon("pencil").onClick(() => {
      editTask(this.app, entry, entry.task.schedule, (_title, patch, body) => this.save(entry, patch, body));
    }));
    menu.addItem(item => item.setTitle(t(recurring ? "seriesSchedule" : "schedule")).setIcon("calendar-clock").onClick(() => {
      editSchedule(this.app, entry, patch => this.save(entry, patch));
    }));
    if (Object.keys(asFields(entry.fields.recurrenceOverrides) ?? {}).length) {
      menu.addItem(item => item.setTitle(t("exceptions")).setIcon("list-restart").onClick(() => {
        editExceptions(this.app, entry, dates => this.saveOccurrences(entry, Object.fromEntries(dates.map(date => [date, undefined]))));
      }));
    }
    if (!recurring && (entry.task.schedule.kind !== "backlog" || entry.task.warnings.includes("invalidDate"))) {
      menu.addItem(item => item.setTitle(t("unschedule")).setIcon("calendar-x").onClick(() => {
        this.move({ entry }, () => ({ kind: "backlog" }));
      }));
    }
    if (!occurrence) {
      const done = isCompleted(entry.task);
      menu.addItem(item => item.setTitle(t(done ? "reopen" : "complete")).setIcon(done ? "rotate-ccw" : "check").onClick(() => {
        const current = entry.fields.status;
        void this.save(entry, { status: typeof current === "boolean" ? !done : done ? "todo" : "done" });
      }));
      const scope = this.external.syncScope();
      const linked = Boolean(scope && entry.fields.caldav === scope);
      if (scope && (linked || entry.fields.recurrence == null)) {
        menu.addItem(item => item.setTitle(t(linked ? "davDisableTask" : "davEnableTask")).setIcon("refresh-cw").onClick(() => {
          void resolveEdit(this.app, async conflict => {
            const patch: Patch = { caldav: linked ? undefined : scope };
            if (!linked && (typeof entry.fields.id !== "string" || !entry.fields.id.trim())) patch.id = crypto.randomUUID();
            await this.commands.syncEdit(entry, patch, conflict?.current);
          });
        }));
      }
    }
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

  private relocate(item: PlannerItem, start: string, allDay: boolean) {
    this.move(item, () => {
      const date = start.slice(0, 10);
      return allDay ? { kind: "day", date } : interval(date, start.slice(11, 16), item.occurrence?.duration ?? item.entry.task.duration ?? 30);
    });
  }

  private move({ entry, occurrence }: PlannerItem, read: () => Schedule) {
    void resolveEdit(this.app, conflict => {
      const schedule = read();
      if (occurrence) {
        const patch = schedule.kind === "backlog" ? { skip: true } : schedulePatch(schedule, occurrence.duration);
        return this.commands.editOccurrences(entry, { [occurrence.originalDate]: patch }, conflict?.current);
      }
      const previous = entry.task.schedule;
      const retained = entry.fields.duration == null && previous.kind === "timed" ? previous.duration : undefined;
      return this.commands.edit(entry, schedulePatch(schedule, retained), undefined, conflict?.current);
    });
  }

  private saveOccurrences(entry: TaskEntry, updates: Record<string, Patch | undefined>) {
    return resolveEdit(this.app, conflict => this.commands.editOccurrences(entry, updates, conflict?.current));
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

function subtaskProgress(subtasks: TaskEntry["task"]["subtasks"]): string {
  if (!subtasks?.length) return "";
  return `${subtasks.filter(subtask => subtask.done).length}/${subtasks.length}`;
}

function warnings(entry: TaskEntry): string[] {
  return [...entry.task.warnings, ...entry.series.warnings, ...(entry.reminders.invalid ? ["invalidReminders"] : [])];
}

function matchesSearch(task: TaskEntry["task"], query: string): boolean {
  const fields = [task.title, task.due, ...task.tags, ...task.projects];
  for (const subtask of task.subtasks ?? []) fields.push(subtask.title);
  return fields.some(field => field.toLocaleLowerCase().includes(query));
}
