import { describe, expect, it } from 'vitest';

import { EXERCISES, LADDERS } from './exercises.js';
import { renderFigure } from './figure.js';
import { registerFitness, type Clock } from './index.js';
import { renderPage as renderPageBlocks } from './page.js';
import { addTreasure, checkRewards, chooseTitle, claimTreasure, journeyMapSvg, nextGoals, removeTreasure, thenVsNow, titleStatus, treasureGoal, treasureProgress } from './journey.js';
import { addDays, clearGate, completeQuest, isDeload, ladderProgress, logSets, logWalk, maxShields, newHunter, parseDays, parseTime, questFor, rankFor, reportPain, stats, streak, streakInfo, updateProfile, weekPlan, xpGain } from './rules.js';
import type { HunterState, PluginRegistry, Profile } from './types.js';
import { checkArgs, collectActions, notificationActions, problemsWith, undeclaredReads, watchPage, watchReads, type Action } from '../../test-helpers/check-action-args.mjs';

// ---- fakes -----------------------------------------------------------------

type Handler = (args: Record<string, unknown>) => unknown;

// Kept across the whole file for the last tests: every tool call a page or a
// push showed in any test, every tool definition, and every argument a handler
// asked for by name.
const pageActions: Action[] = [];
const pushActions: Action[] = [];
const argumentReads = new Map<string, Set<string>>();
const toolDefs = new Map<string, { inputSchema: unknown }>();

/** renderPage, with the calls of the page it gives written down. */
const renderPage: typeof renderPageBlocks = (...args) => {
  const page = renderPageBlocks(...args);
  pageActions.push(...collectActions(page.blocks));
  return page;
};

// What registry.notify answers: delivery is in the result, it does not throw for it.
const DELIVERED = { total: 1, succeeded: 1, failed: 0, pruned_endpoints: [], error: null };
const NO_DEVICE = { total: 0, succeeded: 0, failed: 0, pruned_endpoints: [], error: null };
const ALL_REFUSED = { total: 2, succeeded: 0, failed: 2, pruned_endpoints: [], error: null };

function fakeHost(clock: Clock, seed: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(seed));
  const tools = new Map<string, Handler>();
  const schedules: (() => unknown)[] = [];
  const pushes: { title: string; body: string; actions?: unknown[] }[] = [];
  const pages: { id: string; order?: number; theme?: string; render: () => unknown }[] = [];
  /** Tests replace `answer` to make pushes fail. */
  const push: { answer: () => unknown } = { answer: () => DELIVERED };
  const clone = <T>(v: T): T => (v === undefined || v === null ? v : JSON.parse(JSON.stringify(v)));
  const registry: PluginRegistry = {
    state: {
      get: <T>(k: string) => (clone(data.get(k)) as T) ?? null,
      set: (k, v) => void data.set(k, clone(v)),
      delete: (k) => void data.delete(k),
      // Like the host's db.transaction: a throwing mutator leaves the value untouched.
      update: <T>(k: string, fn: (cur: T | null) => T) => {
        const next = fn(clone(data.get(k) as T) ?? null);
        data.set(k, clone(next));
        return next;
      },
    },
    registerTool: (def) => {
      tools.set(def.name, def.handler as Handler);
      toolDefs.set(def.name, def);
    },
    registerPage: (def) => void pages.push(watchPage(def, pageActions)),
    schedule: (def) => void schedules.push(def.run),
    notify: async (n) => {
      pushes.push(n);
      pushActions.push(...notificationActions([n]));
      return push.answer();
    },
    brief: () => undefined,
  };
  registerFitness(registry, clock);
  const call = (name: string, args: Record<string, unknown> = {}) => {
    const h = tools.get(name);
    if (!h) throw new Error(`no tool ${name}`);
    return h(watchReads(name, args, argumentReads)) as Record<string, any>;
  };
  const tick = (): Promise<{ sent: string | null; delivered?: false }> => schedules[0]!() as Promise<{ sent: string | null; delivered?: false }>;
  const texts = (): string[] => ((pages[0]!.render() as { blocks: { type: string; text?: string }[] }).blocks.filter((b) => b.type === 'text').map((b) => b.text ?? ''));
  return { call, tools, schedules, pushes, pages, push, data, tick, texts, hunter: () => data.get('hunter') as HunterState };
}

/** Tick once a minute for `minutes` after `fromIso`; returns the minutes in which a push went out. */
async function ticksWithPush(host: ReturnType<typeof fakeHost>, clock: { set(iso: string): void }, fromIso: string, minutes: number): Promise<number[]> {
  const out: number[] = [];
  for (let minute = 1; minute <= minutes; minute++) {
    clock.set(new Date(Date.parse(fromIso) + minute * 60_000).toISOString());
    const before = host.pushes.length;
    await host.tick();
    if (host.pushes.length > before) out.push(minute);
  }
  return out;
}

/** A settable clock; Berlin is UTC+1 in winter. */
function clockAt(iso: string): Clock & { set(iso: string): void } {
  let now = new Date(iso);
  return { now: () => now, set: (v: string) => void (now = new Date(v)) };
}

const profile = (over: Partial<Profile> = {}): Profile => ({
  trainingDays: [1, 3, 5],
  questTime: '10:30',
  eveningWarning: true,
  timezone: 'Europe/Berlin',
  equipment: { tower: true, chair: true },
  ...over,
});

const MONDAY = '2026-11-30';

// ---- figures -----------------------------------------------------------------

const FORBIDDEN = [/<script/i, /<foreignObject/i, /<image/i, /\son[a-z]+\s*=/i, /javascript:/i, /\bhref\s*=\s*(?:"(?!#)|'(?!#)|(?!["'#\s]))/i, /url\(\s*(?:"(?!#)|'(?!#)|(?!["'#\s]))/i];

describe('figures', () => {
  it.each(EXERCISES.map((e) => [e.id, e] as const))('%s renders a self-contained animated SVG', (_id, e) => {
    const svg = renderFigure(e.figure, e.name);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).not.toMatch(/NaN|Infinity|undefined/);
    for (const re of FORBIDDEN) expect(svg).not.toMatch(re);
    expect(svg.length).toBeLessThan(100_000);
    if (e.figure.keys.length > 1) expect(svg).toContain('<animate');
  });

  it('every ladder level is a known exercise with sane targets', () => {
    for (const l of Object.values(LADDERS)) {
      for (const id of l.levels) {
        const e = EXERCISES.find((x) => x.id === id);
        expect(e, id).toBeDefined();
        expect(e!.min).toBeLessThanOrEqual(e!.max);
        expect(e!.cues).toHaveLength(3);
      }
    }
  });
});

// ---- rules -------------------------------------------------------------------

describe('new hunter', () => {
  it('places estimates one step below what they suggest; the Gate places what was really done', () => {
    const s = newHunter(profile(), MONDAY, { pushups: 15, squats: 25, pullups: 6 });
    expect(LADDERS.push.levels[s.levels.push]).toBe('incline_pushup');
    expect(LADDERS.legs.levels[s.levels.legs]).toBe('squat');
    expect(LADDERS.pull.levels[s.levels.pull]).toBe('negative_pullup');
    expect(s.rank).toBe('E');
    expect(questFor(s, MONDAY).type).toBe('gate');
    expect(questFor(s, addDays(MONDAY, 1)).type).toBe('recovery');
    clearGate(s, MONDAY, { pushups: 15, pullups: 6 });
    expect(LADDERS.push.levels[s.levels.push]).toBe('pushup');
    expect(LADDERS.pull.levels[s.levels.pull]).toBe('pullup');
  });
});

/** A hunter placed as if tested: pull-up, push-up, split squat. */
const tested = (p: Profile = profile()) => {
  const s = newHunter(p, MONDAY);
  s.levels = { ...s.levels, pull: 3, push: 2, legs: 2 };
  s.nextGate = addDays(MONDAY, 42);
  return s;
};

describe('quests and injuries', () => {
  const afterGate = tested;

  it('alternates A and B sessions on training days', () => {
    const s = afterGate();
    const a = questFor(s, MONDAY);
    expect(a.type).toBe('training');
    expect(a.session).toBe('A');
    expect(a.main.map((m) => m.exercise)).toEqual(['pullup', 'pushup', 'split_squat', 'dead_bug']);
    completeQuest(s, MONDAY);
    const b = questFor(s, addDays(MONDAY, 2));
    expect(b.session).toBe('B');
    // Dip and L-sit both start at the support hold: L-sit falls back to core instead of repeating it.
    expect(b.main.map((m) => m.ladder)).toEqual(['pull', 'dip', 'hinge', 'core', 'legs']);
    expect(b.main.map((m) => m.exercise)).toContain('support_hold');
  });

  it('swaps shoulder-heavy work for light work at pain 3-4, and rests the area at 5+', () => {
    const s = afterGate();
    reportPain(s, MONDAY, 'shoulder', 'left', 4);
    const q = questFor(s, MONDAY);
    const byLadder = Object.fromEntries(q.main.map((m) => [m.ladder, m.exercise]));
    expect(byLadder.pull_floor).toBe('prone_y_raise');
    expect(byLadder.push).toBe('incline_pushup');
    expect(q.main.find((m) => m.exercise === 'prone_y_raise')?.note).toMatch(/shoulder pain 4\/10/);

    reportPain(s, MONDAY, 'shoulder', 'left', 6);
    const rest = questFor(s, MONDAY);
    expect(rest.main.map((m) => m.exercise)).toEqual(['split_squat', 'dead_bug']);
    expect(rest.skipped.map((x) => x.ladder)).toEqual(['pull', 'push']);

    reportPain(s, MONDAY, 'shoulder', 'left', 0);
    expect(s.injuries).toEqual([]);
    expect(questFor(s, MONDAY).main[0]!.exercise).toBe('pullup');
  });

  it('works without a tower: floor pull work, no tower exercises', () => {
    const s = afterGate(profile({ equipment: { tower: false, chair: true } }));
    const q = questFor(s, MONDAY);
    expect(q.main.map((m) => m.exercise)).toEqual(['prone_y_raise', 'pushup', 'split_squat', 'dead_bug']);
  });

  it('marks every fifth week as a deload with fewer sets at the bottom of the range', () => {
    const s = afterGate();
    expect(isDeload(s, MONDAY)).toBe(false);
    expect(isDeload(s, addDays(MONDAY, 28))).toBe(true);
    const q = questFor(s, addDays(MONDAY, 28));
    expect(q.deload).toBe(true);
    expect(q.main[0]!.target).toEqual([3, 3]);
  });
});

describe('progression', () => {
  it('prescribes one more rep than last time, unlocks after two top sessions, recalibrates after two weak ones', () => {
    const s = tested();
    expect(questFor(s, MONDAY).main.find((m) => m.exercise === 'pushup')!.target).toEqual([8, 8, 8]);
    logSets(s, MONDAY, 'pushup', [10, 9, 8]);
    expect(questFor(s, addDays(MONDAY, 2)).main.length).toBeGreaterThan(0);
    expect(questFor(s, addDays(MONDAY, 7)).main.find((m) => m.exercise === 'pushup')!.target).toEqual([11, 10, 9]);

    expect(logSets(s, MONDAY, 'pushup', [15, 15, 15]).unlocked).toEqual([]);
    const up = logSets(s, addDays(MONDAY, 2), 'pushup', [15, 16, 15]);
    expect(up.unlocked).toEqual([{ ladder: 'push', from: 'pushup', to: 'deep_pushup' }]);
    // The unlock names the real-world feat, and its XP can level the hunter up.
    expect(s.events.find((e) => e.kind === 'skill_unlocked')!.text).toMatch(/Skill unlocked: Deep Push-up on Handles\. \(\+150 XP\) Real world: /);
    expect(s.events.at(-1)).toMatchObject({ kind: 'level_up' });
    expect(s.counters).toMatchObject({ skills: 1 });

    logSets(s, addDays(MONDAY, 4), 'deep_pushup', [3, 2, 2]);
    const down = logSets(s, addDays(MONDAY, 7), 'deep_pushup', [4, 3, 2]);
    expect(down.recalibrated).toEqual([{ ladder: 'push', from: 'deep_pushup', to: 'pushup' }]);
  });

  it('logging a substitute does not move the ladder', () => {
    const s = tested();
    logSets(s, MONDAY, 'wall_pushup', [20, 20, 20]);
    logSets(s, MONDAY, 'wall_pushup', [20, 20, 20]);
    expect(LADDERS.push.levels[s.levels.push]).toBe('pushup');
  });
});

describe('XP, streak and gates', () => {
  it('rewards quests, refuses to complete a Gate day and ranks up at a Gate', () => {
    const s = newHunter(profile(), MONDAY, { pushups: 10 });
    expect(() => completeQuest(s, MONDAY)).toThrow(/Gate/);
    const g = clearGate(s, MONDAY, { pullups: 5, pushups: 18, dips: 4, dead_hang: 40, hollow_hold: 25, l_sit: 3 });
    expect(g.number).toBe(1);
    expect(s.levels.legs).toBe(1);
    // Legs ladder is still at squat, so rank D (needs split squat) is not met yet.
    expect(g.rankAfter).toBe('E');
    s.levels.legs = 2;
    expect(rankFor(s)).toBe('D');
    expect(s.nextGate).toBe(addDays(MONDAY, 42));
    expect(s.xp).toBe(300);

    const tue = addDays(MONDAY, 1);
    expect(completeQuest(s, tue)).toMatchObject({ already: false, type: 'recovery', xp: 30 });
    expect(completeQuest(s, tue).already).toBe(true);
  });
});

describe('gate safety', () => {
  it('leaves out all-out trials that load a painful area, and postpones a Gate with no trial left', () => {
    const s = newHunter(profile(), MONDAY);
    expect(questFor(s, MONDAY).gateTests).toEqual(['pullups', 'pushups', 'dips', 'dead_hang', 'hollow_hold', 'l_sit']);
    reportPain(s, MONDAY, 'shoulder', 'left', 2);
    expect(questFor(s, MONDAY).gateTests).toHaveLength(6);
    reportPain(s, MONDAY, 'shoulder', 'left', 4);
    const q = questFor(s, MONDAY);
    expect(q.type).toBe('gate');
    expect(q.gateTests).toEqual(['hollow_hold']);
    const page = renderPage(s, MONDAY, new Date(`${MONDAY}T09:00:00Z`), 'UTC').blocks as { type: string; text?: string }[];
    expect(page.some((b) => b.type === 'text' && /Not tested today/.test(b.text ?? ''))).toBe(true);
    reportPain(s, MONDAY, 'lower_back', 'both', 3);
    expect(questFor(s, MONDAY).type).toBe('training');
    expect(s.nextGate).toBe(MONDAY);
  });

  it('without a tower the Gate tests push-ups and the hollow hold only', () => {
    const s = newHunter(profile({ equipment: { tower: false, chair: true } }), MONDAY);
    expect(questFor(s, MONDAY).gateTests).toEqual(['pushups', 'hollow_hold']);
  });
});

describe('profile', () => {
  it('keeps a history, logs body weight, and a new tower opens a Gate', () => {
    const s = newHunter(profile({ equipment: { tower: false, chair: true }, weightKg: 80 }), MONDAY);
    s.nextGate = addDays(MONDAY, 40);
    const day = addDays(MONDAY, 10);
    const changed = updateProfile(s, day, { weightKg: 79, tower: true, waistCm: 90 });
    expect(changed).toEqual(['weightKg', 'equipment.tower', 'waistCm']);
    expect(s.profileHistory.map((h) => h.field)).toEqual(['weightKg', 'equipment.tower']);
    expect(s.body.at(-1)).toEqual({ date: day, weightKg: 79, waistCm: 90 });
    expect(s.nextGate).toBe(day);
  });

  it('parses days and times', () => {
    expect(parseDays('Mon, wed;FRI')).toEqual([1, 3, 5]);
    expect(parseDays([0, 6])).toEqual([0, 6]);
    expect(() => parseDays('funday')).toThrow(/unknown day/);
    expect(parseTime('9.05')).toBe('09:05');
    expect(() => parseTime('25:00')).toThrow();
  });
});

// ---- tools, page and pushes through the registry ---------------------------------------

describe('plugin', () => {
  it('setup → today → log → complete through the tools', () => {
    const clock = clockAt('2026-11-30T09:31:00Z'); // Monday 10:31 in Berlin
    const host = fakeHost(clock);
    expect(host.call('plugin_fitness_status')).toEqual({ exists: false, next: 'plugin_fitness_setup' });
    host.call('plugin_fitness_setup', { name: 'Alex',age: 30, height_cm: 180, weight_kg: 80, pushups: 15, squats: 25, tower: true, timezone: 'Europe/Berlin', pains: [{ area: 'shoulder', side: 'left', pain: 3 }] });
    expect(() => host.call('plugin_fitness_setup', { age: 1 })).toThrow(/already exists/);
    expect(host.call('plugin_fitness_today').type).toBe('gate');

    const gate = host.call('plugin_fitness_gate', { pushups: 15, hollow_hold: 30, dead_hang: 35, pullups: 4, dips: 2, l_sit: 0 });
    expect(gate.number).toBe(1);

    clock.set('2026-12-02T09:31:00Z'); // Wednesday
    const today = host.call('plugin_fitness_today');
    expect(today.type).toBe('training');
    expect(today.exercises[0].cues).toHaveLength(3);
    const log = host.call('plugin_fitness_log', { exercise: today.exercises[0].exercise, set1: 5, set2: 5, set3: 4 });
    expect(log.sets).toEqual([5, 5, 4]);
    expect(host.call('plugin_fitness_complete').xp).toBe(100);
    expect(host.call('plugin_fitness_status').streak_days).toBe(1);
    expect(() => host.call('plugin_fitness_log', { exercise: 'moonwalk', sets: [1] })).toThrow(/unknown exercise/);
  });

  it('pushes the Daily Quest once at quest time and an evening warning, never when done', async () => {
    const clock = clockAt('2026-12-01T09:00:00Z'); // Tuesday 10:00
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80, timezone: 'Europe/Berlin' });
    const tick = host.schedules[0]!;
    expect(await tick()).toEqual({ sent: null });
    clock.set('2026-12-01T09:30:00Z');
    expect(await tick()).toEqual({ sent: 'quest' });
    expect(await tick()).toEqual({ sent: null });
    expect(host.pushes[0]).toMatchObject({ title: '[SYSTEM] Recovery Quest has arrived', actions: [{ tool: 'plugin_fitness_complete' }] });
    clock.set('2026-12-01T18:31:00Z');
    expect(await tick()).toEqual({ sent: 'warning' });
    host.call('plugin_fitness_complete');
    clock.set('2026-12-02T09:45:00Z');
    host.call('plugin_fitness_complete', { date: '2026-12-01' });
    expect(host.pushes).toHaveLength(2);
  });

  it('registers a themed page after Music: start screen first, then status, path, codex, history, profile', () => {
    const host = fakeHost(clockAt('2026-11-30T09:31:00Z'));
    const page = host.pages[0]!;
    expect(page).toMatchObject({ id: 'the-system', order: 12, theme: 'hologram' });
    const empty = (page.render() as { blocks: { type: string; tool?: string }[] }).blocks;
    expect(empty.find((b) => b.type === 'form')?.tool).toBe('plugin_fitness_setup');

    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80, tower: true });
    const blocks = (page.render() as { blocks: { type: string; text?: string; tool?: string; buttons?: { tool: string }[] }[] }).blocks;
    const headings = blocks.filter((b) => b.type === 'heading').map((b) => b.text);
    expect(headings).toEqual(['Daily Quest — Mon · Gate', 'Status Window', 'Journey', 'This Week', 'Skill Ladders', 'Treasure', 'Titles', 'Skill Codex', 'History', 'Profile']);
    expect(blocks.find((b) => b.type === 'actions')?.buttons?.[0]?.tool).toBe('plugin_fitness_start');
    // Journey map + the codex: current and next exercise of each ladder (support hold is shared by dip and L-sit).
    const figures = blocks.filter((b) => b.type === 'figure');
    expect(figures).toHaveLength(1 + 13);
    expect(blocks.length).toBeLessThanOrEqual(100);
    expect(blocks.filter((b) => b.type === 'form').map((b) => b.tool)).toEqual(['plugin_fitness_treasure', 'plugin_fitness_profile', 'plugin_fitness_pain']);
    expect(renderPage(null, MONDAY, new Date(), 'UTC').blocks[0]).toMatchObject({ type: 'heading', text: 'Awakening' });
  });
});

// ---- guided quest -------------------------------------------------------------------------

describe('guided quest', () => {
  type B = { type: string; text?: string; title?: string; tool?: string; size?: string; items?: { label: string; value: string }[]; buttons?: { tool: string; args?: Record<string, unknown> }[] };
  const render = (host: ReturnType<typeof fakeHost>) => host.pages[0]!.render() as { blocks: B[]; refreshSeconds?: number };

  it('walks a training quest step by step with rest, then logs and completes it', () => {
    const clock = clockAt('2026-11-30T09:31:00Z'); // Monday
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80, pushups: 10, squats: 25, tower: false, timezone: 'Europe/Berlin' });
    host.call('plugin_fitness_gate', { pushups: 10, hollow_hold: 10 });
    clock.set('2026-12-02T09:31:00Z'); // Wednesday: training A

    const first = host.call('plugin_fitness_start');
    expect(first).toMatchObject({ running: true, quest: 'training', step: 1, current: { kind: 'warmup', name: 'Cat–Cow' } });
    let view = render(host);
    expect(view.blocks[0]!.text).toMatch(/^Training A — step 1 of 6$/);
    expect(view.blocks.find((b) => b.type === 'figure')).toMatchObject({
      size: 'lg',
      title: 'Warm-up · Cat–Cow',
      video: 'https://www.youtube.com/results?search_query=how+to+do+Cat%E2%80%93Cow+exercise',
    });
    expect(view.blocks.find((b) => b.type === 'form')?.tool).toBe('plugin_fitness_set');

    host.call('plugin_fitness_set', { value: 10 }); // cat-cow
    host.call('plugin_fitness_set', { value: 10 }); // wall slide
    const work = host.call('plugin_fitness_set', { value: 10 }); // prone Y raise, set 1
    expect(work.current).toMatchObject({ name: 'Prone Y Raise', set: 2, sets: 3 });
    expect(work.rest_seconds_left).toBe(45);
    view = render(host);
    expect(view.refreshSeconds).toBe(2);
    expect(view.blocks.find((b) => b.type === 'stats')?.items?.[0]).toMatchObject({ label: 'Rest', value: '0:45' });

    clock.set('2026-12-02T09:31:30Z');
    expect(host.call('plugin_fitness_status').streak_days).toBe(0);
    expect(render(host).blocks.find((b) => b.type === 'stats')?.items?.[0]?.value).toBe('0:15');
    host.call('plugin_fitness_skip', { what: 'rest' });
    expect(render(host).refreshSeconds).toBeUndefined();

    host.call('plugin_fitness_set', { value: 9 });
    host.call('plugin_fitness_set', { value: 8 });
    host.call('plugin_fitness_skip', { what: 'exercise' }); // push-up
    host.call('plugin_fitness_skip', { what: 'exercise' }); // split squat
    const done = host.call('plugin_fitness_end');
    expect(done.finished).toMatchObject({ outcome: 'complete', xp: 100, logged: [{ exercise: 'prone_y_raise', sets: [10, 9, 8] }] });
    expect(done.finished.skipped).toEqual(['Push-up', 'Bodyweight Squat', 'Dead Bug']);

    const complete = render(host);
    expect(complete.blocks[0]).toMatchObject({ type: 'heading', text: 'Quest complete' });
    expect(complete.blocks.some((b) => b.type === 'heading' && b.text === 'Skill Ladders')).toBe(true);
    expect(() => host.call('plugin_fitness_start')).toThrow(/already finished/);
    expect(host.call('plugin_fitness_status').streak_days).toBe(1);
  });

  it('a guided Gate shows each trial with its animation and clears the Gate at the end', () => {
    const clock = clockAt('2026-11-30T09:31:00Z');
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80, tower: false, pains: [{ area: 'shoulder', side: 'left', pain: 4 }] });
    host.call('plugin_fitness_start');
    for (let i = 0; i < 4; i++) host.call('plugin_fitness_set', { value: 1 }); // warm-ups
    const trial = render(host).blocks;
    expect(trial[0]!.text).toMatch(/step 5 of 5/);
    expect(trial.find((b) => b.type === 'figure')).toMatchObject({ title: 'Gate trial · Hollow Body Hold', size: 'lg' });
    const end = host.call('plugin_fitness_set', { value: 25 });
    expect(end.finished).toMatchObject({ outcome: 'gate', rankAfter: 'E' });
    expect(host.hunter().gates[0]!.results).toEqual({ hollow_hold: 25 });
    expect(render(host).blocks[0]).toMatchObject({ text: 'Gate cleared' });
  });

  it('ending before any work leaves the quest open', () => {
    const clock = clockAt('2026-12-01T09:31:00Z'); // Tuesday: recovery
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80 });
    host.call('plugin_fitness_start');
    expect(host.call('plugin_fitness_end').finished.outcome).toBe('abandoned');
    expect(host.hunter().quests).toEqual([]);
    expect(render(host).blocks[0]).toMatchObject({ text: 'Quest ended' });
  });
});

describe('rehab side quest and pain check', () => {
  it('adds gentle shoulder care while it hurts 1-6/10, never twice the same exercise, nothing above 6', () => {
    const s = tested();
    expect(questFor(s, MONDAY).sideQuest).toEqual([]);
    reportPain(s, MONDAY, 'shoulder', 'left', 4);
    const q = questFor(s, MONDAY);
    expect(q.sideQuestName).toBe('Repair the shoulder');
    // Wall slide is already the warm-up and prone Y raise stands in for pull-ups today.
    expect(q.sideQuest.map((x) => x.exercise)).toEqual(['side_lying_external_rotation', 'scapular_pushup']);
    reportPain(s, MONDAY, 'shoulder', 'left', 7);
    expect(questFor(s, MONDAY).sideQuest).toEqual([]);
    expect(s.painLog!.map((p) => p.pain)).toEqual([7]);
    reportPain(s, addDays(MONDAY, 1), 'shoulder', 'left', 3);
    expect(s.painLog!.map((p) => [p.date, p.pain])).toEqual([[MONDAY, 7], [addDays(MONDAY, 1), 3]]);
    const chart = renderPage(s, addDays(MONDAY, 1), new Date(), 'UTC').blocks.find((b) => b.type === 'chart' && b.title === 'Pain');
    expect(chart).toMatchObject({ series: [{ name: 'left shoulder', values: [7, 3] }] });
  });

  it('runs the side quest at the end of the guided quest for +20 XP and asks about the pain', () => {
    const clock = clockAt('2026-12-01T09:31:00Z'); // Tuesday: recovery
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80, pains: [{ area: 'shoulder', side: 'left', pain: 4 }] });
    const started = host.call('plugin_fitness_start');
    expect(started.side_quest).toBe('Repair the shoulder');
    let r = started;
    type V = { blocks: { type: string; text?: string; title?: string; video?: string }[] };
    const titles: string[] = [];
    while (r.running) {
      const view = host.pages[0]!.render() as V;
      const fig = view.blocks.find((b) => b.type === 'figure');
      if (fig?.title?.startsWith('Side quest')) {
        titles.push(fig.title);
        expect(view.blocks.find((b) => b.type === 'text')?.text).toMatch(/^Main quest done\. Side quest: Repair the shoulder — \d gentle exercises for \+20 XP/);
      }
      r = host.call('plugin_fitness_set', { value: 10 });
    }
    expect(titles.length).toBeGreaterThan(0);
    expect(titles[0]).toMatch(new RegExp(`^Side quest 1/${new Set(titles).size} · `));
    // Recovery + side quest + the first title (The Awakened).
    expect(r.finished).toMatchObject({ outcome: 'complete', sideQuest: 'Repair the shoulder', titles: ['The Awakened'], xp: 30 + 20 + 50 });
    const blocks = (host.pages[0]!.render() as { blocks: { type: string; title?: string; tool?: string; args?: Record<string, unknown> }[] }).blocks;
    const check = blocks.find((b) => b.type === 'form' && b.tool === 'plugin_fitness_pain');
    expect(check).toMatchObject({ title: 'How does your left shoulder feel now?', args: { area: 'shoulder', side: 'left' } });
  });
});

describe('dosing', () => {
  it('too easy raises the next target by two steps, too hard keeps it', () => {
    const s = tested();
    logSets(s, MONDAY, 'pushup', [10, 10, 10], 'easy');
    expect(questFor(s, addDays(MONDAY, 2)).main.find((m) => m.exercise === 'pushup')!.target).toEqual([12, 12, 12]);
    logSets(s, addDays(MONDAY, 2), 'pushup', [12, 11, 10], 'hard');
    expect(questFor(s, addDays(MONDAY, 4)).main.find((m) => m.exercise === 'pushup')!.target).toEqual([12, 11, 10]);
  });

  it('poor sleep or heavy soreness makes a light day; the feel on the last set is saved', () => {
    const clock = clockAt('2026-11-30T09:31:00Z');
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80 });
    host.call('plugin_fitness_gate', { pushups: 12, hollow_hold: 10 });
    clock.set('2026-12-02T09:31:00Z');
    const start = host.call('plugin_fitness_start', { sleep: 'poor', soreness: 'none' });
    expect(start.light_day).toBe('poor sleep');
    const a = host.hunter().active!;
    const push = a.steps.find((x) => x.exercise === 'pushup')!;
    expect(push).toMatchObject({ sets: 2, target: [8, 8] });
    expect((host.pages[0]!.render() as { blocks: { type: string; text?: string }[] }).blocks.some((b) => /Light day \(poor sleep\)/.test(b.text ?? ''))).toBe(true);
    // Walk to the push-ups and log them with a feel.
    let r = start;
    while (r.current.exercise !== 'pushup') r = host.call('plugin_fitness_skip', { what: 'exercise' });
    host.call('plugin_fitness_set', { value: 9 });
    host.call('plugin_fitness_skip', { what: 'rest' });
    host.call('plugin_fitness_set', { value: 9, feel: 'easy' });
    host.call('plugin_fitness_end');
    expect(host.hunter().logs.at(-1)).toMatchObject({ exercise: 'pushup', sets: [9, 9], feel: 'easy' });
    expect(() => host.call('plugin_fitness_set', { value: 1, feel: 'meh' })).toThrow(/feel must be/);
  });
});

describe('your path', () => {
  it('plans the week and explains every ladder', () => {
    const s = tested();
    const week = weekPlan(s, addDays(MONDAY, 2));
    expect(week.map((d) => d.label)).toEqual(['Training', 'Recovery', 'Training A', 'Recovery', 'Training B', 'Recovery', 'Recovery']);
    expect(week.map((d) => d.status)).toEqual(['missed', 'missed', 'today', 'planned', 'planned', 'planned', 'planned']);
    logSets(s, MONDAY, 'pushup', [15, 15, 15]);
    const push = ladderProgress(s).find((p) => p.ladder === 'push')!;
    expect(push).toMatchObject({ current: 'Push-up', next: 'Deep Push-up on Handles', needs: '3 × 15 in 2 sessions', top: 1 });
    reportPain(s, MONDAY, 'shoulder', 'left', 4);
    expect(ladderProgress(s).find((p) => p.ladder === 'push')!.held).toBe('shoulder pain 4/10');
    expect(push.feat).toMatch(/pressing/i);
  });
});

// ---- motivation: shields, titles, treasure, walks, journey, pushes ------------------------------

describe('motivation', () => {
  /** Complete the quest on each of these day offsets from MONDAY. */
  const doDays = (s: HunterState, days: number[]): void => {
    for (const d of days) completeQuest(s, addDays(MONDAY, d));
  };

  it('every 7 days in a row earn a shield that covers one missed day', () => {
    const s = tested();
    doDays(s, [0, 1, 2, 3, 4, 5, 6]);
    expect(streakInfo(s, addDays(MONDAY, 6))).toMatchObject({ days: 7, shields: 1, toNextShield: 7 });
    // Day 7 missed: the shield covers it.
    doDays(s, [8]);
    expect(streakInfo(s, addDays(MONDAY, 8))).toMatchObject({ days: 8, shields: 0, shielded: [addDays(MONDAY, 7)] });
    expect(weekPlan(s, addDays(MONDAY, 8))[0]!.status).toBe('shielded');
    // Today still open does not break it; a second miss without a shield does.
    expect(streakInfo(s, addDays(MONDAY, 9)).days).toBe(8);
    expect(streakInfo(s, addDays(MONDAY, 10)).days).toBe(0);
    expect(streak(s, addDays(MONDAY, 10))).toBe(0);
  });

  it('earns titles once, picks the newest unless one was chosen, and pushes them', () => {
    const s = tested();
    expect(checkRewards(s, MONDAY).titles).toEqual([]);
    doDays(s, [0]);
    const xp = s.xp;
    expect(checkRewards(s, MONDAY).titles).toEqual(['The Awakened']);
    expect(s.xp).toBe(xp + 50);
    expect(s.activeTitle).toBe('awakened');
    expect(checkRewards(s, MONDAY).titles).toEqual([]);
    expect(s.outbox!.map((p) => p.title)).toContain('[SYSTEM] Title earned');
    expect(() => chooseTitle(s, 'S-Rank Hunter')).toThrow(/not earned/);
    expect(chooseTitle(s, 'The Awakened')).toBe('The Awakened');
    // 4 days away, then back: a comeback, celebrated with its own title.
    doDays(s, [4]);
    expect(s.counters!.comebacks).toBe(1);
    expect(checkRewards(s, addDays(MONDAY, 4)).titles).toEqual(['The Returner']);
    expect(s.activeTitle).toBe('awakened');
    const status = titleStatus(s, addDays(MONDAY, 4));
    expect(status.find((t) => t.id === 'iron_will')).toMatchObject({ earned: null, now: 1, of: 7 });
  });

  it('treasure unlocks with progress, pushes a Claimed button and can be claimed once', () => {
    const s = tested();
    expect(() => addTreasure(s, MONDAY, 'Shoes', 'rank', 'E')).toThrow(/rank must be/);
    expect(() => addTreasure(s, MONDAY, 'Shoes', 'title', 'Grand Master')).toThrow(/title must be/);
    expect(() => addTreasure(s, MONDAY, '  ', 'level', 3)).toThrow(/name/);
    const shoes = addTreasure(s, MONDAY, 'New running shoes', 'level', '2');
    const trip = addTreasure(s, MONDAY, 'Weekend trip', 'title', 'seven dawns');
    expect(trip.target).toBe('iron_will');
    expect(treasureGoal(trip)).toBe('Title: Seven Dawns');
    expect(treasureProgress(s, shoes, MONDAY)).toEqual({ now: 1, of: 2 });
    expect(() => claimTreasure(s, MONDAY, shoes.id)).toThrow(/still locked/);
    s.xp = 100;
    const r = checkRewards(s, MONDAY);
    expect(r.treasures.map((t) => t.name)).toEqual(['New running shoes']);
    const push = s.outbox!.find((p) => p.title === '[SYSTEM] Treasure unlocked')!;
    expect(push.actions).toEqual([{ label: 'Claimed', tool: 'plugin_fitness_treasure', args: { action: 'claim', id: shoes.id } }]);
    expect(claimTreasure(s, MONDAY, shoes.id).claimedAt).toBe(MONDAY);
    expect(removeTreasure(s, trip.id).name).toBe('Weekend trip');
    expect(s.treasures!.map((t) => t.id)).toEqual([shoes.id]);
  });

  it('a bonus walk is +20 XP once a day; a light day earns its own title', () => {
    const clock = clockAt('2026-11-30T09:31:00Z');
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80, pushups: 15, tower: true });
    host.call('plugin_fitness_gate', { pushups: 15, hollow_hold: 30, dead_hang: 35, pullups: 4, dips: 2, l_sit: 0 });
    expect(() => host.call('plugin_fitness_walk', { minutes: 10 })).toThrow(/at least 20/);
    expect(host.call('plugin_fitness_walk')).toMatchObject({ already: false, xp: 20 });
    expect(host.call('plugin_fitness_walk').already).toBe(true);

    clock.set('2026-12-02T09:31:00Z'); // Wednesday: training
    let r = host.call('plugin_fitness_start', { sleep: 'poor' });
    while (r.running) r = host.call('plugin_fitness_set', { value: 8 });
    const titles = host.call('plugin_fitness_title').titles.filter((t: { earned: string | null }) => t.earned).map((t: { name: string }) => t.name);
    // 4 pull-ups at the Gate are the first strict pull-ups: Gravity Defier too.
    expect(titles).toEqual(['The Awakened', 'Gate Clearer', 'Unyielding', 'Gravity Defier']);
    expect(host.call('plugin_fitness_status')).toMatchObject({ title: 'Unyielding', title_bonus: '+25 XP for every light day', streak_shields: 0 });
  });

  it('only the worn title gives its bonus: XP, stats and streak shields', () => {
    const s = tested();
    s.titles = ['gatebreaker', 'disciplined', 'bar_breaker', 'unbroken', 'iron_will', 'mender', 'wanderer'].map((id) => ({ id, date: MONDAY }));
    expect(xpGain(s, 'training', 100)).toEqual({ xp: 100, note: '+100 XP' });

    chooseTitle(s, 'Devoted');
    expect(xpGain(s, 'training', 100)).toEqual({ xp: 110, note: '+100 XP, title +10' });
    expect(xpGain(s, 'recovery', 30).xp).toBe(30);
    const before = s.xp;
    completeQuest(s, addDays(MONDAY, 2));
    expect(s.xp - before).toBe(110);
    expect(s.quests.at(-1)!.xp).toBe(110);

    chooseTitle(s, 'Gate Clearer');
    expect(xpGain(s, 'gate', 300).xp).toBe(330);
    expect(xpGain(s, 'training', 100).xp).toBe(100);
    chooseTitle(s, 'Seven Dawns');
    expect(xpGain(s, 'recovery', 30).xp).toBe(32);
    chooseTitle(s, 'Self-Healer');
    expect(xpGain(s, 'sideQuest', 20).xp).toBe(30);
    chooseTitle(s, 'Roadwalker');
    expect(logWalk(s, addDays(MONDAY, 3), 30).xp).toBe(30);

    const plain = stats(s, MONDAY); // Roadwalker: no stat bonus
    chooseTitle(s, 'Gravity Defier');
    expect(stats(s, MONDAY)).toEqual({ ...plain, STR: plain.STR + 2 });
    expect(maxShields(s)).toBe(2);
    chooseTitle(s, 'Unbroken');
    expect(stats(s, MONDAY)).toEqual(plain);
    expect(maxShields(s)).toBe(3);
    expect(titleStatus(s, MONDAY).find((t) => t.id === 'apex')).toMatchObject({ name: 'S-Rank Hunter', bonus: '+20 to every stat' });
  });

  it('says on a Gate when a painful joint holds the next rank', () => {
    const clock = clockAt('2026-11-30T09:31:00Z'); // Monday: the first Gate
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80, pains: [{ area: 'shoulder', side: 'left', pain: 3 }] });
    const texts = (host.pages[0]!.render() as { blocks: { type: string; text?: string }[] }).blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '');
    expect(texts.some((t) => /^Rank D needs Push-ups 15: that trial waits until it stops hurting \(now left shoulder 3\/10/.test(t))).toBe(true);
  });

  it('draws the journey map and compares day 1 with now', () => {
    const s = tested();
    clearGate(s, MONDAY, { pushups: 12, hollow_hold: 20 });
    clearGate(s, addDays(MONDAY, 42), { pushups: 20, hollow_hold: 35 });
    const svg = journeyMapSvg(s, addDays(MONDAY, 42));
    for (const re of FORBIDDEN) expect(svg).not.toMatch(re);
    expect(svg).toMatch(/YOU · Lv \d+ · Day 43/);
    expect(thenVsNow(s)).toContainEqual(['Push-ups', '12', '20']);
    expect(nextGoals(s, addDays(MONDAY, 42)).some((g) => g.startsWith('Title: '))).toBe(true);
  });

  it('pushes rewards first (combined), then the Sunday weekly report, once', async () => {
    const clock = clockAt('2026-12-06T18:00:00Z'); // Sunday 19:00 in Berlin
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80, timezone: 'Europe/Berlin' });
    const tick = host.schedules[0]!;
    await tick(); // the Daily Quest push (Sunday is a recovery day)
    host.call('plugin_fitness_complete'); // first quest: The Awakened
    host.call('plugin_fitness_treasure', { action: 'add', name: 'Coffee', when: 'quests', value: 1 });
    expect(await tick()).toEqual({ sent: 'reward' });
    const reward = host.pushes.at(-1)!;
    expect(reward.title).toBe('[SYSTEM] 2 new messages');
    expect(reward.body).toMatch(/Title earned: The Awakened[\s\S]*Coffee/);
    expect(reward.actions).toHaveLength(1);
    expect(await tick()).toEqual({ sent: null });
    // The report waits for 20:00 and for a hunter older than today.
    clock.set('2026-12-06T19:05:00Z');
    expect(await tick()).toEqual({ sent: null });
    clock.set('2026-12-13T19:05:00Z');
    expect(await tick()).toEqual({ sent: 'weekly' });
    expect(host.pushes.at(-1)).toMatchObject({ title: '[SYSTEM] Weekly report' });
    // No Gate cleared yet, so it opens on Monday.
    expect(host.pushes.at(-1)!.body).toMatch(/Next week: Mon Gate, Wed Training A, Fri Training B\./);
    expect(host.pushes.at(-1)!.body).toMatch(/Weekly weigh-in/);
    expect(await tick()).not.toEqual({ sent: 'weekly' });
  });
});

// ---- pushes that reach no device ------------------------------------------------------------------

describe('pushes that reach no device', () => {
  const SETUP = { age: 30, height_cm: 180, weight_kg: 80, timezone: 'Europe/Berlin' };
  /** A Hunter awakened on Tuesday 2026-12-01 at 10:00, a recovery day. */
  const tuesday = () => {
    const clock = clockAt('2026-12-01T09:00:00Z');
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', SETUP);
    return { clock, host };
  };

  it('tries the Daily Quest push again that day, and never again once it arrived', async () => {
    const { clock, host } = tuesday();
    host.push.answer = () => ALL_REFUSED;
    clock.set('2026-12-01T09:30:00Z'); // 10:30, quest time
    expect(await host.tick()).toEqual({ sent: 'quest', delivered: false });
    expect(host.hunter().notified.quest).toBeUndefined();
    expect(host.hunter().pushTries!.quest).toMatchObject({ date: '2026-12-01', attempts: 1, error: 'refused by all 2 devices' });
    expect(await host.tick()).toEqual({ sent: null }); // not every minute
    expect(host.texts().some((t) => /^Push not delivered\. Daily Quest: refused by all 2 devices \(1 try, next try 10:31\)/.test(t))).toBe(true);

    clock.set('2026-12-01T09:31:00Z');
    expect(await host.tick()).toEqual({ sent: 'quest', delivered: false });
    host.push.answer = () => DELIVERED;
    expect(await ticksWithPush(host, clock, '2026-12-01T09:31:00Z', 120)).toEqual([5]);
    expect(host.hunter().notified.quest).toBe('2026-12-01');
    expect(host.hunter().pushTries?.quest).toBeUndefined();
    expect(host.pushes).toHaveLength(3);
    expect(host.texts().some((t) => /Push not delivered/.test(t))).toBe(false);
  });

  it('stops after six tries with growing pauses; the evening warning then has its own tries', async () => {
    const { clock, host } = tuesday();
    host.push.answer = () => {
      throw new Error('push service down');
    };
    clock.set('2026-12-01T09:30:00Z');
    expect(await host.tick()).toEqual({ sent: 'quest', delivered: false });
    // 1, 5, 15, 60 and 180 minutes after each failed try, then nothing until the evening.
    expect(await ticksWithPush(host, clock, '2026-12-01T09:30:00Z', 530)).toEqual([1, 6, 21, 81, 261]);
    expect(host.hunter().notified.quest).toBe('2026-12-01');
    expect(host.hunter().pushTries!.quest).toEqual({ date: '2026-12-01', attempts: 6, error: 'push service down' });
    expect(host.texts().some((t) => /Daily Quest: push service down \(6 tries, no more tries today\)/.test(t))).toBe(true);
    // 19:30: the warning goes out, and is tried again a minute later.
    expect(await ticksWithPush(host, clock, '2026-12-01T18:29:00Z', 3)).toEqual([1, 2]);
    expect(host.pushes.at(-1)).toMatchObject({ title: '[SYSTEM] Warning' });
  });

  it('does not repeat a push when no device is subscribed', async () => {
    const { clock, host } = tuesday();
    host.push.answer = () => NO_DEVICE;
    clock.set('2026-12-01T09:30:00Z');
    expect(await host.tick()).toEqual({ sent: 'quest', delivered: false });
    expect(host.hunter().notified.quest).toBe('2026-12-01');
    expect(await ticksWithPush(host, clock, '2026-12-01T09:30:00Z', 120)).toEqual([]);
    const texts = host.texts();
    expect(texts.some((t) => /^No device is subscribed to push/.test(t))).toBe(true);
    expect(texts.some((t) => /Push not delivered/.test(t))).toBe(false);
  });

  it('puts rewards that reached no device back into the outbox once, and sends them when a device is there', async () => {
    const { clock, host } = tuesday();
    clock.set('2026-12-01T09:31:00Z');
    expect(await host.tick()).toEqual({ sent: 'quest' });
    host.call('plugin_fitness_complete'); // the first quest: a title, which is a reward push
    const waiting = host.hunter().outbox!.map((p) => p.body);
    expect(waiting).toHaveLength(1);

    host.push.answer = () => ALL_REFUSED;
    expect(await host.tick()).toEqual({ sent: 'reward', delivered: false });
    expect(host.hunter().outbox!.map((p) => p.body)).toEqual(waiting);
    expect(await host.tick()).toEqual({ sent: null }); // it waits for its next try

    // A new reward joins the ones that wait; nothing is doubled by the next failed try.
    host.call('plugin_fitness_treasure', { action: 'add', name: 'Coffee', when: 'quests', value: 1 });
    clock.set('2026-12-01T09:32:00Z');
    expect(await host.tick()).toEqual({ sent: 'reward', delivered: false });
    expect(host.hunter().outbox!.map((p) => p.body)).toEqual([...waiting, expect.stringMatching(/^Coffee: /)]);

    host.push.answer = () => DELIVERED;
    expect(await ticksWithPush(host, clock, '2026-12-01T09:32:00Z', 60)).toEqual([5]);
    expect(host.pushes.at(-1)!.body).toMatch(/Title earned: The Awakened[\s\S]*Coffee/);
    expect(host.hunter().outbox).toBeUndefined();
    expect(host.hunter().pushTries?.reward).toBeUndefined();
  });

  it('tries the weekly report again as well', async () => {
    const clock = clockAt('2026-12-07T09:00:00Z'); // Monday
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', SETUP);
    clock.set('2026-12-13T19:05:00Z'); // Sunday 20:05
    host.push.answer = () => ALL_REFUSED;
    expect(await host.tick()).toEqual({ sent: 'weekly', delivered: false });
    expect(host.hunter().notified.weekly).toBeUndefined();
    host.push.answer = () => DELIVERED;
    clock.set('2026-12-13T19:06:00Z');
    expect(await host.tick()).toEqual({ sent: 'weekly' });
    expect(host.hunter().notified.weekly).toBe('2026-12-13');
    expect(host.pushes.filter((p) => p.title === '[SYSTEM] Weekly report')).toHaveLength(2);
  });
});

// ---- state of version 1, reset, Gates, dates ----------------------------------------------------------

describe('state of version 1', () => {
  // What version 1 ("fitness mission") kept under the key "mission".
  const v1 = {
    version: 1,
    activeMissionId: 'm1',
    missions: [
      {
        id: 'm1',
        type: 'fitness_180',
        status: 'active',
        profile: { age: 30, heightCm: 180, weightKg: 82 },
        habits: {},
        equipment: { level: 'bodyweight' },
        restrictions: { shoulder: { side: 'left', status: 'watch', lastPain: 4 }, knee: { status: 'cleared', lastPain: 6 } },
        history: [{ id: 'w1', date: '2026-10-01', workoutId: 'A1', completed: true }],
        weightHistory: [{ date: '2026-09-01', weightKg: 84 }, { date: '2026-10-01', weightKg: 82, waistCm: 92 }, { date: 'soon', weightKg: 80 }],
        painHistory: [],
      },
    ],
  };

  it('keeps what still means the same for the Awakening and removes the old key', () => {
    const host = fakeHost(clockAt('2026-11-30T09:31:00Z'), { mission: v1 });
    expect(host.data.has('mission')).toBe(false);
    expect(host.data.get('carryover')).toEqual({
      age: 30,
      heightCm: 180,
      weightKg: 82,
      body: [{ date: '2026-09-01', weightKg: 84 }, { date: '2026-10-01', weightKg: 82, waistCm: 92 }],
      pains: [{ area: 'shoulder', side: 'left', pain: 4 }],
    });

    const blocks = (host.pages[0]!.render() as { blocks: { type: string; text?: string; fields?: { name: string; value?: unknown }[] }[] }).blocks;
    expect(blocks.some((b) => b.type === 'text' && /Carried over from the earlier version/.test(b.text ?? ''))).toBe(true);
    const fields = blocks.find((b) => b.type === 'form')!.fields!;
    expect(['age', 'height_cm', 'weight_kg'].map((n) => fields.find((f) => f.name === n)!.value)).toEqual([30, 180, 82]);

    const res = host.call('plugin_fitness_setup', { tower: false });
    expect(res.carried_over).toMatch(/previous version/);
    expect(res.status.profile).toMatchObject({ age: 30, heightCm: 180, weightKg: 82 });
    expect(host.hunter().body).toEqual([{ date: '2026-09-01', weightKg: 84 }, { date: '2026-10-01', weightKg: 82, waistCm: 92 }, { date: '2026-11-30', weightKg: 82 }]);
    expect(host.hunter().injuries).toMatchObject([{ area: 'shoulder', side: 'left', pain: 4 }]);
    expect(host.data.has('carryover')).toBe(false);
    // Weigh-ins from before the first day are history, not "day 1".
    expect(thenVsNow(host.hunter()).some((row) => row[0] === 'Weight (kg)')).toBe(false);
  });

  it('what is given at the Awakening wins over what was carried over', () => {
    const host = fakeHost(clockAt('2026-11-30T09:31:00Z'), { mission: v1 });
    host.call('plugin_fitness_setup', { age: 31, weight_kg: 79, pains: [{ area: 'knee', side: 'both', pain: 2 }] });
    expect(host.hunter().profile).toMatchObject({ age: 31, heightCm: 180, weightKg: 79 });
    expect(host.hunter().injuries.map((i) => i.area)).toEqual(['knee']);
  });

  it('keeps nothing when a Hunter already exists; the old key still goes', () => {
    const host = fakeHost(clockAt('2026-11-30T09:31:00Z'), { mission: v1, hunter: newHunter(profile(), MONDAY) });
    expect([host.data.has('mission'), host.data.has('carryover')]).toEqual([false, false]);
    expect(host.hunter().body).toEqual([]);
  });
});

describe('reset, Gates and dates through the tools', () => {
  const SETUP = { age: 30, height_cm: 180, weight_kg: 80, tower: false, timezone: 'Europe/Berlin' };

  it('a reset keeps the Hunter it replaces, and restore brings it back', () => {
    const host = fakeHost(clockAt('2026-12-01T09:31:00Z')); // Tuesday
    host.call('plugin_fitness_setup', { ...SETUP, name: 'First Hunter' });
    host.call('plugin_fitness_complete');
    expect(() => host.call('plugin_fitness_setup', { ...SETUP, name: 'Second Hunter' })).toThrow(/already exists/);

    const again = host.call('plugin_fitness_setup', { ...SETUP, name: 'Second Hunter', reset: true });
    expect(again.previous_hunter).toMatch(/backup/);
    expect([host.hunter().profile.name, host.hunter().quests.length]).toEqual(['Second Hunter', 0]);

    expect(host.call('plugin_fitness_setup', { restore: true }).status.hunter).toBe('First Hunter');
    expect(host.hunter().quests).toHaveLength(1);
    // The two changed places, so the restore can be taken back too.
    expect(host.call('plugin_fitness_setup', { restore: true }).status.hunter).toBe('Second Hunter');
    expect(() => fakeHost(clockAt('2026-12-01T09:31:00Z')).call('plugin_fitness_setup', { restore: true })).toThrow(/no earlier Hunter/);
  });

  it('a Gate is cleared on its day and once', () => {
    const clock = clockAt('2026-11-30T09:31:00Z'); // Monday: the Awakening Gate
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', SETUP);
    host.call('plugin_fitness_gate', { pushups: 10, hollow_hold: 10 });
    const xp = host.hunter().xp;
    expect(() => host.call('plugin_fitness_gate', { pushups: 50, hollow_hold: 60 })).toThrow(/already cleared/);
    clock.set('2026-12-02T09:31:00Z'); // Wednesday: training
    expect(() => host.call('plugin_fitness_gate', { pushups: 50 })).toThrow(/No Gate is open on 2026-12-02\. The next one opens on the first training day from 2027-01-11/);
    expect([host.hunter().gates.length, host.hunter().xp, host.hunter().best.pushups]).toEqual([1, xp, 10]);
  });

  it('refuses dates before the first day and dates that do not exist', () => {
    const host = fakeHost(clockAt('2026-12-02T09:31:00Z')); // Wednesday
    host.call('plugin_fitness_setup', SETUP);
    host.call('plugin_fitness_gate', { pushups: 10, hollow_hold: 10 });
    expect(() => host.call('plugin_fitness_complete', { date: '2026-12-01' })).toThrow(/before the Hunter's first day \(2026-12-02\)/);
    expect(() => host.call('plugin_fitness_log', { exercise: 'squat', sets: [10], date: '2026-11-01' })).toThrow(/before the Hunter's first day/);
    expect(() => host.call('plugin_fitness_walk', { date: '2026-11-31' })).toThrow(/real date/);
    expect(() => host.call('plugin_fitness_walk', { date: '2026-12-03' })).toThrow(/future/);
    expect([host.hunter().quests.length, host.hunter().logs.length, host.hunter().walks ?? []]).toEqual([1, 0, []]);
  });

  it('counts every quest ever done, also past what the record list keeps', () => {
    const s = tested();
    s.startDate = addDays(MONDAY, -1100);
    s.quests = Array.from({ length: 1100 }, (_, i) => ({ date: addDays(MONDAY, i - 1100), type: 'recovery' as const, xp: 30 }));
    const trip = addTreasure(s, MONDAY, 'Trip', 'quests', 1101);
    completeQuest(s, MONDAY);
    expect(s.quests).toHaveLength(1100); // the list is capped …
    expect(s.counters!.quests).toBe(1101); // … the count is not
    expect(checkRewards(s, MONDAY).treasures.map((t) => t.id)).toEqual([trip.id]);
    expect(thenVsNow(s)).toContainEqual(['Quests done', '0', '1101']);
    // A Hunter from before the counter starts from the records it has.
    const old = tested();
    completeQuest(old, MONDAY);
    completeQuest(old, addDays(MONDAY, 1));
    delete old.counters!.quests;
    completeQuest(old, addDays(MONDAY, 2));
    expect(old.counters!.quests).toBe(3);
  });

  it('a guided quest still completes when the day turns into a Gate halfway', () => {
    const clock = clockAt('2026-11-30T09:31:00Z'); // Monday
    const host = fakeHost(clock);
    // Pain keeps every trial out of the Awakening Gate, so today is training.
    host.call('plugin_fitness_setup', { ...SETUP, pains: [{ area: 'shoulder', side: 'left', pain: 4 }, { area: 'lower_back', side: 'both', pain: 3 }] });
    expect(host.call('plugin_fitness_today').type).toBe('training');
    let r = host.call('plugin_fitness_start');
    host.call('plugin_fitness_pain', { area: 'lower_back', side: 'both', pain: 0 }); // … and now a trial is possible
    expect(host.call('plugin_fitness_today').type).toBe('gate');
    while (r.running) r = host.call('plugin_fitness_set', { value: 8 });
    expect(r.finished).toMatchObject({ outcome: 'complete' });
    expect(host.hunter().quests).toMatchObject([{ date: MONDAY, type: 'training', session: 'A' }]);
    clock.set('2026-12-02T09:31:00Z'); // Wednesday: the Gate is still due
    expect(host.call('plugin_fitness_today').type).toBe('gate');
  });
});

// ---- the contract with the host ----------------------------------------------
// Shinobi checks every call against the tool's inputSchema before the handler
// runs, also for the buttons and forms of the page and for the buttons of a
// push. These tests stay last: they also look at every page and push the tests
// above produced and at every argument their handlers read.

describe('the contract with the host', () => {
  type Shown = { blocks: { type: string; tool?: string; title?: string; buttons?: { label: string; tool: string }[] }[] };
  const show = (host: ReturnType<typeof fakeHost>) => host.pages[0]!.render() as Shown;
  const forms = (page: Shown) => page.blocks.filter((b) => b.type === 'form').map((b) => b.tool);
  const buttons = (page: Shown) => page.blocks.flatMap((b) => (b.type === 'actions' ? (b.buttons ?? []).map((x) => x.label) : []));

  it("every page action and notification action satisfies its tool's input schema", async () => {
    // The Awakening: empty, and filled in from what version 1 left behind.
    const clock = clockAt('2026-11-30T09:31:00Z'); // Monday
    expect(forms(show(fakeHost(clock)))).toEqual(['plugin_fitness_setup']);
    expect(forms(show(fakeHost(clock, { carryover: { age: 41, heightCm: 180, weightKg: 82, body: [], pains: [] } })))).toEqual(['plugin_fitness_setup']);

    // A Hunter with a sore shoulder on the day of the Awakening Gate.
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80, pushups: 10, squats: 25, tower: false, timezone: 'Europe/Berlin', pain_area: 'shoulder', pain_side: 'left', pain: 4 });
    let page = show(host);
    expect(buttons(page)).toContain('▶  ENTER THE GATE');
    expect(forms(page)).toEqual(['plugin_fitness_treasure', 'plugin_fitness_profile', 'plugin_fitness_pain']); // new reward, profile, pain report
    host.call('plugin_fitness_start'); // a trial: one all-out set, the number is required
    expect(forms(show(host))).toEqual(['plugin_fitness_set']);
    host.call('plugin_fitness_end'); // nothing logged
    expect(buttons(show(host))).toContain('▶  START AGAIN');

    // Training on Wednesday, with a reward that the first quest earns and a second title to choose from.
    host.call('plugin_fitness_gate', { pushups: 10, hollow_hold: 10 });
    host.call('plugin_fitness_treasure', { action: 'add', name: 'New running shoes', when: 'quests', value: 1 });
    host.call('plugin_fitness_treasure', { action: 'add', name: 'A massage', when: 'level', value: 50 });
    clock.set('2026-12-02T09:31:00Z');
    page = show(host);
    expect(forms(page)).toContain('plugin_fitness_start'); // the readiness check
    expect(forms(page).filter((t) => t === 'plugin_fitness_treasure')).toHaveLength(2); // add and remove
    let r = host.call('plugin_fitness_start', { sleep: 'poor', soreness: 'none' });
    const seen = new Set<string>();
    while (r.running) {
      page = show(host); // every step: a set to record, or a rest to skip
      for (const label of buttons(page)) seen.add(label);
      for (const tool of forms(page)) seen.add(String(tool));
      if (r.rest_seconds_left) host.call('plugin_fitness_skip', { what: 'rest' });
      r = host.call('plugin_fitness_set', { value: 10, feel: 'ok' });
    }
    expect([...seen].sort()).toEqual(['End quest', 'Skip rest  ⏭', 'Skip this exercise', 'plugin_fitness_set']);
    page = show(host); // quest complete: the reward to claim, the pain check, the walk, the weigh-in, the titles
    expect(buttons(page)).toEqual(expect.arrayContaining(['✓ Claimed: New running shoes', '🚶 I walked 30 min today (+20 XP)']));
    expect(forms(page)).toEqual(expect.arrayContaining(['plugin_fitness_pain', 'plugin_fitness_profile', 'plugin_fitness_title', 'plugin_fitness_treasure']));

    // Pushes: the reward with its "Claimed" button, and on a recovery day the Daily Quest with "Done".
    await host.tick();
    clock.set('2026-12-03T09:31:00Z'); // Thursday, a recovery day, after quest time
    await host.tick();
    expect(host.pushes.flatMap((p) => (p.actions ?? []).map((a) => (a as { label: string }).label)).sort()).toEqual(['Claimed', 'Done']);

    // Every tool the page or a push has a button, a field or a form for was seen.
    expect([...new Set(pageActions.map((a) => a.tool))].sort()).toEqual([
      'plugin_fitness_end',
      'plugin_fitness_pain',
      'plugin_fitness_profile',
      'plugin_fitness_set',
      'plugin_fitness_setup',
      'plugin_fitness_skip',
      'plugin_fitness_start',
      'plugin_fitness_title',
      'plugin_fitness_treasure',
      'plugin_fitness_walk',
    ]);
    expect([...new Set(pushActions.map((a) => a.tool))].sort()).toEqual(['plugin_fitness_complete', 'plugin_fitness_treasure']);
    expect(problemsWith([...pageActions, ...pushActions], toolDefs)).toEqual([]);
    // The check is the host's: a form field the schema does not know would make the whole form do nothing.
    const pain = toolDefs.get('plugin_fitness_pain')!.inputSchema;
    expect(checkArgs(pain, { area: 'shoulder', pain: 3, where: 'left' })).toMatchObject({ ok: false, error: expect.stringMatching(/unknown argument 'where'/) });
    expect(checkArgs(pain, { area: 'shoulder', pain: '3' })).toEqual({ ok: true, args: { area: 'shoulder', pain: 3 } });
  });

  it('a guided set cannot be sent without its number', () => {
    const clock = clockAt('2026-11-30T09:31:00Z'); // Monday
    const host = fakeHost(clock);
    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80, pushups: 10, squats: 25, tower: false, timezone: 'Europe/Berlin' });
    host.call('plugin_fitness_gate', { pushups: 10, hollow_hold: 10 });
    clock.set('2026-12-02T09:31:00Z'); // Wednesday: training
    host.call('plugin_fitness_start');
    type Field = { name: string; required?: boolean; value?: number };
    const form = (host.pages[0]!.render() as { blocks: { type: string; fields?: Field[] }[] }).blocks.find((b) => b.type === 'form')!;
    // The field starts at the target and is required: an emptied field never becomes a call the tool refuses.
    expect(form.fields![0]).toMatchObject({ name: 'value', required: true, value: expect.any(Number) });
    expect(checkArgs(toolDefs.get('plugin_fitness_set')!.inputSchema, {})).toEqual({ ok: false, error: "argument 'value' is required" });
  });

  it('the sets of a log may be named up to set10, in the schema as in the handler', () => {
    const host = fakeHost(clockAt('2026-11-30T09:31:00Z'));
    host.call('plugin_fitness_setup', { age: 30, height_cm: 180, weight_kg: 80, timezone: 'Europe/Berlin' });
    const named = { exercise: 'squat', set1: 12, set2: 12, set3: 11, set4: 10, set5: 10, set6: 9, set10: 8 };
    const checked = checkArgs(toolDefs.get('plugin_fitness_log')!.inputSchema, named);
    expect(checked).toEqual({ ok: true, args: named });
    host.call('plugin_fitness_log', named);
    expect(host.hunter().logs.at(-1)).toMatchObject({ exercise: 'squat', sets: [12, 12, 11, 10, 10, 9, 8] });
    expect(checkArgs(toolDefs.get('plugin_fitness_log')!.inputSchema, { exercise: 'squat', set11: 8 })).toMatchObject({ ok: false, error: expect.stringMatching(/unknown argument 'set11'/) });
  });

  it('no handler reads an argument its schema does not declare', () => {
    expect(argumentReads.size).toBeGreaterThanOrEqual(13); // of 17 tools, three take no argument
    expect(undeclaredReads(argumentReads, toolDefs)).toEqual([]);
  });
});
