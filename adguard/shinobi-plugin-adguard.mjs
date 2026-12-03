// shinobi-plugin-adguard — run a home AdGuard Home by voice.
//
// Install: drop this single file into the Shinobi plugins directory
// (~/.shinobi/plugins/, or /data/plugins in the Docker image) and restart.
// Zero runtime dependencies: it talks to AdGuard Home's own REST API (the one
// its web UI uses) with the built-in fetch.
//
// "Let the kids watch YouTube until 19:00", "block TikTok on the kids' PC",
// "what has the TV been doing today", "pause ad blocking for 10 minutes".
// AdGuard owns the rules; the plugin turns requests into API calls, keeps
// device groups ("kids") and undoes temporary changes on time.
//
// Connection (read from the host process environment at call time):
//   SHINOBI_ADGUARD_URL       AdGuard Home web address, e.g. http://192.168.50.100
//   SHINOBI_ADGUARD_USER      AdGuard admin user
//   SHINOBI_ADGUARD_PASSWORD  AdGuard admin password
//   SHINOBI_ADGUARD_TZ        IANA time zone for "until 19:00" and schedules
//                             (default: TZ, then the process zone)
//   SHINOBI_ADGUARD_ALLOW_PUBLIC_REWRITE
//                             set to 1 to let plugin_adguard_rewrite point a
//                             domain at any address (default: private ranges
//                             only)

const TIMEOUT_MS = 8000;
const MAX_TEMP_MINUTES = 43_200; // 30 days: the longest temporary block/allow
const MAX_PAUSE_MINUTES = 1440; // 24 h: the longest pause of all filtering
const GROUPS_KEY = 'groups';
const PENDING_KEY = 'pending';
const RETRY_MS = 60_000;
const LOST_RETRY_MS = 3_600_000; // an undo whose device AdGuard no longer knows is tried again hourly
const TIMER_SLACK_MS = 1000;
const MAX_TIMER_MS = 2_000_000_000; // setTimeout limit is ~24.8 days
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_MS = 86_400_000;

/**
 * "Last seen" is one query-log search per device. They run a few at a time,
 * for no longer than `budgetMs` in all (a page must render within 10 seconds),
 * and an answer is kept for `ttlMs`.
 */
export const lookups = { parallel: 6, budgetMs: 4000, ttlMs: 60_000 };

// ---- config & HTTP ----------------------------------------------------------

export function adguardConfigFromEnv(env = process.env) {
  const url = (env.SHINOBI_ADGUARD_URL || '').trim().replace(/\/+$/, '');
  return {
    url,
    user: env.SHINOBI_ADGUARD_USER || '',
    password: env.SHINOBI_ADGUARD_PASSWORD || '',
    timeZone: env.SHINOBI_ADGUARD_TZ || env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    allowPublicRewrite: env.SHINOBI_ADGUARD_ALLOW_PUBLIC_REWRITE === '1',
  };
}

export class AdguardError extends Error {
  constructor(message) {
    super(`adguard: ${message}`);
    this.name = 'AdguardError';
  }
}

export function makeClient(config, fetchImpl = globalThis.fetch) {
  if (!config.url) throw new AdguardError('SHINOBI_ADGUARD_URL is not set');
  const headers = { Accept: 'application/json' };
  if (config.user || config.password) {
    headers.Authorization = 'Basic ' + Buffer.from(`${config.user}:${config.password}`).toString('base64');
  }
  async function request(method, path, body) {
    let res;
    try {
      res = await fetchImpl(config.url + path, {
        method,
        headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new AdguardError(`cannot reach ${config.url} (${err instanceof Error ? err.message : String(err)})`);
    }
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new AdguardError('login rejected: check SHINOBI_ADGUARD_USER / SHINOBI_ADGUARD_PASSWORD');
    if (!res.ok) throw new AdguardError(`${method} ${path} → ${res.status} ${text.slice(0, 200).trim()}`);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return {
    get: (path) => request('GET', path),
    post: (path, body) => request('POST', path, body ?? {}),
  };
}

// ---- pure helpers -----------------------------------------------------------

/** Lowercase, strip diacritics: "Dječje računalo" matches "djecje racunalo". */
export function fold(text) {
  return String(text)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

function parseClock(text) {
  const m = /^(\d{1,2})(?:[:.h](\d{2}))?h?$/.exec(String(text).trim().toLowerCase());
  if (!m) throw new AdguardError(`time "${text}" is not HH:MM`);
  const h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (h > 24 || min > 59 || (h === 24 && min > 0)) throw new AdguardError(`time "${text}" is out of range`);
  return h * 60 + min;
}

/** What the wall clock of a time zone shows at an instant, as if those fields were UTC (ms). */
function wallClock(ms, timeZone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, Number(x.value)]),
  );
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/**
 * The instants at which the wall clock of `timeZone` reads `wall` (wall-clock
 * fields as if UTC, whole minutes), earliest first. One on a normal day; two
 * on the night the clocks go back; on the night they go forward, a time they
 * skip is taken as that much later (02:30 becomes 03:30).
 */
function instantsOf(wall, timeZone) {
  const offset = (ms) => wallClock(ms, timeZone) - Math.floor(ms / 1000) * 1000;
  // The offsets a day before and a day after stand on both sides of any change of clocks.
  const candidates = [...new Set([wall - offset(wall - DAY_MS), wall - offset(wall + DAY_MS)])].sort((x, y) => x - y);
  const exact = candidates.filter((c) => wallClock(c, timeZone) === wall);
  return exact.length ? exact : [candidates.at(-1)];
}

/**
 * Milliseconds from `now` until the wall clock of `timeZone` next reads
 * `until` ("19:00"). The instant is worked out, not the difference of two
 * clock readings, so it is right across a change of clocks too.
 */
export function msUntil(until, now, timeZone) {
  const target = parseClock(until);
  const from = now.getTime();
  const today = new Date(wallClock(from, timeZone));
  for (let day = 0; day <= 2; day++) {
    const wall = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + day, 0, target);
    for (const at of instantsOf(wall, timeZone)) if (at > from) return at - from;
  }
  throw new AdguardError(`cannot find the next "${until}" in ${timeZone}`);
}

/** Parse "mon-fri", "weekend", "daily", "sat,sun", "pon-pet" into AdGuard day keys. */
export function parseDays(spec) {
  const alias = {
    daily: DAYS, everyday: DAYS, all: DAYS, svaki: DAYS, svakodnevno: DAYS,
    weekdays: ['mon', 'tue', 'wed', 'thu', 'fri'], workdays: ['mon', 'tue', 'wed', 'thu', 'fri'], radnim: ['mon', 'tue', 'wed', 'thu', 'fri'],
    weekend: ['sat', 'sun'], vikend: ['sat', 'sun'],
  };
  const hr = { pon: 'mon', uto: 'tue', sri: 'wed', cet: 'thu', pet: 'fri', sub: 'sat', ned: 'sun' };
  const order = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const key = (t) => {
    const s = fold(t).slice(0, 3);
    if (order.includes(s)) return s;
    if (Object.hasOwn(hr, s)) return hr[s];
    throw new AdguardError(`unknown day "${t}"`);
  };
  const out = new Set();
  for (const raw of String(spec).split(/[,\s]+/).filter(Boolean)) {
    const word = fold(raw);
    if (Object.hasOwn(alias, word)) {
      alias[word].forEach((d) => out.add(d));
    } else if (word.includes('-')) {
      const [a, b] = word.split('-').map(key);
      let i = order.indexOf(a);
      for (let n = 0; n < 7; n++) {
        out.add(order[i]);
        if (order[i] === b) break;
        i = (i + 1) % 7;
      }
    } else {
      out.add(key(word));
    }
  }
  if (out.size === 0) throw new AdguardError('no days given');
  return [...out];
}

function clientRuleModifier(names) {
  return names.map((n) => `'${n.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`).join('|');
}

/** The client names in a modifier written by clientRuleModifier, or null when `text` is anything else. */
export function parseClientModifier(text) {
  const names = [];
  let i = 0;
  for (;;) {
    if (text[i] !== "'") return null;
    let name = '';
    for (i += 1; text[i] !== "'"; i += 1) {
      if (text[i] === '\\') i += 1;
      if (i >= text.length) return null; // no closing quote
      name += text[i];
    }
    names.push(name);
    i += 1;
    if (i === text.length) return names;
    if (text[i] !== '|') return null;
    i += 1;
  }
}

/**
 * The clients a site rule written by this plugin for `domain` applies to
 * ([] = everyone), or null when `rule` is not one of them: another domain, a
 * DNS rewrite, or a rule somebody wrote by hand with other modifiers.
 */
export function siteRuleClients(rule, domain) {
  const head = `||${domain}^`;
  const body = rule.startsWith('@@') ? rule.slice(2) : rule;
  if (!body.startsWith(head)) return null;
  const rest = body.slice(head.length);
  if (rest === '') return [];
  return rest.startsWith('$client=') ? parseClientModifier(rest.slice('$client='.length)) : null;
}

/** The same for a DNS rewrite written by this plugin: `||domain^$dnsrewrite=<IPv4>[,client=…]`. */
export function rewriteRuleClients(rule, domain) {
  const head = `||${domain}^$dnsrewrite=`;
  if (!rule.startsWith(head)) return null;
  const rest = rule.slice(head.length);
  const comma = rest.indexOf(',');
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(comma < 0 ? rest : rest.slice(0, comma))) return null;
  if (comma < 0) return [];
  const tail = rest.slice(comma + 1);
  return tail.startsWith('client=') ? parseClientModifier(tail.slice('client='.length)) : null;
}

/** True when a rule's clients (null = not our rule) are exactly `names`, in any order. */
const sameClients = (clients, names) => clients !== null && clients.length === names.length && names.every((n) => clients.includes(n));

/**
 * A pending undo in the current shape: at `at`, block the `block` services of
 * `client` again and allow the `allow` ones again. Earlier versions stored
 * `{ services, action }` (apply `action` to `services` at `at`), which is the
 * same thing said differently: such an entry is read as the current shape.
 * Anything that is not an undo gives null.
 */
export function toUndo(p) {
  if (!p || typeof p !== 'object' || typeof p.client !== 'string' || !Number.isFinite(p.at)) return null;
  const { services, action, ...rest } = p;
  const list = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []);
  const current = Array.isArray(p.block) || Array.isArray(p.allow);
  return {
    ...rest,
    id: typeof p.id === 'string' ? p.id : `${p.client}|${p.at}`,
    block: current ? list(p.block) : action === 'block' ? list(services) : [],
    allow: current ? list(p.allow) : action === 'allow' ? list(services) : [],
  };
}

const readUndos = (list) => (Array.isArray(list) ? list : []).map(toUndo).filter(Boolean);

/** `undos` without `ids` in the undos of one device; an undo left with nothing to do is dropped. */
function withoutServices(undos, client, ids) {
  return undos.flatMap((p) => {
    if (p.client !== client) return [p];
    const block = p.block.filter((s) => !ids.includes(s));
    const allow = p.allow.filter((s) => !ids.includes(s));
    return block.length || allow.length ? [{ ...p, block, allow }] : [];
  });
}

const UNDO_LOST =
  'device not found in AdGuard (renamed or removed there): this undo is waiting. Give the device its old name back and it runs, ' +
  'or drop it with plugin_adguard_services action "cancel_undo".';

export function normalizeDomain(domain) {
  const d = String(domain).trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) throw new AdguardError(`"${domain}" is not a domain`);
  return d;
}

/**
 * A dotted IPv4 address as four numbers, or null. Leading zeros ("010.1.1.1")
 * are refused: resolvers disagree on what they mean.
 */
export function parseIpv4(text) {
  const octets = String(text ?? '').trim().split('.');
  if (octets.length !== 4 || !octets.every((o) => /^(0|[1-9]\d{0,2})$/.test(o) && Number(o) <= 255)) return null;
  return octets.map(Number);
}

/** 10/8, 172.16/12, 192.168/16 and the shared range 100.64/10 (CGNAT, mesh VPNs). */
export function isPrivateIpv4([a, b]) {
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** `value` as minutes within [1, max], or a clear error. Checked here: the input schema only describes the tool. */
function minutesArg(value, max, what) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > max) {
    throw new AdguardError(`${what} must be a number between 1 and ${max}`);
  }
  return value;
}

function baseDomain(host) {
  const parts = host.replace(/\.$/, '').split('.');
  return parts.length <= 2 ? parts.join('.') : parts.slice(-2).join('.');
}

// ---- plugin -----------------------------------------------------------------

export default function register(registry) {
  const store = registry.state;
  const config = () => adguardConfigFromEnv();
  const api = () => makeClient(config());
  const groups = () => (store ? store.get(GROUPS_KEY) ?? {} : {});
  /** The pending undos, always in the current shape (see toUndo). */
  const pending = () => (store ? readUndos(store.get(PENDING_KEY)) : []);
  const updatePending = (fn) => store.update(PENDING_KEY, (list) => fn(readUndos(list)));
  const isLost = (undo, clients) => !clients.some((c) => c.name === undo.client);
  const requireStore = () => {
    if (!store) throw new Error('this Shinobi host has no plugin state store (needs Shinobi >= 0.3.2)');
    return store;
  };

  async function clientsData(a) {
    const data = (await a.get('/control/clients')) ?? {};
    return { clients: data.clients ?? [], auto: data.auto_clients ?? [] };
  }

  /**
   * When each named device last asked AdGuard anything: its first id → ISO
   * time, or null when the query log holds nothing from it. A device AdGuard
   * did not answer about in time is not in the map (see `lookups`); its search
   * goes on in the background and the answer is there for the next call.
   */
  const seen = new Map(); // device id → { at, time }
  async function lastSeenOf(a, clients) {
    const started = Date.now();
    const out = new Map();
    const todo = [];
    for (const id of new Set(clients.map((c) => (c.ids ?? [])[0]).filter(Boolean))) {
      const kept = seen.get(id);
      if (kept && started - kept.at < lookups.ttlMs) out.set(id, kept.time);
      else todo.push(id);
    }
    if (todo.length === 0) return out;
    let next = 0;
    const worker = async () => {
      while (next < todo.length && Date.now() - started < lookups.budgetMs) {
        const id = todo[next++];
        try {
          const log = await a.get(`/control/querylog?limit=1&search=${encodeURIComponent(id)}`);
          const time = log?.data?.[0]?.time ?? null;
          seen.set(id, { at: Date.now(), time });
          out.set(id, time);
        } catch {
          /* not known this time */
        }
      }
    };
    let timer;
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(lookups.parallel, todo.length) }, worker)),
      new Promise((resolve) => {
        timer = setTimeout(resolve, lookups.budgetMs);
      }),
    ]);
    clearTimeout(timer);
    return new Map(out); // what is known now; a late answer no longer changes it
  }

  /** Resolve a device name, IP or group name to persistent AdGuard clients. */
  function resolveTarget(target, clients) {
    const want = fold(target);
    const grp = Object.entries(groups()).find(([name]) => fold(name) === want);
    if (grp) {
      const members = grp[1].map((m) => clients.find((c) => fold(c.name) === fold(m))).filter(Boolean);
      if (members.length === 0) throw new AdguardError(`group "${grp[0]}" has no devices that exist in AdGuard`);
      return { kind: 'group', name: grp[0], clients: members };
    }
    const byId = clients.filter((c) => (c.ids ?? []).some((id) => fold(id) === want));
    if (byId.length) return { kind: 'device', name: byId[0].name, clients: byId.slice(0, 1) };
    const exact = clients.filter((c) => fold(c.name) === want);
    if (exact.length) return { kind: 'device', name: exact[0].name, clients: exact.slice(0, 1) };
    const partial = clients.filter((c) => fold(c.name).includes(want));
    if (partial.length === 1) return { kind: 'device', name: partial[0].name, clients: partial };
    const known = [...Object.keys(groups()), ...clients.map((c) => c.name)];
    throw new AdguardError(
      partial.length > 1
        ? `"${target}" matches several devices: ${partial.map((c) => c.name).join(', ')}`
        : `no device or group "${target}". Known: ${known.join(', ') || 'none yet; name devices with plugin_adguard_name_device'}`,
    );
  }

  async function updateClient(a, client, mutate) {
    const data = structuredClone(client);
    mutate(data);
    await a.post('/control/clients/update', { name: client.name, data });
    return data;
  }

  async function serviceCatalog(a) {
    let data;
    try {
      data = await a.get('/control/blocked_services/all');
    } catch {
      data = await a.get('/control/blocked_services/services');
    }
    const list = Array.isArray(data) ? data.map((id) => ({ id, name: id })) : (data?.blocked_services ?? []);
    return list.map((s) => ({ id: s.id, name: s.name ?? s.id }));
  }

  function resolveServices(requested, catalog) {
    return requested.map((r) => {
      const want = fold(r).replace(/\s+/g, '');
      const hit = catalog.find((s) => fold(s.id) === want || fold(s.name).replace(/\s+/g, '') === want);
      if (!hit) throw new AdguardError(`unknown service "${r}". Call plugin_adguard_devices or ask for the service list (plugin_adguard_services with action "list").`);
      return hit.id;
    });
  }

  function applyServices(client, ids, action) {
    const current = new Set(client.blocked_services ?? []);
    for (const id of ids) action === 'block' ? current.add(id) : current.delete(id);
    client.use_global_blocked_services = false;
    client.blocked_services = [...current].sort();
  }

  // -- temporary changes: undo on time, survive restarts --------------------
  //
  // A temporary change lies on top of a device's normal setting. Its undo says
  // what to put back: the services to block again and the ones to allow again.
  // Only what the change really altered is in it, so a service that was already
  // blocked stays blocked, and one that was not blocked stays that way.

  /** Put back what the undos of one device say. */
  function restoreServices(client, undos) {
    const current = new Set(client.blocked_services ?? []);
    for (const p of undos) {
      for (const id of p.block) current.add(id);
      for (const id of p.allow) current.delete(id);
    }
    client.use_global_blocked_services = false;
    client.blocked_services = [...current].sort();
  }

  const timers = new Map();

  async function runDue(slackMs = 0) {
    if (!store) return;
    // Timers can fire a millisecond before Date.now() reaches their deadline;
    // the timer path passes some slack so its own entry is never skipped.
    const now = Date.now() + slackMs;
    const due = pending()
      .filter((p) => p.at <= now)
      .sort((x, y) => x.at - y.at);
    if (due.length === 0) return;
    const a = api();
    const { clients } = await clientsData(a);
    const done = new Set();
    const lost = new Set();
    // One update per device: two undos for the same device must not overwrite each other.
    for (const name of new Set(due.map((p) => p.client))) {
      const mine = due.filter((p) => p.client === name);
      const client = clients.find((c) => c.name === name);
      if (!client) {
        // Renamed or removed in AdGuard itself. The undo stays and is reported; it is never counted as done.
        for (const p of mine) if (!p.missing) lost.add(p.id);
        continue;
      }
      await updateClient(a, client, (c) => restoreServices(c, mine));
      for (const p of mine) done.add(p.id);
    }
    if (done.size === 0 && lost.size === 0) return;
    updatePending((list) => list.filter((p) => !done.has(p.id)).map((p) => (lost.has(p.id) ? { ...p, missing: true } : p)));
  }

  function arm(entry) {
    clearTimeout(timers.get(entry.id));
    const delay = Math.min(Math.max(entry.at - Date.now(), 0), MAX_TIMER_MS);
    const t = setTimeout(async () => {
      timers.delete(entry.id);
      try {
        await runDue(TIMER_SLACK_MS);
      } catch {
        /* AdGuard unreachable: retried below */
      }
      // Still pending (AdGuard was down, the entry moved later, or its device is gone): try again.
      const still = pending().find((p) => p.id === entry.id);
      if (still) arm({ ...still, at: Math.max(still.at, Date.now() + (still.missing ? LOST_RETRY_MS : RETRY_MS)) });
    }, delay);
    t.unref?.();
    timers.set(entry.id, t);
  }

  // Undos written by an earlier version are rewritten in the current shape,
  // then the timers left by a previous run are armed again (Shinobi restarted mid-window).
  if (store) {
    const stored = store.get(PENDING_KEY);
    if (Array.isArray(stored) && stored.some((p) => !Array.isArray(p?.block) || !Array.isArray(p?.allow))) updatePending((list) => list);
    for (const p of pending()) arm(p);
  }

  /** The pending undos as a tool result, soonest first; `problem` is set when AdGuard no longer knows the device. */
  const describeUndos = (clients) =>
    pending()
      .sort((x, y) => x.at - y.at)
      .map((p) => ({
        device: p.client,
        blockAgain: p.block,
        allowAgain: p.allow,
        at: new Date(p.at).toISOString(),
        ...(isLost(p, clients) ? { problem: UNDO_LOST } : {}),
      }));

  /** Drop the pending undos of a device or of every device in a group. AdGuard is not touched. */
  function cancelUndo(target) {
    const grp = Object.entries(groups()).find(([name]) => fold(name) === fold(target));
    const names = (grp ? grp[1] : [target]).map(fold);
    const hit = (p) => names.includes(fold(p.client));
    const cancelled = pending().filter(hit);
    if (cancelled.length === 0) throw new AdguardError(`no temporary change is waiting for "${target}"`);
    updatePending((list) => list.filter((p) => !hit(p)));
    return {
      cancelled: cancelled.map((p) => ({ device: p.client, blockAgain: p.block, allowAgain: p.allow, at: new Date(p.at).toISOString() })),
      note: 'Nothing was changed in AdGuard: the blocks of that device stay as they are now.',
    };
  }

  /**
   * Every tool runs overdue undos first, so a missed timer never leaves a rule
   * stuck. `check` validates the arguments before anything is sent to AdGuard;
   * what it returns is handed to `fn` as its third argument.
   */
  const withAdguard = (fn, check) => async (args) => {
    const input = args ?? {};
    const checked = check ? check(input) : undefined;
    try {
      await runDue();
    } catch {
      /* reported by the call below if AdGuard is really down */
    }
    return fn(input, api(), checked);
  };

  // -- tools ----------------------------------------------------------------

  registry.registerTool({
    name: 'plugin_adguard_devices',
    description:
      'List the home network as AdGuard Home sees it: named devices (with their blocked services, allowed-time schedule and when they last asked AdGuard anything), device groups such as "djeca"/"kids", unnamed devices that are active, and the temporary changes still running (what is blocked or allowed again, and when; `problem` marks an undo whose device AdGuard no longer knows). A named device silent for a long time is probably not using AdGuard as its DNS any more. Call this first to learn device and group names.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: withAdguard(async (_args, a) => {
      const { clients, auto } = await clientsData(a);
      const seenAt = await lastSeenOf(a, clients);
      const unknown = [];
      const named = clients.map((c) => {
        const id = (c.ids ?? [])[0];
        // null = AdGuard has no query from it; left out = AdGuard did not answer in time.
        const known = !id || seenAt.has(id);
        if (!known) unknown.push(c.name);
        return {
          name: c.name,
          ids: c.ids ?? [],
          blockedServices: c.use_global_blocked_services ? '(global settings)' : (c.blocked_services ?? []),
          allowedWindows: describeSchedule(c.blocked_services_schedule),
          ...(known ? { lastSeen: (id && seenAt.get(id)) || null } : {}),
        };
      });
      const knownIds = new Set(clients.flatMap((c) => (c.ids ?? []).map(fold)));
      const stats = (await a.get('/control/stats').catch(() => null)) ?? {};
      const activeIps = (stats.top_clients ?? []).flatMap((o) => Object.entries(o)).map(([ip, count]) => ({ ip, count }));
      const unnamed = [];
      for (const { ip, count } of activeIps) {
        if (knownIds.has(fold(ip))) continue;
        const hint = auto.find((x) => x.ip === ip);
        unnamed.push({ ip, queries: count, hostname: hint?.name || null });
      }
      for (const x of auto) {
        if (!knownIds.has(fold(x.ip)) && !unnamed.some((u) => u.ip === x.ip)) unnamed.push({ ip: x.ip, queries: 0, hostname: x.name || null, source: x.source });
      }
      const dayAgo = Date.now() - DAY_MS;
      const silent = named.filter((n) => 'lastSeen' in n && (!n.lastSeen || Date.parse(n.lastSeen) < dayAgo)).map((n) => n.name);
      const hints = [];
      if (silent.length) {
        hints.push(`No DNS queries for 24 h from: ${silent.join(', ')}. Either switched off, or their DNS no longer points at AdGuard (e.g. after joining another Wi-Fi network).`);
      }
      if (unknown.length) hints.push(`AdGuard did not answer in time about: ${unknown.join(', ')}. Their last-seen time is unknown, not "never": ask again in a moment.`);
      return {
        devices: named,
        groups: groups(),
        unnamed,
        temporaryChanges: describeUndos(clients),
        silentForADay: silent,
        ...(unknown.length ? { lastSeenUnknown: unknown } : {}),
        hint: hints.length ? hints.join(' ') : undefined,
      };
    }),
  });

  registry.registerTool({
    name: 'plugin_adguard_name_device',
    description:
      'Give a device a friendly name in AdGuard ("the one on 192.168.50.21 is the living-room TV"). Creates the device, or renames it if that IP/MAC/name already belongs to one. Names are what every other tool and group uses.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'IP address, MAC address or current name of the device' },
        name: { type: 'string', description: 'Friendly name, e.g. "TV dnevna", "Djecji PC"' },
      },
      required: ['id', 'name'],
      additionalProperties: false,
    },
    handler: withAdguard(async (args, a) => {
      const name = String(args.name).trim();
      const id = String(args.id).trim();
      if (!name || !id) throw new AdguardError('id and name are required');
      const { clients } = await clientsData(a);
      const existing = clients.find((c) => fold(c.name) === fold(id) || (c.ids ?? []).some((x) => fold(x) === fold(id)));
      if (existing) {
        await updateClient(a, existing, (c) => {
          c.name = name;
        });
        if (store) {
          store.update(GROUPS_KEY, (g) => {
            const out = g ?? {};
            for (const k of Object.keys(out)) out[k] = out[k].map((m) => (m === existing.name ? name : m));
            return out;
          });
          // A pending undo follows the device to its new name.
          if (pending().some((p) => p.client === existing.name)) {
            updatePending((list) =>
              list.map((p) => {
                if (p.client !== existing.name) return p;
                const { missing: _wasLost, ...rest } = p;
                return { ...rest, client: name };
              }),
            );
          }
        }
        return { renamed: true, from: existing.name, name, ids: existing.ids };
      }
      await a.post('/control/clients/add', {
        name,
        ids: [id],
        use_global_settings: true,
        filtering_enabled: true,
        parental_enabled: false,
        safebrowsing_enabled: false,
        use_global_blocked_services: true,
        blocked_services: [],
        tags: [],
        upstreams: [],
      });
      return { created: true, name, ids: [id] };
    }),
  });

  registry.registerTool({
    name: 'plugin_adguard_group',
    description:
      'Manage device groups kept by this plugin, e.g. "djeca" = kids PC + PS5 + TV + Android box, so one request ("block YouTube for the kids") covers them all. Add or remove device names, or delete the group. Returns all groups.',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string' },
        add: { type: 'array', items: { type: 'string' }, description: 'Device names to add' },
        remove: { type: 'array', items: { type: 'string' }, description: 'Device names to remove' },
        delete: { type: 'boolean', description: 'Delete the whole group' },
      },
      required: ['group'],
      additionalProperties: false,
    },
    handler: withAdguard(async (args, a) => {
      const s = requireStore();
      const { clients } = await clientsData(a);
      const toNames = (list) =>
        (list ?? []).map((n) => {
          const r = resolveTarget(n, clients);
          if (r.kind !== 'device') throw new AdguardError(`"${n}" is a group; groups cannot contain groups`);
          return r.name;
        });
      const add = toNames(args.add);
      const remove = toNames(args.remove);
      const next = s.update(GROUPS_KEY, (g) => {
        const out = g ?? {};
        const key = Object.keys(out).find((k) => fold(k) === fold(args.group)) ?? String(args.group).trim();
        if (key === '__proto__') throw new AdguardError('"__proto__" cannot be a group name');
        if (args.delete) {
          delete out[key];
          return out;
        }
        const members = new Set(Object.hasOwn(out, key) ? out[key] : []);
        add.forEach((n) => members.add(n));
        remove.forEach((n) => members.delete(n));
        out[key] = [...members];
        return out;
      });
      return { groups: next };
    }),
  });

  /** plugin_adguard_services arguments → how long the change lasts (null = permanent). */
  const checkServices = (args) => {
    if (args.action === 'list') return { durationMs: null };
    if (args.action === 'cancel_undo') {
      if (!args.target) throw new AdguardError('target is required');
      requireStore();
      return { durationMs: null };
    }
    if (args.action !== 'block' && args.action !== 'allow') throw new AdguardError('action must be block, allow, list or cancel_undo');
    if (!args.target || !Array.isArray(args.services) || args.services.length === 0) {
      throw new AdguardError('target and services are required');
    }
    const minutes = args.minutes === undefined || args.minutes === null ? null : minutesArg(args.minutes, MAX_TEMP_MINUTES, 'minutes');
    let durationMs = null;
    if (args.until) durationMs = msUntil(args.until, new Date(), config().timeZone);
    else if (minutes !== null) durationMs = Math.round(minutes * 60_000);
    if (durationMs !== null) requireStore();
    return { durationMs };
  };

  registry.registerTool({
    name: 'plugin_adguard_services',
    description:
      'Block or allow services (youtube, tiktok, instagram, roblox, fortnite, netflix, …) for a device or group. Give `minutes` (1–43200, i.e. up to 30 days) or `until` ("19:00", local time) to make it temporary: "let the kids watch YouTube until 19:00" = action allow, target djeca, services [youtube], until 19:00 — the plugin puts the block back by itself at 19:00, even across restarts. When the time is up it puts back only what the change altered: a service that was already blocked stays blocked, one that was not blocked stays allowed (the result says so in `note`). Without a duration the change is permanent. action "list" returns the service names AdGuard knows. action "cancel_undo" with a target drops the pending undo of that device or group and leaves its blocks as they are now.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['block', 'allow', 'list', 'cancel_undo'] },
        target: { type: 'string', description: 'Device name, IP or group' },
        services: { type: 'array', items: { type: 'string' } },
        minutes: { type: 'number', minimum: 1, maximum: MAX_TEMP_MINUTES },
        until: { type: 'string', description: 'Local wall-clock time HH:MM' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    handler: withAdguard(async (args, a, { durationMs }) => {
      if (args.action === 'cancel_undo') return cancelUndo(args.target);
      const catalog = await serviceCatalog(a);
      if (args.action === 'list') return { services: catalog };
      const ids = resolveServices(args.services, catalog);
      const { clients } = await clientsData(a);
      const target = resolveTarget(args.target, clients);
      const blocking = args.action === 'block';
      const at = durationMs === null ? null : Date.now() + durationMs;

      const results = [];
      const notes = [];
      for (const client of target.clients) {
        // The normal setting of each service: what an older temporary change
        // was going to put back, else what is set right now.
        const older = pending().filter((p) => p.client === client.name);
        const blockedNow = new Set(client.blocked_services ?? []);
        const normallyBlocked = (id) => (older.some((p) => p.block.includes(id)) ? true : older.some((p) => p.allow.includes(id)) ? false : blockedNow.has(id));
        // Only these are really changed by a temporary change, so only these are put back.
        const altered = ids.filter((id) => normallyBlocked(id) !== blocking);

        const data = await updateClient(a, client, (c) => applyServices(c, ids, args.action));
        const undo =
          at !== null && altered.length
            ? { id: `${client.name}|${at}|${Math.random().toString(36).slice(2, 8)}`, client: client.name, at, block: blocking ? [] : altered, allow: blocking ? altered : [] }
            : null;
        // This call now decides these services on this device: an older undo keeps
        // the services it does not touch, never the ones named here.
        if (undo || older.some((p) => [...p.block, ...p.allow].some((s) => ids.includes(s)))) {
          updatePending((list) => [...withoutServices(list, client.name, ids), ...(undo ? [undo] : [])]);
        }
        if (undo) arm(undo);

        const result = { device: client.name, blockedServices: data.blocked_services };
        if (at !== null) {
          result.blockAgain = undo?.block ?? [];
          result.allowAgain = undo?.allow ?? [];
          const same = ids.filter((id) => !altered.includes(id));
          if (same.length) {
            notes.push(`${client.name}: ${same.join(', ')} is ${blocking ? 'blocked' : 'allowed'} there anyway, so it stays ${blocking ? 'blocked' : 'allowed'} afterwards.`);
          }
        }
        results.push(result);
      }
      const reverts = results.some((r) => r.blockAgain?.length || r.allowAgain?.length);
      return {
        action: args.action,
        target: target.name,
        services: ids,
        devices: results,
        revertsAt: reverts ? new Date(at).toISOString() : null,
        ...(notes.length ? { note: notes.join(' ') } : {}),
        timeZone: config().timeZone,
      };
    }, checkServices),
  });

  registry.registerTool({
    name: 'plugin_adguard_schedule',
    description:
      'Weekly allowed time for a device or group: outside these windows its blocked services stay blocked, inside them they are allowed (AdGuard\'s "pause service blocking" schedule). E.g. "YouTube for the kids only 17-19 on weekdays and 10-20 at weekends" = two windows. One window per day. `clear: true` removes the schedule (services then stay blocked all the time). Make sure the services are blocked with plugin_adguard_services first.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        windows: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              days: { type: 'string', description: 'e.g. "mon-fri", "weekend", "daily", "sat,sun", "pon-pet"' },
              from: { type: 'string', description: 'HH:MM' },
              to: { type: 'string', description: 'HH:MM (24:00 = end of day)' },
            },
            required: ['days', 'from', 'to'],
            additionalProperties: false,
          },
        },
        clear: { type: 'boolean' },
      },
      required: ['target'],
      additionalProperties: false,
    },
    handler: withAdguard(async (args, a) => {
      const tz = config().timeZone;
      const schedule = { time_zone: tz };
      if (!args.clear) {
        if (!Array.isArray(args.windows) || args.windows.length === 0) throw new AdguardError('give windows, or clear: true');
        for (const w of args.windows) {
          const start = parseClock(w.from) * 60_000;
          const end = parseClock(w.to) * 60_000;
          if (end <= start) throw new AdguardError(`window ${w.from}-${w.to} ends before it starts`);
          for (const d of parseDays(w.days)) schedule[d] = { start, end };
        }
      }
      const { clients } = await clientsData(a);
      const target = resolveTarget(args.target, clients);
      for (const client of target.clients) {
        await updateClient(a, client, (c) => {
          c.blocked_services_schedule = schedule;
        });
      }
      return { target: target.name, devices: target.clients.map((c) => c.name), allowedWindows: describeSchedule(schedule) };
    }),
  });

  registry.registerTool({
    name: 'plugin_adguard_activity',
    description:
      'What a device (or group, or the whole house) has been doing: most visited sites from the AdGuard query log, how many requests were blocked and the latest blocked ones. Answers "what was the kids\' PC doing today" or "why does this site not load".',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Device, IP or group; omit for everyone' },
        blockedOnly: { type: 'boolean' },
        limit: { type: 'integer', minimum: 10, maximum: 1000, default: 300, description: 'How many recent log entries to read' },
      },
      additionalProperties: false,
    },
    handler: withAdguard(async (args, a) => {
      const limit = Math.min(Math.max(Number(args.limit) || 300, 10), 1000);
      const status = args.blockedOnly ? '&response_status=blocked' : '';
      let searches = [''];
      let targetName = 'everyone';
      if (args.target) {
        const { clients } = await clientsData(a);
        const target = resolveTarget(args.target, clients);
        targetName = target.name;
        searches = target.clients.map((c) => (c.ids ?? [])[0]).filter(Boolean);
      }
      const entries = [];
      for (const s of searches) {
        const q = s ? `&search=${encodeURIComponent(s)}` : '';
        const log = await a.get(`/control/querylog?limit=${limit}${q}${status}`);
        entries.push(...(log?.data ?? []));
      }
      const isBlocked = (e) => typeof e.reason === 'string' && e.reason.startsWith('Filtered');
      const sites = new Map();
      for (const e of entries) {
        const host = e.question?.name;
        if (!host) continue;
        const key = baseDomain(host);
        const cur = sites.get(key) ?? { site: key, requests: 0, blocked: 0 };
        cur.requests += 1;
        if (isBlocked(e)) cur.blocked += 1;
        sites.set(key, cur);
      }
      const times = entries.map((e) => e.time).filter(Boolean).sort();
      return {
        target: targetName,
        entriesRead: entries.length,
        from: times[0] ?? null,
        to: times[times.length - 1] ?? null,
        blocked: entries.filter(isBlocked).length,
        topSites: [...sites.values()].sort((x, y) => y.requests - x.requests).slice(0, 25),
        latestBlocked: entries
          .filter(isBlocked)
          .slice(0, 10)
          .map((e) => ({ time: e.time, site: e.question?.name, device: e.client_info?.name || e.client, reason: e.reason })),
      };
    }),
  });

  registry.registerTool({
    name: 'plugin_adguard_stats',
    description: 'House-wide AdGuard numbers for its statistics period: total and blocked requests, busiest devices (by name), most blocked and most visited domains.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: withAdguard(async (_args, a) => {
      const s = (await a.get('/control/stats')) ?? {};
      const { clients } = await clientsData(a);
      const nameOf = (ip) => clients.find((c) => (c.ids ?? []).includes(ip))?.name ?? ip;
      const flat = (list) => (list ?? []).flatMap((o) => Object.entries(o));
      return {
        requests: s.num_dns_queries ?? null,
        blocked: s.num_blocked_filtering ?? null,
        periodHours: s.time_units === 'days' ? (s.dns_queries?.length ?? 0) * 24 : (s.dns_queries?.length ?? null),
        topDevices: flat(s.top_clients).slice(0, 10).map(([ip, n]) => ({ device: nameOf(ip), ip, requests: n })),
        topBlocked: flat(s.top_blocked_domains).slice(0, 10).map(([d, n]) => ({ domain: d, count: n })),
        topVisited: flat(s.top_queried_domains).slice(0, 10).map(([d, n]) => ({ domain: d, count: n })),
      };
    }),
  });

  /** The names a rule is written for: the devices behind `target`, or [] for everyone. */
  async function ruleClients(a, target) {
    if (!target) return [];
    const { clients } = await clientsData(a);
    return resolveTarget(target, clients).clients.map((c) => c.name);
  }

  /** plugin_adguard_site arguments → the domain. */
  const checkSite = (args) => {
    const domain = normalizeDomain(args.domain);
    if (!['block', 'allow', 'remove'].includes(args.action)) throw new AdguardError('action must be block, allow or remove');
    return { domain };
  };

  registry.registerTool({
    name: 'plugin_adguard_site',
    description:
      'Block or allow a single website for everyone or for one device/group ("block roblox.com on the kids PC", "unblock this shop, it does not load"). ' +
      'Each target has its own rule: a rule for one device or group never replaces the rule of another, or the one for everyone. ' +
      'action "remove" deletes the plugin\'s rule for that domain and that same target (no target = the rule for everyone); `otherRules` in the result lists the rules other targets still have. ' +
      'Uses AdGuard custom filtering rules; rules written by hand in AdGuard are never touched.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string' },
        action: { type: 'string', enum: ['block', 'allow', 'remove'] },
        target: { type: 'string', description: 'Device or group; omit for everyone' },
      },
      required: ['domain', 'action'],
      additionalProperties: false,
    },
    handler: withAdguard(async (args, a, { domain }) => {
      const names = await ruleClients(a, args.target);
      const status = (await a.get('/control/filtering/status')) ?? {};
      const rules = status.user_rules ?? [];
      // Only the rule this plugin writes for this domain and exactly these clients.
      // Rules of other targets, DNS rewrites (plugin_adguard_rewrite) and anything
      // written by hand stay where they are.
      const mine = (r) => sameClients(siteRuleClients(r, domain), names);
      const removed = rules.filter(mine);
      let kept = rules.filter((r) => !mine(r));
      let added = null;
      if (args.action !== 'remove') {
        added = `${args.action === 'allow' ? '@@' : ''}||${domain}^${names.length ? `$client=${clientRuleModifier(names)}` : ''}`;
        kept = [...kept, added];
      }
      if (added !== null || removed.length) await a.post('/control/filtering/set_rules', { rules: kept });
      const otherRules = kept.filter((r) => r !== added && siteRuleClients(r, domain) !== null);
      return { domain, action: args.action, rule: added, removed, ...(otherRules.length ? { otherRules } : {}) };
    }, checkSite),
  });

  /** plugin_adguard_rewrite arguments → the domain and the address it may point at (null for remove). */
  const checkRewrite = (args) => {
    const domain = normalizeDomain(args.domain);
    if (args.action === 'remove') return { domain, to: null };
    if (args.action !== 'add') throw new AdguardError('action must be add or remove');
    const octets = parseIpv4(args.to);
    if (!octets) throw new AdguardError(`"${args.to ?? ''}" is not an IPv4 address`);
    const to = octets.join('.');
    if (!isPrivateIpv4(octets) && !config().allowPublicRewrite) {
      throw new AdguardError(
        `${to} is outside the private ranges: a rewrite may only point at 10.x.x.x, 172.16–31.x.x, 192.168.x.x or 100.64–127.x.x. ` +
          'The server owner can allow other targets with SHINOBI_ADGUARD_ALLOW_PUBLIC_REWRITE=1.',
      );
    }
    return { domain, to };
  };

  registry.registerTool({
    name: 'plugin_adguard_rewrite',
    description:
      'Point a domain (and its subdomains) at another IPv4 address for everyone or one device/group, e.g. make a Minecraft featured server ' +
      'on the PS5 lead to the home server ("point lbsg.net at 192.168.50.100 for the PS5"). The address must be a private one ' +
      '(10.x, 172.16–31.x, 192.168.x, 100.64–127.x) unless the server owner allowed other targets. Each target has its own rewrite: one for a device or group ' +
      'never replaces the rewrite of another, or the one for everyone. action "remove" deletes the rewrite of that same target (no target = the one for everyone); ' +
      '`otherRules` lists the rewrites other targets still have. Uses AdGuard custom filtering rules with $dnsrewrite; site block/allow rules for the domain ' +
      'and rules written by hand are left alone.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string' },
        to: { type: 'string', description: 'Private IPv4 address the domain should resolve to (required for add)' },
        action: { type: 'string', enum: ['add', 'remove'] },
        target: { type: 'string', description: 'Device or group; omit for everyone' },
      },
      required: ['domain', 'action'],
      additionalProperties: false,
    },
    handler: withAdguard(async (args, a, { domain, to }) => {
      const names = await ruleClients(a, args.target);
      const status = (await a.get('/control/filtering/status')) ?? {};
      const rules = status.user_rules ?? [];
      // Only this plugin's rewrite for this domain and exactly these clients (see plugin_adguard_site).
      const mine = (r) => sameClients(rewriteRuleClients(r, domain), names);
      const removed = rules.filter(mine);
      let kept = rules.filter((r) => !mine(r));
      let added = null;
      if (to !== null) {
        added = `||${domain}^$dnsrewrite=${to}${names.length ? `,client=${clientRuleModifier(names)}` : ''}`;
        kept = [...kept, added];
      }
      if (added !== null || removed.length) await a.post('/control/filtering/set_rules', { rules: kept });
      const otherRules = kept.filter((r) => r !== added && rewriteRuleClients(r, domain) !== null);
      return { domain, action: args.action, rule: added, removed, ...(otherRules.length ? { otherRules } : {}) };
    }, checkRewrite),
  });

  /** plugin_adguard_protection arguments → the request body. Filtering is never switched off without an end. */
  const checkProtection = (args) => {
    if (typeof args.enabled !== 'boolean') throw new AdguardError('enabled must be true or false');
    if (args.enabled) return { enabled: true };
    const minutes = minutesArg(args.minutes, MAX_PAUSE_MINUTES, 'to pause filtering, minutes');
    return { enabled: false, duration: Math.round(minutes * 60_000) };
  };

  registry.registerTool({
    name: 'plugin_adguard_protection',
    description:
      'Turn AdGuard filtering off for a while ("a site does not work, pause ad blocking for 10 minutes") or back on. Pausing affects every device and needs `minutes` (1–1440): filtering comes back on by itself.',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        minutes: { type: 'number', minimum: 1, maximum: MAX_PAUSE_MINUTES, description: 'Required when enabled is false' },
      },
      required: ['enabled'],
      additionalProperties: false,
    },
    handler: withAdguard(async (_args, a, body) => {
      await a.post('/control/protection', body);
      const st = (await a.get('/control/status')) ?? {};
      return { protectionEnabled: st.protection_enabled ?? body.enabled, resumesInMinutes: body.duration ? body.duration / 60_000 : null };
    }, checkProtection),
  });

  // ---- morning brief section (Shinobi >= 0.10.0) ----------------------------

  if (typeof registry.brief === 'function') {
    registry.brief({
      id: 'network',
      order: 30,
      render: async () => {
        try {
          await runDue();
        } catch {
          /* reported below */
        }
        const a = api();
        const tz = config().timeZone;
        const clock = (ms) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
        let stats;
        let status;
        let clients;
        try {
          [stats, status, { clients }] = await Promise.all([a.get('/control/stats'), a.get('/control/status'), clientsData(a)]);
        } catch {
          return '🛡️ AdGuard: not reachable';
        }
        const lines = [];
        if (status?.protection_enabled === false) lines.push('🛡️ AdGuard protection is OFF');
        const total = stats?.num_dns_queries ?? 0;
        const blocked = stats?.num_blocked_filtering ?? 0;
        const top = (stats?.top_clients ?? []).flatMap((o) => Object.entries(o))[0];
        const nameOf = (ip) => clients.find((c) => (c.ids ?? []).includes(ip))?.name ?? ip;
        if (total) {
          const pct = Math.round((blocked / total) * 100);
          lines.push(`🛡️ Network: ${total} requests, ${pct}% blocked${top ? ` · busiest ${nameOf(top[0])}` : ''}`);
        }
        const temp = pending().sort((x, y) => x.at - y.at);
        // An undo that could not run comes first: somebody has to look at it.
        for (const p of temp.filter((x) => isLost(x, clients)).slice(0, 2)) {
          lines.push(`⚠️ ${p.client}: not found in AdGuard, an undo is waiting`);
        }
        for (const p of temp.filter((x) => !isLost(x, clients)).slice(0, 3)) {
          const now = [p.block.length ? `${p.block.join(', ')} allowed` : '', p.allow.length ? `${p.allow.join(', ')} blocked` : ''].filter(Boolean).join(', ');
          lines.push(`⏳ ${p.client}: ${now} until ${clock(p.at)}`);
        }
        return lines.slice(0, 6);
      },
    });
  }

  // ---- dashboard page (Shinobi >= 0.4.0): sidebar → Apps → AdGuard --------

  if (typeof registry.registerPage === 'function') {
    registry.registerPage({
      id: 'adguard',
      title: 'AdGuard',
      icon: 'shield',
      order: 20,
      render: async () => {
        try {
          await runDue();
        } catch {
          /* shown below if AdGuard is really unreachable */
        }
        const a = api();
        const tz = config().timeZone;
        const [{ clients }, stats, status] = await Promise.all([
          clientsData(a),
          a.get('/control/stats').catch(() => null),
          a.get('/control/status').catch(() => null),
        ]);
        const clock = (ms) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
        const blocks = [];

        const total = stats?.num_dns_queries ?? null;
        const blockedCount = stats?.num_blocked_filtering ?? null;
        const on = status?.protection_enabled !== false;
        blocks.push({
          type: 'stats',
          items: [
            { label: 'Protection', value: on ? 'On' : 'Paused', tone: on ? 'ok' : 'warn' },
            { label: 'Requests', value: total ?? '—', hint: 'statistics period' },
            { label: 'Blocked', value: blockedCount ?? '—', hint: total ? `${Math.round(((blockedCount ?? 0) / total) * 100)}%` : undefined },
            { label: 'Named devices', value: clients.length },
          ],
        });
        blocks.push({
          type: 'actions',
          buttons: on
            ? [{ label: 'Pause filtering 10 min', tool: 'plugin_adguard_protection', args: { enabled: false, minutes: 10 }, confirm: 'Turn off ad and site blocking for every device for 10 minutes?' }]
            : [{ label: 'Resume filtering', tool: 'plugin_adguard_protection', args: { enabled: true }, variant: 'primary' }],
        });

        // Groups with one-tap temporary allow for each service blocked in the group.
        for (const [name, members] of Object.entries(groups())) {
          const devs = members.map((m) => clients.find((c) => fold(c.name) === fold(m))).filter(Boolean);
          const svc = [...new Set(devs.flatMap((c) => (c.use_global_blocked_services ? [] : (c.blocked_services ?? []))))].sort();
          blocks.push({ type: 'heading', text: `Group: ${name}` });
          blocks.push({
            type: 'list',
            items: devs.map((c) => ({
              title: c.name,
              subtitle: c.use_global_blocked_services ? 'global settings' : (c.blocked_services ?? []).join(', ') || 'nothing blocked',
            })),
            empty: 'No devices in this group.',
          });
          const buttons = [];
          for (const s of svc.slice(0, 4)) {
            buttons.push({ label: `Allow ${s} 1 h`, tool: 'plugin_adguard_services', args: { action: 'allow', target: name, services: [s], minutes: 60 }, variant: 'primary' });
          }
          for (const s of svc.slice(0, 4)) {
            buttons.push({ label: `Block ${s} now`, tool: 'plugin_adguard_services', args: { action: 'block', target: name, services: [s] } });
          }
          if (buttons.length) blocks.push({ type: 'actions', buttons });
        }

        const temp = pending().sort((x, y) => x.at - y.at);
        blocks.push({ type: 'heading', text: 'Temporary changes' });
        blocks.push({
          type: 'list',
          items: temp.map((p) => {
            const title = `${p.client}: ${[...p.block, ...p.allow].join(', ')}`;
            if (isLost(p, clients)) {
              return { title, subtitle: `device not found in AdGuard — the undo is waiting (it was for ${clock(p.at)})`, badge: 'not applied', tone: 'error' };
            }
            const again =
              p.block.length && p.allow.length
                ? `${p.block.join(', ')} blocked again, ${p.allow.join(', ')} allowed again`
                : p.block.length
                  ? 'blocked again'
                  : 'allowed again';
            return {
              title,
              subtitle: `${again} at ${clock(p.at)}`,
              badge: p.block.length && p.allow.length ? 'temporary' : p.block.length ? 'allowed now' : 'blocked now',
              tone: p.block.length ? 'warn' : 'muted',
            };
          }),
          empty: 'None. Every block is as configured.',
        });
        const lostDevices = [...new Set(temp.filter((p) => isLost(p, clients)).map((p) => p.client))];
        if (lostDevices.length) {
          blocks.push({
            type: 'text',
            tone: 'error',
            text: 'An undo is waiting for a device AdGuard no longer knows (renamed or removed there). Give the device its old name back and the undo runs by itself, or drop the undo here.',
          });
          blocks.push({
            type: 'actions',
            buttons: lostDevices.slice(0, 6).map((name) => ({
              label: `Drop the undo for ${name}`,
              tool: 'plugin_adguard_services',
              args: { action: 'cancel_undo', target: name },
              variant: 'danger',
              confirm: `Drop the pending undo for ${name}? Nothing changes in AdGuard.`,
            })),
          });
        }

        const seenAt = await lastSeenOf(a, clients);
        let waiting = false;
        const rows = clients.map((c) => {
          const id = (c.ids ?? [])[0];
          let last = '';
          if (id && !seenAt.has(id)) {
            last = '…';
            waiting = true;
          } else if (id) {
            const t = seenAt.get(id);
            if (t) last = Date.now() - Date.parse(t) > DAY_MS ? 'over a day ago ⚠' : clock(Date.parse(t));
            else last = 'never ⚠';
          }
          return [
            c.name,
            (c.ids ?? []).join(', '),
            c.use_global_blocked_services ? 'global' : (c.blocked_services ?? []).join(', ') || '—',
            describeSchedule(c.blocked_services_schedule).join('; ') || '—',
            last,
          ];
        });
        blocks.push({ type: 'heading', text: 'Devices' });
        blocks.push({ type: 'table', columns: ['Device', 'IP', 'Blocked', 'Allowed windows', 'Last seen'], rows, empty: 'No named devices yet. Ask Claude to name them.' });
        blocks.push({
          type: 'text',
          text:
            '⚠ = no DNS requests for a day: the device is off, or no longer uses AdGuard as its DNS.' +
            (waiting ? ' … = AdGuard has not answered about this device yet; it fills in on a later refresh.' : ''),
          tone: 'muted',
        });

        return { blocks, refreshSeconds: 30 };
      },
    });
  }
}

export function describeSchedule(schedule) {
  if (!schedule) return [];
  const fmt = (ms) => {
    const m = Math.round(ms / 60_000);
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  };
  return ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    .filter((d) => schedule[d] && schedule[d].end > schedule[d].start)
    .map((d) => `${d} ${fmt(schedule[d].start)}-${fmt(schedule[d].end)}`);
}
