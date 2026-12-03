# shinobi-plugin-adguard

Run a home [AdGuard Home](https://adguard.com/adguard-home/overview.html) by
voice from any MCP client (Claude app, Claude Code, Codex). Examples:

- "let the kids watch YouTube until 19:00"
- "block TikTok on the kids' PC"
- "YouTube only 17–19 on weekdays"
- "what was the TV doing today?"
- "this shop won't load, unblock it"
- "pause ad blocking for 10 minutes"

The plugin is a thin client for AdGuard Home's own REST API, the one its web
UI uses. AdGuard keeps owning the rules. The plugin adds friendly device names,
**device groups** ("djeca"/"kids") and **timed undo**: a temporary change is
reverted on time by itself, even if Shinobi restarts in between. It is a
single ESM file with zero runtime dependencies.

## Tools

| Tool | Purpose |
| --- | --- |
| `plugin_adguard_devices` | Named devices with blocked services, allowed windows and last activity; groups; unnamed active devices (with hostnames AdGuard learned); the temporary changes still running; devices silent for 24 h (probably no longer using AdGuard as DNS) |
| `plugin_adguard_name_device` | Name a device by IP, MAC or current name ("192.168.50.21 is TV dnevna"), or rename it |
| `plugin_adguard_group` | Create, change or delete a group of devices |
| `plugin_adguard_services` | `block` / `allow` services (youtube, tiktok, roblox, …) for a device or group, permanently or for `minutes` (1–43200) / `until` "19:00"; `list` shows the service names; `cancel_undo` drops the pending undo of a device or group |
| `plugin_adguard_schedule` | Weekly allowed windows per device or group ("pon-pet 17:00–19:00", "vikend 10–20"); `clear` removes them |
| `plugin_adguard_activity` | Most visited sites, blocked count and latest blocked requests for a device, group or everyone |
| `plugin_adguard_stats` | House-wide totals, busiest devices by name, most blocked and visited domains |
| `plugin_adguard_site` | Block or allow one website for everyone or a device/group; `remove` deletes the rule of that same target |
| `plugin_adguard_rewrite` | Point a domain at a private IPv4 address for everyone or a device/group, e.g. a Minecraft featured server at the home server for the PS5; `remove` deletes the rewrite of that same target |
| `plugin_adguard_protection` | Pause filtering for `minutes` (1–1440, required), or turn it back on |

Names and groups match regardless of case or diacritics ("djecji pc" finds
"Dječji PC").

**How "allowed windows" work.** AdGuard can pause service blocking on a weekly
schedule. A device with YouTube blocked and a window "mon–fri 17:00–19:00" can
watch YouTube only in that window. One window per day.

**How temporary changes work.** A temporary change lies on top of a device's
normal setting. "Allow YouTube until 19:00" removes the block now and records
what to put back in Shinobi's plugin state (`registry.state`, so it is backed
up with the brain). A timer puts it back at 19:00. If Shinobi was down at that
moment, the undo runs on the next start or tool call.

- **Only what the change altered is put back.** "Block YouTube for 30 minutes"
  on a device where YouTube is already blocked leaves it blocked afterwards.
  "Allow TikTok until 19:00" where TikTok is not blocked blocks nothing at
  19:00. The tool says so in its answer (`note`).
- **The newest change decides a service.** A newer change for the same device
  and service takes that service out of an older undo; the older undo keeps
  its other services and its own time. A permanent change ends the pending
  undo for the services it names. When the last temporary change ends, the
  device is back at its normal setting.
- **"Until 19:00" is the next time the clock reads 19:00** in the plugin's
  time zone, also across a change of clocks: on the night the clocks move, the
  undo still runs when the clock shows the time you said. A time the clocks
  skip that night (02:30 when 02:00 becomes 03:00) is taken as that much
  later, 03:30.
- **Renaming a device** through the plugin renames it in its pending undo too.
- **A device AdGuard no longer knows** (renamed or removed in AdGuard's own
  pages) keeps its undo. It is shown on the page, in `plugin_adguard_devices`
  and in the morning brief until the device is back under its name, or until
  you drop the undo (the button on the page, or `plugin_adguard_services` with
  `action: "cancel_undo"`). Dropping an undo changes nothing in AdGuard.

**Site rules and rewrites.** Each target has its own rule per domain: everyone,
one device, or one group. A rule for the kids' PC does not replace the one for
the PS5 or the one for everyone, and `remove` deletes only the rule of the
target you name (no target = the rule for everyone). The answer lists the
rules other targets still have (`otherRules`). The plugin recognises only the
rules it writes itself (`||domain^`, `@@||domain^`, with or without
`$client='…'`, and `||domain^$dnsrewrite=<IPv4>`); a rule written by hand with
other modifiers is never changed or deleted.

**What the tools refuse.** The arguments come from a language model, so the
plugin checks them itself, before it sends anything to AdGuard:
- `plugin_adguard_rewrite` points a domain only at a private address (`10.x`,
  `172.16–31.x`, `192.168.x`, `100.64–127.x`). To allow any IPv4 address, set
  `SHINOBI_ADGUARD_ALLOW_PUBLIC_REWRITE=1` (see Configuration).
- `plugin_adguard_protection` pauses filtering only with `minutes` from 1 to
  1440. Filtering never stays off without an end.
- `minutes` of a temporary block or allow must be a number from 1 to 43200
  (30 days), and `action` must be `block`, `allow`, `list` or `cancel_undo`.

## Dashboard page

On Shinobi 0.4.0 or newer the plugin adds **Apps → AdGuard** to the dashboard sidebar. The page shows:
- protection status and request and blocked counts, with a 10-minute pause button;
- each group with its devices, plus one-tap **Allow youtube 1 h** and **Block youtube now** buttons for every service blocked in the group;
- running temporary changes and when they end; an undo whose device AdGuard no longer knows is marked, with a button to drop it;
- a device table with blocked services, allowed windows and last activity. Devices silent for a day are flagged ⚠.

It refreshes every 30 seconds.

"Last activity" is one query-log search per device. The plugin runs six at a
time, for at most four seconds in all, and keeps each answer for a minute, so
many devices or a slow AdGuard never hold the page up. A device AdGuard has
not answered about yet shows **…** on the page and is listed under
`lastSeenUnknown` by `plugin_adguard_devices` (unknown, not "never"); a
later refresh has the answer.

## Configuration

Read from the Shinobi host's environment on every call:

| Variable | Meaning |
| --- | --- |
| `SHINOBI_ADGUARD_URL` | AdGuard Home web address, e.g. `http://192.168.50.100` |
| `SHINOBI_ADGUARD_USER` | AdGuard admin user |
| `SHINOBI_ADGUARD_PASSWORD` | AdGuard admin password |
| `SHINOBI_ADGUARD_TZ` | IANA time zone for "until 19:00" and schedules. Falls back to `TZ`, then the process zone. Docker containers run in UTC unless you set it. |
| `SHINOBI_ADGUARD_ALLOW_PUBLIC_REWRITE` | Optional. Set to `1` to let `plugin_adguard_rewrite` point a domain at any IPv4 address. Without it only private ranges are accepted (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`), so a request cannot send the whole house to a server on the internet. |

## Setup with Shinobi in Docker

From inside the container, AdGuard is reached at the host's LAN address; it
does not need to be published anywhere else.

Add the AdGuard settings to the `shinobi.env` next to `compose.yaml` (see
HOME-SETUP step 2). The password is typed at a hidden prompt:

```bash
cd ~/shinobi-server
{
  echo "SHINOBI_ADGUARD_URL=http://192.168.50.100"
  echo "SHINOBI_ADGUARD_USER=admin"                # your AdGuard login name
  read -r -s -p "AdGuard password: " P; echo >&2; echo "SHINOBI_ADGUARD_PASSWORD=$P"; unset P
  grep -q '^TZ=' shinobi.env || echo "TZ=Europe/Berlin"   # your own zone
} >> shinobi.env
docker compose up -d                               # picks up the new settings
```

Then install the plugin: Dashboard → **Plugins → Catalog → AdGuard →
Install → Restart now**.

Check from the laptop. The token is read from the env file and not shown:

```bash
curl -s http://127.0.0.1:8765/mcp \
  -H "Authorization: Bearer $(grep ^SHINOBI_DASHBOARD_TOKEN= ~/shinobi-server/shinobi.env | cut -d= -f2)" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"plugin_adguard_devices","arguments":{}}}'
```

Then, in a new chat in the Claude app, start with "show me the devices on the
network". Name the ones you care about and make a group ("put the kids' PC,
PS5, TV and Android box into group djeca").

## Morning brief

On Shinobi 0.10.0 and newer, the server's daily morning brief includes a
network section:
- requests and the blocked share for the statistics period;
- the busiest device;
- a warning when protection is off;
- temporary changes still running, e.g. "YouTube allowed until 19:00";
- an undo that is waiting for a device AdGuard no longer knows;
- "AdGuard: not reachable" when it does not answer.

## Limits

- Only devices whose DNS points at AdGuard are covered. A device that joins
  another Wi-Fi network, or gets its DNS from the ISP router, silently drops
  out. `plugin_adguard_devices` flags named devices that have been quiet for
  24 hours.
- Give important devices a fixed IP (outside the router's DHCP range, or a
  reservation), so a name always means the same device.
- The plugin works with each device's own list of blocked services. A device
  that still uses AdGuard's global list gets its own list at the first block
  or allow through the plugin, starting from that device's own (usually empty)
  list: the global list then no longer applies to it, also after a temporary
  change has ended.
- A determined user can change a device's DNS by hand. For a hard cut-off,
  such as no internet after bedtime, use the router's own parental control,
  which blocks by MAC address.

## Test

```bash
npm test   # node --test against an in-process fake AdGuard Home; no install needed
```
