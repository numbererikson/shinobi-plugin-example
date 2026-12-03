// Tests for the shared helper. Its check has to give the answers Shinobi
// gives (src/lib/validate-args.ts in the Shinobi repository), or the plugin
// tests that lean on it prove nothing.
//
//   node --test test-helpers/check-action-args.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkArgs, collectActions, notificationActions, problemsWith, undeclaredReads, watchReads } from './check-action-args.mjs';

const SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 5 },
    count: { type: 'integer', minimum: 1, maximum: 10 },
    ratio: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
    on: { type: 'boolean' },
    mode: { type: 'string', enum: ['a', 'b'] },
    fixed: { const: 7 },
    time: { type: 'string', pattern: '^\\d{2}:\\d{2}$' },
    tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 2 },
    days: { type: ['string', 'array'] },
    point: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'], additionalProperties: false },
    loose: { anyOf: [{ type: 'string' }, { type: 'number' }] },
  },
  required: ['name'],
  additionalProperties: false,
};
const ok = (args) => {
  const res = checkArgs(SCHEMA, args);
  assert.equal(res.ok, true, res.error);
  return res.args;
};
const refused = (args) => {
  const res = checkArgs(SCHEMA, args);
  assert.equal(res.ok, false, JSON.stringify(args));
  return res.error;
};

test('the check accepts what the schema describes and hands it on unchanged', () => {
  const args = { name: 'abc', count: 3, ratio: 0.5, on: true, mode: 'a', fixed: 7, time: '10:30', tags: ['x'], days: [1, 3], point: { x: 1 }, loose: { any: 'thing' } };
  assert.deepEqual(ok(args), args);
  assert.deepEqual(ok({ name: 'abc', days: 'mon,wed' }), { name: 'abc', days: 'mon,wed' });
});

test('the check refuses what the schema does not describe, with the reason', () => {
  assert.match(refused({ name: 'abc', extra: 1 }), /^unknown argument 'extra' \(this tool takes: name, count, /);
  assert.match(refused({}), /^argument 'name' is required$/);
  assert.match(refused({ name: '' }), /argument 'name' must not be empty/);
  assert.match(refused({ name: 'abcdef' }), /argument 'name' must be at most 5 characters \(got 6\)/);
  assert.match(refused({ name: ['a'] }), /argument 'name' must be text \(got a list\)/);
  assert.match(refused({ name: 'a', count: 0 }), /argument 'count' must be at least 1 \(got 0\)/);
  assert.match(refused({ name: 'a', count: 11 }), /argument 'count' must be at most 10 \(got 11\)/);
  assert.match(refused({ name: 'a', count: 1.5 }), /argument 'count' must be a whole number/);
  assert.match(refused({ name: 'a', ratio: 0 }), /argument 'ratio' must be more than 0/);
  assert.match(refused({ name: 'a', ratio: 1 }), /argument 'ratio' must be less than 1/);
  assert.match(refused({ name: 'a', on: 'yes' }), /argument 'on' must be true or false \(got "yes"\)/);
  assert.match(refused({ name: 'a', mode: 'c' }), /argument 'mode' must be one of: a, b \(got "c"\)/);
  assert.match(refused({ name: 'a', fixed: 8 }), /argument 'fixed' must be 7 \(got 8\)/);
  assert.match(refused({ name: 'a', time: '9:5' }), /argument 'time' does not have the expected form/);
  assert.match(refused({ name: 'a', tags: [] }), /argument 'tags' needs at least 1 item \(got 0\)/);
  assert.match(refused({ name: 'a', tags: ['x', 'y', 'z'] }), /argument 'tags' takes at most 2 items \(got 3\)/);
  assert.match(refused({ name: 'a', tags: [{}] }), /argument 'tags\[0\]' must be text \(got an object\)/);
  assert.match(refused({ name: 'a', point: {} }), /argument 'point\.x' is required/);
  assert.match(refused({ name: 'a', point: { x: 1, y: 2 } }), /unknown argument 'point\.y'$/);
  assert.match(refused({ name: 'a', days: true }), /^argument 'days' must be text or a list \(got true\)$/);
  assert.match(checkArgs(SCHEMA, ['a']).error, /the arguments must be an object \(got a list\)/);
  assert.match(checkArgs(SCHEMA, 'a').error, /the arguments must be an object/);
});

test('the check reads the spellings of language models and HTML forms', () => {
  // text that spells a number or a boolean, a number where text is wanted
  assert.deepEqual(ok({ name: 12, count: ' 3 ', ratio: '0.25', on: 'false' }), { name: '12', count: 3, ratio: 0.25, on: false });
  assert.match(refused({ name: 'a', count: '3.5' }), /argument 'count' must be a whole number/);
  assert.match(refused({ name: 'a', count: 'three' }), /argument 'count' must be a whole number/);
  // a JSON-encoded list or object
  assert.deepEqual(ok({ name: 'a', tags: '["x","y"]', point: '{"x":2}' }), { name: 'a', tags: ['x', 'y'], point: { x: 2 } });
  assert.match(refused({ name: 'a', tags: '[oops' }), /argument 'tags' must be a list/);
  // null and undefined for an optional argument mean "not given"; for a required one they do not
  assert.deepEqual(ok({ name: 'a', count: null, mode: undefined }), { name: 'a' });
  assert.match(refused({ name: null }), /argument 'name' must be text \(got null\)/);
  // a number is text where the schema says text or a list
  assert.deepEqual(ok({ name: 'a', days: 5 }), { name: 'a', days: '5' });
});

test('__proto__ is never an argument, and a part with anyOf is passed through', () => {
  const sneaky = JSON.parse('{"name":"a","__proto__":{"admin":true}}');
  assert.match(refused(sneaky), /unknown argument '__proto__'/);
  const open = { type: 'object', properties: { a: { type: 'string' } } };
  assert.match(checkArgs(open, JSON.parse('{"__proto__":{}}')).error, /unknown argument '__proto__'/);
  assert.deepEqual(checkArgs(open, { a: 'x', other: [1] }), { ok: true, args: { a: 'x', other: [1] } });
  assert.deepEqual(ok({ name: 'a', loose: [1, 2] }), { name: 'a', loose: [1, 2] });
  assert.deepEqual(checkArgs({ oneOf: [] }, { anything: 1 }), { ok: true, args: { anything: 1 } });
  assert.deepEqual(checkArgs(undefined, { anything: 1 }), { ok: true, args: { anything: 1 } });
  assert.deepEqual(checkArgs(SCHEMA.properties.point, undefined).ok, false);
  assert.deepEqual(checkArgs({ type: 'object', properties: {}, additionalProperties: false }, null), { ok: true, args: {} });
});

test('at most five problems are spelled out', () => {
  const error = refused({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 });
  assert.equal(error.split('; ').length, 6);
  assert.match(error, /; and 2 more$/);
});

const PAGE = [
  { type: 'heading', text: 'Player' },
  { type: 'actions', buttons: [{ label: 'Next', tool: 'plugin_demo_control', args: { action: 'next' } }, { label: 'Stop', tool: 'plugin_demo_control' }, { label: 'no tool' }] },
  { type: 'input', label: 'Say', button: 'Send', tool: 'plugin_demo_say', arg: 'text', args: { loud: true }, maxLength: 300 },
  { type: 'input', button: 'Send', tool: 'plugin_demo_say', arg: 'text' },
  {
    type: 'form',
    title: 'Log',
    tool: 'plugin_demo_log',
    button: 'Save',
    args: { source: 'page' },
    fields: [
      { name: 'what', label: 'What', kind: 'select', options: [{ value: 'run', label: 'Run' }, 'walk', { value: 'swim', label: 'Swim' }] },
      { name: 'minutes', label: 'Minutes', kind: 'number', min: 1, max: 600, required: true },
      { name: 'effort', label: 'Effort', kind: 'slider' },
      { name: 'outside', label: 'Outside', kind: 'toggle' },
      { name: 'note', label: 'Note', kind: 'textarea' },
      { name: 'date', label: 'Date', kind: 'text', value: '2026-11-26', maxLength: 10 },
    ],
  },
  null,
  { type: 'list', items: [{ title: 'x' }] },
];

test('collectActions gives every call a page can send, as the dashboard sends it', () => {
  const actions = collectActions(PAGE);
  const of = (from) => actions.find((a) => a.from === from);
  assert.deepEqual(of('button "Next"'), { tool: 'plugin_demo_control', args: { action: 'next' }, from: 'button "Next"', typed: {} });
  assert.deepEqual(of('button "Stop"').args, {});
  assert.deepEqual(of('text field "Say"'), { tool: 'plugin_demo_say', args: { loud: true, text: 'x' }, from: 'text field "Say"', typed: { text: 300 } });
  assert.deepEqual(of('text field "Send"').typed, { text: 500 });
  assert.deepEqual(of('form "Log", lowest values').args, { source: 'page', what: 'run', minutes: 1, effort: 0, outside: false, note: 'x', date: '2026-11-26' });
  assert.deepEqual(of('form "Log", highest values').args, { source: 'page', what: 'swim', minutes: 600, effort: 10, outside: true, note: 'x', date: '2026-11-26' });
  assert.deepEqual(of('form "Log", only the required fields').args, { source: 'page', what: 'run', minutes: 1, effort: 0, outside: false });
  assert.equal(of('form "Log", what = walk').args.what, 'walk');
  assert.deepEqual(of('form "Log", lowest values').typed, { note: 1000, date: 10 });
  assert.equal(actions.length, 8);
  // a text field whose tool wants a certain form gets its sample from the test
  const dated = collectActions(PAGE, { sample: (tool, name) => (name === 'note' ? 'felt good' : undefined) });
  assert.equal(dated.find((a) => a.from === 'form "Log", lowest values').args.note, 'felt good');
  assert.deepEqual(collectActions(undefined), []);
});

test('notificationActions gives the buttons of the pushes', () => {
  const pushes = [{ title: 'Call the bank', body: '…', actions: [{ label: 'Done', tool: 'plugin_demo_done', args: { id: 3 } }, { label: 'Later', tool: 'plugin_demo_snooze' }] }, { title: 'No buttons' }, null];
  assert.deepEqual(notificationActions(pushes), [
    { tool: 'plugin_demo_done', args: { id: 3 }, from: 'notification "Call the bank", button "Done"', typed: {} },
    { tool: 'plugin_demo_snooze', args: {}, from: 'notification "Call the bank", button "Later"', typed: {} },
  ]);
});

const TOOLS = new Map([
  ['plugin_demo_control', { inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['next', 'stop'] } }, required: ['action'], additionalProperties: false } }],
  ['plugin_demo_say', { inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 200 } }, required: ['text'], additionalProperties: false } }],
  [
    'plugin_demo_log',
    {
      inputSchema: {
        type: 'object',
        properties: { what: { type: 'string', enum: ['run', 'walk'] }, minutes: { type: 'integer', minimum: 1, maximum: 300 }, effort: { type: 'integer' }, outside: { type: 'boolean' }, note: { type: 'string' }, date: { type: 'string' } },
        required: ['what', 'minutes'],
        additionalProperties: false,
      },
    },
  ],
]);

test('problemsWith names every call that would not reach its handler', () => {
  const problems = problemsWith([...collectActions(PAGE), ...notificationActions([{ title: 'T', actions: [{ label: 'Done', tool: 'plugin_demo_done', args: { id: 3 } }] }])], TOOLS);
  const has = (re) => assert.ok(problems.some((p) => re.test(p)), `${re} in\n${problems.join('\n')}`);
  has(/^button "Stop" → plugin_demo_control \{\}: argument 'action' is required$/);
  has(/^text field "Say" → plugin_demo_say .*unknown argument 'loud'/);
  has(/^text field "Say" → plugin_demo_say: the page lets 300 characters be typed into 'text', the schema takes 200$/);
  has(/^form "Log", lowest values → plugin_demo_log .*unknown argument 'source'/);
  has(/^form "Log", highest values → plugin_demo_log .*argument 'what' must be one of: run, walk \(got "swim"\).*argument 'minutes' must be at most 300 \(got 600\)/);
  has(/^form "Log", only the required fields → plugin_demo_log .*unknown argument 'source'/);
  // a field the schema requires and the form lets the user leave empty
  const loose = [{ type: 'form', title: 'Log', tool: 'plugin_demo_log', button: 'Save', fields: [{ name: 'what', kind: 'select', options: ['run', 'walk'] }, { name: 'minutes', kind: 'number', value: 30 }] }];
  assert.deepEqual(problemsWith(collectActions(loose), TOOLS), ['form "Log", only the required fields → plugin_demo_log {"what":"run"}: argument \'minutes\' is required']);
  has(/^notification "T", button "Done": calls plugin_demo_done, which this plugin does not register$/);
  assert.ok(!problems.some((p) => p.startsWith('button "Next"')));
  // tools may be a plain object too; a page that fits has no problems
  const fits = [{ type: 'actions', buttons: [{ label: 'Next', tool: 'plugin_demo_control', args: { action: 'next' } }] }];
  assert.deepEqual(problemsWith(collectActions(fits), Object.fromEntries(TOOLS)), []);
});

test('watchReads and undeclaredReads find an argument a handler reads and no schema declares', () => {
  const reads = new Map();
  const handler = (args) => {
    const { action } = args;
    return [action, args.speed, 'force' in args, JSON.stringify(args), { ...args }];
  };
  handler(watchReads('plugin_demo_control', { action: 'next' }, reads));
  assert.deepEqual([...reads.get('plugin_demo_control')].sort(), ['action', 'force', 'speed']);
  assert.deepEqual(undeclaredReads(reads, TOOLS), ['plugin_demo_control: force', 'plugin_demo_control: speed']);
  assert.equal(watchReads('plugin_demo_control', undefined, reads), undefined);
});
