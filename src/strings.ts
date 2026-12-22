import { getLanguage } from "obsidian";

const en = {
  open: "Open Things4", create: "New task", edit: "Edit task", openNote: "Open note",
  schedule: "Set schedule", unschedule: "Remove from schedule", complete: "Complete", reopen: "Reopen",
  undo: "Undo last edit", rebuild: "Rebuild task index", filters: "Filters", backlog: "Unscheduled",
  empty: "No tasks", search: "Search tasks", project: "Project", status: "Status", priority: "Priority",
  all: "All", completed: "Show completed", title: "Title", tags: "Tags (comma separated)",
  description: "Note body (Markdown)", due: "Deadline", date: "Scheduled date", start: "Start",
  end: "End", endDate: "End date (if different)", duration: "Duration in minutes",
  durationHint: "With a start and no end, the end is calculated from this duration.",
  save: "Save", cancel: "Cancel", today: "Today", day: "Day", three: "3 days", week: "Week",
  month: "Month", agenda: "Agenda", allDay: "Without time",
  invalidDate: "Invalid or missing scheduled date", invalidDue: "Invalid deadline",
  invalidDuration: "Duration must be between 1 and 1440 minutes",
  invalidInterval: "Choose a valid date and an interval between 1 and 1440 minutes",
  durationMismatch: "The interval and duration disagree",
  missingTask: "This note is no longer available as a task", nothingToUndo: "No edit to undo",
  conflict: "The note changed", conflictHint: "These fields changed since you opened the task.",
  field: "Field", expected: "Original", actual: "In the note", proposed: "Your edit",
  overwrite: "Apply my edit", keep: "Keep note version", writeError: "Could not save the task",
  undoChanged: "The last edit has changed. Run undo again.", noValue: "—",
  linkedField: "This edit also changes a linked YAML property. Edit the aliases in the note first.",
};

const ru: Record<keyof typeof en, string> = {
  open: "Открыть Things4", create: "Новая задача", edit: "Редактировать задачу", openNote: "Открыть заметку",
  schedule: "Назначить расписание", unschedule: "Снять с расписания", complete: "Завершить", reopen: "Вернуть в работу",
  undo: "Отменить последнее изменение", rebuild: "Перестроить индекс задач", filters: "Фильтры",
  backlog: "Без даты", empty: "Нет задач", search: "Поиск задач", project: "Проект", status: "Статус",
  priority: "Приоритет", all: "Все", completed: "Показать выполненные", title: "Название",
  tags: "Теги через запятую", description: "Текст заметки (Markdown)", due: "Дедлайн",
  date: "Дата планирования", start: "Начало", end: "Конец", endDate: "Дата окончания (если отличается)",
  duration: "Длительность в минутах", durationHint: "Если указано начало, но нет конца, конец рассчитывается по длительности.",
  save: "Сохранить", cancel: "Отмена", today: "Сегодня", day: "День", three: "3 дня", week: "Неделя",
  month: "Месяц", agenda: "Повестка", allDay: "Без времени",
  invalidDate: "Дата планирования отсутствует или некорректна", invalidDue: "Некорректный дедлайн",
  invalidDuration: "Длительность должна быть от 1 до 1440 минут",
  invalidInterval: "Укажите допустимую дату и интервал от 1 до 1440 минут",
  durationMismatch: "Интервал не совпадает с длительностью",
  missingTask: "Заметка больше не доступна как задача", nothingToUndo: "Нет изменений для отмены",
  conflict: "Заметка изменилась", conflictHint: "Эти поля изменились после того, как вы открыли задачу.",
  field: "Поле", expected: "Исходное значение", actual: "В заметке", proposed: "Ваше изменение",
  overwrite: "Применить моё изменение", keep: "Оставить как в заметке", writeError: "Не удалось сохранить задачу",
  undoChanged: "Последнее изменение сменилось. Повторите команду отмены.", noValue: "—",
  linkedField: "Правка затрагивает связанное YAML-свойство. Сначала измените ссылки в заметке.",
};

export function locale(): "ru" | "en" {
  return getLanguage().startsWith("ru") ? "ru" : "en";
}

export function t(key: string): string {
  const dictionary = locale() === "ru" ? ru : en;
  return Object.hasOwn(dictionary, key) ? dictionary[key as keyof typeof en] : key;
}
