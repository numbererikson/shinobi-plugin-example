# shinobi-plugin-example

Plugins for [Shinobi](https://github.com/numbererikson/shinobi), kept in one
repository:

- a minimal example plugin (`index.mjs`, one tool) to copy when you write
  your own;
- five plugins that one household runs on its home server every day. They are
  published as working examples, not as a product.

> **Building a home server?** [HOME-SETUP.md](HOME-SETUP.md) walks through an old
> laptop running Shinobi, the fitness and music plugins, Cloudflare access from
> the Claude app, nightly backups and optional AdGuard Home, end to end.

## What to expect from the household plugins

They were written for one home, and it shows:

- The music plugin speaks announcements in Croatian by default. The Minecraft
  plugin talks to the players in Croatian (`/gradi`, "Majstor").
- No plugin has a time zone of its own: each takes the server's
  (`SHINOBI_TIMEZONE` or `TZ`) unless you set one for it. The guide sets both
  to the household's zone, so set your own.
- The setup steps assume the server from [HOME-SETUP.md](HOME-SETUP.md): an
  old laptop with Docker, MPD, AdGuard Home and a Minecraft Bedrock server.

Read a plugin before you install it. A plugin runs inside the Shinobi process
with full access to the server. Some of these also act outside it: one changes
DNS filtering for a whole house, one edits a Minecraft world.

## Plugins in this repo

| Plugin | Path | Tools | What it shows |
| --- | --- | --- | --- |
| `shinobi-plugin-example` | root (`index.mjs`) | 1 | The minimal template: one tool that reads a project through the read-only `ShinobiApi` and returns it as a Markdown brief. |
| `shinobi-plugin-fitness` | [`fitness/`](fitness/) | 17 | "The System": a bodyweight strength trainer over `registry.state`, with a themed dashboard page (animated SVG figures, forms), schedules, pushes and a brief section. TypeScript with tests, bundled to one file with esbuild. |
| `shinobi-plugin-music` | [`music/`](music/) | 10 | Single file, no dependencies. Drives a local MPD player: play by artist, song or genre, skip, volume, library, ban list, speaker or phone stream, spoken announcements. |
| `shinobi-plugin-adguard` | [`adguard/`](adguard/) | 10 | Single file, no dependencies. Talks to AdGuard Home's REST API: per-device service blocks with timed undo, weekly windows, device groups, activity, site rules, DNS rewrites, pause. |
| `shinobi-plugin-remember` | [`remember/`](remember/) | 10 | Single file, no dependencies. Encrypted personal memory and reminders, using `registry.schedule` (every minute) and `registry.notify` (push with Done and Snooze buttons). Needs Shinobi 0.7.0+. |
| `shinobi-plugin-minecraft` | [`minecraft/`](minecraft/) | 6 | Single file, no dependencies. Builds in a Bedrock world from simple parts (boxes, towers, domes, roofs) in the background, through a whitelisting bridge sidecar. |

Each plugin folder has its own `package.json`, README and tests. A plugin's
version is the one in its `package.json`.

## Install

**From the dashboard.** Plugins → Plugins on this server → **Catalog** lists
the five household plugins from [`catalog.json`](catalog.json). The catalog
points at the files on this repository's `main` branch. Press **Install**, then
**Restart now** (in Docker) or restart Shinobi yourself.

The catalog names a `version` and a `sha256` for every plugin. Shinobi (0.19.0
or newer) downloads the file, works out its SHA-256 and installs it only when
that is the one in the catalog; otherwise it says the file does not match the
catalog and writes nothing. The Plugins page shows the installed version and
the one the catalog offers. A plugin installed from a URL that is in no
catalog has no version: an update is found by comparing the content.

**As a file.** A single-file plugin is loaded from the plugins folder:
`~/.shinobi/plugins/`, `/data/plugins` in the Docker image, or wherever
`SHINOBI_PLUGINS_DIR` points. Copy the `.mjs` file there and restart Shinobi.
For the example plugin:

```bash
mkdir -p ~/.shinobi/plugins
curl -fsSL -o ~/.shinobi/plugins/shinobi-plugin-example.mjs \
  https://raw.githubusercontent.com/numbererikson/shinobi-plugin-example/main/index.mjs
```

**Check that it loaded.** Dashboard → **Plugins** lists every plugin Shinobi
found, with the tools it registered and any load error. Open a new chat in your
MCP client afterwards: a chat that was already open keeps its old tool list.

## Use the example

From your MCP client:

```text
mcp__shinobi__plugin_export_markdown { "project_id": 1 }
```

Or in words:

```text
"Export project 1 as Markdown and save it to ./project-1-brief.md"
```

The agent calls the tool, takes the `markdown` field and writes the file.

## How the example works

It uses the read-only `ShinobiApi` facade that Shinobi passes to every
plugin's `register` function. The whole surface is described in
[docs/plugin-development.md](https://github.com/numbererikson/shinobi/blob/main/docs/plugin-development.md)
in the main Shinobi repo. The plugin pulls:

- `api.getProject(id)`: the project header
- `api.listSubtasks({ projectId })`: every task with status and priority
- `api.listDecisions({ projectId, limit: 20 })`: recent decisions
- `api.listDeadEnds({ projectId, limit: 20 })`: recent dead ends
- `api.listNotes({ projectId, limit: 20 })`: recent notes
- `api.getContext(id)`: conventions, don't-touch list, deploy notes

and renders them as one Markdown document.

## What a plugin can do

- **Shinobi's own data is read-only for plugins.** The `api` facade reads
  projects, tasks, decisions and notes. To change them, a tool returns what
  should be written and the LLM calls a built-in tool such as `log_decision` or
  `create_task`. The example plugin only reads.
- **A plugin keeps its own state** in `registry.state`. It can also add a
  dashboard page, run on a schedule, send push notifications and add lines to
  the morning brief. The household plugins use all of these.
- **Nothing limits what a plugin does outside Shinobi.** The AdGuard plugin
  changes filtering rules, the music plugin controls a player, the Minecraft
  plugin places blocks.
- **The input schema is a contract.** Shinobi 0.19.0 and newer checks every
  call against the tool's `inputSchema` before the handler runs: a call from
  an MCP client, a button, a text field or a form on a plugin page, a button
  on a notification. An argument the schema does not declare is refused, and
  the button that sent it does nothing. So declare every argument the handler
  reads, and let pages and notifications send only what the schema describes.
- **Check in the handler what a schema cannot say.** Arguments come from a
  language model: an address that must be private, a date that must exist, a
  name that goes into another program's command. Older Shinobi versions check
  nothing, so a handler never relies on the schema alone.

## Write your own

1. Copy `index.mjs` and keep the `export default function register` signature.
2. Name each tool `plugin_<name>_<verb>`. Shinobi refuses tool names that do
   not match `/^plugin_[a-z][a-z0-9_]*$/`.
3. Put the file into the plugins folder and restart Shinobi to test it.
4. To share it, publish the file where it can be downloaded. Shinobi installs
   a plugin as one file, from a catalog or from a URL; since 0.19.0 it no
   longer installs npm packages.

`peerDependencies` in `package.json` names the oldest Shinobi the example
works with (`@shinobiapps/shinobi >=0.1.3`).

## Tests

```bash
cd music && npm test        # the same in adguard, remember and minecraft: node --test, nothing to install
cd fitness && npm ci && npm test
```

CI runs every plugin's tests, checks that the fitness bundle matches its
sources, and checks `catalog.json`: every URL points at a file in this
repository, and every `version` and `sha256` is that of the file.

Every suite ends with two tests of the contract above: every button, text
field and form of the plugin's page and every button of its notifications
must pass the input schema of the tool it calls, and no handler may read an
argument its schema does not declare. They share
[`test-helpers/check-action-args.mjs`](test-helpers/check-action-args.mjs),
which makes the same check as Shinobi and collects the calls a rendered page
can send. Use it for your own plugin: it has no dependency.

## Changing a plugin

1. Change the plugin and its tests, and bump the version in its `package.json`.
2. For fitness, rebuild the published file: `cd fitness && npm run bundle`.
3. In the repository root, run `npm run catalog`. It writes the plugin's
   version and the SHA-256 of its file into `catalog.json`; `npm run
   catalog:check` only compares. Commit the catalog with the change: CI fails
   on a catalog that is behind its files, and Shinobi would refuse the install.

The hash is of the bytes GitHub serves, so the published files are LF in
every checkout (`.gitattributes`). The catalog script stops on a file that
holds a CR instead of hashing something nobody will download.

## License

MIT. See [LICENSE](./LICENSE).
