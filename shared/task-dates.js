// Local calendar arithmetic for checklist commands. Persist a calendar date,
// never a UTC midnight or a moving label such as "tomorrow".
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OlangaTaskDates = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  const counts = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
  const pad = n => String(n).padStart(2, '0');
  const key = d => [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
  const localNoon = now => {
    const d = new Date(now);
    d.setHours(12, 0, 0, 0);
    return d;
  };
  const after = (d, days) => {
    const date = new Date(d);
    date.setDate(date.getDate() + days);
    return key(date);
  };
  const ordinal = date => (date.getDay() + 6) % 7;

  function exactDate(value) {
    if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return null;
    const date = new Date(value + 'T12:00:00');
    return key(date) === value ? date : null;
  }

  function resolve(value, now = Date.now()) {
    if (typeof value !== 'string' || value.length > 48) return null;
    const text = value.trim().toLowerCase().replace(/^on /, '');
    if (exactDate(text)) return text;
    const today = localNoon(now);
    if (!Number.isFinite(+today)) return null;
    if (text === 'today' || text === 'tonight') return key(today);
    if (text === 'tomorrow') return after(today, 1);
    if (/^(?:the )?day after tomorrow$/.test(text)) return after(today, 2);
    const units = /^in (a|[a-z]+|[1-9]\d{0,2}) (days?|weeks?)$/.exec(text);
    if (units) {
      const n = units[1] === 'a' ? 1 : Number(units[1]) || counts.indexOf(units[1]);
      const days = n * (units[2].startsWith('week') ? 7 : 1);
      return days >= 1 && days <= 365 ? after(today, days) : null;
    }
    const weekday = /^(?:(this|next) )?([a-z]+)$/.exec(text);
    const day = weekday ? weekdays.indexOf(weekday[2]) : -1;
    if (day < 0) return null;
    const delta = day - ordinal(today);
    if (weekday[1] === 'this' && delta < 0) return null;
    return after(today, weekday[1] === 'next' ? delta + 7 : (delta + 7) % 7);
  }

  let longDate, fullDate;
  function describe(value, now = Date.now()) {
    const date = exactDate(value);
    if (!date) return value;
    const today = localNoon(now);
    if (key(today) === value) return 'today';
    if (after(today, 1) === value) return 'tomorrow';
    const format = { weekday: 'long', month: 'long', day: 'numeric' };
    if (today.getFullYear() === date.getFullYear()) return (longDate ||= new Intl.DateTimeFormat('en-US', format)).format(date);
    return (fullDate ||= new Intl.DateTimeFormat('en-US', { ...format, year: 'numeric' })).format(date);
  }

  function statusFilter(command) {
    const match = /^\[TASKS_DUE: (overdue|week|[1-9]\d{3}-\d\d-\d\d)\]$/.exec(command);
    if (!match) return null;
    return match[1] === 'overdue' || match[1] === 'week' || exactDate(match[1]) ? match[1] : null;
  }
  function title(value) {
    if (typeof value !== 'string' || /[,;\[\]\r\n]/.test(value) || value.length > 300) return '';
    const text = value.trim().replace(/^["“]([^"“”]+)["”]$/, '$1').trim();
    return /["“”]/.test(text) || /^(?:it|that|this|them|those|all|everything)$/i.test(text) ? '' : text;
  }

  // Keep the date outside a quoted title. A task such as “Mail by Friday”
  // can itself be due on Monday. Relative dates use the same calendar as queries.
  const taskDay = '(?:today|tonight|tomorrow|(?:the )?day after tomorrow|(?:(?:this|next) )?(?:' +
    weekdays.join('|') + ')|in (?:[a-z]+|[1-9]\\d{0,2}) (?:days?|weeks?)|\\d{4}-\\d\\d-\\d\\d)';
  const spokenTask = new RegExp('^(?:(?:add|create) (?:a |the )?|make a )task to (.+?),? (?:for |on )?(' + taskDay + ')$', 'i');

  function taskCreation(text) {
    if (!/^(?:add|create|make) /i.test(text)) return null;
    const listed = /^add (.+?) to (?:my |the )?(?:tasks|checklist|to[ -]?do list),? (?:for|due(?: by)?|by) (.+)$/i.exec(text);
    if (listed) return listed;
    const explicit = /^(?:(?:add|create) (?:a |the )?|make a )task (?:to |called |named )?(["“][^"“”]+["”]|[^"“”]+?),? (?:due(?: by)?|by) (.+)$/i.exec(text);
    if (explicit) return explicit;
    const spoken = spokenTask.exec(text);
    if (!spoken) return null;
    // A checklist date has no time of day. Do not discard an appointment
    // time, guess between two dates, or reinterpret an incomplete title.
    if (!/^["“]/.test(spoken[1]) &&
        (/\b(?:at|around|before|after|until) (?:\d{1,2}(?:am|pm)?|noon|midnight|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b|\b(?:today|tomorrow|tonight|due)\b/i.test(spoken[1]) ||
         /\b(?:for|on|at|by|to|next|this|after|before|or)$/i.test(spoken[1]))) return null;
    return spoken;
  }

  function parse(text, now) {
    if (!/\b(?:tasks?|due|overdue|checklist|to[ -]?do|need to do|have (?:left )?to do)\b/i.test(text)) return null;
    let match;
    const question = text.replace(/^(?:tell|show|read) me (?=what|which)/i, '');
    if (/^(?:what(?:'s| is) overdue|(?:what|which)(?: of my)? tasks are overdue|(?:show|list|read)(?: me)? (?:my |the )?overdue tasks)$/i.test(question)) {
      return { command: '[TASKS_DUE: overdue]', message: 'Checking overdue tasks…' };
    }
    if ((match = /^(?:what(?:'s| is) due|what (?:do i (?:need|have|have left) to do|tasks (?:are|do i have) due)|which tasks are due|(?:show|list|read)(?: me)? (?:my |the )?tasks(?: due| for)?|what(?:'s| is) on (?:my |the )?(?:checklist|to[ -]?do list)(?: for)?) (.+)$/i.exec(question))) {
      const filter = /^this week$/i.test(match[1]) ? 'week' : resolve(match[1], now);
      return filter ? { command: '[TASKS_DUE: ' + filter + ']', message: 'Checking your deadlines…' } : null;
    }
    const create = taskCreation(text);
    const update = /^(?:set|change) the due date for (?:the |my )?(?:task )?(.+) to (.+)$/i.exec(text) ||
      /^(?:move|reschedule) (?:the |my )?task (.+) to (.+)$/i.exec(text) ||
      /^(?:make|set) (?:the |my )?task (.+) due (?:by )?(.+)$/i.exec(text);
    match = create || update;
    if (!match) return null;
    const name = title(match[1]), due = resolve(match[2], now);
    return name && due ? { command: '[' + (create ? 'ADD_TASK' : 'SET_TASK_DUE') + ': ' + name + ', ' + due + ']', message: create ? 'Adding your task…' : 'Updating your checklist…' } : null;
  }

  // These phrases are never standalone commands or saved routine steps.
  function followUp(text, now) {
    if (typeof text !== 'string' || !text || text.length > 110) return null;
    let s = text.trim().replace(/[.!?]+$/, '').replace(/^(?:(?:can|could|would) you )?(?:please )?/i, '');
    if (/^(?:(?:read|show|list)(?: me)? (?:the )?)?next (?:five |5 )?(?:tasks|items)(?: please)?$/i.test(s) ||
        /^(?:read|show)(?: me)? the next (?:five|5)$/i.test(s)) return { operation: 'next' };
    const selection = /\b(?:the )?(?:first|second|third|fourth|fifth) (?:one|task)\b/i.exec(s)?.[0];
    if (selection) s = s.replace(selection, 'that task');
    const target = selection ? { selection } : {};
    if (/^(?:mark (?:it|that|that task) (?:as )?(?:done|complete|completed)|check (?:it|that|that task) off|complete that task)$/i.test(s)) return { ...target, operation: 'COMPLETE_TASK' };
    if (/^(?:mark (?:it|that|that task) (?:as )?(?:incomplete|not done)|(?:reopen|uncheck) (?:it|that|that task))$/i.test(s)) return { ...target, operation: 'UNCOMPLETE_TASK' };
    const match = /^(?:(?:actually|no)[, ]+)?(?:(?:make|set|change|move|push|reschedule) (?:it|that task|that|the due date|its due date)(?: due(?: by)?)?(?: to| for)?|(?:that|it) (?:is|should be) due) (.+)$/i.exec(s) ||
      /^(?:actually|no)[, ]+(?:due |for )?(.+?)(?: instead)?$/i.exec(s);
    const date = match && resolve(match[1], now);
    return date ? { ...target, operation: 'SET_TASK_DUE', date } : null;
  }

  function page(tasks, filter = null, start = 0, now = Date.now()) {
    const today = localNoon(now);
    const day = key(today), monday = after(today, -ordinal(today)), sunday = after(today, 6 - ordinal(today));
    const matching = filter ? tasks.filter(task => {
      if (task.completed || !task.dueDate) return false;
      const date = task.dueDate.slice(0, 10);
      if (!exactDate(date) || (task.dueDate.length > 10 && task.dueDate[10] !== 'T')) return false;
      if (filter === 'week') return date >= monday && date <= sunday;
      return filter === 'overdue' ? date < day : date === filter;
    }) : tasks;
    if (filter === 'week' || filter === 'overdue') matching.sort((a, b) => a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : 0);
    const when = filter === 'overdue' ? 'overdue' : 'due ' + (filter === 'week' ? 'this week' : describe(filter, now));
    if (!matching.length) return { message: filter ? 'You have no open tasks ' + when + '.' : 'Your checklist is empty.' };
    if (start >= matching.length) return { message: 'That was the last task.' };
    const items = matching.slice(start, start + 5);
    const end = start + items.length;
    const short = (text, limit) => text.length > limit ? text.slice(0, limit - 1).trimEnd() + '…' : text;
    const lines = items.map(task => {
      const state = filter ? '' : task.completed ? ': complete' : ': not complete';
      const due = task.dueDate && (!filter || filter === 'overdue' || filter === 'week') ?
        ', due ' + short(describe(task.dueDate, now), 48) : '';
      return short(task.text, 96) + state + due + '.';
    });
    const label = filter ? ' ' + when : '';
    if (matching.length > 5) lines.unshift('Tasks ' + (start + 1) + ' through ' + end + ' of ' + matching.length + label + '.');
    else if (filter) lines.unshift(matching.length + ' open ' + (matching.length === 1 ? 'task' : 'tasks') + label + '.');
    if (end < matching.length) lines.push('Say “next tasks” to continue.');
    // Only these five or fewer records were read out. Preserve their order after filtering and sorting.
    return { message: lines.join(' '), day, next: end < matching.length ? end : null,
      ids: items.map(item => item.id), onlyId: matching.length === 1 ? items[0].id : null };
  }

  return { resolve, describe, parse, followUp, statusFilter, page };
});
