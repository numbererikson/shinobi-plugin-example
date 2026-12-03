import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import register, {
  clock,
  decrypt,
  defaultTimeZone,
  encrypt,
  fold,
  isoLocal,
  loadKey,
  nextOccurrence,
  normalizeRecurrence,
  parseWhen,
  resetKeyCache,
  zonedToUtc,
} from '../shinobi-plugin-remember.mjs';
import { checkArgs, notificationActions, problemsWith, undeclaredReads, watchPage, watchReads } from '../../test-helpers/check-action-args.mjs';

const TZ = 'Europe/Berlin';
const tmp = mkdtempSync(join(tmpdir(), 'remember-'));
process.env.SHINOBI_CONFIG_DIR = tmp;
// The server's zone, as its env file sets it: the plugin has no zone of its own.
process.env.SHINOBI_TIMEZONE = TZ;
delete process.env.SHINOBI_REMEMBER_KEY;
after(() => rmSync(tmp, { recursive: true, force: true }));

// ---- fake host: same surface as Shinobi's plugin registry ----------------------

// What registry.notify answers: it reports delivery in its result and does not throw for it.
const DELIVERED = { total: 1, succeeded: 1, failed: 0, pruned_endpoints: [], error: null };
const NO_DEVICE = { total: 0, succeeded: 0, failed: 0, pruned_endpoints: [], error: null };
const ALL_REFUSED = { total: 2, succeeded: 0, failed: 2, pruned_endpoints: [], error: null };

// Kept across the whole file for the last tests: every tool call a page or a
// push showed in any test, and every argument a handler asked for by name.
const pageActions = [];
const pushActions = [];
const argumentReads = new Map();

function host() {
  const store = new Map();
  const tools = new Map();
  const pages = new Map();
  const schedules = new Map();
  const sent = [];
  const briefs = new Map();
  /** Tests replace `answer` to make pushes fail. */
  const push = { answer: () => DELIVERED };
  const registry = {
    brief: (def) => briefs.set(def.id, def),
    state: {
      get: (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
      set: (k, v) => store.set(k, JSON.stringify(v)),
      delete: (k) => store.delete(k),
      update: (k, fn) => {
        const next = fn(store.has(k) ? JSON.parse(store.get(k)) : null);
        store.set(k, JSON.stringify(next));
        return next;
      },
    },
    registerTool: (def) => tools.set(def.name, def),
    registerPage: (def) => pages.set(def.id, watchPage(def, pageActions)),
    schedule: (def) => schedules.set(def.id, def),
    notify: async (n) => {
      sent.push(n);
      pushActions.push(...notificationActions([n]));
      return push.answer(n);
    },
  };
  register(registry);
  const call = (name, args = {}) => tools.get(name).handler(watchReads(name, args, argumentReads));
  const tick = () => schedules.get('tick').run();
  const list = (args = {}) => call('plugin_remember_reminders', args).reminders;
  return { registry, store, tools, pages, schedules, briefs, sent, push, call, tick, list };
}

let now;
beforeEach(() => {
  now = new Date('2026-11-21T08:00:00Z'); // Sat 21.11. 09:00 in Berlin
  clock.now = () => now;
});
const at = (iso) => {
  now = new Date(iso);
};

// ---- time zones + recurrence --------------------------------------------------

test('zonedToUtc handles CET, CEST and the DST switch', () => {
  assert.equal(zonedToUtc(2026, 11, 22, 9, 0, TZ).toISOString(), '2026-11-22T08:00:00.000Z');
  assert.equal(zonedToUtc(2026, 7, 1, 9, 0, TZ).toISOString(), '2026-07-01T07:00:00.000Z');
  assert.equal(zonedToUtc(2026, 3, 29, 3, 30, TZ).toISOString(), '2026-03-29T01:30:00.000Z');
});

test('parseWhen accepts local time and ISO with offset', () => {
  assert.equal(parseWhen('2026-11-22 09:00', TZ).toISOString(), '2026-11-22T08:00:00.000Z');
  assert.equal(parseWhen('2026-11-22T09:00:30', TZ).toISOString(), '2026-11-22T08:00:00.000Z');
  assert.equal(parseWhen('2026-11-22T09:00:00+01:00', TZ).toISOString(), '2026-11-22T08:00:00.000Z');
  assert.throws(() => parseWhen('tomorrow 9', TZ), /local time/);
  assert.throws(() => parseWhen('2026-13-01 09:00', TZ), /invalid/);
});

test('normalizeRecurrence understands LIMAlife formats', () => {
  assert.equal(normalizeRecurrence(null), null);
  assert.equal(normalizeRecurrence('daily'), 'daily');
  assert.equal(normalizeRecurrence('Weekly:Monday'), 'weekly:1');
  assert.equal(normalizeRecurrence('weekly:thu,mon,7'), 'weekly:0,1,4');
  assert.equal(normalizeRecurrence('monthly:15'), 'monthly:15');
  assert.throws(() => normalizeRecurrence('weekly:blursday'), /weekday/);
  assert.throws(() => normalizeRecurrence('hourly'), /recurrence must be/);
});

test('nextOccurrence keeps local time across DST and clamps month ends', () => {
  const sat = parseWhen('2026-03-28 09:00', TZ);
  assert.equal(isoLocal(nextOccurrence('daily', sat, TZ, sat), TZ), '2026-03-29 09:00');
  assert.equal(isoLocal(nextOccurrence('weekdays', sat, TZ, sat), TZ), '2026-03-30 09:00');
  assert.equal(isoLocal(nextOccurrence('weekly:4', sat, TZ, sat), TZ), '2026-04-02 09:00');
  const jan31 = parseWhen('2027-01-31 08:00', TZ);
  assert.equal(isoLocal(nextOccurrence('monthly:31', jan31, TZ, jan31), TZ), '2027-02-28 08:00');
  // Long downtime: skips to the first occurrence after "after".
  assert.equal(isoLocal(nextOccurrence('daily', sat, TZ, parseWhen('2026-04-10 12:00', TZ)), TZ), '2026-04-11 09:00');
});

// ---- encryption ----------------------------------------------------------------

test('creates a 0600 key file and round-trips values', () => {
  resetKeyCache();
  const key = loadKey();
  assert.equal(key.source, join(tmp, 'remember.key'));
  assert.match(readFileSync(key.source, 'utf8').trim(), /^[0-9a-f]{64}$/);
  if (process.platform !== 'win32') assert.equal(statSync(key.source).mode & 0o777, 0o600);
  const enc = encrypt('XY123 šifra');
  assert.ok(enc.startsWith('v1:'));
  assert.ok(!enc.includes('XY123'));
  assert.equal(decrypt(enc), 'XY123 šifra');
});

test('a different key cannot read the value', () => {
  resetKeyCache();
  const enc = encrypt('secret');
  process.env.SHINOBI_REMEMBER_KEY = 'a'.repeat(64);
  resetKeyCache();
  assert.throws(() => decrypt(enc), /cannot decrypt/);
  delete process.env.SHINOBI_REMEMBER_KEY;
  resetKeyCache();
});

// ---- memory --------------------------------------------------------------------

test('save, recall (accent-insensitive), replace and forget', () => {
  const h = host();
  h.call('plugin_remember_save', { key: 'WiFi šifra ured', value: 'XY123', category: 'Passwords' });
  h.call('plugin_remember_save', { key: 'parking', value: 'razina -2, mjesto 14' });
  assert.ok(!h.store.get('memories').includes('XY123'), 'value is encrypted in state');

  let r = h.call('plugin_remember_recall', { query: 'sifra' });
  assert.equal(r.count, 1);
  assert.equal(r.memories[0].value, 'XY123');
  assert.equal(r.memories[0].category, 'passwords');
  assert.equal(h.call('plugin_remember_recall', { query: 'mjesto 14' }).memories[0].key, 'parking');
  assert.equal(h.call('plugin_remember_recall', {}).count, 2);

  const again = h.call('plugin_remember_save', { key: 'wifi sifra ured', value: 'NEW' });
  assert.equal(again.replaced, true);
  assert.equal(h.call('plugin_remember_recall', { query: 'wifi' }).memories[0].value, 'NEW');

  assert.deepEqual(h.call('plugin_remember_forget', { key: 'Parking' }), { forgotten: 'parking' });
  assert.throws(() => h.call('plugin_remember_forget', { key: 'parking' }), /nothing remembered/);
  assert.equal(fold('Đurđevac Čakovec'), 'durdevac cakovec');
});

test('recall without a query or category lists keys and categories, never values', () => {
  const h = host();
  h.call('plugin_remember_save', { key: 'WiFi šifra ured', value: 'XY123', category: 'Passwords' });
  h.call('plugin_remember_save', { key: 'parking', value: 'razina -2, mjesto 14' });
  for (const args of [{}, { query: '   ' }]) {
    const r = h.call('plugin_remember_recall', args);
    assert.equal(r.count, 2);
    assert.equal(r.values_returned, 0);
    assert.deepEqual(r.memories.map((m) => [m.key, m.category, Object.keys(m).sort().join()]), [
      ['parking', 'general', 'category,key,updated'],
      ['WiFi šifra ured', 'passwords', 'category,key,updated'],
    ]);
    assert.ok(!JSON.stringify(r).includes('XY123') && !JSON.stringify(r).includes('mjesto'));
    assert.match(r.hint, /query/);
  }
});

test('a value is returned only when the query matches the key or the category', () => {
  const h = host();
  h.call('plugin_remember_save', { key: 'WiFi šifra ured', value: 'XY123', category: 'Passwords' });
  h.call('plugin_remember_save', { key: 'parking', value: 'razina -2, mjesto 14' });
  const recall = (args) => h.call('plugin_remember_recall', args);

  for (const args of [{ query: 'wifi ured' }, { query: 'passwords' }, { category: 'Passwords' }, { query: 'sifra', category: 'passwords' }]) {
    const r = recall(args);
    assert.equal(r.count, 1, JSON.stringify(args));
    assert.equal(r.memories[0].value, 'XY123');
    assert.equal(r.values_returned, 1);
    assert.equal(r.more_values, 0);
    assert.equal(r.hint, undefined);
  }

  // Found only inside the value (or partly so): the key is named, the value is not handed over.
  for (const query of ['mjesto 14', 'parking razina']) {
    const r = recall({ query });
    assert.equal(r.count, 1, query);
    assert.deepEqual(Object.keys(r.memories[0]).sort(), ['category', 'key', 'updated', 'value_withheld']);
    assert.equal(r.memories[0].key, 'parking');
    assert.equal(r.memories[0].value_withheld, true);
    assert.equal(r.values_returned, 0);
    assert.ok(!JSON.stringify(r).includes('razina'));
    assert.match(r.hint, /recall by key/);
  }
  assert.equal(recall({ query: 'parking' }).memories[0].value, 'razina -2, mjesto 14');
  assert.equal(recall({ query: 'xy123' }).memories[0].value_withheld, true);
});

test('recall returns at most 10 values per call and says when more exist', () => {
  const h = host();
  for (let i = 1; i <= 13; i++) h.call('plugin_remember_save', { key: `code ${String(i).padStart(2, '0')}`, value: `secret-${i}`, category: 'codes' });
  for (const args of [{ query: 'code' }, { category: 'codes' }]) {
    const r = h.call('plugin_remember_recall', args);
    assert.equal(r.count, 13);
    assert.equal(r.values_returned, 10);
    assert.equal(r.more_values, 3);
    assert.deepEqual(r.memories.slice(0, 10).map((m) => m.value), Array.from({ length: 10 }, (_, i) => `secret-${i + 1}`));
    assert.deepEqual(r.memories.slice(10).map((m) => [m.key, m.value, m.value_withheld]), [
      ['code 11', undefined, true],
      ['code 12', undefined, true],
      ['code 13', undefined, true],
    ]);
    assert.match(r.hint, /At most 10 values per call: 3 more matched/);
  }
  assert.equal(h.call('plugin_remember_recall', { query: 'code 12' }).memories[0].value, 'secret-12');
});

test('keys that collide with Object.prototype are stored like any other', () => {
  const h = host();
  assert.equal(h.call('plugin_remember_save', { key: 'constructor', value: 'a' }).replaced, false);
  assert.equal(h.call('plugin_remember_save', { key: 'Constructor', value: 'b' }).replaced, true);
  assert.equal(h.call('plugin_remember_recall', { query: 'constructor' }).memories[0].value, 'b');
  assert.deepEqual(h.call('plugin_remember_forget', { key: 'constructor' }), { forgotten: 'Constructor' });
  assert.throws(() => h.call('plugin_remember_forget', { key: 'constructor' }), /nothing remembered/);
  assert.throws(() => h.call('plugin_remember_save', { key: '__proto__', value: 'x' }), /cannot be used as a key/);
  const report = h.call('plugin_remember_import', { backup: { memories: [{ key_name: 'constructor', value: 'c' }, { key_name: '__proto__', value: 'd' }] } });
  assert.equal(report.memories_imported, 1);
  assert.deepEqual(report.memories_skipped, [{ key: '__proto__', reason: 'reserved name' }]);
});

test('expired memories disappear', async () => {
  const h = host();
  h.call('plugin_remember_save', { key: 'parking', value: 'P2', expires_at: '2026-11-21 10:00' });
  assert.equal(h.call('plugin_remember_recall', {}).count, 1);
  at('2026-11-21T09:30:00Z');
  assert.equal(h.call('plugin_remember_recall', {}).count, 0);
  await h.tick();
  assert.deepEqual(h.registry.state.get('memories'), {});
});

// ---- reminders -----------------------------------------------------------------

test('a one-time reminder fires once, with Done + Snooze buttons', async () => {
  const h = host();
  const { reminder } = h.call('plugin_remember_remind', { text: 'Nazovi banku', at: '2026-11-21 09:30' });
  assert.equal(reminder.due, '2026-11-21 09:30');

  await h.tick();
  assert.equal(h.sent.length, 0, 'not due yet');
  at('2026-11-21T08:30:20Z');
  assert.deepEqual(await h.tick(), { fired: 1 });
  assert.deepEqual(await h.tick(), { fired: 0 }, 'fires once');

  const n = h.sent[0];
  assert.equal(n.title, 'Nazovi banku');
  assert.equal(n.url, '/apps/remember');
  assert.deepEqual(n.actions.map((a) => [a.label, a.tool]), [['Done', 'plugin_remember_done'], ['Snooze 1h', 'plugin_remember_snooze']]);
  assert.equal(h.call('plugin_remember_reminders', {}).reminders[0].status, 'due');

  assert.equal(h.call('plugin_remember_done', n.actions[0].args).status, 'done');
  assert.equal(h.call('plugin_remember_reminders', {}).count, 0);
});

test('snooze moves a one-time reminder and it fires again', async () => {
  const h = host();
  h.call('plugin_remember_remind', { text: 'Lijekovi', at: '2026-11-21 09:01' });
  at('2026-11-21T08:01:00Z');
  await h.tick();
  const r = h.call('plugin_remember_snooze', { id: 1, minutes: 30 });
  assert.equal(r.due, '2026-11-21 09:31');
  at('2026-11-21T08:31:00Z');
  assert.deepEqual(await h.tick(), { fired: 1 });
  assert.equal(h.sent.length, 2);
});

test('a repeating reminder rolls over; Done from an old notification only acknowledges', async () => {
  const h = host();
  h.call('plugin_remember_remind', { text: 'Izvještaj', at: '2026-11-23 09:00', recurrence: 'weekly:monday' });
  at('2026-11-23T08:00:00Z');
  await h.tick();
  const fired = h.sent[0].actions[0].args;
  let list = h.call('plugin_remember_reminders', {}).reminders;
  assert.equal(list[0].due, '2026-11-30 09:00');
  assert.equal(list[0].status, 'pending');

  const ack = h.call('plugin_remember_done', fired);
  assert.equal(ack.acknowledged, true);
  assert.equal(h.call('plugin_remember_reminders', {}).reminders[0].due, '2026-11-30 09:00');

  // Done without an occurrence (page / chat) skips the next one.
  assert.equal(h.call('plugin_remember_done', { id: 1 }).skipped_to, '2026-12-07 09:00');

  // Snooze on a series adds a one-time copy.
  const copy = h.call('plugin_remember_snooze', { id: 1, minutes: 60 });
  assert.equal(copy.copy_of, 1);
  list = h.call('plugin_remember_reminders', {}).reminders;
  assert.equal(list.length, 2);

  assert.equal(h.call('plugin_remember_cancel', { id: 1 }).status, 'cancelled');
});

test('rejects one-time reminders in the past, moves repeating ones forward', () => {
  const h = host();
  assert.throws(() => h.call('plugin_remember_remind', { text: 'x', at: '2026-11-21 08:00' }), /in the past/);
  const r = h.call('plugin_remember_remind', { text: 'Jutro', at: '2026-11-21 07:00', recurrence: 'daily' });
  assert.equal(r.reminder.due, '2026-11-22 07:00');
});

test('settings: time zone change and status', () => {
  const h = host();
  assert.equal(h.call('plugin_remember_settings', {}).time_zone, 'Europe/Berlin');
  assert.equal(h.call('plugin_remember_settings', {}).now, '2026-11-21 09:00');
  assert.throws(() => h.call('plugin_remember_settings', { timezone: 'Mars/Base' }), /unknown time zone/);
  const s = h.call('plugin_remember_settings', { timezone: 'Europe/London' });
  assert.equal(s.now, '2026-11-21 08:00');
});

// ---- LIMAlife import -----------------------------------------------------------

test('imports a LIMAlife backup', () => {
  const h = host();
  h.call('plugin_remember_save', { key: 'wifi', value: 'keep me' });
  const report = h.call('plugin_remember_import', {
    backup: {
      exported_at: '2026-11-21T09:00:00+01:00',
      memories: [
        { key_name: 'wifi', category: 'passwords', value: 'from limalife', expires_at: null, created_at: '2026-05-01 10:00:00' },
        { key_name: 'Alexov broj', category: 'contacts', value: '091 123 4567', expires_at: null, created_at: '2026-05-02 10:00:00' },
        { key_name: 'parking', category: 'parking', value: 'P1', expires_at: '2026-11-01 10:00:00', created_at: '2026-10-31 10:00:00' },
      ],
      reminders: [
        { message: 'Pošalji izvještaj', remind_at: '2026-11-23 09:00:00', recurrence: 'weekly:monday', status: 'pending', snooze_count: 0 },
        { message: 'Stari tjedni', remind_at: '2026-01-05 09:00:00', recurrence: 'weekly:monday', status: 'pending', snooze_count: 2 },
        { message: 'Propušteni', remind_at: '2026-11-20 09:00:00', recurrence: null, status: 'snoozed', snooze_count: 1 },
        { message: 'Gotovo', remind_at: '2026-11-01 09:00:00', recurrence: null, status: 'sent', snooze_count: 0 },
      ],
      follow_ups: [],
    },
  });
  assert.equal(report.memories_imported, 1);
  assert.deepEqual(report.memories_skipped.map((s) => s.reason).sort(), ['already remembered', 'expired']);
  assert.equal(report.reminders_imported, 3);
  assert.deepEqual(report.reminders_skipped, [{ text: 'Gotovo', reason: 'status sent' }]);

  assert.equal(h.call('plugin_remember_recall', { query: 'wifi' }).memories[0].value, 'keep me');
  assert.equal(h.call('plugin_remember_recall', { query: 'alexov' }).memories[0].value, '091 123 4567');
  const list = h.call('plugin_remember_reminders', {}).reminders;
  assert.deepEqual(list.map((r) => [r.text, r.status, r.due]), [
    ['Propušteni', 'due', '2026-11-20 09:00'],
    ['Pošalji izvještaj', 'pending', '2026-11-23 09:00'],
    ['Stari tjedni', 'pending', '2026-11-23 09:00'],
  ]);
});

// ---- dashboard page ------------------------------------------------------------

test('page sits right after Music and never shows memory values', async () => {
  const h = host();
  const page = h.pages.get('remember');
  assert.equal(page.order, 15);
  h.call('plugin_remember_save', { key: 'wifi', value: 'XY123' });
  h.call('plugin_remember_remind', { text: 'Banka', at: '2026-11-21 09:05' });
  at('2026-11-21T08:05:00Z');
  await h.tick();
  const { blocks } = page.render();
  const json = JSON.stringify(blocks);
  assert.ok(!json.includes('XY123'));
  assert.ok(json.includes('Banka'));
  assert.equal(blocks[0].items[0].value, '1', 'one due');
  const actions = blocks.find((b) => b.type === 'actions' && b.buttons[0].tool === 'plugin_remember_done');
  assert.deepEqual(actions.buttons.map((b) => b.tool), ['plugin_remember_done', 'plugin_remember_snooze', 'plugin_remember_snooze']);
});

test('page nags about backing up the key until acknowledged for that key', () => {
  const h = host();
  const page = h.pages.get('remember');
  const nag = () => JSON.stringify(page.render().blocks).includes('Back up the encryption key');
  assert.equal(nag(), false, 'nothing to lose yet');
  h.call('plugin_remember_save', { key: 'wifi', value: 'XY123' });
  assert.equal(nag(), true);
  assert.equal(h.call('plugin_remember_settings', {}).key_backed_up, false);
  const button = page.render().blocks.find((b) => b.type === 'actions').buttons[0];
  h.call(button.tool, button.args);
  assert.equal(nag(), false);
  assert.equal(h.call('plugin_remember_settings', {}).key_backed_up, true);
  // A different key (e.g. recreated file) asks again.
  h.store.set('settings', JSON.stringify({ key_backup: { fingerprint: 'other', at: 'x' } }));
  assert.equal(nag(), true);
});

test('morning brief: overdue first, then today in local time, plus the key reminder', async () => {
  const h = host();
  const brief = () => h.briefs.get('today').render();
  assert.deepEqual(brief(), ['🔔 Today: no reminders']);
  h.call('plugin_remember_remind', { text: 'Banka', at: '2026-11-21 09:05' });
  h.call('plugin_remember_remind', { text: 'Trening', at: '2026-11-21 17:00' });
  h.call('plugin_remember_remind', { text: 'Sutra', at: '2026-11-22 09:00' });
  at('2026-11-21T08:06:00Z'); // 09:06 Berlin: Banka is now due
  await h.tick();
  assert.deepEqual(brief(), ['⏰ Overdue: Banka', '🔔 Today: 17:00 Trening']);
  h.call('plugin_remember_save', { key: 'wifi', value: 'XY' });
  assert.equal(brief().at(-1), '🔑 Remember: back up the encryption key');
});

// ---- pushes that reach no device --------------------------------------------------

/** Tick once a minute for `minutes` after `fromIso`; returns the minutes in which a push went out. */
async function ticksWithPush(h, fromIso, minutes) {
  const out = [];
  for (let minute = 1; minute <= minutes; minute++) {
    at(new Date(Date.parse(fromIso) + minute * 60_000).toISOString());
    const before = h.sent.length;
    await h.tick();
    if (h.sent.length > before) out.push(minute);
  }
  return out;
}

test('a reminder whose push reached no device stays due and is pushed again with growing pauses, then no more', async () => {
  const h = host();
  h.push.answer = () => NO_DEVICE;
  h.call('plugin_remember_remind', { text: 'Nazovi banku', at: '2026-11-21 09:30' });
  at('2026-11-21T08:30:00Z');
  assert.deepEqual(await h.tick(), { fired: 1, undelivered: 1 });
  let r = h.list()[0];
  assert.deepEqual([r.status, r.not_delivered, r.push_attempts, r.next_push_try], ['due', true, 1, '2026-11-21 09:31']);
  assert.match(r.push_error, /no device is subscribed/);

  // Tried again 1, 5, 15, 60 and 180 minutes after each failure, never every minute, and then left alone.
  assert.deepEqual(await ticksWithPush(h, '2026-11-21T08:30:00Z', 24 * 60), [1, 6, 21, 81, 261]);
  assert.equal(h.sent.length, 6);
  r = h.list()[0];
  assert.deepEqual([r.status, r.not_delivered, r.push_attempts, r.next_push_try], ['due', true, 6, null]);

  // The page says so, next to the usual buttons.
  const blocks = h.pages.get('remember').render().blocks;
  const item = blocks.filter((b) => b.type === 'list').flatMap((b) => b.items).find((i) => i.title === 'Nazovi banku');
  assert.equal(item.badge, 'not delivered');
  assert.match(item.subtitle, /push not delivered \(6 tries, no more tries\)/);
  assert.ok(blocks.some((b) => b.type === 'text' && /could not be pushed to any device/.test(b.text)));
  assert.deepEqual(h.briefs.get('today').render()[0], '⏰ Overdue: Nazovi banku (not pushed)');

  assert.equal(h.call('plugin_remember_done', { id: 1 }).status, 'done');
  assert.equal(h.list({ include_finished: true })[0].not_delivered, undefined);
});

test('a retry that reaches a device clears the mark; a push that every device refuses or that throws counts as not delivered', async () => {
  const h = host();
  h.push.answer = () => ALL_REFUSED;
  h.call('plugin_remember_remind', { text: 'Lijekovi', at: '2026-11-21 09:01' });
  at('2026-11-21T08:01:00Z');
  assert.deepEqual(await h.tick(), { fired: 1, undelivered: 1 });
  assert.match(h.list()[0].push_error, /refused by all 2 devices/);

  h.push.answer = () => {
    throw new Error('push service down');
  };
  at('2026-11-21T08:02:00Z');
  assert.deepEqual(await h.tick(), { fired: 0, retried: 1, undelivered: 1 });
  assert.deepEqual([h.list()[0].push_attempts, h.list()[0].push_error], [2, 'push service down']);

  h.push.answer = () => DELIVERED;
  assert.deepEqual(await ticksWithPush(h, '2026-11-21T08:02:00Z', 30), [5]);
  const r = h.list()[0];
  assert.deepEqual([r.status, r.not_delivered], ['due', undefined], 'delivered now: it waits for Done like any other');
  assert.equal(h.sent.length, 3);
});

test('a repeating reminder keeps an occurrence that was never delivered', async () => {
  const h = host();
  h.call('plugin_remember_remind', { text: 'Izvještaj', at: '2026-11-23 09:00', recurrence: 'weekly:monday' });
  h.push.answer = () => NO_DEVICE;
  at('2026-11-23T08:00:00Z');
  assert.deepEqual(await h.tick(), { fired: 1, undelivered: 1 });
  // The series moves on; the occurrence nobody saw waits as its own due item.
  assert.deepEqual(h.list().map((r) => [r.text, r.status, r.due, r.repeats, r.not_delivered ?? false]), [
    ['Izvještaj', 'due', '2026-11-23 09:00', 'once', true],
    ['Izvještaj', 'pending', '2026-11-30 09:00', 'weekly on Mon', false],
  ]);
  const missed = h.list()[0];

  // A week of failed pushes later the next occurrence is missed too: still one waiting item, for the newest one.
  await ticksWithPush(h, '2026-11-23T08:00:00Z', 300);
  at('2026-11-30T08:00:00Z');
  await h.tick();
  const due = h.list().filter((r) => r.status === 'due');
  assert.deepEqual(due.map((r) => [r.id, r.due, r.missed_occurrences]), [[missed.id, '2026-11-30 09:00', 2]]);

  // Then a device is there again: the retry arrives, and Done on it finishes the waiting item, not the series.
  h.push.answer = () => DELIVERED;
  at('2026-11-30T08:01:00Z');
  assert.deepEqual(await h.tick(), { fired: 0, retried: 1 });
  assert.deepEqual(h.sent.at(-1).actions[0].args, { id: missed.id, occurrence: '2026-11-30T08:00:00.000Z' });
  assert.equal(h.call('plugin_remember_done', h.sent.at(-1).actions[0].args).status, 'done');
  assert.deepEqual(h.list().map((r) => [r.status, r.due]), [['pending', '2026-12-07 09:00']]);
});

test('a push that never answers is one try, not a push every minute', async () => {
  const h = host();
  h.push.answer = () => new Promise(() => {}); // the push service hangs
  h.call('plugin_remember_remind', { text: 'Banka', at: '2026-11-21 09:05' });
  at('2026-11-21T08:05:00Z');
  void h.tick(); // never finishes
  void h.tick(); // the scheduler would not wait for it either
  assert.equal(h.sent.length, 1);
  assert.equal(h.list()[0].not_delivered, undefined, 'still on its way: not reported as failed yet');

  h.push.answer = () => DELIVERED;
  at('2026-11-21T08:06:00Z');
  assert.deepEqual(await h.tick(), { fired: 0, retried: 1 });
  assert.equal(h.sent.length, 2);
  assert.deepEqual([h.list()[0].status, h.list()[0].not_delivered], ['due', undefined]);
});

test('a push cut off by a restart is tried again', async () => {
  const h = host();
  h.call('plugin_remember_remind', { text: 'Banka', at: '2026-11-21 09:05' });
  h.call('plugin_remember_remind', { text: 'Izvještaj', at: '2026-11-21 09:05', recurrence: 'daily' });
  // As left by a process that stopped after marking both as fired and before the push answered.
  const s = h.registry.state.get('reminders');
  Object.assign(s.items[0], { status: 'due', undelivered: { attempts: 0, next_try_at: '2026-11-21T08:05:00.000Z' } });
  Object.assign(s.items[1], { due_at: '2026-11-22T08:05:00.000Z', unconfirmed: '2026-11-21T08:05:00.000Z' });
  h.registry.state.set('reminders', s);

  at('2026-11-21T08:07:00Z');
  assert.deepEqual(await h.tick(), { fired: 0, retried: 2 });
  assert.deepEqual(h.sent.map((n) => n.title).sort(), ['Banka', 'Izvještaj']);
  assert.deepEqual(h.list().map((r) => [r.text, r.status, r.due, r.not_delivered ?? false]), [
    ['Banka', 'due', '2026-11-21 09:05', false],
    ['Izvještaj', 'due', '2026-11-21 09:05', false],
    ['Izvještaj', 'pending', '2026-11-22 09:05', false],
  ]);
  assert.deepEqual(await h.tick(), { fired: 0 });
});

// ---- time zone, dates, pruning, import ---------------------------------------------

test("the default time zone is the server's: SHINOBI_TIMEZONE, then TZ, then the host's own", () => {
  const hostZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.equal(defaultTimeZone({ SHINOBI_TIMEZONE: 'America/New_York', TZ: 'Asia/Tokyo' }), 'America/New_York');
  assert.equal(defaultTimeZone({ TZ: 'Asia/Tokyo' }), 'Asia/Tokyo');
  assert.equal(defaultTimeZone({ SHINOBI_TIMEZONE: 'Mars/Base', TZ: ':/etc/localtime' }), hostZone, 'names Intl does not know are passed over');
  assert.equal(defaultTimeZone({}), hostZone);

  process.env.SHINOBI_TIMEZONE = 'America/New_York';
  try {
    const h = host();
    const s = h.call('plugin_remember_settings', {});
    assert.deepEqual([s.time_zone, s.now], ['America/New_York', '2026-11-21 03:00']);
    assert.equal(h.call('plugin_remember_remind', { text: 'Call', at: '2026-11-21 09:00' }).reminder.due, '2026-11-21 09:00');
    assert.equal(h.registry.state.get('reminders').items[0].due_at, '2026-11-21T14:00:00.000Z');
    // A zone chosen in settings wins, whatever the server says later.
    assert.equal(h.call('plugin_remember_settings', { timezone: 'Europe/London' }).time_zone, 'Europe/London');
    process.env.SHINOBI_TIMEZONE = 'Asia/Tokyo';
    assert.equal(h.call('plugin_remember_settings', {}).time_zone, 'Europe/London');
  } finally {
    process.env.SHINOBI_TIMEZONE = TZ;
  }
});

test('dates that do not exist are refused', () => {
  for (const bad of ['2026-02-30 09:00', '2026-02-29 09:00', '2026-04-31 09:00', '2026-11-00 09:00', '2026-02-30T09:00:00+01:00', '2026-06-31T09:00:00Z']) {
    assert.throws(() => parseWhen(bad, TZ), /invalid date\/time/, bad);
  }
  assert.equal(parseWhen('2028-02-29 09:00', TZ).toISOString(), '2028-02-29T08:00:00.000Z', 'a real leap day');
  const h = host();
  assert.throws(() => h.call('plugin_remember_remind', { text: 'x', at: '2026-11-31 09:00' }), /invalid date\/time/);
  assert.throws(() => h.call('plugin_remember_save', { key: 'k', value: 'v', expires_at: '2027-02-30 09:00' }), /invalid date\/time/);
  assert.equal(h.list().length, 0);
});

test('finished reminders are kept for 30 days after they were finished, not after they were created', async () => {
  const h = host();
  h.call('plugin_remember_remind', { text: 'Zubar', at: '2027-01-15 09:00' }); // set eight weeks ahead
  h.call('plugin_remember_remind', { text: 'Otkazano', at: '2027-01-15 10:00' });
  at('2027-01-15T08:00:00Z');
  await h.tick();
  h.call('plugin_remember_done', { id: 1 });
  h.call('plugin_remember_cancel', { id: 2 });
  await h.tick();
  const finished = () => h.list({ include_finished: true }).map((r) => r.status);
  assert.deepEqual(finished(), ['done', 'cancelled'], 'finished today: still listed');
  at('2027-02-13T08:00:00Z');
  await h.tick();
  assert.deepEqual(finished(), ['done', 'cancelled'], 'day 29');
  at('2027-02-15T08:00:00Z');
  await h.tick();
  assert.deepEqual(finished(), [], 'day 31');
});

test('a very old repeating entry is moved forward and a broken entry is skipped: neither aborts an import', () => {
  const h = host();
  const report = h.call('plugin_remember_import', {
    backup: {
      memories: [
        { key_name: 'dobar', value: 'v', created_at: '2026-05-01 10:00:00' },
        { key_name: 'krivi datum', value: 'v', created_at: 'jucer' },
      ],
      reminders: [
        { message: 'Davni tjedni', remind_at: '2021-01-04 09:00:00', recurrence: 'weekly:monday', status: 'pending' },
        { message: 'Nepostojeci datum', remind_at: '2026-02-30 09:00:00', recurrence: null, status: 'pending' },
        { message: 'Dobar', remind_at: '2026-11-25 09:00:00', recurrence: null, status: 'pending' },
      ],
    },
  });
  assert.equal(report.memories_imported, 1);
  assert.deepEqual(report.memories_skipped.map((s) => s.key), ['krivi datum']);
  assert.equal(report.reminders_imported, 2);
  assert.deepEqual(report.reminders_skipped.map((s) => s.text), ['Nepostojeci datum']);
  assert.deepEqual(h.list().map((r) => [r.text, r.status, r.due]), [
    ['Davni tjedni', 'pending', '2026-11-23 09:00'],
    ['Dobar', 'pending', '2026-11-25 09:00'],
  ]);
  // The same holds outside an import: years of distance are one step, month ends still clamp.
  const longAgo = parseWhen('2020-01-31 08:00', TZ);
  assert.equal(isoLocal(nextOccurrence('monthly:31', longAgo, TZ, clock.now()), TZ), '2026-11-30 08:00');
});

test('works on a host without schedule/notify (memory only)', () => {
  const tools = new Map();
  const store = new Map();
  register({
    state: {
      get: (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
      set: (k, v) => store.set(k, JSON.stringify(v)),
      delete: (k) => store.delete(k),
      update: (k, fn) => {
        const next = fn(store.has(k) ? JSON.parse(store.get(k)) : null);
        store.set(k, JSON.stringify(next));
        return next;
      },
    },
    registerTool: (def) => tools.set(def.name, def),
  });
  tools.get('plugin_remember_save').handler({ key: 'a', value: 'b' });
  assert.equal(tools.get('plugin_remember_recall').handler({}).count, 1);
});

// ---- the contract with the host ----------------------------------------------
// Shinobi checks every call against the tool's inputSchema before the handler
// runs, also for the buttons of the page and of a notification. These tests
// stay last: they also look at every page and push the tests above produced
// and at every argument their handlers read.

test('every page action and notification action satisfies its tool\'s input schema', async () => {
  const h = host();
  const labels = () => h.pages.get('remember').render().blocks.filter((b) => b.type === 'actions').flatMap((b) => b.buttons.map((x) => x.label));
  // nothing remembered, nothing scheduled
  assert.deepEqual(labels(), []);
  // a remembered value whose key is not backed up, a one-time and a repeating reminder
  h.call('plugin_remember_save', { key: 'wifi', value: 'XY123' });
  h.call('plugin_remember_remind', { text: 'Nazovi banku', at: '2026-11-21 10:00' });
  h.call('plugin_remember_remind', { text: 'Izvještaj', at: '2026-11-23 09:00', recurrence: 'weekly:monday' });
  assert.deepEqual(labels(), ["I've backed it up", 'Cancel', 'Skip next', 'Stop']);
  // both are due and pushed: the push carries buttons, and so does the page
  at('2026-11-23T08:01:00Z');
  await h.tick();
  assert.deepEqual(h.sent.flatMap((n) => n.actions.map((a) => a.label)), ['Done', 'Snooze 1h', 'Done', 'Snooze 1h']);
  assert.ok(labels().includes('Tomorrow'));

  // Every tool the page or a push has a button for was seen.
  assert.deepEqual([...new Set(pageActions.map((a) => a.tool))].sort(), ['plugin_remember_cancel', 'plugin_remember_done', 'plugin_remember_settings', 'plugin_remember_snooze']);
  assert.deepEqual([...new Set(pushActions.map((a) => a.tool))].sort(), ['plugin_remember_done', 'plugin_remember_snooze']);
  assert.ok(pushActions.some((a) => typeof a.args.occurrence === 'string'), 'the Done button of a push names the occurrence that fired');
  assert.deepEqual(problemsWith([...pageActions, ...pushActions], h.tools), []);
  // The check is the host's: a button with an argument the schema does not know would do nothing.
  assert.match(checkArgs(h.tools.get('plugin_remember_done').inputSchema, { id: 1, when: 'now' }).error, /unknown argument 'when'/);
  assert.match(checkArgs(h.tools.get('plugin_remember_snooze').inputSchema, { id: 1, minutes: 20000 }).error, /argument 'minutes' must be at most 10080/);
});

test('no handler reads an argument its schema does not declare', () => {
  const h = host();
  assert.ok(argumentReads.size >= 9, 'the tests above called the tools');
  assert.deepEqual(undeclaredReads(argumentReads, h.tools), []);
});
