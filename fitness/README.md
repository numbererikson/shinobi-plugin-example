# shinobi-plugin-fitness — The System

A bodyweight strength trainer for [Shinobi](https://github.com/numbererikson/shinobi),
dressed as a hunter-RPG "System": a **Daily Quest** every day, **ranks E → S**
earned at **Gates** (test days), stats, level-ups and skill unlocks.

The goal is strength you can carry anywhere at a normal body weight — pull,
push, legs and core — not bodybuilding. No heavy loads and no training to
failure: every movement climbs a **ladder** from easy to elite (dead hang →
pull-up → archer pull-up, wall push-up → pseudo planche push-up, squat →
pistol squat…), and you climb it when you own the current step.

Works with a power tower (pull-up bar + dip handles) or with just the floor,
a wall and a chair.

## What you get

- **Guided quests.** Press **START QUEST** and the page walks you through it
  one step at a time: a large animation of the exercise, "Set 2 of 3 — target
  10 reps", a box for what you actually did and **✓ Set done**. Between sets a
  rest countdown runs (with *Skip rest*), then the next set or exercise. At the
  end everything is logged and the quest completes by itself: XP, level-ups,
  unlocked skills and what tomorrow brings. *Skip this exercise* and *End
  quest* are always there. The same flow works from chat
  (`plugin_fitness_start` → `plugin_fitness_set` …).
- **Readiness and effort.** A quick check before the start ("How did you
  sleep? Sore muscles?"): poor sleep or heavy soreness makes a light day (one
  set fewer, bottom of the range — showing up still counts). The last set of
  each exercise asks how it felt: *too easy* raises the next target by two
  steps, *too hard* keeps it.
- **Side quests for what hurts.** While an area hurts 1–6/10, gentle rehab
  moves for it (e.g. *Repair the shoulder*: wall slide, prone Y raise,
  side-lying external rotation, scapular push-up) run automatically after the
  main work for +20 XP, labelled *Side quest 1/3* and so on; skip them or end
  the quest and the main quest still counts. The *Quest complete* screen asks how it feels now, and the
  history charts the pain over time.
- **The motivation layer.** Progress you can feel, not just numbers:
  - **Journey map** E → S with a *you are here* marker between your rank and
    the next, the three closest goals (next skill, title, treasure) and a
    *then vs now* table (day 1 against today).
  - **Real-world feats.** Every ladder step says what it lets you do outside
    ("Pull-up: pull your own body up onto a wall, a ledge, out of a pool").
  - **Titles** earned along the way, early wins first (*The Awakened*,
    *Gate Clearer*, *Unyielding* for a light day, *The Returner* for coming
    back after 3+ days away, *Seven Dawns* for 7 days in a row … *S-Rank
    Hunter*). Each carries a passive bonus, and only the title you wear gives
    it, so picking one is a choice: *Gate Clearer* +10% XP on Gates,
    *Unyielding* +25 XP per light day, *Gravity Defier* +2 STR, *Self-Healer*
    +10 XP per side quest, *Unbroken* a third streak shield, *S-Rank Hunter*
    +20 to every stat, and so on. Bonuses touch XP, stats and shields, never
    the workout itself.
  - **Treasure**: real rewards you set for yourself (running shoes at level
    10, a massage at a 30-day streak, a trip at rank C). The System tells you
    when you have earned one, with a *Claimed* button.
  - **Streak shields**: every 7 days in a row earn one (hold up to 2, more
    with a streak title worn); a missed day spends a shield instead of
    breaking the streak.
  - **Bonus walk**: 30 minutes, any day, +20 XP.
- **This Week.** Day by day: done / today / planned / shielded.
- **Skill Ladders.** Every skill is a ladder from easiest to hardest exercise;
  *step 3/6* is the 3rd of 6. Each shows exactly what unlocks the next step
  ("3 × 15 in 2 sessions — 1/2 done") and its real-world feat, or why it is
  on hold. The next rank's checklist (with your best results and the next
  Gate) sits under the Journey map. When pain keeps a Gate trial out and that
  trial is a rank requirement, the Gate says the rank holds until it stops
  hurting.
- **Skill Codex.** The current and the next exercise of every ladder with its
  animation; warm-up, mobility and rehab moves show theirs inside the quest.
- **Daily Quest.** Training days alternate session A (pull, push, legs, core)
  and B (pull, dip, hinge, L-sit, legs) of about 40 minutes with a short
  warm-up; other days are a 10-minute recovery quest (mobility). Every fifth
  week is a deload.
- **Ladders and double progression.** Each exercise has a range (e.g. 3 × 3–8).
  Today's target is one rep more than last time; hit the top of the range in
  two sessions and the next skill unlocks. Fall clearly short twice and the
  System recalibrates one step down.
- **Injury-aware.** Report pain 0–10 per area (shoulder, elbow, wrist, lower
  back, hip, knee, ankle). 1–2: train below pain; 3–4: only light work for that
  area; 5+: the area rests. Exercises are swapped automatically for easier ones
  on the same ladder or a floor alternative, and the quest says why.
- **Gates every 6 weeks** (and when you add a power tower): one all-out set of
  pull-ups, push-ups, dips, dead hang, hollow hold and L-sit. Results place you
  on the ladders and decide your rank. The first training day is the
  Awakening Gate. A Gate is cleared on its own day and once: logging results
  on another day, or a second time, is refused.
- **Status Window**: rank, level/XP, STR · AGI · VIT · END, streak, active
  status effects, what the next rank needs.
- **Animated figures.** Every exercise has a looping animation — outlined,
  shaded body on a hologram grid, a faint "ghost" of the end position, an
  arrow showing the direction of the movement, framed tight around the
  figure — plus three plain cues, the most common mistake and a
  **Watch video** button: a YouTube search for a how-to of that exercise
  (a search, not one chosen video, so it never goes stale).
- **Dashboard page** (*Apps → The System*, right after Music) in the
  `hologram` theme: today first (START / current step / rest / complete),
  then the Status Window, Journey, This Week, Skill Ladders, Treasure, Titles, the Skill
  Codex, history charts (reps per week, pain, weight), Gate results, the
  System log, and the profile and pain forms. A weekly weigh-in form appears
  after the quest when the last weight is a week old.
- **Pushes**: the Daily Quest at your chosen time, an optional 19:30 warning
  if it is still open (recovery quests get a *Done* button), level-ups,
  rank-ups, unlocked skills, titles and treasure (with *Claimed*), a Sunday
  20:00 weekly report (trainings, reps, streak, next week, weigh-in
  reminder), and a line in Shinobi's morning brief.
- **A push that reaches no device is tried again.** A push counts as
  delivered when at least one device took it. If every device refused it or
  the push service could not be reached, the Daily Quest, the evening warning
  and the weekly report are sent again 1, 5, 15, 60 and 180 minutes after each
  failed try: six tries, the same day only. A push that arrived is never sent
  twice. Rewards that reached no device go back into the queue and follow the
  same pauses; after the last try they stay in the System log only. When no
  device is subscribed at all there is nothing to repeat, and the page says so.
  While a push is open, the page shows "Push not delivered" with the reason
  and the next try.

Nutrition and habit tracking are deliberately out of scope.

## Install

From the Shinobi dashboard: **Plugins → Catalog → Fitness → Install →
Restart now**. Or drop the single-file bundle into the plugins folder:

```bash
curl -fsSL -o ~/.shinobi/plugins/shinobi-plugin-fitness.mjs \
  https://raw.githubusercontent.com/numbererikson/shinobi-plugin-example/main/fitness/standalone/shinobi-plugin-fitness.mjs
```

Needs Shinobi **0.13+** for the full page (figure and form blocks, the
`hologram` theme) and **0.14+** for the video buttons. The tools work on any host with `registry.state`; older
hosts simply leave out the blocks they do not know.

Then open *The System* and fill in the registration form, or tell Claude
"set me up in The System: 30, 180 cm, 80 kg, power tower arriving next week".

## Tools

| Tool | Purpose |
| --- | --- |
| `plugin_fitness_setup` | Awaken a Hunter: age, height, weight, optional baseline (push-ups, pull-ups, squats…), training days, quest time, time zone, equipment, pain. `reset: true` starts over and keeps the replaced Hunter as one backup; `restore: true` brings it back. |
| `plugin_fitness_status` | Status Window: rank, level, XP, stats, streak, injuries, ladders, best results, next Gate, next-rank requirements. |
| `plugin_fitness_today` | Today's quest with targets per set, rest, cues and adjustments (and the guided session in progress, if any). |
| `plugin_fitness_start` | Start or resume today's quest as a guided session; `sleep` (good/ok/poor) and `soreness` (none/some/heavy) can make it a light day. |
| `plugin_fitness_set` | Report the set just done (reps or seconds; a Gate trial's result), with `feel` (easy/ok/hard) on an exercise's last set. Moves to rest / next set / next exercise; the last one logs and completes the quest. |
| `plugin_fitness_skip` | Skip the current rest (`what: "rest"`) or exercise (`what: "exercise"`). |
| `plugin_fitness_end` | End the guided quest now; what was done is logged. |
| `plugin_fitness_log` | Log one exercise's sets (`sets: [6, 5, 5]`, or `set1`…`set10`). Unlocks/recalibrates. |
| `plugin_fitness_complete` | Complete today's training or recovery quest (XP, streak). |
| `plugin_fitness_pain` | Report pain 0–10 for an area and side; 0 clears it. |
| `plugin_fitness_profile` | Weight, waist, height, age, name, training days, quest time, evening warning, time zone, equipment. Every change is kept in the history. |
| `plugin_fitness_gate` | Log Gate trial results on a Gate day, once per Gate; updates bests, ladders and rank. |
| `plugin_fitness_exercise` | How to do an exercise; without an id, the full catalogue by ladder. |
| `plugin_fitness_history` | Quests, sets, body measurements, Gates and profile changes for the last N days. |
| `plugin_fitness_treasure` | Real-world rewards: `add` (name, `when`: level/rank/streak/quests/title, `value`), `claim`, `remove` (id) or `list`. |
| `plugin_fitness_title` | Earned titles and the ones ahead with progress; with `id`, the title shown under the Hunter name. |
| `plugin_fitness_walk` | Log a ~30-minute bonus walk (at least 20): +20 XP, once a day. |

The plugin returns facts in English (exercise ids, targets, cues, `[SYSTEM]`
messages); the LLM explains them to the user in the user's own language.

Shinobi 0.19.0 and newer checks every call against the tool's input schema
before the handler runs, also for the buttons and forms of the page and the
buttons of a push. The page and the pushes send only what the schemas
describe, and every argument a handler reads is declared: the tests hold both
(`the contract with the host` in `src/fitness.test.ts`).

## Rules at a glance

| | |
| --- | --- |
| XP | training quest 100 · recovery 30 · Gate 300 · skill unlock 150 · rank up 500 · side quest 20 · title 50 · bonus walk 20 |
| Streak | consecutive days with a quest; 7 in a row earn a shield (hold up to 2, more with a streak title worn) that covers one missed day |
| Level | level *n* needs 50 · *n* · (*n* − 1) XP |
| Ranks | E → D → C → B → A → S, decided only at Gates and never lost. Requirements combine test results (e.g. C: 8 pull-ups, 25 push-ups, 8 dips, 45 s hang, 40 s hollow hold) and ladder levels (e.g. C: Bulgarian split squat). Without a tower the pull/dip trials are waived up to rank C. |
| Stats | STR from pull/push/dip levels and bests · AGI from core and L-sit · VIT from legs and hinge · END from hang time and consistency |

All rules are pure functions in [`src/rules.ts`](src/rules.ts) and, for the
motivation layer (titles, treasure, journey map, weekly report),
[`src/journey.ts`](src/journey.ts); the catalogue, ladders and figure poses
are in [`src/exercises.ts`](src/exercises.ts), the real-world feats in
[`src/feats.ts`](src/feats.ts).

## Development

```bash
npm install
npm test          # vitest: rules, tools, page, every figure
npm run bundle    # tsc + esbuild → standalone/shinobi-plugin-fitness.mjs (commit it)
npm run preview   # preview/index.html: every figure, live and frozen across its loop
```

Figures are generated from key poses (joint angles, or IK targets for hands
and feet) by [`src/figure.ts`](src/figure.ts) into self-contained SVG with SMIL
animation. Shinobi draws them as images, so they cannot run script; keep them
free of external references (`#id` only).

State is one JSON document under `registry.state` key `hunter` (`version: 2`),
updated atomically. Sets, quests, events and history are capped so it stays
small; the number of quests ever done is counted apart from the capped list,
so titles and treasure keep counting. Two more keys can exist:

- `hunter_backup`: the Hunter replaced by the last `reset: true`, so a reset
  can be taken back with `restore: true` (the two then change places).
- `carryover`: see below. It is removed at the Awakening.

Dates given to the tools must exist and lie between the Hunter's first day
and today.

### Coming from version 1

Version 1 of this plugin (the "fitness mission") kept a different kind of
state under the key `mission`. Its plan, phases and workout log have no
counterpart in The System and are not converted. At the first start of this
version:

- if no Hunter exists yet, the facts that mean the same are kept for the
  Awakening: age, height, the latest weight, the weigh-ins (as history from
  before day 1) and the pain of a joint that was not marked as cleared. The
  registration form shows them filled in; whatever you enter wins;
- if a Hunter already exists, nothing is taken over;
- in both cases the `mission` key is removed.

## Not medical advice

The System is a general training plan. It does not replace a doctor or a
physiotherapist; if pain persists, get it looked at and tell the System what
they said.

## License

MIT
