// shinobi-plugin-fitness — "The System".
//
// A bodyweight strength trainer for Shinobi: progression ladders instead of
// heavier weights, a Daily Quest every day, ranks E→S earned at Gates (tests),
// injury-aware substitutions and animated exercise figures on the dashboard.
// State lives in Shinobi's per-plugin store (`registry.state`, key "hunter").
// The plugin returns facts; the LLM talks to the user in their own language.

import { AREAS, BY_ID, EXERCISES, LADDERS, TRACKED_LADDERS, type Area } from './exercises.js';
import { addTreasure, checkRewards, chooseTitle, claimTreasure, removeTreasure, titleName, titleStatus, treasureGoal, treasureProgress, TREASURE_WHEN, weeklyReport } from './journey.js';
import { renderPage } from './page.js';
import { activeToday, endSession, recordSet, restLeft, skipRest, skipStep, startSession, type Readiness } from './session.js';
import {
  activeBonus,
  clearGate,
  completeQuest,
  formatDays,
  hunterLevel,
  logSets,
  logWalk,
  newHunter,
  nextRankNeeds,
  parseDays,
  parseTime,
  PUSH_RETRY_MINUTES,
  questFor,
  reportPain,
  requeuePushes,
  stats,
  streak,
  streakInfo,
  updateProfile,
  weekday,
  xpForLevel,
  type Baseline,
  type ProfilePatch,
  type QuestItem,
} from './rules.js';
import { T } from './text.js';
import {
  BACKUP_KEY,
  CARRYOVER_KEY,
  GATE_TESTS,
  STATE_KEY,
  V1_STATE_KEY,
  type BodyEntry,
  type Carryover,
  type Feel,
  type GateTest,
  type HunterBackup,
  type HunterState,
  type PluginRegistry,
  type PluginStateStore,
  type Push,
  type PushKind,
  type PushTry,
  type Side,
  type TreasureWhen,
} from './types.js';

export interface Clock {
  now(): Date;
}

const PAGE_ID = 'the-system';
const PAGE_URL = `/apps/${PAGE_ID}`;
const WARNING_TIME = '19:30';
/** Sunday, local time: the weekly report. */
const REPORT_TIME = '20:00';

// ---- state of version 1 ---------------------------------------------------------

const inRange = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : undefined;

/** A calendar date that exists, as YYYY-MM-DD. */
const realDate = (d: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const t = Date.parse(`${d}T12:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d;
};

/** The few facts of a version 1 state that mean the same in The System, or null when there are none. */
export function carryoverFromV1(old: unknown): Carryover | null {
  if (!old || typeof old !== 'object') return null;
  const o = old as { missions?: unknown; activeMissionId?: unknown };
  const missions = (Array.isArray(o.missions) ? o.missions : []).filter((m): m is Record<string, unknown> => !!m && typeof m === 'object');
  const mission = missions.find((m) => m.id === o.activeMissionId) ?? missions.at(-1);
  if (!mission) return null;

  const byDate = new Map<string, BodyEntry>();
  for (const w of Array.isArray(mission.weightHistory) ? (mission.weightHistory as Record<string, unknown>[]) : []) {
    const date = String(w?.date ?? '').slice(0, 10);
    const weightKg = inRange(w?.weightKg, 30, 250);
    if (!realDate(date) || weightKg === undefined) continue;
    const waistCm = inRange(w?.waistCm, 40, 200);
    byDate.set(date, waistCm === undefined ? { date, weightKg } : { date, weightKg, waistCm });
  }
  const body = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-300);

  // Version 1 kept one running restriction per joint; "cleared" ones are over.
  const pains: Carryover['pains'] = [];
  const restrictions = (mission.restrictions ?? {}) as Record<string, unknown>;
  for (const [from, area] of [['shoulder', 'shoulder'], ['knee', 'knee'], ['back', 'lower_back']] as const) {
    const r = restrictions[from] as { side?: unknown; status?: unknown; lastPain?: unknown } | undefined;
    const pain = inRange(r?.lastPain, 1, 10);
    if (!r || r.status === 'cleared' || pain === undefined) continue;
    const side: Side = r.side === 'left' || r.side === 'right' ? r.side : 'both';
    pains.push({ area, side, pain: Math.round(pain) });
  }

  const profile = (mission.profile ?? {}) as Record<string, unknown>;
  const carry: Carryover = { body, pains };
  const age = inRange(profile.age, 10, 100);
  if (age !== undefined) carry.age = Math.round(age);
  const heightCm = inRange(profile.heightCm, 100, 230);
  if (heightCm !== undefined) carry.heightCm = heightCm;
  const weightKg = body.at(-1)?.weightKg ?? inRange(profile.weightKg, 30, 250);
  if (weightKg !== undefined) carry.weightKg = weightKg;
  const empty = carry.age === undefined && carry.heightCm === undefined && carry.weightKg === undefined && body.length === 0 && pains.length === 0;
  return empty ? null : carry;
}

/**
 * Version 1 of this plugin kept another kind of state under the key "mission".
 * Its plan does not map onto The System, but a few facts do (see
 * carryoverFromV1): they wait for the Awakening, unless a Hunter already
 * exists. The old key is removed either way, so nothing is left behind.
 */
export function migrateV1(store: PluginStateStore): void {
  const old = store.get<unknown>(V1_STATE_KEY);
  if (old !== null) {
    const hunter = store.get<HunterState>(STATE_KEY);
    if (!hunter || hunter.version !== 2) {
      const carry = carryoverFromV1(old);
      if (carry) store.set(CARRYOVER_KEY, carry);
    }
  }
  // Also when the old value could not be read: the key must not stay behind.
  store.delete(V1_STATE_KEY);
}

// ---- small input helpers ------------------------------------------------------

function optNum(v: unknown, name: string, min: number, max: number): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be a number between ${min} and ${max}`);
  return n;
}

function optBool(v: unknown): boolean | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'boolean') return v;
  return ['true', 'yes', '1', 'on'].includes(String(v).toLowerCase());
}

function optStr(v: unknown, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s ? s.slice(0, max) : undefined;
}

function assertTimeZone(tz: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    throw new Error(`unknown time zone '${tz}' — use an IANA name such as Europe/Berlin`);
  }
}

const AREA_ALIASES: Record<string, Area> = { back: 'lower_back', 'lower back': 'lower_back', lowerback: 'lower_back', shoulders: 'shoulder', knees: 'knee', elbows: 'elbow', wrists: 'wrist', hips: 'hip', ankles: 'ankle' };

function parseArea(v: unknown): Area {
  const s = String(v ?? '').trim().toLowerCase().replace(/-/g, '_');
  const a = (AREAS as string[]).includes(s) ? (s as Area) : AREA_ALIASES[s.replace(/_/g, ' ')] ?? AREA_ALIASES[s];
  if (!a) throw new Error(`area must be one of: ${AREAS.join(', ')}`);
  return a;
}

function parseSide(v: unknown): Side {
  const s = String(v ?? 'both').trim().toLowerCase();
  if (s === 'left' || s === 'right' || s === 'both') return s;
  throw new Error("side must be 'left', 'right' or 'both'");
}

/**
 * The sets of plugin_fitness_log may come one by one, as set1 … set10. The
 * schema and the handler both take the names from here: the host hands a
 * handler only the arguments its schema declares.
 */
const NAMED_SETS = Array.from({ length: 10 }, (_, i) => `set${i + 1}`);

function parseSets(args: Record<string, unknown>): number[] {
  if (Array.isArray(args.sets)) return args.sets.map((n, i) => optNum(n, `set ${i + 1}`, 0, 600) ?? 0);
  const sets: number[] = [];
  NAMED_SETS.forEach((name, i) => {
    const v = optNum(args[name], `set ${i + 1}`, 0, 600);
    if (v !== undefined) sets.push(v);
  });
  return sets;
}

function findExercise(v: unknown): string {
  const s = String(v ?? '').trim().toLowerCase();
  if (BY_ID.has(s)) return s;
  const byName = EXERCISES.find((e) => e.name.toLowerCase() === s || e.id.replace(/_/g, ' ') === s);
  if (byName) return byName.id;
  throw new Error(`unknown exercise '${String(v)}' — call plugin_fitness_exercise without an id for the list`);
}

function localNow(tz: string, now: Date): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '00';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

function hostTimeZone(): string {
  const env = typeof process !== 'undefined' ? process.env.SHINOBI_TIMEZONE : undefined;
  try {
    return assertTimeZone(env || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  } catch {
    return 'UTC';
  }
}

const describeItem = (q: QuestItem): Record<string, unknown> => {
  const ex = BY_ID.get(q.exercise)!;
  return {
    exercise: q.exercise,
    name: q.name,
    ...(q.ladder ? { ladder: q.ladder, level: q.level } : {}),
    prescription: `${q.sets} × ${q.min}-${q.max} ${q.kind === 'hold' ? 'seconds' : 'reps'}${q.perSide ? ' per side' : ''}`,
    today: q.target,
    rest_seconds: q.restSec,
    cues: ex.cues,
    avoid: ex.mistake,
    ...(q.note ? { note: q.note } : {}),
    ...(q.logged ? { logged_today: q.logged } : {}),
  };
};

// ---- plugin ------------------------------------------------------------------

export function registerFitness(registry: PluginRegistry, clock: Clock = { now: () => new Date() }): void {
  const store = registry.state;
  const defaultTz = hostTimeZone();
  migrateV1(store);

  const read = (): HunterState | null => {
    const s = store.get<HunterState>(STATE_KEY);
    return s && s.version === 2 ? s : null;
  };
  const today = (s: HunterState | null): { date: string; time: string } => localNow(s?.profile.timezone ?? defaultTz, clock.now());
  const need = (): HunterState => {
    const s = read();
    if (!s) throw new Error('No Hunter yet. Run plugin_fitness_setup first (or open The System page in the dashboard).');
    return s;
  };
  /** Atomic read-modify-write of the hunter; titles and treasure are checked after every change. */
  const mutate = <R>(fn: (s: HunterState, date: string) => R): R => {
    let out: R | undefined;
    store.update<HunterState>(STATE_KEY, (cur) => {
      if (!cur || cur.version !== 2) throw new Error('No Hunter yet. Run plugin_fitness_setup first.');
      const date = today(cur).date;
      out = fn(cur, date);
      checkRewards(cur, date);
      return cur;
    });
    return out as R;
  };
  const optDate = (v: unknown, s: HunterState): string => {
    if (v === undefined || v === null || v === '') return today(s).date;
    const d = String(v);
    if (!realDate(d)) throw new Error('date must be a real date, YYYY-MM-DD');
    if (d > today(s).date) throw new Error('date cannot be in the future');
    if (d < s.startDate) throw new Error(`date cannot be before the Hunter's first day (${s.startDate})`);
    return d;
  };

  function statusOf(s: HunterState): Record<string, unknown> {
    const { date } = today(s);
    const level = hunterLevel(s.xp);
    const si = streakInfo(s, date);
    return {
      hunter: s.profile.name ?? null,
      title: titleName(s.activeTitle),
      title_bonus: activeBonus(s)?.text ?? null,
      day: Math.round((Date.parse(date) - Date.parse(s.startDate)) / 86_400_000) + 1,
      rank: s.rank,
      level,
      xp: s.xp,
      xp_to_next_level: xpForLevel(level + 1) - s.xp,
      stats: stats(s, date),
      streak_days: si.days,
      streak_shields: si.shields,
      titles_earned: titleStatus(s, date).filter((t) => t.earned).map((t) => t.name),
      treasures: (s.treasures ?? []).filter((t) => !t.claimedAt).map((t) => ({ id: t.id, name: t.name, goal: treasureGoal(t), unlocked: !!t.unlockedAt, ...treasureProgress(s, t, date) })),
      injuries: s.injuries,
      skills: Object.fromEntries(
        TRACKED_LADDERS.map((l) => {
          const levels = LADDERS[l].levels;
          const at = s.levels[l];
          return [l, { current: levels[at], level: at + 1, of: levels.length, next: levels[at + 1] ?? null }];
        }),
      ),
      best: s.best,
      next_gate: s.nextGate,
      next_rank: nextRankNeeds(s),
      profile: { ...s.profile, trainingDays: formatDays(s.profile.trainingDays) },
      recent_events: s.events.slice(-6),
      page: PAGE_URL,
    };
  }

  registry.registerTool({
    name: 'plugin_fitness_setup',
    description:
      'Awaken a Hunter in The System (bodyweight strength training, ranks E→S). Call once with age, height and weight; baseline estimates (push-ups, pull-ups, squats) and any pain are optional. ' +
      'reset: true starts over; only when the user asks for it in so many words. The Hunter it replaces is kept as one backup, and restore: true brings that one back (the current Hunter then becomes the backup).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        age: { type: 'number' },
        height_cm: { type: 'number' },
        weight_kg: { type: 'number' },
        training_days: { description: "e.g. 'mon,wed,fri' or [1,3,5] (0 = Sunday). Default Mon, Wed, Fri.", type: ['string', 'array'] },
        quest_time: { type: 'string', description: 'Daily Quest push time, HH:MM. Default 10:30.' },
        timezone: { type: 'string', description: 'IANA zone, e.g. Europe/Berlin.' },
        tower: { type: 'boolean', description: 'Has a power tower (pull-up bar + dip handles).' },
        chair: { type: 'boolean', description: 'Has a sturdy chair or bench. Default true.' },
        pushups: { type: 'number' },
        pullups: { type: 'number' },
        squats: { type: 'number' },
        wall_sit: { type: 'number', description: 'seconds' },
        dead_hang: { type: 'number', description: 'seconds' },
        dips: { type: 'number' },
        pains: { type: 'array', items: { type: 'object', properties: { area: { type: 'string' }, side: { type: 'string' }, pain: { type: 'number' }, note: { type: 'string' } }, required: ['area', 'pain'] } },
        pain_area: { type: 'string' },
        pain_side: { type: 'string' },
        pain: { type: 'number' },
        reset: { type: 'boolean', description: 'Start over with a new Hunter; the current one is kept as the backup.' },
        restore: { type: 'boolean', description: 'Bring back the Hunter replaced by the last reset.' },
      },
      additionalProperties: false,
    },
    handler: (args) => {
      const existing = read();
      if (args.restore === true) {
        const backup = store.get<HunterBackup>(BACKUP_KEY);
        if (!backup || backup.state?.version !== 2) throw new Error('There is no earlier Hunter to bring back.');
        // The two change places, so this can be taken back as well.
        store.set(STATE_KEY, backup.state);
        if (existing) store.set(BACKUP_KEY, { at: clock.now().toISOString(), state: existing } satisfies HunterBackup);
        else store.delete(BACKUP_KEY);
        return { message: `[SYSTEM] The Hunter from before the reset of ${backup.at.slice(0, 10)} is back.`, status: statusOf(backup.state) };
      }
      if (existing && args.reset !== true) throw new Error('A Hunter already exists. Use plugin_fitness_profile to change details, or pass reset: true to start over (the current Hunter is kept as a backup).');
      // What version 1 of the plugin knew fills in what is not given now.
      const carry = existing ? null : store.get<Carryover>(CARRYOVER_KEY);
      const timezone = assertTimeZone(optStr(args.timezone, 60) ?? defaultTz);
      const profile: HunterState['profile'] = {
        trainingDays: parseDays(args.training_days) ?? [1, 3, 5],
        questTime: parseTime(args.quest_time) ?? '10:30',
        eveningWarning: true,
        timezone,
        equipment: { tower: optBool(args.tower) ?? false, chair: optBool(args.chair) ?? true },
      };
      const name = optStr(args.name, 40);
      if (name) profile.name = name;
      const age = optNum(args.age, 'age', 10, 100) ?? carry?.age;
      if (age !== undefined) profile.age = Math.round(age);
      const height = optNum(args.height_cm, 'height_cm', 100, 230) ?? carry?.heightCm;
      if (height !== undefined) profile.heightCm = height;
      const weight = optNum(args.weight_kg, 'weight_kg', 30, 250) ?? carry?.weightKg;
      if (weight !== undefined) profile.weightKg = weight;

      const baseline: Baseline = {};
      const b = (key: keyof Baseline, v: unknown, max: number): void => {
        const n = optNum(v, key, 0, max);
        if (n !== undefined) baseline[key] = n;
      };
      b('pushups', args.pushups, 300);
      b('pullups', args.pullups, 100);
      b('squats', args.squats, 500);
      b('wallSit', args.wall_sit, 900);
      b('deadHang', args.dead_hang, 900);
      b('dips', args.dips, 200);

      const date = localNow(timezone, clock.now()).date;
      const state = newHunter(profile, date, baseline);
      const pains = Array.isArray(args.pains) ? (args.pains as Record<string, unknown>[]) : [];
      if (args.pain_area !== undefined && args.pain !== undefined) pains.push({ area: args.pain_area, side: args.pain_side, pain: args.pain });
      let painsReported = 0;
      for (const p of pains) {
        const level = optNum(p.pain, 'pain', 0, 10) ?? 0;
        if (level > 0) {
          reportPain(state, date, parseArea(p.area), parseSide(p.side), level, optStr(p.note, 300));
          painsReported++;
        }
      }
      if (carry) {
        // Earlier weigh-ins become history; pain is taken over only when none is reported now.
        state.body = [...carry.body.filter((e) => e.date < date), ...state.body];
        if (painsReported === 0) for (const p of carry.pains) reportPain(state, date, p.area, p.side, p.pain);
      }
      // Starting over keeps the Hunter it replaces: one backup, so a reset can be taken back.
      if (existing) store.set(BACKUP_KEY, { at: clock.now().toISOString(), state: existing } satisfies HunterBackup);
      store.set(STATE_KEY, state);
      if (carry) store.delete(CARRYOVER_KEY);
      return {
        message: '[SYSTEM] Awakening complete. Welcome, Hunter.',
        status: statusOf(state),
        today: questFor(state, date).type,
        ...(existing ? { previous_hunter: 'Kept as a backup. plugin_fitness_setup with restore: true brings it back.' } : {}),
        ...(carry ? { carried_over: 'Age, height, weight, earlier weigh-ins and pain from the previous version of this plugin, where not given now.' } : {}),
      };
    },
  });

  registry.registerTool({
    name: 'plugin_fitness_status',
    description: "The Hunter's Status Window: rank, level, XP, stats (STR/AGI/VIT/END), streak, injuries, skill ladders, best test results, next Gate and what the next rank needs.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => {
      const s = read();
      return s ? statusOf(s) : { exists: false, next: 'plugin_fitness_setup' };
    },
  });

  registry.registerTool({
    name: 'plugin_fitness_today',
    description:
      "Today's quest: training (A/B), recovery or a Gate (test day). Lists each exercise with today's target per set, rest, coaching cues and any injury adjustment. Explain it to the user in their language; the dashboard page shows animations.",
    inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD, default today' } }, additionalProperties: false },
    handler: (args) => {
      const s = need();
      const date = optDate(args.date, s);
      const q = questFor(s, date);
      return {
        date,
        type: q.type,
        session: q.session ?? null,
        deload: q.deload,
        done: q.done,
        warmup: q.warmup.map(describeItem),
        exercises: q.main.map(describeItem),
        skipped: q.skipped,
        gate_tests: q.gateTests,
        side_quest: q.sideQuestName ? { name: q.sideQuestName, exercises: q.sideQuest.map(describeItem), reward_xp: 20 } : null,
        how_to_do_it:
          'Guided: plugin_fitness_start, then plugin_fitness_set after every set (the page shows each step with its animation). ' +
          (q.type === 'gate' ? 'Or log all trial results at once with plugin_fitness_gate.' : 'Or log whole exercises with plugin_fitness_log and finish with plugin_fitness_complete.'),
        in_progress: describeSession(s, date),
        page: PAGE_URL,
      };
    },
  });

  // ---- guided quest: start → set → (rest) → … → summary ----

  const describeSession = (s: HunterState, date: string): Record<string, unknown> => {
    const a = activeToday(s, date);
    if (!a) return { running: false };
    if (a.finished) return { running: false, finished: a.finished, page: PAGE_URL };
    const step = a.steps[a.cursor]!;
    const ex = BY_ID.get(step.exercise)!;
    return {
      running: true,
      quest: a.type,
      session: a.session ?? null,
      light_day: a.light ?? null,
      side_quest: a.sideQuest ?? null,
      step: a.cursor + 1,
      of: a.steps.length,
      current: {
        kind: step.kind,
        exercise: ex.id,
        name: ex.name,
        set: step.done.length + 1,
        sets: step.sets,
        target: step.target[step.done.length] ?? null,
        unit: ex.kind === 'hold' ? 'seconds' : 'reps',
        per_side: ex.perSide === true,
        cues: ex.cues,
        avoid: ex.mistake,
        ...(step.note ? { note: step.note } : {}),
      },
      rest_seconds_left: restLeft(a, clock.now()),
      next: a.steps.slice(a.cursor + 1).map((x) => BY_ID.get(x.exercise)!.name),
      page: PAGE_URL,
    };
  };

  registry.registerTool({
    name: 'plugin_fitness_start',
    description:
      "Start (or resume) today's quest as a guided session: warm-up, then each set with its target and the rest between sets, then the rehab side quest if something hurts. Ask first how they slept and how sore they are: poor sleep or heavy soreness makes it a light day. Report each set with plugin_fitness_set.",
    inputSchema: {
      type: 'object',
      properties: {
        sleep: { type: 'string', enum: ['good', 'ok', 'poor'] },
        soreness: { type: 'string', enum: ['none', 'some', 'heavy'] },
      },
      additionalProperties: false,
    },
    handler: (args) => {
      const pick = <T extends string>(v: unknown, allowed: readonly T[], name: string): T | undefined => {
        if (v === undefined || v === null || v === '') return undefined;
        if (!allowed.includes(v as T)) throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
        return v as T;
      };
      const readiness: Readiness = {};
      const sleep = pick(args.sleep, ['good', 'ok', 'poor'] as const, 'sleep');
      if (sleep) readiness.sleep = sleep;
      const soreness = pick(args.soreness, ['none', 'some', 'heavy'] as const, 'soreness');
      if (soreness) readiness.soreness = soreness;
      return mutate((s, date) => {
        startSession(s, date, clock.now(), readiness);
        return describeSession(s, date);
      });
    },
  });

  registry.registerTool({
    name: 'plugin_fitness_set',
    description: 'Report the set just done in the running quest: reps, or seconds for holds (for a Gate trial: the all-out result). Moves to the rest, the next set or the next exercise; after the last step the quest is logged and completed.',
    inputSchema: {
      type: 'object',
      properties: {
        value: { type: 'number', description: 'Reps done or seconds held' },
        feel: { type: 'string', enum: ['easy', 'ok', 'hard'], description: 'How the exercise felt (ask on its last set): easy raises the next target faster, hard keeps it.' },
      },
      required: ['value'],
      additionalProperties: false,
    },
    handler: (args) => {
      const value = optNum(args.value, 'value', 0, 900);
      if (value === undefined) throw new Error('value is required (reps or seconds)');
      const feel = args.feel === undefined || args.feel === '' ? undefined : String(args.feel);
      if (feel !== undefined && feel !== 'easy' && feel !== 'ok' && feel !== 'hard') throw new Error("feel must be 'easy', 'ok' or 'hard'");
      return mutate((s, date) => {
        recordSet(s, date, clock.now(), value, feel as Feel | undefined);
        return describeSession(s, date);
      });
    },
  });

  registry.registerTool({
    name: 'plugin_fitness_skip',
    description: "In the running quest: skip the current rest (what: 'rest') or the current exercise (what: 'exercise').",
    inputSchema: { type: 'object', properties: { what: { type: 'string', enum: ['rest', 'exercise'] } }, required: ['what'], additionalProperties: false },
    handler: (args) =>
      mutate((s, date) => {
        if (args.what === 'rest') skipRest(s, date);
        else if (args.what === 'exercise') skipStep(s, date, clock.now());
        else throw new Error("what must be 'rest' or 'exercise'");
        return describeSession(s, date);
      }),
  });

  registry.registerTool({
    name: 'plugin_fitness_end',
    description: 'End the running quest now. Sets done so far are logged; the quest counts as complete if any real work was done.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: () =>
      mutate((s, date) => {
        endSession(s, date, clock.now());
        return describeSession(s, date);
      }),
  });

  registry.registerTool({
    name: 'plugin_fitness_log',
    description:
      'Log the sets of one exercise (reps, or seconds for holds), e.g. { exercise: "pullup", sets: [6, 5, 5] }. Hitting the top of the range in two sessions unlocks the next skill; falling short twice recalibrates one step down.',
    inputSchema: {
      type: 'object',
      properties: {
        exercise: { type: 'string', description: 'Exercise id (or exact name).' },
        sets: { type: 'array', items: { type: 'number' } },
        ...Object.fromEntries(NAMED_SETS.map((name) => [name, { type: 'number' }])),
        date: { type: 'string', description: 'YYYY-MM-DD, default today' },
      },
      required: ['exercise'],
      additionalProperties: false,
    },
    handler: (args) => {
      const id = findExercise(args.exercise);
      const sets = parseSets(args);
      if (sets.length === 0) throw new Error('give the sets, e.g. sets: [8, 8, 7]');
      return mutate((s) => {
        const d = optDate(args.date, s);
        const r = logSets(s, d, id, sets);
        const messages = [
          ...r.unlocked.map((u) => `[SYSTEM] Skill unlocked: ${BY_ID.get(u.to)!.name}.`),
          ...r.recalibrated.map((u) => `[SYSTEM] Recalibrating: ${BY_ID.get(u.to)!.name} until the base is solid.`),
        ];
        if (!messages.length && r.hitTop) messages.push('Top of the range. Do it once more next session to unlock the next skill.');
        return { ...r, date: d, messages };
      });
    },
  });

  registry.registerTool({
    name: 'plugin_fitness_complete',
    description: "Mark today's Daily Quest (training or recovery) complete for XP and the streak. A Gate is cleared with plugin_fitness_gate instead.",
    inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD, default today' } }, additionalProperties: false },
    handler: (args) =>
      mutate((s) => {
        const d = optDate(args.date, s);
        const r = completeQuest(s, d);
        return { ...r, date: d, level: hunterLevel(s.xp), total_xp: s.xp, streak_days: streak(s, d), message: r.already ? 'Already completed.' : T.questDone };
      }),
  });

  registry.registerTool({
    name: 'plugin_fitness_pain',
    description:
      'Report pain in an area (0-10); 0 means it is gone. 1-2: train normally below pain; 3-4: only light exercises for that area; 5+: that area rests. The System swaps exercises automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        area: { type: 'string', enum: AREAS },
        side: { type: 'string', enum: ['left', 'right', 'both'] },
        pain: { type: 'number', minimum: 0, maximum: 10 },
        note: { type: 'string' },
      },
      required: ['area', 'pain'],
      additionalProperties: false,
    },
    handler: (args) => {
      const area = parseArea(args.area);
      const side = parseSide(args.side);
      const pain = optNum(args.pain, 'pain', 0, 10) ?? 0;
      return mutate((s, date) => {
        const r = reportPain(s, date, area, side, pain, optStr(args.note, 300));
        return { ...r, injuries: s.injuries, today: questFor(s, date).main.map((q) => q.name) };
      });
    },
  });

  registry.registerTool({
    name: 'plugin_fitness_profile',
    description:
      'Change the Hunter profile: weight_kg, waist_cm, height_cm, age, name, training_days, quest_time, evening_warning, timezone, equipment (tower, chair). Every change is kept in the history; adding a power tower opens a Gate.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        age: { type: 'number' },
        height_cm: { type: 'number' },
        weight_kg: { type: 'number' },
        waist_cm: { type: 'number' },
        training_days: { type: ['string', 'array'] },
        quest_time: { type: 'string' },
        evening_warning: { type: 'boolean' },
        timezone: { type: 'string' },
        tower: { type: 'boolean' },
        chair: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    handler: (args) => {
      const patch: ProfilePatch = {};
      const name = optStr(args.name, 40);
      if (name) patch.name = name;
      const age = optNum(args.age, 'age', 10, 100);
      if (age !== undefined) patch.age = Math.round(age);
      const h = optNum(args.height_cm, 'height_cm', 100, 230);
      if (h !== undefined) patch.heightCm = h;
      const w = optNum(args.weight_kg, 'weight_kg', 30, 250);
      if (w !== undefined) patch.weightKg = w;
      const waist = optNum(args.waist_cm, 'waist_cm', 40, 200);
      if (waist !== undefined) patch.waistCm = waist;
      const days = parseDays(args.training_days);
      if (days) patch.trainingDays = days;
      const time = parseTime(args.quest_time);
      if (time) patch.questTime = time;
      const warn = optBool(args.evening_warning);
      if (warn !== undefined) patch.eveningWarning = warn;
      const tz = optStr(args.timezone, 60);
      if (tz) patch.timezone = assertTimeZone(tz);
      const tower = optBool(args.tower);
      if (tower !== undefined) patch.tower = tower;
      const chair = optBool(args.chair);
      if (chair !== undefined) patch.chair = chair;
      return mutate((s, date) => {
        const changed = updateProfile(s, date, patch);
        return { changed, profile: { ...s.profile, trainingDays: formatDays(s.profile.trainingDays) }, next_gate: s.nextGate };
      });
    },
  });

  registry.registerTool({
    name: 'plugin_fitness_gate',
    description:
      'Clear a Gate: log one all-out set of each trial (pullups, pushups, dips = reps; dead_hang, hollow_hold, l_sit = seconds). Updates best results, raises skill ladders the results justify, and decides the rank (E→S). Gates open every 6 weeks; this works only on a day whose quest is a Gate (see plugin_fitness_today), once per Gate.',
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries([...GATE_TESTS.map((t) => [t, { type: 'number' }]), ['date', { type: 'string' }]]),
      additionalProperties: false,
    },
    handler: (args) => {
      const results: Partial<Record<GateTest, number>> = {};
      for (const t of GATE_TESTS) {
        const v = optNum(args[t], t, 0, 900);
        if (v !== undefined) results[t] = v;
      }
      return mutate((s) => {
        const d = optDate(args.date, s);
        // A Gate is a scheduled test: it is cleared on its day and once, not whenever XP is wanted.
        if (s.gates.some((g) => g.date === d)) throw new Error(`The Gate of ${d} is already cleared. The next one opens on ${s.nextGate}.`);
        if (questFor(s, d).type !== 'gate') {
          throw new Error(
            d < s.nextGate
              ? `No Gate is open on ${d}. The next one opens on the first training day from ${s.nextGate}.`
              : `No Gate is open on ${d}. A Gate opens on a training day on which at least one trial is possible with the current equipment and pain.`,
          );
        }
        const r = clearGate(s, d, results);
        return {
          ...r,
          message: r.rankAfter !== r.rankBefore ? `[SYSTEM] Rank up! ${r.rankBefore} → ${r.rankAfter}.` : `[SYSTEM] Gate ${r.number} cleared.`,
          next_gate: s.nextGate,
          next_rank: nextRankNeeds(s),
        };
      });
    },
  });

  registry.registerTool({
    name: 'plugin_fitness_exercise',
    description: 'How to do an exercise: cues, the common mistake, target range, which ladder it belongs to and what it loads. Without an id, lists every exercise by ladder.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
    handler: (args) => {
      if (args.id === undefined || args.id === '') {
        return {
          ladders: Object.fromEntries(Object.values(LADDERS).map((l) => [l.id, l.levels.map((id) => ({ id, name: BY_ID.get(id)!.name }))])),
          mobility: EXERCISES.filter((e) => !Object.values(LADDERS).some((l) => l.levels.includes(e.id))).map((e) => ({ id: e.id, name: e.name })),
        };
      }
      const e = BY_ID.get(findExercise(args.id))!;
      const ladders = Object.values(LADDERS).filter((l) => l.levels.includes(e.id)).map((l) => ({ ladder: l.id, level: l.levels.indexOf(e.id) + 1, of: l.levels.length }));
      return {
        id: e.id,
        name: e.name,
        kind: e.kind,
        target: `${e.sets} × ${e.min}-${e.max} ${e.kind === 'hold' ? 'seconds' : 'reps'}${e.perSide ? ' per side' : ''}`,
        rest_seconds: e.restSec,
        equipment: e.equipment,
        loads: e.stress,
        cues: e.cues,
        avoid: e.mistake,
        ladders,
        animation: `${PAGE_URL} (open the exercise in today's quest)`,
      };
    },
  });

  registry.registerTool({
    name: 'plugin_fitness_history',
    description: 'Training history: completed quests, logged sets, body weight/waist, Gate results and profile changes over the last N days (default 30).',
    inputSchema: { type: 'object', properties: { days: { type: 'number' } }, additionalProperties: false },
    handler: (args) => {
      const s = need();
      const days = Math.round(optNum(args.days, 'days', 1, 3650) ?? 30);
      const { date } = today(s);
      const from = new Date(Date.parse(`${date}T12:00:00Z`) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
      const within = <T extends { date: string }>(xs: T[]): T[] => xs.filter((x) => x.date >= from);
      return {
        from,
        to: date,
        quests: within(s.quests),
        logs: within(s.logs).map((l) => ({ ...l, name: BY_ID.get(l.exercise)?.name ?? l.exercise })),
        body: within(s.body),
        gates: s.gates,
        profile_changes: within(s.profileHistory),
      };
    },
  });

  // ---- motivation: treasure, titles, bonus walk ----

  registry.registerTool({
    name: 'plugin_fitness_treasure',
    description:
      "Treasure: real-world rewards the Hunter sets for themselves, unlocked by progress. action 'add' (name, when: level|rank|streak|quests|title, value: e.g. 10, 'C' or a title name), 'claim' (id, once unlocked and enjoyed), 'remove' (id) or 'list'. Suggest small rewards early and bigger ones later.",
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'claim', 'remove', 'list'] },
        name: { type: 'string' },
        when: { type: 'string', enum: TREASURE_WHEN },
        value: { type: ['string', 'number'] },
        id: { type: ['number', 'string'] },
      },
      required: ['action'],
      additionalProperties: false,
    },
    handler: (args) => {
      const id = (): number => {
        const n = Number(args.id);
        if (!Number.isInteger(n) || n < 1) throw new Error('id must be the treasure number');
        return n;
      };
      const list = (s: HunterState, date: string): Record<string, unknown>[] =>
        (s.treasures ?? []).map((t) => ({ id: t.id, name: t.name, goal: treasureGoal(t), ...treasureProgress(s, t, date), unlocked: t.unlockedAt ?? null, claimed: t.claimedAt ?? null }));
      if (args.action === 'list') {
        const s = need();
        return { treasures: list(s, today(s).date) };
      }
      return mutate((s, date) => {
        switch (args.action) {
          case 'add': {
            const t = addTreasure(s, date, String(args.name ?? ''), String(args.when ?? '') as TreasureWhen, args.value);
            return { added: { id: t.id, name: t.name, goal: treasureGoal(t) }, treasures: list(s, date) };
          }
          case 'claim': {
            const t = claimTreasure(s, date, id());
            return { claimed: t.name, message: `[SYSTEM] Treasure claimed: ${t.name}. Enjoy it, Hunter.` };
          }
          case 'remove':
            return { removed: removeTreasure(s, id()).name, treasures: list(s, date) };
          default:
            throw new Error("action must be 'add', 'claim', 'remove' or 'list'");
        }
      });
    },
  });

  registry.registerTool({
    name: 'plugin_fitness_title',
    description: 'Titles the Hunter has earned and the ones still ahead (with progress and passive bonus). Pass id (or name) of an earned title to wear it: it shows under the Hunter name, and only the worn title gives its bonus (extra XP, stats or streak shields; never a harder workout).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
    handler: (args) => {
      if (args.id === undefined || args.id === '') {
        const s = need();
        return { active: titleName(s.activeTitle), titles: titleStatus(s, today(s).date) };
      }
      return mutate((s) => ({ active: chooseTitle(s, String(args.id)) }));
    },
  });

  registry.registerTool({
    name: 'plugin_fitness_walk',
    description: 'Log a bonus walk of about 30 minutes (at least 20): +20 XP, once a day, any day. Easy extra movement, best on recovery days.',
    inputSchema: { type: 'object', properties: { minutes: { type: 'number' }, date: { type: 'string', description: 'YYYY-MM-DD, default today' } }, additionalProperties: false },
    handler: (args) => {
      const minutes = optNum(args.minutes, 'minutes', 1, 600) ?? 30;
      return mutate((s) => {
        const d = optDate(args.date, s);
        const r = logWalk(s, d, minutes);
        return { ...r, date: d, message: r.already ? 'A walk is already logged for that day.' : `[SYSTEM] Bonus walk logged. (+${r.xp} XP)` };
      });
    },
  });

  // ---- pushes, every minute (local time): rewards, weekly report, Daily Quest, evening warning ----

  /** One push for everything waiting: a single message as is, several combined. */
  function combine(msgs: Push[]): Push {
    if (msgs.length === 1) return msgs[0]!;
    const actions = msgs.flatMap((m) => m.actions ?? []).slice(0, 2);
    return { title: `[SYSTEM] ${msgs.length} new messages`, body: msgs.map((m) => m.body).join('\n'), ...(actions.length ? { actions } : {}) };
  }

  // A push is settled for its day when a device took it, when nobody is
  // subscribed, or when its tries are used up. Until then it is tried again
  // with growing pauses (PUSH_RETRY_MINUTES). `notified` holds what is settled,
  // `pushTries` what is still open or ended without reaching anyone.

  type Sent = { delivered: true } | { delivered: false; noDevice: boolean; error: string };
  type TickResult = { sent: string | null; delivered?: false };

  /** Change the Hunter in place, when there is one. */
  const update = (fn: (cur: HunterState) => void): void => {
    store.update<HunterState>(STATE_KEY, (cur) => {
      if (cur) fn(cur);
      return cur as HunterState;
    });
  };

  /**
   * Push and say whether a device took it. notify reports delivery in its
   * result and throws only on bad input; a host that reports nothing is taken
   * at its word.
   */
  async function send(n: Push & { url?: string; tag?: string }): Promise<Sent> {
    try {
      const r = (await registry.notify!({ url: PAGE_URL, ...n })) as { total?: number; succeeded?: number; error?: string | null } | null | undefined;
      if (typeof r?.succeeded !== 'number' || r.succeeded > 0) return { delivered: true };
      // Nobody is subscribed: there is nothing to repeat. Everything else is a failed try.
      if (!r.total && !r.error) return { delivered: false, noDevice: true, error: 'no device is subscribed to push' };
      return { delivered: false, noDevice: false, error: r.error || `refused by all ${r.total} devices` };
    } catch (err) {
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 200) || 'push failed';
      console.error(`fitness: notify failed: ${error}`);
      return { delivered: false, noDevice: false, error };
    }
  }

  /** May `kind` go out now? Not before the next try of a push that already failed today. */
  const dueNow = (s: HunterState, kind: PushKind, date: string, now: Date): boolean => {
    const t = s.pushTries?.[kind];
    if (!t || t.date !== date) return true;
    return t.nextTryAt !== undefined && Date.parse(t.nextTryAt) <= now.getTime();
  };

  /**
   * Count a try before the push goes out and set the next one. A push that
   * never answers is then a failed try, not a push every minute. With no try
   * left the push is settled for the day, whatever comes back.
   */
  const countTry = (kind: PushKind, date: string, now: Date): void => {
    update((cur) => {
      const prev = cur.pushTries?.[kind];
      const t: PushTry = { date, attempts: (prev && prev.date === date ? prev.attempts : 0) + 1 };
      const wait = PUSH_RETRY_MINUTES[t.attempts - 1];
      if (wait !== undefined) t.nextTryAt = new Date(now.getTime() + wait * 60_000).toISOString();
      else if (kind !== 'reward') cur.notified = { ...cur.notified, [kind]: date };
      cur.pushTries = { ...cur.pushTries, [kind]: t };
    });
  };

  /** Write down how a quest, warning or weekly push went. */
  const settle = (kind: Exclude<PushKind, 'reward'>, date: string, sent: Sent): TickResult => {
    update((cur) => {
      const tries = { ...cur.pushTries };
      const t = tries[kind];
      if (sent.delivered) {
        delete tries[kind];
        cur.notified = { ...cur.notified, [kind]: date };
      } else if (sent.noDevice) {
        tries[kind] = { date, attempts: t?.attempts ?? 1, error: sent.error };
        cur.notified = { ...cur.notified, [kind]: date };
      } else if (t) {
        tries[kind] = { ...t, error: sent.error }; // its next try, if one is left, is already set
      }
      cur.pushTries = tries;
    });
    return sent.delivered ? { sent: kind } : { sent: kind, delivered: false };
  };

  async function tick(): Promise<TickResult> {
    const s = read();
    if (!s || !registry.notify) return { sent: null };
    const { date, time } = today(s);
    if (date < s.startDate) return { sent: null };
    const now = clock.now();

    // Rewards first: level up, rank up, skills, titles, treasure. They are
    // taken out of the store before sending, so a push that arrived is never
    // sent twice; one that reached no device goes back in, each message once.
    if (s.outbox?.length && dueNow(s, 'reward', date, now)) {
      let msgs: Push[] = [];
      store.update<HunterState>(STATE_KEY, (cur) => {
        if (cur) {
          msgs = cur.outbox ?? [];
          delete cur.outbox;
        }
        return cur as HunterState;
      });
      if (msgs.length) {
        countTry('reward', date, now);
        const sent = await send({ ...combine(msgs), tag: `fitness-reward-${now.getTime()}` });
        update((cur) => {
          const tries = { ...cur.pushTries };
          const t = tries.reward;
          if (!sent.delivered && !sent.noDevice && t?.nextTryAt) {
            requeuePushes(cur, msgs);
            tries.reward = { ...t, error: sent.error };
          } else {
            // Delivered, nobody subscribed, or the tries are used up. In the last two
            // cases the messages stay in the System log; the next reward starts afresh.
            delete tries.reward;
          }
          cur.pushTries = tries;
        });
        return sent.delivered ? { sent: 'reward' } : { sent: 'reward', delivered: false };
      }
    }

    if (weekday(date) === 0 && time >= REPORT_TIME && s.notified.weekly !== date && s.startDate < date && dueNow(s, 'weekly', date, now)) {
      countTry('weekly', date, now);
      return settle('weekly', date, await send({ ...weeklyReport(s, date), tag: `fitness-week-${date}` }));
    }

    const q = questFor(s, date);
    if (q.done) return { sent: null };

    let kind: 'quest' | 'warning' | null = null;
    if (time >= s.profile.questTime && s.notified.quest !== date) {
      // The quest push is still open: between two of its tries nothing else goes out.
      if (dueNow(s, 'quest', date, now)) kind = 'quest';
    } else if (s.profile.eveningWarning && s.profile.questTime < WARNING_TIME && time >= WARNING_TIME && s.notified.warning !== date && dueNow(s, 'warning', date, now)) {
      kind = 'warning';
    }
    if (!kind) return { sent: null };

    countTry(kind, date, now);
    const names = q.main.map((m) => m.name).join(', ');
    const n =
      kind === 'warning'
        ? { title: T.notify.warningTitle, body: T.notify.warningBody }
        : q.type === 'gate'
          ? { title: T.notify.gateTitle, body: 'Today is a test day. Warm up, then one all-out set of each trial.' }
          : q.type === 'training'
            ? { title: T.notify.questTitle, body: `Training ${q.session}: ${names}.${q.deload ? ' Deload week.' : ''}` }
            : { title: T.notify.recoveryTitle, body: `Mobility, about 10 minutes: ${names}.` };
    const sent = await send({
      ...n,
      tag: `fitness-${date}`,
      ...(q.type === 'recovery' && kind === 'quest' ? { actions: [{ label: 'Done', tool: 'plugin_fitness_complete', args: { date } }] } : {}),
    });
    return settle(kind, date, sent);
  }

  if (typeof registry.schedule === 'function' && typeof registry.notify === 'function') {
    registry.schedule({ id: 'quest-tick', cron: '* * * * *', run: tick });
  }

  // ---- morning brief ----
  if (typeof registry.brief === 'function') {
    registry.brief({
      id: 'quest',
      order: 20,
      render: () => {
        const s = read();
        if (!s) return null;
        const { date } = today(s);
        const q = questFor(s, date);
        const what =
          q.type === 'gate' ? 'a Gate is open (test day)' : q.type === 'training' ? `Training ${q.session} — ${q.main.map((m) => m.name).join(', ')}` : 'Recovery (10 min mobility)';
        return `⚔️ The System: ${what} · Rank ${s.rank} · Lv ${hunterLevel(s.xp)} · streak ${streak(s, date)}`;
      },
    });
  }

  // ---- dashboard page: sidebar → Apps → The System (right after Music) ----
  if (typeof registry.registerPage === 'function') {
    registry.registerPage({
      id: PAGE_ID,
      title: 'The System',
      icon: 'swords',
      order: 12,
      theme: 'hologram',
      render: () => {
        const s = read();
        return renderPage(s, today(s).date, clock.now(), defaultTz, s ? null : store.get<Carryover>(CARRYOVER_KEY));
      },
    });
  }
}

export default function register(registry: PluginRegistry): void {
  registerFitness(registry);
}
