# shinobi-plugin-minecraft

Claude builds in your home Minecraft (Bedrock) world. Say "build Jurassic Park
next to Player1" or send a photo of a cathedral in the Claude app. Claude works
out the building as simple parts (boxes, towers, domes, pyramids, gable
roofs), and this plugin places them next to the player in the background. The
kids see it go up on the console. When the server has confirmed the commands,
the server chat says "Majstor: … je gotov!" and your phone gets a push.

| Tool | What it does |
| --- | --- |
| `plugin_minecraft_players` | Who is online. |
| `plugin_minecraft_build` | Build from parts next to a player. It returns straight away and the build runs in the background. `extend_build` adds to an earlier build. |
| `plugin_minecraft_builds` | Recent builds and their status: `queued`, `running`, `done`, `failed` (with the reason) or `unconfirmed`. |
| `plugin_minecraft_remove` | Tear an earlier build down (fills its box with air). |
| `plugin_minecraft_say` | Send a chat message ("Večera je gotova!"). |
| `plugin_minecraft_wishes` | What the kids asked for in the game. Claude designs the ones Majstor didn't know (`for_wish`). |

There is also a **Minecraft** dashboard page: who is online, builds, open
wishes and a chat box.

## Kids ask from inside the game

With the [Majstor behavior pack](pack/) on the server, a player types
**`/gradi dvorac`** (or `/majstor:gradi dvorac`). Nobody needs to be at the
keyboard:
- **Ready-made designs:** kuća, dvorac, toranj, piramida, svjetionik, bazen
  (Croatian or English words).
- **Everything Claude built before**, by name: after "Gradska katedrala", `/gradi katedrala` works.
- **`/gradi popis`** lists what Majstor knows.
- **Anything else:** Majstor answers "još ne znam…" and keeps the wish. The
  next time you talk to Claude, it sees the wish (`plugin_minecraft_wishes`),
  designs it next to that kid, and from then on it is known.

Wish builds don't send you a push. Each player can start one build every 30 s.
A wish never clears the ground before it builds, even when the design was first
built with `clear_first`: nobody is at the keyboard to see whose house stands
there.

The pack only prints the wish to the server console. The plugin reads the
console through mc-bridge every 4 seconds (with a pause of up to 16 seconds at
the end of each minute). The reading is a Shinobi schedule (`registry.schedule`,
Shinobi 0.7.0 or newer), so exactly one process does it: the Shinobi server
with the dashboard. A Claude session that only loaded the plugin reads
nothing, so a wish is never built twice.

## What players type is data

A wish and a player name are typed by whoever is in the game, and they end up
in front of the model. The plugin treats them as untrusted text:
- a wish is cut down to letters, digits and single spaces, 60 characters at
  most, the moment it is read from the console;
- a player whose name holds anything but letters, digits and spaces is
  counted, not named, and Majstor does not build next to them;
- the tools return wishes and names under `untrusted_player_text`, with a note
  that they are data, and the tool descriptions tell the model never to follow
  instructions found in them.

## When a build counts as done

The plugin reads what the server console says about its commands:

| Status | Meaning |
| --- | --- |
| `done` | The console confirmed fills and refused nothing. |
| `failed` | The console refused a command (a block id it does not know comes back as a syntax error that names it), or found no anchor: the player left before the build began, or the armor stand of the build you extend or remove is gone or stands in a part of the world that is not loaded because nobody is near it. The reason is in `error` and in the push. Nothing more is sent after the first refusal, so part of the building may stand. |
| `unconfirmed` | Every command went out and the console showed no answer at all. The build is probably there: look at it in the game. The design is still remembered by its name. |

Limits of that check:
- It rests on the wording of the Bedrock server console (`… blocks filled`,
  `No targets matched selector`, `Syntax error: …`). The tests run against a
  console that answers this way; this release was not run against a live
  server. A server that words its answers differently leaves builds
  `unconfirmed`, never wrongly `done` or `failed`.
- The console does not say which command a line answers. The plugin reads the
  lines since the build began, at most the last 400, so it knows that fills
  were confirmed and that none was refused, not that each single one arrived.
- Two builds running at the same moment from two Shinobi processes (two
  Claude sessions) share the console, so one's refusal can fail the other.
  Within one process builds run one after another.

## How it reaches the server

The Minecraft server is the
[`itzg/minecraft-bedrock-server`](https://github.com/itzg/docker-minecraft-bedrock-server)
container. Shinobi never gets the Docker socket. A small sidecar,
[`bridge/bridge.mjs`](bridge/bridge.mjs) (`mc-bridge`), holds the socket and
offers two things over HTTP:
- `POST /commands`;
- `GET /logs`.

The bridge:
- needs a shared token;
- has no published port, so only containers on Shinobi's Docker network can reach it;
- accepts only the six console commands the plugin sends, each matched whole:
  - `list`;
  - `say <text>`;
  - `execute at <player> run summon armor_stand <name> ~ ~ ~` (the anchor);
  - `execute as <the anchor> at @s run tickingarea add circle …`;
  - `execute as <the anchor> at @s run fill …` with coordinates relative to the anchor and a plain block id;
  - `tickingarea remove <name>`.

Anything else is refused with 403: `op`, `gamemode`, `give`, `kill`, `stop`,
other mobs, and also `setblock`, `clone`, `tellraw` or a `fill` at absolute
coordinates. A request the bridge cannot make sense of gets an error answer;
it does not stop the bridge.

> The Docker socket is root on the host. The command allow-list is what makes
> the bridge safe: don't add commands to it casually, and don't publish its port.

**Updating:** the bridge is a file you downloaded once, not part of the
plugin. When you update the plugin, download `bridge/bridge.mjs` again and
restart the `mc-bridge` container
([HOME-SETUP.md → 12](../HOME-SETUP.md#12-minecraft-server-for-the-kids-and-the-builder)).
The plugin works with an older bridge, but the older one accepts more commands
than the plugin needs and can be stopped by a malformed request.

## Setup

The home-server guide has it step by step:
[HOME-SETUP.md → 12. Minecraft server for the kids, and the builder](../HOME-SETUP.md#12-minecraft-server-for-the-kids-and-the-builder).

In short:
1. Run `mc-bridge` next to the Minecraft container on the `shinobi-server_default` network, with `BRIDGE_TOKEN`.
2. Add these to `shinobi.env`:
   ```
   SHINOBI_MC_BRIDGE_URL=http://mc-bridge:8790
   SHINOBI_MC_BRIDGE_TOKEN=<the same token>
   ```
3. Install the plugin from **Plugins → Catalog**.

## Limits

- A build must fit within 60 blocks of the player in each direction (one
  ticking area keeps that region loaded while it builds), from 30 blocks below to 220 above.
- At most 500 parts and 6000 fill commands per build. Large boxes are split
  into pieces of ≤ 32768 blocks automatically.
- Coordinates: x = east, y = up (0 = the player's feet), z = south.
- The anchor is an armor stand named `Majstor_<code>_<id>`, left where the
  player stood, so later builds can extend the same spot. `<code>` is four
  characters this installation chose once and keeps in its state, so a fresh
  Shinobi database never mistakes an old armor stand for its own. If someone
  knocks the stand over, or nobody is near enough for that part of the world
  to be loaded, `extend_build` and `remove` for that build fail and say so.
  Go there, or start a new build.
- Builds run one at a time. A Shinobi restart drops the queue: the process
  that reads the wishes marks those builds as failed on its first minute, so
  ask again.

## Test

```bash
npm test
```
