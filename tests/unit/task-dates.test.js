const test = require('node:test');
const assert = require('node:assert/strict');
const { resolve, describe, statusFilter, page } = require('../../shared/task-dates');
const { parse } = require('../../shared/fast-intents');

test('checklist calendar dates use the local day across DST, week, leap and year boundaries', () => {
  for (const [now, text, expected] of [
    [new Date(2026, 11, 31, 23, 59), 'today', '2026-12-31'],
    [new Date(2026, 11, 31, 23, 59), 'tomorrow', '2027-01-01'],
    [new Date(2026, 11, 31), 'Friday', '2027-01-01'],
    [new Date(2026, 11, 31), 'next Friday', '2027-01-08'],
    [new Date(2026, 11, 31), 'on Monday', '2027-01-04'],
    [new Date(2026, 11, 31), 'this Monday', null],
    [new Date(2026, 11, 31), 'this Thursday', '2026-12-31'],
    [new Date(2026, 11, 31), 'in two weeks', '2027-01-14'],
    [new Date(2028, 1, 28), 'in 2 days', '2028-03-01'],
    [new Date(2026, 2, 7, 23, 59), 'tomorrow', '2026-03-08'],
    [new Date(2026, 10, 1, 0), 'tomorrow', '2026-11-02']
  ]) assert.equal(resolve(text, now), expected, text);
  for (const bad of ['in zero days', 'in 900 days', '2026-02-29', '2027-01-32', '2028-14-04', 'Friday at 3', '4/5/26']) {
    assert.equal(resolve(bad), null);
    assert.equal(statusFilter('[TASKS_DUE: ' + bad + ']'), null);
  }
  assert.equal(describe('2027-01-01', new Date(2026, 11, 31, 23)), 'tomorrow');
  assert.equal(describe('2028-02-29', new Date(2026, 11, 31)), 'Tuesday, February 29, 2028');
  assert.equal(describe('original legacy label'), 'original legacy label');
});

test('a same-turn deadline is one dated addition and spoken date questions use the local day', () => {
  const at = new Date(2026, 11, 15, 23, 50);
  const commands = text => parse(text, { now: at })?.map(action => action.command);
  assert.deepEqual(commands('Add Review the budget to my checklist and make it due Friday'),
    ['[ADD_TASK: Review the budget, 2026-12-18]']);
  assert.deepEqual(commands('Open Notepad, add "Read and write" to my tasks, then make that due tomorrow'),
    ['[OPEN_APP: Notepad]', '[ADD_TASK: Read and write, 2026-12-16]']);
  assert.deepEqual(commands('Read my tasks for today'), ['[TASKS_DUE: 2026-12-15]']);
  assert.deepEqual(commands('Tell me what is on my checklist today'), ['[TASKS_DUE: 2026-12-15]']);
  assert.deepEqual(commands('What do I have left to do this week?'), ['[TASKS_DUE: week]']);
  for (const text of ['Add Notes to my tasks and make it due later', 'Add Notes to my tasks for Friday and make it due Sunday',
    'Open Notes and make it due tomorrow', 'Add Notes to my tasks and make it due tomorrow then delete my files',
    'What do I have left to do next summer?', 'Show me what is on my work calendar today']) {
    assert.equal(commands(text), undefined, text);
  }
});

test('spoken task deadlines keep the title and date separate without dropping time-of-day requests', () => {
  const commands = input => parse(input, { now: new Date(2026, 11, 15, 9) })?.map(step => step.command);
  assert.deepEqual(commands('Add a task to return my books tomorrow'), ['[ADD_TASK: return my books, 2026-12-16]']);
  assert.deepEqual(commands('Create a task to check in on Friday'), ['[ADD_TASK: check in, 2026-12-18]']);
  assert.deepEqual(commands('Make a task to review the plan next Friday'), ['[ADD_TASK: review the plan, 2026-12-25]']);
  assert.deepEqual(commands('Create a task to water the plants in two days'), ['[ADD_TASK: water the plants, 2026-12-17]']);
  assert.deepEqual(commands('Add a task called “Mail by Friday” due Monday'), ['[ADD_TASK: Mail by Friday, 2026-12-21]']);
  assert.deepEqual(commands('Add buy milk to my tasks due by Friday'), ['[ADD_TASK: buy milk, 2026-12-18]']);
  assert.deepEqual(commands('Make the task Get gas due by Friday'), ['[SET_TASK_DUE: Get gas, 2026-12-18]']);
  assert.deepEqual(commands('Set the due date for "Talk to Chris" to tomorrow'), ['[SET_TASK_DUE: Talk to Chris, 2026-12-16]']);
  assert.deepEqual(commands('Move my task Talk to Chris to next Friday'), ['[SET_TASK_DUE: Talk to Chris, 2026-12-25]']);
  assert.deepEqual(commands('Open Chrome and add a task to submit my application tomorrow'),
    ['[OPEN_APP: Chrome]', '[ADD_TASK: submit my application, 2026-12-16]']);
  for (const input of ['Create a task called "Mail by Friday"', 'Add a task to call Mom tomorrow at 5',
    'Add a task to pay bills at 5pm tomorrow', 'Add a task to pay bills at 10 tomorrow',
    'Add a task to check tomorrow or Friday', 'Add a task to file the report by tomorrow or Friday',
    'Add a task to leave for tomorrow and delete all tasks', 'Create a task to play Spotify and open Chrome tomorrow',
    'Create a task to pay rent in zero days', 'Create a task to review notes on 2027-02-29']) {
    assert.equal(commands(input), undefined, input);
  }
});

test('dates are resolved at invocation and never inferred from a quoted task name', () => {
  const commands = (goal, day = 15) => parse(goal, { now: new Date(2026, 11, day, 23, 50) })?.map(item => item.command);
  assert.deepEqual(commands('Please add "Read and write" to my checklist for tomorrow.'), ['[ADD_TASK: Read and write, 2026-12-16]']);
  assert.deepEqual(commands('Please add "Read and write" to my checklist for tomorrow.', 19), ['[ADD_TASK: Read and write, 2026-12-20]']);
  assert.deepEqual(commands('Open Notepad and create a task to review the draft due Friday'), ['[OPEN_APP: Notepad]', '[ADD_TASK: review the draft, 2026-12-18]']);
  assert.deepEqual(commands('Set the due date for task Notes to tomorrow'), ['[SET_TASK_DUE: Notes, 2026-12-16]']);
  assert.deepEqual(commands('Move my task Notes to Friday'), ['[SET_TASK_DUE: Notes, 2026-12-18]']);
  assert.deepEqual(commands('What’s on my checklist for today?'), ['[TASKS_DUE: 2026-12-15]']);
  assert.deepEqual(commands('What do I have to do this week?'), ['[TASKS_DUE: week]']);
  assert.deepEqual(commands('Show my overdue tasks'), ['[TASKS_DUE: overdue]']);
  assert.deepEqual(commands('Add "Mail by Friday" to my checklist'), ['[ADD_TASK: Mail by Friday]']);
  assert.deepEqual(commands('Add "Mail by Friday" to my checklist due Monday'), ['[ADD_TASK: Mail by Friday, 2026-12-21]']);
  for (const text of ['Add "Homework" to my tasks due Wednesday at 5', 'Add Work, Home to my tasks for today',
    'Do not move my task Lunch to Friday', 'Move it to tomorrow', 'Next tasks', 'Set the due date for it to Friday',
    'Add Example to my tasks due 2027-02-29', 'Add pay bill to my tasks for next week', 'Show tasks due in zero days',
    'Add "Milk] [CLEAR_ALL_TASKS" to my tasks for today', 'Delete it', 'Actually, make that Friday']) {
    assert.equal(commands(text), undefined, text);
  }
});

test('weekly and overdue lists sort copies and skip closed, undated and ambiguous old records', () => {
  const now = new Date(2026, 11, 31);
  const tasks = [
    { text: 'Future', dueDate: '2027-01-03' }, { text: 'Yesterday', dueDate: '2026-12-30' },
    { text: 'Sunday', dueDate: '2026-12-27' }, { text: 'Done', dueDate: '2026-12-29', completed: true },
    { text: 'Ambiguous', dueDate: 'tomorrow' }, { text: 'Undated', dueDate: null },
    { text: 'Today', dueDate: '2026-12-31T23:00:00Z' }, { text: 'Next week', dueDate: '2027-01-04' }
  ];
  const weekly = page(tasks, 'week', 0, now).message;
  assert.match(weekly, /3 open tasks due this week.*Yesterday.*Today.*Future/);
  assert.doesNotMatch(weekly, /Done|Next week|Ambiguous|Undated/);
  assert.match(page(tasks, 'overdue', 0, now).message, /2 open tasks overdue.*Sunday.*Yesterday/);
  assert.equal(tasks[0].text, 'Future');
  const huge = Array(2000).fill({ text: 'n'.repeat(3200), dueDate: 'd'.repeat(200) });
  const first = page(huge, null, 0, now);
  assert.equal(first.next, 5);
  assert.ok(first.message.length < 950);
});
