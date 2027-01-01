import { type App, Modal, Notice, setIcon } from "obsidian";
import { PROJECT_PALETTE, type ProjectColor } from "./appearance.ts";
import { t } from "./strings.ts";

const views = {
  timeGridDay: "day",
  timeGridThree: "three",
  timeGridWeek: "week",
  dayGridMonth: "month",
  listWeek: "agenda",
} as const;

export function workspaceUI(root: HTMLElement, actions: {
  create: () => void;
  undo: () => void;
  navigate: (direction: "prev" | "today" | "next") => void;
  view: (view: string) => void;
  sidebar?: (side: "left" | "right") => Promise<void>;
}) {
  const layout = root.createDiv("things4-layout");
  const rail = layout.createEl("nav", { cls: "things4-rail", attr: { "aria-label": t("plannerControls") } });
  const mark = rail.createDiv("things4-mark");
  mark.setAttribute("aria-hidden", "true");
  setIcon(mark, "calendar-days");
  const filtersToggle = iconButton(rail, "panel-left", "filters");
  const searchToggle = iconButton(rail, "search", "search");
  const backlogToggle = iconButton(rail, "panel-right", "backlog");
  const undo = iconButton(rail, "undo-2", "undo");
  undo.addClass("things4-rail-bottom");
  undo.onclick = actions.undo;

  const left = layout.createEl("aside", { cls: "things4-panel things4-left", attr: { "aria-label": t("filters") } });
  const leftHeader = left.createEl("header", { cls: "things4-panel-heading" });
  leftHeader.createEl("h3", { text: t("filters") });
  const closeLeft = iconButton(leftHeader, "x", "closeFilters");
  const filters = left.createDiv("things4-panel-scroll things4-filters");
  resizePanel(left, "--things4-left-width", 1, 170, 300);
  const search = filters.createEl("input", { type: "search", placeholder: t("search"), attr: { "aria-label": t("search") } });

  const work = layout.createEl("section", { cls: "things4-workspace" });
  const toolbar = work.createEl("header", { cls: "things4-toolbar" });
  const dateTitle = toolbar.createDiv("things4-date-title");
  const title = dateTitle.createEl("h2", { attr: { "aria-live": "polite" } });
  const zone = dateTitle.createEl("span", { cls: "things4-time-zone" });
  const tools = toolbar.createDiv("things4-toolbar-actions");
  const add = iconButton(tools, "plus", "create");
  add.addClass("things4-add");
  add.onclick = actions.create;
  const select = tools.createEl("select", { cls: "things4-view", attr: { "aria-label": t("calendarView") } });
  for (const [view, name] of Object.entries(views)) select.createEl("option", { value: view, text: t(name) });
  select.value = "timeGridWeek";
  select.onchange = () => actions.view(select.value);
  const nav = tools.createDiv("things4-date-nav");
  iconButton(nav, "chevron-left", "previousRange").onclick = () => actions.navigate("prev");
  nav.createEl("button", { text: t("today"), type: "button" }).onclick = () => actions.navigate("today");
  iconButton(nav, "chevron-right", "nextRange").onclick = () => actions.navigate("next");
  const calendarEl = work.createDiv("things4-calendar");

  const right = layout.createEl("aside", { cls: "things4-panel things4-right", attr: { "aria-label": t("backlog") } });
  const rightHeader = right.createEl("header", { cls: "things4-panel-heading" });
  rightHeader.createEl("h3", { text: t("backlog") });
  const total = rightHeader.createEl("span", { cls: "things4-count" });
  const closeRight = iconButton(rightHeader, "x", "closeBacklog");
  resizePanel(right, "--things4-right-width", -1, 210, 380);

  let explicitBacklog = false;
  const setOpen = (panel: HTMLElement, button: HTMLButtonElement, open: boolean) => {
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };
  const syncLayout = () => {
    if (!explicitBacklog) setOpen(right, backlogToggle, root.clientWidth >= 820);
  };
  const toggleFilters = (open: boolean) => {
    setOpen(left, filtersToggle, open);
    if (open && root.clientWidth < 820) setOpen(right, backlogToggle, false);
  };
  const toggleBacklog = (open: boolean) => {
    explicitBacklog = true;
    setOpen(right, backlogToggle, open);
    if (open && root.clientWidth < 820) setOpen(left, filtersToggle, false);
  };
  toggleFilters(false);
  syncLayout();
  filtersToggle.onclick = () => toggleFilters(left.hidden);
  closeLeft.onclick = () => { toggleFilters(false); filtersToggle.focus(); };
  searchToggle.onclick = () => { toggleFilters(true); search.focus(); };
  backlogToggle.onclick = () => toggleBacklog(right.hidden);
  closeRight.onclick = () => { toggleBacklog(false); backlogToggle.focus(); };
  if (actions.sidebar) {
    root.addClass("things4-native-layout");
    const controls = tools.createEl("nav", {
      cls: "things4-toolbar-controls", attr: { "aria-label": t("plannerControls") },
    });
    controls.append(filtersToggle, searchToggle, backlogToggle, undo);
    tools.prepend(controls);
    undo.removeClass("things4-rail-bottom");
    rail.remove();
    left.hidden = false;
    right.hidden = false;
    closeLeft.remove();
    closeRight.remove();
    left.querySelector(".things4-panel-resize")?.remove();
    right.querySelector(".things4-panel-resize")?.remove();
    filtersToggle.removeAttribute("aria-expanded");
    backlogToggle.removeAttribute("aria-expanded");
    filtersToggle.onclick = () => { void actions.sidebar!("left"); };
    backlogToggle.onclick = () => { void actions.sidebar!("right"); };
    searchToggle.onclick = () => { void actions.sidebar!("left").then(() => search.focus()); };
  }

  return {
    filters, search, left, right, total, calendarEl,
    syncLayout: actions.sidebar ? () => undefined : syncLayout,
    setDate(titleText: string, view: string) {
      title.setText(titleText);
      select.value = view;
    },
    setTimeZone(offset: string, name: string) {
      zone.setText(offset);
      zone.title = `${t("timeZone")}: ${name}`;
    },
  };
}

export function iconButton(parent: HTMLElement, icon: string, label: string) {
  const title = t(label);
  const button = parent.createEl("button", {
    type: "button", cls: "things4-icon-button", attr: { "aria-label": title, title },
  });
  setIcon(button, icon);
  return button;
}

export function chooseProjectColor(app: App, project: string, selected: ProjectColor | undefined,
  save: (color?: ProjectColor) => Promise<void>, label = "projectColor") {
  const modal = new Modal(app);
  modal.setTitle(`${t(label)}: ${project}`);
  const palette = modal.contentEl.createDiv("things4-palette");
  const actions: HTMLButtonElement[] = [];
  const option = (title: string, color?: ProjectColor) => {
    const button = palette.createEl("button", { type: "button", text: title, attr: { "aria-pressed": String(color === selected) } });
    const dot = button.createEl("span", { cls: "things4-swatch" });
    if (color) dot.style.setProperty("--things4-task-color", PROJECT_PALETTE[color]);
    button.prepend(dot);
    actions.push(button);
    button.onclick = async () => {
      for (const action of actions) action.disabled = true;
      try {
        await save(color);
        modal.close();
      } catch (error) {
        console.error("Things4: could not save project color", error);
        new Notice(t("colorError"));
        for (const action of actions) action.disabled = false;
      }
    };
  };
  option(t("automaticColor"));
  for (const color of Object.keys(PROJECT_PALETTE) as ProjectColor[]) option(t(color), color);
  modal.open();
}

function resizePanel(panel: HTMLElement, property: string, direction: 1 | -1, minimum: number, maximum: number) {
  const separator = panel.createDiv({
    cls: "things4-panel-resize",
    attr: { role: "separator", "aria-label": t("resizePanel"), "aria-orientation": "vertical", tabindex: "0" },
  });
  const setWidth = (width: number) => {
    const next = Math.max(minimum, Math.min(maximum, width));
    panel.style.setProperty(property, `${next}px`);
    separator.setAttribute("aria-valuenow", String(next));
  };
  separator.setAttribute("aria-valuemin", String(minimum));
  separator.setAttribute("aria-valuemax", String(maximum));
  separator.onfocus = () => separator.setAttribute("aria-valuenow", String(panel.offsetWidth));
  let drag: { pointer: number; x: number; width: number } | undefined;
  separator.onpointerdown = event => {
    if (event.button !== 0 || drag) return;
    event.preventDefault();
    drag = { pointer: event.pointerId, x: event.clientX, width: panel.offsetWidth };
    separator.setPointerCapture(event.pointerId);
  };
  separator.onpointermove = event => {
    if (drag?.pointer === event.pointerId) setWidth(drag.width + direction * (event.clientX - drag.x));
  };
  separator.onlostpointercapture = () => { drag = undefined; };
  separator.onkeydown = event => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    setWidth(panel.offsetWidth + direction * (event.key === "ArrowRight" ? 16 : -16));
  };
}
