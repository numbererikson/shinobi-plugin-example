import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import register, { fold, msUntil, lookups, parseDays, normalizeDomain, describeSchedule, adguardConfigFromEnv } from '../shinobi-plugin-adguard.mjs';
import { checkArgs, problemsWith, undeclaredReads, watchPage, watchReads } from '../../test-helpers/check-action-args.mjs';

// ---- Fake AdGuard Home --------------------------------------------------------
// Just enough of the REST API: clients, blocked services, query log, stats,
// custom rules, protection. Basic auth admin:secret.

const fresh = () => ({
  clients: [
    { name: 'TV dnevna', ids: ['192.168.50.21'], use_global_settings: true, use_global_blocked_services: false, blocked_services: ['youtube'], blocked_services_schedule: { time_zone: 'Local' }, filtering_enabled: true, tags: [], upstreams: [] },
    { name: 'Android box', ids: ['192.168.50.22'], use_global_settings: true, use_global_blocked_services: false, blocked_services: ['youtube'], blocked_services_schedule: { time_zone: 'Local' }, filtering_enabled: true, tags: [], upstreams: [] },
  ],
  auto: [
    { name: 'DESKTOP-EXAMPLE1', ip: '192.168.50.23', source: 'rdns' },
    { name: '', ip: '192.168.50.24', source: 'arp' },
  ],
  rules: ['||ads.example.org^'],
  protection: true,
  log: [
    { time: new Date().toISOString(), client: '192.168.50.21', client_info: { name: 'TV dnevna' }, question: { name: 'www.youtube.com' }, reason: 'FilteredBlockedService' },
    { time: new Date().toISOString(), client: '192.168.50.21', client_info: { name: 'TV dnevna' }, question: { name: 'i.ytimg.com' }, reason: 'FilteredBlockedService' },
    { time: new Date().toISOString(), client: '192.168.50.21', client_info: { name: 'TV dnevna' }, question: { name: 'api.netflix.com' }, reason: 'NotFilteredNotFound' },
    { time: new Date().toISOString(), client: '192.168.50.23', client_info: { name: '' }, question: { name: 'www.roblox.com' }, reason: 'NotFilteredNotFound' },
  ],
  requests: [],
  /** The "last seen" searches (one device each), and how many ran at the same moment. */
  searches: [],
  running: 0,
  mostRunning: 0,
  /** Milliseconds a "last seen" search for this device takes; null = answers at once. */
  slow: null,
});
let ag = fresh();
let srv;
let base;

const SERVICES = [
  { id: 'youtube', name: 'YouTube' },
  { id: 'tiktok', name: 'TikTok' },
  { id: 'roblox', name: 'Roblox' },
];

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

before(async () => {
  srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      ag.requests.push(`${req.method} ${url.pathname}`);
      if (req.headers.authorization !== 'Basic ' + Buffer.from('admin:secret').toString('base64')) return send(res, 401, 'Unauthorized');
      const body = raw ? JSON.parse(raw) : null;
      switch (`${req.method} ${url.pathname}`) {
        case 'GET /control/clients':
          return send(res, 200, { clients: ag.clients, auto_clients: ag.auto });
        case 'POST /control/clients/add':
          if (ag.clients.some((c) => c.name === body.name)) return send(res, 400, 'client already exists');
          ag.clients.push(body);
          return send(res, 200, 'OK');
        case 'POST /control/clients/update': {
          const i = ag.clients.findIndex((c) => c.name === body.name);
          if (i < 0) return send(res, 400, 'client not found');
          ag.clients[i] = body.data;
          return send(res, 200, 'OK');
        }
        case 'GET /control/blocked_services/all':
          return send(res, 200, { blocked_services: SERVICES, groups: [] });
        case 'GET /control/querylog': {
          const search = url.searchParams.get('search');
          const limit = Number(url.searchParams.get('limit') || 100);
          const blocked = url.searchParams.get('response_status') === 'blocked';
          const data = ag.log.filter((e) => (!search || e.client === search || e.question.name.includes(search)) && (!blocked || e.reason.startsWith('Filtered')));
          if (!search || limit !== 1) return send(res, 200, { data: data.slice(0, limit) });
          const server = ag;
          server.searches.push(search);
          server.running++;
          server.mostRunning = Math.max(server.mostRunning, server.running);
          return setTimeout(() => {
            server.running--;
            send(res, 200, { data: data.slice(0, limit) });
          }, server.slow ? server.slow(search) : 0);
        }
        case 'GET /control/stats':
          return send(res, 200, {
            time_units: 'hours',
            dns_queries: new Array(24).fill(0),
            num_dns_queries: 4,
            num_blocked_filtering: 2,
            top_clients: [{ '192.168.50.21': 3 }, { '192.168.50.23': 1 }],
            top_blocked_domains: [{ 'www.youtube.com': 1 }],
            top_queried_domains: [{ 'www.youtube.com': 1 }],
          });
        case 'GET /control/filtering/status':
          return send(res, 200, { enabled: true, user_rules: ag.rules });
        case 'POST /control/filtering/set_rules':
          ag.rules = body.rules;
          return send(res, 200, 'OK');
        case 'POST /control/protection':
          ag.protection = body.enabled;
          ag.protectionDuration = body.duration;
          return send(res, 200, 'OK');
        case 'GET /control/status':
          return send(res, 200, { protection_enabled: ag.protection });
        default:
          return send(res, 404, 'not found');
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});

after(() => new Promise((r) => srv.close(r)));

beforeEach(() => {
  ag = fresh();
  Object.assign(process.env, { SHINOBI_ADGUARD_URL: base, SHINOBI_ADGUARD_USER: 'admin', SHINOBI_ADGUARD_PASSWORD: 'secret', SHINOBI_ADGUARD_TZ: 'Europe/Berlin' });
});

function memoryStore() {
  const data = new Map();
  return {
    data,
    get: (k) => (data.has(k) ? structuredClone(data.get(k)) : null),
    set: (k, v) => data.set(k, structuredClone(v)),
    delete: (k) => data.delete(k),
    update(k, fn) {
      const next = fn(this.get(k));
      data.set(k, structuredClone(next));
      return structuredClone(next);
    },
  };
}

// Kept across the whole file for the last tests: every tool call a page showed
// in any test, and every argument a handler asked for by name.
const pageActions = [];
const argumentReads = new Map();

function loadTools({ state = memoryStore(), pages: withPages = true } = {}) {
  const tools = new Map();
  const pages = new Map();
  const registry = {
    registerTool(def) {
      assert.match(def.name, /^plugin_[a-z][a-z0-9_]*$/);
      assert.ok(!tools.has(def.name), `duplicate ${def.name}`);
      tools.set(def.name, def);
    },
    state,
  };
  const briefs = new Map();
  if (withPages) {
    registry.registerPage = (def) => pages.set(def.id, watchPage(def, pageActions));
    registry.brief = (def) => briefs.set(def.id, def);
  }
  register(registry);
  return { names: [...tools.keys()], tools, state, pages, briefs, call: (n, args = {}) => tools.get(n).handler(watchReads(n, args, argumentReads)) };
}

const client = (name) => ag.clients.find((c) => c.name === name);
/** Make every pending undo overdue, as if its time had passed while no timer was running. */
const expire = (state, only = () => true) => state.set('pending', state.get('pending').map((p) => (only(p) ? { ...p, at: Date.now() - 1 } : p)));
/** The block that follows a heading on the plugin page. */
const blockAfter = (blocks, heading) => blocks[blocks.findIndex((b) => b.type === 'heading' && b.text === heading) + 1];

// ---- Tests ------------------------------------------------------------------

test('registers the ten adguard tools', () => {
  assert.deepEqual(loadTools().names.sort(), [
    'plugin_adguard_activity',
    'plugin_adguard_devices',
    'plugin_adguard_group',
    'plugin_adguard_name_device',
    'plugin_adguard_protection',
    'plugin_adguard_rewrite',
    'plugin_adguard_schedule',
    'plugin_adguard_services',
    'plugin_adguard_site',
    'plugin_adguard_stats',
  ]);
});

test('devices lists named clients with last seen, unnamed active ones and silent ones', async () => {
  const { call } = loadTools();
  const res = await call('plugin_adguard_devices');
  assert.equal(res.devices.length, 2);
  assert.ok(res.devices[0].lastSeen, 'TV has a recent query');
  assert.deepEqual(res.devices[0].blockedServices, ['youtube']);
  assert.deepEqual(res.silentForADay, ['Android box']);
  assert.match(res.hint, /Android box/);
  const desktop = res.unnamed.find((u) => u.ip === '192.168.50.23');
  assert.equal(desktop.hostname, 'DESKTOP-EXAMPLE1');
  assert.equal(desktop.queries, 1);
  assert.ok(res.unnamed.some((u) => u.ip === '192.168.50.24'), 'ARP-only devices are listed too');
});

test('name_device creates a client, then renames it by IP', async () => {
  const { call } = loadTools();
  const created = await call('plugin_adguard_name_device', { id: '192.168.50.23', name: 'Djecji PC' });
  assert.equal(created.created, true);
  assert.deepEqual(client('Djecji PC').ids, ['192.168.50.23']);
  const renamed = await call('plugin_adguard_name_device', { id: '192.168.50.23', name: 'Study PC' });
  assert.equal(renamed.renamed, true);
  assert.ok(client('Study PC'));
  assert.equal(client('Djecji PC'), undefined);
});

test('renaming a device keeps it in its groups', async () => {
  const { call, state } = loadTools();
  await call('plugin_adguard_group', { group: 'djeca', add: ['TV dnevna'] });
  await call('plugin_adguard_name_device', { id: 'TV dnevna', name: 'TV' });
  assert.deepEqual(state.get('groups').djeca, ['TV']);
});

test('groups resolve names case- and accent-insensitively and reject unknown devices', async () => {
  const { call } = loadTools();
  const res = await call('plugin_adguard_group', { group: 'Djeca', add: ['tv dnevna', 'ANDROID'] });
  assert.deepEqual(res.groups.Djeca, ['TV dnevna', 'Android box']);
  await assert.rejects(call('plugin_adguard_group', { group: 'djeca', add: ['PS5'] }), /no device or group "PS5"/);
});

test('allow for a group until a time unblocks now and re-blocks on time', async () => {
  const { call, state } = loadTools();
  await call('plugin_adguard_group', { group: 'djeca', add: ['TV dnevna', 'Android box'] });
  const res = await call('plugin_adguard_services', { action: 'allow', target: 'djeca', services: ['YouTube'], until: '19:00' });
  assert.deepEqual(client('TV dnevna').blocked_services, []);
  assert.deepEqual(client('Android box').blocked_services, []);
  assert.ok(res.revertsAt);
  const pending = state.get('pending');
  assert.equal(pending.length, 2);
  assert.ok(pending.every((p) => p.block[0] === 'youtube' && p.allow.length === 0));

  // Simulate the deadline passing (timer missed, e.g. a restart): the next call re-blocks first.
  state.set('pending', pending.map((p) => ({ ...p, at: Date.now() - 1 })));
  await call('plugin_adguard_stats');
  assert.deepEqual(client('TV dnevna').blocked_services, ['youtube']);
  assert.deepEqual(client('Android box').blocked_services, ['youtube']);
  assert.deepEqual(state.get('pending'), []);
});

test('a short temporary change reverts by its own timer', async () => {
  const { call, state } = loadTools();
  await call('plugin_adguard_services', { action: 'allow', target: 'TV dnevna', services: ['youtube'], minutes: 1 });
  state.set('pending', state.get('pending').map((p) => ({ ...p, at: Date.now() + 50 })));
  // Re-register so the timers are armed from the shortened state, as after a restart.
  loadTools({ state });
  // Wait for the revert itself, not a fixed delay: a busy CI runner can take longer than a few hundred ms.
  const deadline = Date.now() + 5000;
  while (state.get('pending')?.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(client('TV dnevna').blocked_services, ['youtube']);
  assert.deepEqual(state.get('pending'), []);
});

test('a newer temporary change replaces the older undo for the same service', async () => {
  const { call, state } = loadTools();
  await call('plugin_adguard_services', { action: 'allow', target: 'TV dnevna', services: ['youtube'], minutes: 30 });
  await call('plugin_adguard_services', { action: 'allow', target: 'TV dnevna', services: ['youtube'], minutes: 90 });
  const pending = state.get('pending');
  assert.equal(pending.length, 1);
  assert.ok(pending[0].at > Date.now() + 80 * 60_000);
});

test('a timed change is undone by putting back what it changed, not by the opposite action', async () => {
  const { call, state } = loadTools();
  // TV dnevna blocks youtube for good. A block "for 30 minutes" changes only tiktok.
  let res = await call('plugin_adguard_services', { action: 'block', target: 'TV dnevna', services: ['youtube', 'tiktok'], minutes: 30 });
  assert.deepEqual(client('TV dnevna').blocked_services, ['tiktok', 'youtube']);
  assert.deepEqual(state.get('pending').map((p) => [p.client, p.block, p.allow]), [['TV dnevna', [], ['tiktok']]]);
  assert.deepEqual([res.devices[0].blockAgain, res.devices[0].allowAgain], [[], ['tiktok']]);
  assert.match(res.note, /TV dnevna: youtube .* stays blocked/);
  expire(state);
  await call('plugin_adguard_stats');
  assert.deepEqual(client('TV dnevna').blocked_services, ['youtube'], 'youtube was blocked before, so it stays blocked');
  assert.deepEqual(state.get('pending'), []);

  // Allowing "until 19:00" what is not blocked changes nothing, so nothing is blocked at 19:00.
  res = await call('plugin_adguard_services', { action: 'allow', target: 'TV dnevna', services: ['tiktok'], until: '19:00' });
  assert.equal(res.revertsAt, null);
  assert.match(res.note, /TV dnevna: tiktok .* stays allowed/);
  assert.deepEqual(state.get('pending'), []);
  assert.deepEqual(client('TV dnevna').blocked_services, ['youtube']);
});

test('a temporary change on top of another one ends at the normal setting', async () => {
  const { call, state } = loadTools();
  // youtube is normally blocked: allowed for two hours, then "block it for 30 minutes" after all.
  await call('plugin_adguard_services', { action: 'allow', target: 'TV dnevna', services: ['youtube'], minutes: 120 });
  const res = await call('plugin_adguard_services', { action: 'block', target: 'TV dnevna', services: ['youtube'], minutes: 30 });
  assert.deepEqual(client('TV dnevna').blocked_services, ['youtube']);
  assert.equal(res.revertsAt, null, 'blocked is its normal setting: nothing left to undo');
  assert.deepEqual(state.get('pending'), []);
});

test('a newer temporary change takes only its own services out of an older undo', async () => {
  const { call, state } = loadTools();
  await call('plugin_adguard_services', { action: 'block', target: 'Android box', services: ['tiktok'] });
  await call('plugin_adguard_services', { action: 'allow', target: 'Android box', services: ['youtube', 'tiktok'], minutes: 30 });
  await call('plugin_adguard_services', { action: 'allow', target: 'Android box', services: ['youtube'], minutes: 90 });
  const pending = state.get('pending').sort((x, y) => x.at - y.at);
  assert.deepEqual(pending.map((p) => p.block), [['tiktok'], ['youtube']], 'tiktok keeps its own undo');
  assert.ok(pending[0].at < Date.now() + 31 * 60_000);
  assert.ok(pending[1].at > Date.now() + 80 * 60_000);

  // The first undo runs alone: tiktok is blocked again, youtube stays allowed until its own time.
  expire(state, (p) => p.block.includes('tiktok'));
  await call('plugin_adguard_stats');
  assert.deepEqual(client('Android box').blocked_services, ['tiktok']);
  assert.deepEqual(state.get('pending').map((p) => p.block), [['youtube']]);
});

test('two overdue undos for one device are both applied', async () => {
  const { call, state } = loadTools();
  await call('plugin_adguard_services', { action: 'block', target: 'Android box', services: ['tiktok'] });
  await call('plugin_adguard_services', { action: 'allow', target: 'Android box', services: ['tiktok'], minutes: 30 });
  await call('plugin_adguard_services', { action: 'allow', target: 'Android box', services: ['youtube'], minutes: 90 });
  assert.equal(state.get('pending').length, 2);
  expire(state);
  await call('plugin_adguard_stats');
  assert.deepEqual(client('Android box').blocked_services, ['tiktok', 'youtube']);
  assert.deepEqual(state.get('pending'), []);
});

test('a permanent change settles a pending undo for the same service', async () => {
  const { call, state } = loadTools();
  // "Block tiktok for an hour", then "block tiktok" for good: the hour must not unblock it.
  await call('plugin_adguard_services', { action: 'block', target: 'TV dnevna', services: ['tiktok', 'roblox'], minutes: 60 });
  await call('plugin_adguard_services', { action: 'block', target: 'TV dnevna', services: ['tiktok'] });
  assert.deepEqual(state.get('pending').map((p) => p.allow), [['roblox']]);
  expire(state);
  await call('plugin_adguard_stats');
  assert.deepEqual(client('TV dnevna').blocked_services, ['tiktok', 'youtube']);
});

test('renaming a device renames it inside its pending undo', async () => {
  const { call, state } = loadTools();
  await call('plugin_adguard_services', { action: 'allow', target: 'TV dnevna', services: ['youtube'], minutes: 30 });
  await call('plugin_adguard_name_device', { id: 'TV dnevna', name: 'TV' });
  assert.deepEqual(state.get('pending').map((p) => p.client), ['TV']);
  expire(state);
  await call('plugin_adguard_stats');
  assert.deepEqual(client('TV').blocked_services, ['youtube']);
  assert.deepEqual(state.get('pending'), []);
});

test('an undo whose device is gone from AdGuard is kept and reported, then runs when the device is back', async () => {
  const { call, state, pages, briefs } = loadTools();
  await call('plugin_adguard_services', { action: 'allow', target: 'Android box', services: ['youtube'], minutes: 30 });
  const box = client('Android box');
  ag.clients = ag.clients.filter((c) => c !== box); // renamed or removed in AdGuard's own pages
  expire(state);

  const res = await call('plugin_adguard_devices');
  assert.equal(state.get('pending').length, 1, 'not counted as done');
  assert.equal(res.temporaryChanges.length, 1);
  assert.deepEqual([res.temporaryChanges[0].device, res.temporaryChanges[0].blockAgain], ['Android box', ['youtube']]);
  assert.match(res.temporaryChanges[0].problem, /not found in AdGuard/);

  const { blocks } = await pages.get('adguard').render();
  const item = blockAfter(blocks, 'Temporary changes').items[0];
  assert.match(item.subtitle, /not found in AdGuard/);
  assert.equal(item.tone, 'error');
  const drop = blocks.filter((b) => b.type === 'actions').flatMap((b) => b.buttons).find((b) => b.args?.action === 'cancel_undo');
  assert.deepEqual([drop.tool, drop.args.target], ['plugin_adguard_services', 'Android box']);
  assert.ok((await briefs.get('network').render()).some((l) => /Android box: not found in AdGuard/.test(l)));

  // The device is back under its name: the waiting undo runs.
  ag.clients.push(box);
  const again = await call('plugin_adguard_devices');
  assert.deepEqual(client('Android box').blocked_services, ['youtube']);
  assert.deepEqual(again.temporaryChanges, []);
  assert.deepEqual(state.get('pending'), []);
});

test('cancel_undo drops a pending undo and leaves AdGuard as it is', async () => {
  const { call, state } = loadTools();
  await call('plugin_adguard_group', { group: 'djeca', add: ['TV dnevna', 'Android box'] });
  await call('plugin_adguard_services', { action: 'allow', target: 'djeca', services: ['youtube'], minutes: 30 });
  ag.requests.length = 0;
  let res = await call('plugin_adguard_services', { action: 'cancel_undo', target: 'tv dnevna' });
  assert.deepEqual(res.cancelled.map((c) => [c.device, c.blockAgain]), [['TV dnevna', ['youtube']]]);
  assert.deepEqual(state.get('pending').map((p) => p.client), ['Android box']);
  res = await call('plugin_adguard_services', { action: 'cancel_undo', target: 'djeca' });
  assert.deepEqual(res.cancelled.map((c) => c.device), ['Android box']);
  assert.deepEqual(state.get('pending'), []);
  assert.deepEqual(ag.requests, [], 'nothing was sent to AdGuard');
  assert.deepEqual(client('TV dnevna').blocked_services, []);
  await assert.rejects(call('plugin_adguard_services', { action: 'cancel_undo', target: 'TV dnevna' }), /no temporary change is waiting/);
  await assert.rejects(call('plugin_adguard_services', { action: 'cancel_undo' }), /target is required/);
});

test('pending undos written by the previous version are read and rewritten in the current shape', async () => {
  const state = memoryStore();
  state.set('pending', [
    { id: 'TV dnevna|youtube|1', client: 'TV dnevna', services: ['youtube'], action: 'allow', at: Date.now() + 3_600_000 },
    { id: 'Android box|youtube,tiktok|2', client: 'Android box', services: ['youtube', 'tiktok'], action: 'block', at: Date.now() - 1 },
  ]);
  client('Android box').blocked_services = []; // the previous version had allowed both for a while
  const { call } = loadTools({ state });
  assert.deepEqual(state.get('pending').map((p) => [p.id, p.client, p.block, p.allow, 'services' in p || 'action' in p]), [
    ['TV dnevna|youtube|1', 'TV dnevna', [], ['youtube'], false],
    ['Android box|youtube,tiktok|2', 'Android box', ['youtube', 'tiktok'], [], false],
  ]);
  const res = await call('plugin_adguard_devices');
  assert.deepEqual(client('Android box').blocked_services, ['tiktok', 'youtube'], 'the overdue old undo ran');
  assert.deepEqual(res.temporaryChanges.map((t) => [t.device, t.allowAgain]), [['TV dnevna', ['youtube']]]);
  // A newer change still takes its service out of the old entry.
  await call('plugin_adguard_services', { action: 'block', target: 'TV dnevna', services: ['youtube'] });
  assert.deepEqual(state.get('pending'), []);
});

test('permanent block adds services and turns off global service settings', async () => {
  const { call, state } = loadTools();
  await call('plugin_adguard_services', { action: 'block', target: '192.168.50.22', services: ['tiktok', 'roblox'] });
  assert.deepEqual(client('Android box').blocked_services, ['roblox', 'tiktok', 'youtube']);
  assert.equal(client('Android box').use_global_blocked_services, false);
  assert.equal(state.get('pending'), null);
});

test('unknown services and targets fail with a useful message', async () => {
  const { call } = loadTools();
  await assert.rejects(call('plugin_adguard_services', { action: 'block', target: 'TV dnevna', services: ['myspace'] }), /unknown service "myspace"/);
  await assert.rejects(call('plugin_adguard_services', { action: 'block', target: 'kuhinja', services: ['youtube'] }), /Known: TV dnevna, Android box/);
  const list = await call('plugin_adguard_services', { action: 'list' });
  assert.ok(list.services.some((s) => s.id === 'youtube'));
});

test('schedule writes AdGuard pause windows in ms and can be cleared', async () => {
  const { call } = loadTools();
  const res = await call('plugin_adguard_schedule', {
    target: 'TV dnevna',
    windows: [
      { days: 'pon-pet', from: '17:00', to: '19:00' },
      { days: 'vikend', from: '10', to: '20h' },
    ],
  });
  const sched = client('TV dnevna').blocked_services_schedule;
  assert.equal(sched.time_zone, 'Europe/Berlin');
  assert.deepEqual(sched.mon, { start: 17 * 3_600_000, end: 19 * 3_600_000 });
  assert.deepEqual(sched.sun, { start: 10 * 3_600_000, end: 20 * 3_600_000 });
  assert.equal(res.allowedWindows.length, 7);
  await call('plugin_adguard_schedule', { target: 'TV dnevna', clear: true });
  assert.deepEqual(client('TV dnevna').blocked_services_schedule, { time_zone: 'Europe/Berlin' });
  await assert.rejects(call('plugin_adguard_schedule', { target: 'TV dnevna', windows: [{ days: 'mon', from: '19:00', to: '17:00' }] }), /ends before/);
});

test('activity summarises sites per device and lists blocked requests', async () => {
  const { call } = loadTools();
  const res = await call('plugin_adguard_activity', { target: 'TV dnevna' });
  assert.equal(res.entriesRead, 3);
  assert.equal(res.blocked, 2);
  assert.deepEqual(res.topSites[0], { site: 'youtube.com', requests: 1, blocked: 1 });
  assert.equal(res.latestBlocked[0].device, 'TV dnevna');
  const all = await call('plugin_adguard_activity', {});
  assert.equal(all.entriesRead, 4);
});

test('stats maps busiest IPs to device names', async () => {
  const { call } = loadTools();
  const res = await call('plugin_adguard_stats');
  assert.equal(res.requests, 4);
  assert.deepEqual(res.topDevices[0], { device: 'TV dnevna', ip: '192.168.50.21', requests: 3 });
  assert.equal(res.topDevices[1].device, '192.168.50.23');
});

test('site rules for a device, for everyone, and removal keep other rules intact', async () => {
  const { call } = loadTools();
  await call('plugin_adguard_site', { domain: 'https://www.Roblox.com/games', action: 'block', target: 'TV dnevna' });
  assert.deepEqual(ag.rules, ['||ads.example.org^', "||roblox.com^$client='TV dnevna'"]);
  await call('plugin_adguard_site', { domain: 'roblox.com', action: 'allow' });
  assert.deepEqual(ag.rules, ['||ads.example.org^', "||roblox.com^$client='TV dnevna'", '@@||roblox.com^'], 'the rule for everyone does not replace the one for the TV');
  let res = await call('plugin_adguard_site', { domain: 'roblox.com', action: 'remove' });
  assert.deepEqual(res.removed, ['@@||roblox.com^']);
  assert.deepEqual(res.otherRules, ["||roblox.com^$client='TV dnevna'"]);
  res = await call('plugin_adguard_site', { domain: 'roblox.com', action: 'remove', target: 'TV dnevna' });
  assert.deepEqual(res.removed, ["||roblox.com^$client='TV dnevna'"]);
  assert.deepEqual(ag.rules, ['||ads.example.org^']);
});

test('site rules for different devices and groups live side by side; hand-written rules are never touched', async () => {
  const { call } = loadTools();
  await call('plugin_adguard_group', { group: 'djeca', add: ['TV dnevna', 'Android box'] });
  const byHand = ['||roblox.com^$important', '||roblox.com^$client=192.168.50.21', '||roblox.com.example^'];
  ag.rules.push(...byHand);
  await call('plugin_adguard_site', { domain: 'roblox.com', action: 'block', target: 'TV dnevna' });
  await call('plugin_adguard_site', { domain: 'roblox.com', action: 'block', target: 'Android box' });
  await call('plugin_adguard_site', { domain: 'roblox.com', action: 'allow', target: 'djeca' });
  await call('plugin_adguard_site', { domain: 'roblox.com', action: 'block' });
  assert.deepEqual(ag.rules, [
    '||ads.example.org^',
    ...byHand,
    "||roblox.com^$client='TV dnevna'",
    "||roblox.com^$client='Android box'",
    "@@||roblox.com^$client='TV dnevna'|'Android box'",
    '||roblox.com^',
  ]);

  // A new rule for one target replaces that target's rule only.
  let res = await call('plugin_adguard_site', { domain: 'roblox.com', action: 'allow', target: 'TV dnevna' });
  assert.deepEqual(res.removed, ["||roblox.com^$client='TV dnevna'"]);
  assert.equal(res.rule, "@@||roblox.com^$client='TV dnevna'");
  assert.equal(ag.rules.filter((r) => r.includes('roblox.com^')).length, 2 + 4, 'two by hand, four from the plugin');

  // remove honours the target; the group is the same set whatever the order of its members.
  res = await call('plugin_adguard_site', { domain: 'roblox.com', action: 'remove', target: 'Android box' });
  assert.deepEqual(res.removed, ["||roblox.com^$client='Android box'"]);
  await call('plugin_adguard_group', { group: 'djeca', remove: ['TV dnevna'] });
  await call('plugin_adguard_group', { group: 'djeca', add: ['TV dnevna'] });
  res = await call('plugin_adguard_site', { domain: 'roblox.com', action: 'remove', target: 'djeca' });
  assert.deepEqual(res.removed, ["@@||roblox.com^$client='TV dnevna'|'Android box'"]);
  res = await call('plugin_adguard_site', { domain: 'roblox.com', action: 'remove' });
  assert.deepEqual(res.removed, ['||roblox.com^']);
  assert.deepEqual(ag.rules, ['||ads.example.org^', ...byHand, "@@||roblox.com^$client='TV dnevna'"]);

  // Nothing to remove: nothing is written.
  ag.requests.length = 0;
  res = await call('plugin_adguard_site', { domain: 'roblox.com', action: 'remove' });
  assert.deepEqual(res.removed, []);
  assert.ok(!ag.requests.includes('POST /control/filtering/set_rules'));
  await assert.rejects(call('plugin_adguard_site', { domain: 'roblox.com', action: 'unblock' }), /action must be block, allow or remove/);
});

test('DNS rewrite for one device, kept apart from site rules, and removal', async () => {
  const { call } = loadTools();
  await call('plugin_adguard_site', { domain: 'lbsg.net', action: 'block' });
  const res = await call('plugin_adguard_rewrite', { domain: 'lbsg.net', to: '192.168.50.100', action: 'add', target: 'TV dnevna' });
  assert.equal(res.rule, "||lbsg.net^$dnsrewrite=192.168.50.100,client='TV dnevna'");
  assert.deepEqual(ag.rules, ['||ads.example.org^', '||lbsg.net^', "||lbsg.net^$dnsrewrite=192.168.50.100,client='TV dnevna'"]);
  // Changing the site rule leaves the rewrite alone, and vice versa.
  await call('plugin_adguard_site', { domain: 'lbsg.net', action: 'remove' });
  assert.deepEqual(ag.rules, ['||ads.example.org^', "||lbsg.net^$dnsrewrite=192.168.50.100,client='TV dnevna'"]);
  await call('plugin_adguard_rewrite', { domain: 'lbsg.net', action: 'remove', target: 'TV dnevna' });
  assert.deepEqual(ag.rules, ['||ads.example.org^']);
  await assert.rejects(call('plugin_adguard_rewrite', { domain: 'lbsg.net', to: '300.1.1.1', action: 'add' }), /not an IPv4 address/);
});

test('rewrites for different devices live side by side; hand-written ones are never touched', async () => {
  const { call } = loadTools();
  const byHand = ['||lbsg.net^$dnsrewrite=NOERROR;A;10.9.9.9', '||lbsg.net^$dnsrewrite=10.9.9.9,important'];
  ag.rules.push(...byHand);
  await call('plugin_adguard_rewrite', { domain: 'lbsg.net', to: '192.168.50.100', action: 'add', target: 'TV dnevna' });
  await call('plugin_adguard_rewrite', { domain: 'lbsg.net', to: '192.168.50.100', action: 'add', target: 'Android box' });
  await call('plugin_adguard_rewrite', { domain: 'lbsg.net', to: '10.0.0.5', action: 'add' });
  assert.deepEqual(ag.rules, [
    '||ads.example.org^',
    ...byHand,
    "||lbsg.net^$dnsrewrite=192.168.50.100,client='TV dnevna'",
    "||lbsg.net^$dnsrewrite=192.168.50.100,client='Android box'",
    '||lbsg.net^$dnsrewrite=10.0.0.5',
  ]);

  // Another address for one device replaces that device's rewrite only.
  let res = await call('plugin_adguard_rewrite', { domain: 'lbsg.net', to: '10.0.0.6', action: 'add', target: 'TV dnevna' });
  assert.deepEqual(res.removed, ["||lbsg.net^$dnsrewrite=192.168.50.100,client='TV dnevna'"]);
  assert.equal(res.otherRules.length, 2);

  // remove honours the target; without one only the rewrite for everyone goes.
  res = await call('plugin_adguard_rewrite', { domain: 'lbsg.net', action: 'remove', target: 'Android box' });
  assert.deepEqual(res.removed, ["||lbsg.net^$dnsrewrite=192.168.50.100,client='Android box'"]);
  res = await call('plugin_adguard_rewrite', { domain: 'lbsg.net', action: 'remove' });
  assert.deepEqual(res.removed, ['||lbsg.net^$dnsrewrite=10.0.0.5']);
  assert.deepEqual(ag.rules, ['||ads.example.org^', ...byHand, "||lbsg.net^$dnsrewrite=10.0.0.6,client='TV dnevna'"]);
});

test('a device name with a quote or a backslash round-trips through a rule', async () => {
  const { call } = loadTools();
  await call('plugin_adguard_name_device', { id: 'Android box', name: "Kid's \\ box" });
  await call('plugin_adguard_site', { domain: 'roblox.com', action: 'block', target: "Kid's" });
  assert.deepEqual(ag.rules, ['||ads.example.org^', "||roblox.com^$client='Kid\\'s \\\\ box'"]);
  const res = await call('plugin_adguard_site', { domain: 'roblox.com', action: 'remove', target: "Kid's" });
  assert.equal(res.removed.length, 1);
  assert.deepEqual(ag.rules, ['||ads.example.org^']);
});

test('rewrite points only at private addresses unless the server allows others', async () => {
  const { call } = loadTools();
  for (const to of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.1.1', '127.0.0.1']) {
    await assert.rejects(call('plugin_adguard_rewrite', { domain: 'example.org', to, action: 'add' }), /outside the private ranges/);
  }
  await assert.rejects(call('plugin_adguard_rewrite', { domain: 'example.org', to: '010.1.1.1', action: 'add' }), /not an IPv4 address/);
  await assert.rejects(call('plugin_adguard_rewrite', { domain: 'example.org', to: '10.0.0.5', action: 'replace' }), /action must be add or remove/);
  assert.deepEqual(ag.requests, [], 'nothing was sent to AdGuard');
  assert.deepEqual(ag.rules, ['||ads.example.org^']);

  for (const to of ['10.0.0.5', '172.16.0.1', '172.31.255.254', '100.64.0.1', '192.168.50.100']) {
    const res = await call('plugin_adguard_rewrite', { domain: 'example.org', to, action: 'add' });
    assert.equal(res.rule, `||example.org^$dnsrewrite=${to}`);
  }

  assert.equal(adguardConfigFromEnv({}).allowPublicRewrite, false);
  process.env.SHINOBI_ADGUARD_ALLOW_PUBLIC_REWRITE = '1';
  try {
    const res = await call('plugin_adguard_rewrite', { domain: 'example.org', to: '8.8.8.8', action: 'add' });
    assert.equal(res.rule, '||example.org^$dnsrewrite=8.8.8.8');
  } finally {
    delete process.env.SHINOBI_ADGUARD_ALLOW_PUBLIC_REWRITE;
  }
});

test('pausing protection needs minutes between 1 and 1440 and is refused before AdGuard is called', async () => {
  const { call } = loadTools();
  for (const minutes of [undefined, 0, 1441, '10', Number.NaN, Infinity]) {
    await assert.rejects(call('plugin_adguard_protection', { enabled: false, minutes }), /minutes must be a number between 1 and 1440/);
  }
  await assert.rejects(call('plugin_adguard_protection', { enabled: 'false', minutes: 10 }), /enabled must be true or false/);
  await assert.rejects(call('plugin_adguard_protection', {}), /enabled must be true or false/);
  assert.deepEqual(ag.requests, [], 'nothing was sent to AdGuard');
  assert.equal(ag.protection, true);

  const res = await call('plugin_adguard_protection', { enabled: false, minutes: 1440 });
  assert.equal(ag.protectionDuration, 1440 * 60_000);
  assert.equal(res.resumesInMinutes, 1440);
});

test('minutes of a temporary change are checked before anything is sent to AdGuard', async () => {
  const { call, state } = loadTools();
  const change = { action: 'allow', target: 'TV dnevna', services: ['youtube'] };
  for (const minutes of [0, -5, 43_201, '30', Number.NaN, Infinity]) {
    await assert.rejects(call('plugin_adguard_services', { ...change, minutes }), /minutes must be a number between 1 and 43200/);
  }
  await assert.rejects(call('plugin_adguard_services', { ...change, until: '25:00' }), /out of range/);
  await assert.rejects(call('plugin_adguard_services', { ...change, action: 'unblock' }), /action must be block, allow, list or cancel_undo/);
  assert.deepEqual(ag.requests, [], 'nothing was sent to AdGuard');
  assert.deepEqual(client('TV dnevna').blocked_services, ['youtube']);
  assert.equal(state.get('pending'), null);

  const res = await call('plugin_adguard_services', { ...change, minutes: 43_200 });
  assert.deepEqual(client('TV dnevna').blocked_services, []);
  assert.ok(Date.parse(res.revertsAt) > Date.now() + 29 * 86_400_000);
});

test('group and day names that collide with Object.prototype are plain names', async () => {
  const { call } = loadTools();
  const res = await call('plugin_adguard_group', { group: 'constructor', add: ['TV dnevna'] });
  assert.deepEqual(res.groups.constructor, ['TV dnevna']);
  await assert.rejects(call('plugin_adguard_group', { group: '__proto__', add: ['TV dnevna'] }), /cannot be a group name/);
  assert.throws(() => parseDays('constructor'), /unknown day/);
});

test('protection pause sends a duration in ms', async () => {
  const { call } = loadTools();
  const res = await call('plugin_adguard_protection', { enabled: false, minutes: 10 });
  assert.equal(ag.protection, false);
  assert.equal(ag.protectionDuration, 600_000);
  assert.equal(res.resumesInMinutes, 10);
  await call('plugin_adguard_protection', { enabled: true });
  assert.equal(ag.protection, true);
});

test('wrong password and missing URL give clear errors', async () => {
  const { call } = loadTools();
  process.env.SHINOBI_ADGUARD_PASSWORD = 'nope';
  await assert.rejects(call('plugin_adguard_stats'), /login rejected/);
  delete process.env.SHINOBI_ADGUARD_URL;
  await assert.rejects(call('plugin_adguard_stats'), /SHINOBI_ADGUARD_URL is not set/);
});

test('an unreachable AdGuard rejects instead of hanging', async () => {
  const { call } = loadTools();
  process.env.SHINOBI_ADGUARD_URL = 'http://127.0.0.1:1';
  await assert.rejects(call('plugin_adguard_stats'), /cannot reach/);
});

test('temporary changes need the host state store; permanent ones do not', async () => {
  const { call } = loadTools({ state: null });
  await call('plugin_adguard_services', { action: 'block', target: 'TV dnevna', services: ['tiktok'] });
  await assert.rejects(call('plugin_adguard_services', { action: 'allow', target: 'TV dnevna', services: ['youtube'], minutes: 5 }), /state store/);
});

test('msUntil counts to the next wall-clock time in the given zone', () => {
  const now = new Date('2026-11-18T16:30:00Z'); // 17:30 in Berlin (CET)
  assert.equal(msUntil('19:00', now, 'Europe/Berlin'), 90 * 60_000);
  assert.equal(msUntil('17:00', now, 'Europe/Berlin'), (24 * 60 - 30) * 60_000, 'a past time means tomorrow');
  assert.equal(msUntil('19h', now, 'UTC'), 150 * 60_000);
  assert.throws(() => msUntil('25:00', now, 'UTC'), /out of range/);
});

test('msUntil is right across a change of clocks', () => {
  const at = (now, until, zone = 'Europe/Berlin') => new Date(Date.parse(now) + msUntil(until, new Date(now), zone)).toISOString();
  // 2027-03-28, 02:00 becomes 03:00: from 20:00 to 08:00 is 11 hours that night, not 12
  assert.equal(at('2027-03-27T19:00:00Z', '08:00'), '2027-03-28T06:00:00.000Z');
  // 2026-10-25, 03:00 becomes 02:00: the same evening is 13 hours long
  assert.equal(at('2026-10-24T18:00:00Z', '08:00'), '2026-10-25T07:00:00.000Z');
  // a time the clocks skip is taken as that much later (02:30 → 03:30)
  assert.equal(at('2027-03-27T23:00:00Z', '02:30'), '2027-03-28T01:30:00.000Z');
  // a time that comes twice: the first one, or the second when the first has passed
  assert.equal(at('2026-10-24T23:00:00Z', '02:30'), '2026-10-25T00:30:00.000Z');
  assert.equal(at('2026-10-25T00:45:00Z', '02:30'), '2026-10-25T01:30:00.000Z');
  assert.equal(at('2026-10-25T01:45:00Z', '02:30'), '2026-10-26T01:30:00.000Z');
  // other zones, other rules
  assert.equal(at('2027-03-14T04:00:00Z', '07:00', 'America/New_York'), '2027-03-14T11:00:00.000Z');
  assert.equal(at('2026-11-26T16:30:00Z', '24:00'), '2026-11-26T23:00:00.000Z');
});

const manyDevices = (count) => {
  for (let i = 0; i < count; i++) {
    ag.clients.push({ name: `Device ${i}`, ids: [`192.168.50.${100 + i}`], use_global_settings: true, use_global_blocked_services: false, blocked_services: [], blocked_services_schedule: { time_zone: 'Local' }, filtering_enabled: true, tags: [], upstreams: [] });
  }
};

test('last seen is asked for several devices at a time and kept between page refreshes', async () => {
  manyDevices(12);
  ag.slow = () => 25;
  const { call, pages } = loadTools();
  const { blocks } = await pages.get('adguard').render();
  assert.equal(blocks.find((b) => b.type === 'table').rows.length, 14);
  assert.equal(ag.searches.length, 14, 'one search per device');
  assert.ok(ag.mostRunning > 1 && ag.mostRunning <= lookups.parallel, `searches running at once: ${ag.mostRunning}`);
  // the page refreshes every 30 seconds and the tool asks the same thing: the answers are kept
  await pages.get('adguard').render();
  const res = await call('plugin_adguard_devices');
  assert.equal(ag.searches.length, 14);
  assert.ok(res.devices[0].lastSeen);
  assert.equal(res.devices[1].lastSeen, null);
  assert.equal(res.lastSeenUnknown, undefined);
});

test('a slow AdGuard does not hold the page up: an unknown last-seen time fills in later', async () => {
  const usual = { ...lookups };
  lookups.budgetMs = 150;
  try {
    ag.slow = (id) => (id === '192.168.50.22' ? 1000 : 0);
    const { call, pages } = loadTools();
    const lastSeenRow = async (name) => (await pages.get('adguard').render()).blocks.find((b) => b.type === 'table').rows.find((r) => r[0] === name)[4];
    const started = Date.now();
    const { blocks } = await pages.get('adguard').render();
    assert.ok(Date.now() - started < 900, 'the page did not wait for the slow search');
    const rows = blocks.find((b) => b.type === 'table').rows;
    assert.match(rows.find((r) => r[0] === 'TV dnevna')[4], /^\d\d:\d\d$/);
    assert.equal(rows.find((r) => r[0] === 'Android box')[4], '…', 'not known yet is not "never"');
    assert.ok(blocks.some((b) => b.type === 'text' && /has not answered about this device yet/.test(b.text)));
    // the tool says the same: unknown, and not counted as silent
    const res = await call('plugin_adguard_devices');
    assert.deepEqual(res.lastSeenUnknown, ['Android box']);
    assert.ok(!('lastSeen' in res.devices[1]));
    assert.deepEqual(res.silentForADay, []);
    assert.match(res.hint, /did not answer in time about: Android box/);
    // the search went on in the background: its answer is there for the next look
    await new Promise((r) => setTimeout(r, 1200));
    const searches = ag.searches.length;
    assert.equal(await lastSeenRow('Android box'), 'never ⚠');
    assert.equal(ag.searches.length, searches, 'and it is not asked again');
  } finally {
    Object.assign(lookups, usual);
  }
});

test('parseDays understands ranges, aliases and Croatian names', () => {
  assert.deepEqual(parseDays('mon-fri'), ['mon', 'tue', 'wed', 'thu', 'fri']);
  assert.deepEqual(parseDays('pon-pet'), ['mon', 'tue', 'wed', 'thu', 'fri']);
  assert.deepEqual(parseDays('vikend'), ['sat', 'sun']);
  assert.deepEqual(parseDays('fri-mon'), ['fri', 'sat', 'sun', 'mon']);
  assert.equal(parseDays('daily').length, 7);
  assert.deepEqual(parseDays('sub, ned'), ['sat', 'sun']);
  assert.throws(() => parseDays('someday'), /unknown day/);
});

test('helpers: fold, normalizeDomain, describeSchedule, config', () => {
  assert.equal(fold('Đurđa Čačić'), 'durda cacic');
  assert.equal(normalizeDomain('HTTPS://www.YouTube.com/watch?v=1'), 'youtube.com');
  assert.throws(() => normalizeDomain('not a domain'), /not a domain/);
  assert.deepEqual(describeSchedule({ time_zone: 'UTC', mon: { start: 0, end: 3_600_000 } }), ['mon 00:00-01:00']);
  assert.equal(adguardConfigFromEnv({ SHINOBI_ADGUARD_URL: 'http://x/ ' }).url, 'http://x');
});

test('dashboard page shows groups, one-tap buttons on own tools, temporary changes and silent devices', async () => {
  const { call, pages, names } = loadTools();
  await call('plugin_adguard_group', { group: 'djeca', add: ['TV dnevna', 'Android box'] });
  await call('plugin_adguard_services', { action: 'allow', target: 'Android box', services: ['youtube'], until: '19:00' });
  const { blocks, refreshSeconds } = await pages.get('adguard').render();
  assert.equal(refreshSeconds, 30);
  const stats = blocks.find((b) => b.type === 'stats');
  assert.equal(stats.items.find((i) => i.label === 'Protection').value, 'On');
  const buttons = blocks.filter((b) => b.type === 'actions').flatMap((b) => b.buttons);
  assert.ok(buttons.every((b) => names.includes(b.tool)), 'every button targets an adguard tool');
  const allow = buttons.find((b) => b.label === 'Allow youtube 1 h');
  assert.deepEqual(allow.args, { action: 'allow', target: 'djeca', services: ['youtube'], minutes: 60 });
  assert.ok(blocks.some((b) => b.type === 'heading' && b.text === 'Group: djeca'));
  const temp = blocks.filter((b) => b.type === 'list')[1];
  assert.equal(temp.items.length, 1);
  assert.match(temp.items[0].subtitle, /^blocked again at 19:00$/);
  const table = blocks.find((b) => b.type === 'table');
  assert.equal(table.rows.length, 2);
  assert.equal(table.rows.find((r) => r[0] === 'Android box')[4], 'never ⚠');
});

test('morning brief section: network numbers, busiest device and temporary changes', async () => {
  const { call, briefs } = loadTools();
  await call('plugin_adguard_services', { action: 'allow', target: 'Android box', services: ['youtube'], until: '19:00' });
  const lines = await briefs.get('network').render();
  assert.match(lines[0], /^🛡️ Network: 4 requests, \d+% blocked · busiest TV dnevna$/);
  assert.equal(lines[1], '⏳ Android box: youtube allowed until 19:00');
});

test('hosts without registerPage still load every tool', () => {
  const { names, pages } = loadTools({ pages: false });
  assert.equal(names.length, 10);
  assert.equal(pages.size, 0);
});

// ---- the contract with the host ----------------------------------------------
// Shinobi checks every call against the tool's inputSchema before the handler
// runs, also for the buttons of the page. These tests stay last: they also look
// at every page the tests above rendered and at every argument their handlers read.

test('every page action and notification action satisfies its tool\'s input schema', async () => {
  const { call, pages, tools } = loadTools();
  const labels = async () => (await pages.get('adguard').render()).blocks.filter((b) => b.type === 'actions').flatMap((b) => b.buttons.map((x) => x.label));
  // nothing set up: filtering on, no group
  assert.deepEqual(await labels(), ['Pause filtering 10 min']);
  // a group with two services blocked in it
  await call('plugin_adguard_group', { group: 'djeca', add: ['TV dnevna', 'Android box'] });
  await call('plugin_adguard_services', { action: 'block', target: 'Android box', services: ['tiktok'] });
  assert.deepEqual(await labels(), ['Pause filtering 10 min', 'Allow tiktok 1 h', 'Allow youtube 1 h', 'Block tiktok now', 'Block youtube now']);
  // filtering paused
  await call('plugin_adguard_protection', { enabled: false, minutes: 10 });
  assert.ok((await labels()).includes('Resume filtering'));
  // an undo whose device AdGuard no longer knows
  await call('plugin_adguard_services', { action: 'allow', target: 'Android box', services: ['youtube'], minutes: 60 });
  client('Android box').name = 'Renamed in AdGuard';
  assert.ok((await labels()).includes('Drop the undo for Android box'));

  // Every tool the page has a button for was seen (the plugin sends no notifications).
  assert.deepEqual([...new Set(pageActions.map((a) => a.tool))].sort(), ['plugin_adguard_protection', 'plugin_adguard_services']);
  assert.deepEqual([...new Set(pageActions.filter((a) => a.tool === 'plugin_adguard_services').map((a) => a.args.action))].sort(), ['allow', 'block', 'cancel_undo']);
  assert.deepEqual(problemsWith(pageActions, tools), []);
  // The check is the host's: a button with an argument the schema does not know would do nothing.
  assert.match(checkArgs(tools.get('plugin_adguard_services').inputSchema, { action: 'allow', device: 'TV dnevna' }).error, /unknown argument 'device'/);
  assert.match(checkArgs(tools.get('plugin_adguard_protection').inputSchema, { enabled: false, minutes: 0 }).error, /argument 'minutes' must be at least 1/);
});

test('no handler reads an argument its schema does not declare', () => {
  const { tools } = loadTools();
  assert.ok(argumentReads.size >= 8, 'the tests above called the tools');
  assert.deepEqual(undeclaredReads(argumentReads, tools), []);
});
