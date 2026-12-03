# Home server from an old laptop: Shinobi + training + music

One guide, top to bottom, for turning an old laptop into a home server that
the Claude app talks to from anywhere:

- **Shinobi**: the shared MCP brain (projects, decisions, notes), reachable
  at `https://shinobi.<your-domain>/mcp` through a Cloudflare Tunnel, no open ports.
- **Fitness plugin ("The System")**: a bodyweight strength trainer ("what do
  I train today", log sets, weight, pain) with a Daily Quest push and animated
  exercise demos on the dashboard.
- **Music plugin**: "play rock", "play Led Zeppelin", "next", "this one
  annoys me", playing through the laptop's headphone jack into a home
  theater's AUX input, or as a stream to a phone on the home Wi-Fi.
- **Backups** of the brain to a private GitHub repo every night, with a phone
  alert when one fails.
- Optional: **AdGuard Home** for ad and site blocking per device.
- A **USB backup disk** with a nightly copy of Shinobi and the music, plus a
  folder shared on the home network only.
- **Remember plugin**: personal memory ("what's the Wi-Fi password?") and
  reminders that arrive as push notifications on the phone.
- A **Minecraft server** for the kids, where Claude builds on request.

Written for **Shinobi 0.19.0 or newer**: the sign-in page, the plugin catalog
with a version and a checksum for every plugin, and the pages, schedules and
push notifications the plugins use are described as that version has them. On
an older server, update Shinobi first (Maintenance → Update Shinobi). Every
step after the Ubuntu install runs over SSH from another computer.
Replace `youruser` with the laptop user, `192.168.50.100` with the laptop's IP
and `example.com` with your domain.

## What you need

| Thing | Notes |
| --- | --- |
| An old laptop | Any x86-64 with 4 GB RAM is plenty. Leave it plugged in, lid closed. |
| A USB stick (8 GB) | For the Ubuntu installer. |
| A domain on Cloudflare | Free plan. The domain's DNS must be on Cloudflare (status **Active**). |
| A Claude plan with custom connectors | For the Claude app on phone and desktop. |
| A GitHub account | For the private backup repo. |
| A 3.5 mm cable | Laptop headphone jack → home theater AUX. |

---

## 1. Ubuntu on the laptop

1. Download **Ubuntu Server 24.04 LTS** (or Desktop, both work) and write it
   to the USB stick with [Rufus](https://rufus.ie) or balenaEtcher.
2. Boot the laptop from USB (HP: **F9** boot menu, **F10** BIOS). Install with
   the whole disk, and tick **Install OpenSSH server**.
3. Remove the stick and reboot.

> **HP "Boot Device Not Found" after install:** older HP BIOSes refuse a GPT
> disk without the protective-MBR boot flag. Boot the USB again → "Try
> Ubuntu" / shell, then `sudo parted /dev/sda disk_set pmbr_boot on` (check
> the disk name with `lsblk`) and reboot.

Keep it running with the lid closed:

```bash
sudo sed -i 's/^#\?HandleLidSwitch=.*/HandleLidSwitch=ignore/; s/^#\?HandleLidSwitchExternalPower=.*/HandleLidSwitchExternalPower=ignore/' /etc/systemd/logind.conf
sudo systemctl restart systemd-logind
```

Give the laptop a fixed address: in the router's DHCP settings, reserve an
IP (e.g. `192.168.50.100`) for the laptop's MAC address. From now on:

```bash
ssh youruser@192.168.50.100
```

---

## 2. Docker and Shinobi

```bash
sudo apt update && sudo apt install -y docker.io docker-compose-v2 git curl
sudo usermod -aG docker youruser
exit                                   # reconnect so the docker group applies
```

Shinobi runs from a folder with two files: `compose.yaml` (how to run it)
and `shinobi.env` (settings and the dashboard token, readable only by you).

```bash
mkdir ~/shinobi-server && cd ~/shinobi-server
curl -fsSLO https://raw.githubusercontent.com/numbererikson/shinobi/main/compose.yaml
umask 077
{
  echo "SHINOBI_DASHBOARD_TOKEN=$(openssl rand -hex 24)"
  echo "SHINOBI_TIMEZONE=Europe/Berlin"   # your own zone
  echo "TZ=Europe/Berlin"
} > shinobi.env
docker compose up -d
docker compose ps                      # shinobi ... (healthy) after ~20 s
curl http://127.0.0.1:8765/health      # {"ok":true,...}
```

**Save the token in a password manager**: every client needs it. Show it
with `grep TOKEN ~/shinobi-server/shinobi.env`. It is never printed in logs.

The `shinobi-data` volume holds the database, plugins and keys. Recreating
or upgrading the container never touches it.

---

## 3. Cloudflare Tunnel: reach it from anywhere

Cloudflare dashboard → **Zero Trust** (first time: pick the **Free** plan).

1. **Networks → Connectors → Create a tunnel** → **Cloudflared** → name
   `shinobi` → Save.
2. Under "Install and run a connector", set the OS dropdown to **Debian /
   64-bit** (it defaults to Windows). Run the two shown blocks on the laptop:
   first the apt install, then `sudo cloudflared service install eyJ...`.
3. When the connector shows **Connected**, open **Published application
   routes → Add**:
   - Subdomain `shinobi`, domain `example.com`
   - Service: type **HTTP**, URL **`localhost:8765`**
4. Cloudflare → your domain → **SSL/TLS → Edge Certificates → Minimum TLS
   Version = 1.2**. A 1.3 minimum breaks every call from Claude's cloud.

Test from the phone: `https://shinobi.example.com/health` → `{"ok":true}`.
Open `https://shinobi.example.com`: a sign-in page asks for the token once,
then the browser stays signed in for 30 days.

**Optional, recommended before sharing the address:** put Cloudflare Access
in front of the dashboard. It adds an email login that lasts a month per
device, and it leaves `/mcp` and the OAuth pages open for Claude:
[cloudflare-access.md](https://github.com/numbererikson/shinobi/blob/main/docs/cloudflare-access.md).

---

## 4. Connect the Claude app

claude.ai → **Settings → Connectors → Add custom connector**:

- Name: `Shinobi`
- URL: `https://shinobi.example.com/mcp/home` (only the URL: no token, no headers)

`/mcp/home` carries the home tools only (music, AdGuard, Remember, fitness),
so everyday chats are not crowded with development tools. `/mcp` carries
everything. Use that one for Claude Code.

Press **Connect**. A Shinobi page asks "Allow Claude?". Enter your dashboard
token once, or just press **Allow** if this browser is already signed in to
the dashboard. Claude gets its own revocable access, listed in the dashboard
under **Settings → Connected apps**. Never put the token in the URL: Shinobi
does not accept it there.

The connector syncs to the phone app. Tools appear in **new** chats. A chat
that was already open keeps the tool list it started with.

For Claude Code on a computer:

```bash
read -s -p "Shinobi token: " T; echo
claude mcp add --transport http shinobi https://shinobi.example.com/mcp \
  --header "Authorization: Bearer $T"
unset T
```

---

## 5. Nightly backup to GitHub

1. On GitHub create a **private** repo, e.g. `shinobi-sync`.
2. GitHub → Settings → Developer settings → **Fine-grained token** with
   access to that one repo only, permission **Contents: Read and write**.
3. On the laptop (type the token at the prompt, it is not echoed). Shinobi
   runs in the container as the account `shinobi`, not as root, so commands
   in the container run as that account too (`--user shinobi`): as root,
   git would refuse the repository and Shinobi could not read the token.

```bash
read -s -p "GitHub token: " PAT; echo
printf 'https://x-access-token:%s@github.com\n' "$PAT" \
  | docker exec -i --user shinobi shinobi sh -c 'umask 077 && cat > /data/git-credentials'
unset PAT
docker exec --user shinobi shinobi git -c credential.helper='store --file=/data/git-credentials' \
  clone https://github.com/YOUR_USER/shinobi-sync.git /data/sync
docker exec --user shinobi shinobi git -C /data/sync config credential.helper 'store --file=/data/git-credentials'
docker exec --user shinobi shinobi git -C /data/sync config user.name "shinobi-server"
docker exec --user shinobi shinobi git -C /data/sync config user.email "shinobi@localhost"
docker exec --user shinobi shinobi node /app/dist/cli.js sync init /data/sync
docker exec --user shinobi shinobi node /app/dist/cli.js sync push
docker exec --user shinobi shinobi git -C /data/sync remote get-url origin   # the plain address, no token in it
```

The token is kept in one file, `/data/git-credentials`, readable only inside
the container. It is not part of the repository's address, so it does not show
up in `git remote -v`, in git's error messages or in a copy of the `sync`
folder, and the disk backup in step 11 leaves that file out.

> **Set this up earlier with the token inside the address**
> (`https://<token>@github.com/…`)? Move it out: run the `read`, `printf` and
> `unset` lines above, then
> `docker exec --user shinobi shinobi git -C /data/sync remote set-url origin https://github.com/YOUR_USER/shinobi-sync.git`,
> then the `config credential.helper` line and `sync push`. If a copy of
> `/data` that still held the old address ever left the house (an unencrypted
> archive on a USB disk), create a new token on GitHub and delete the old one.

From now on Shinobi pushes a snapshot **every night at 03:17** by itself
(`SHINOBI_BACKUP_CRON` in `shinobi.env` changes the time). If a push fails,
or there has been no backup for 26 hours, the phone gets a push notification
(set up in step 10), and the **Sync** panel at the bottom of the sidebar
shows the error. An old `docker exec … sync push` line in `crontab -e` can
be deleted.

A server that is down cannot warn about itself. Add a free uptime monitor
(UptimeRobot, Better Stack, …) on `https://shinobi.example.com/health`.

To restore after a reinstall, see
[Backups and restore](https://github.com/numbererikson/shinobi/blob/main/docs/remote-mcp.md#backups-and-restore)
in Shinobi's server guide.

---

## 6. Sound: make the headphone jack work

Plug the cable into the laptop's **headphone jack** (not a dock) and set the
home theater to **AUX**.

```bash
sudo usermod -aG audio youruser        # without this: "no soundcards found"
exit                                   # reconnect so the group applies
aplay -l                               # card 0 = analog (headphone jack), card 1 = HDMI
```

Unmute everything on card 0 and keep the laptop at maximum. Loudness is set
on the home theater or by voice. Some control names differ per laptop
(`amixer -c 0 scontrols` lists them). "Unable to find simple control" for one
of them is harmless.

```bash
amixer -c 0 sset Master 100% unmute
amixer -c 0 sset Headphone 100% unmute
amixer -c 0 sset 'Speaker+LO' 100% unmute
amixer -c 0 sset PCM 100% unmute
amixer -c 0 sset 'Auto-Mute Mode' Disabled
sudo alsactl store                     # survive reboots
speaker-test -D plughw:0,0 -t wav -c 2 -l 1   # a voice says "Front Left", "Front Right"
```

- Test ends in about a second and nothing is heard: it played to a dummy
  device. Check the audio group.
- It takes about ten seconds but stays silent: check the mixer, the cable and
  the receiver's input.

---

## 7. Music player (MPD) and the music folder

```bash
sudo apt install -y mpd
sudo systemctl disable --now mpd.service mpd.socket   # only the per-user MPD is used
sudo loginctl enable-linger youruser                  # user services start at boot
mkdir -p ~/Muzika/Rock ~/Muzika/Rap ~/.mpd/playlists ~/.config/mpd
cat > ~/.config/mpd/mpd.conf <<'EOF'
music_directory    "~/Muzika"
playlist_directory "~/.mpd/playlists"
db_file            "~/.mpd/database"
state_file         "~/.mpd/state"
bind_to_address    "~/.mpd/socket"
auto_update        "yes"
audio_output {
    type        "alsa"
    name        "Kucno kino"
    device      "plughw:0,0"
    mixer_type  "software"
}
audio_output {
    type     "httpd"
    name     "Mobitel stream"
    encoder  "lame"
    port     "8000"
    bitrate  "192"
    format   "44100:16:2"
    always_on "yes"
    tags     "yes"
}
EOF
systemctl --user enable --now mpd
sudo systemctl restart user@$(id -u)   # picks up the audio group; drops SSH, reconnect
systemctl --user status mpd --no-pager | head -3      # active (running)
```

### Share the folder with Windows

```bash
sudo apt install -y samba
sudo tee -a /etc/samba/smb.conf <<'EOF'

[Muzika]
   path = /home/youruser/Muzika
   read only = no
   valid users = youruser
EOF
sudo smbpasswd -a youruser             # a new password, only for this share
sudo systemctl restart smbd
```

In Windows File Explorer open `\\192.168.50.100\Muzika`, log in as `youruser`
and tick **Remember my credentials**. Windows 11 refuses password-less shares,
so the password is required.

### How to lay out the music

```
Muzika/
  Rock/
    Led Zeppelin/
    AC-DC/
  Rap/
    Eminem/
    2Pac/
  Pop/
    Žute Žirafe/
```

- "play rock": everything under `Rock/`, shuffled.
- "play Led Zeppelin": only `Rock/Led Zeppelin/`.
- "play rap": all of `Rap/`.
- "play Eminem": only `Rap/Eminem/`.

Each song plays once before anything repeats. Missing tags don't matter;
words are matched against folder and file names, accents ignored
("zirafe" finds "Žirafe"). New files show up on their own within
seconds.

> **The music folder has no backup.** Keep a copy of your MP3s on another
> computer or disk.

---

## 8. Install the plugins

The music plugin talks to MPD through its socket, so give the container that
folder first. In `~/shinobi-server/compose.yaml` remove the `#` in front of
`- ${HOME}/.mpd:/mpd`, then:

```bash
cd ~/shinobi-server
echo "SHINOBI_MPD_SOCKET=/mpd/socket" >> shinobi.env
docker compose up -d
```

Then in the dashboard: **Plugins → Plugins on this server → Catalog** →
**Install** next to Music and Fitness → **Restart now**. The sidebar shows
the new modules after the reload. **Settings → Modules** switches any of them
off without uninstalling.

Check it. Empty output from the second command is good: only failures are
logged.

```bash
docker compose ps                                     # shinobi ... (healthy)
docker compose logs shinobi 2>&1 | grep -iE "plugin|music"
```

Test playback directly on the laptop:

```bash
curl -s http://127.0.0.1:8765/mcp \
  -H "Authorization: Bearer $(grep ^SHINOBI_DASHBOARD_TOKEN= ~/shinobi-server/shinobi.env | cut -d= -f2)" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"plugin_music_play","arguments":{"query":"rock"}}}'
```

If it answers `"state": "pause"` instead of `"play"`, MPD could not open the
sound card. Check `journalctl --user -u mpd -n 15`. If you see `Cannot get
card index`, run the `sudo systemctl restart user@$(id -u)` line again.

Then, in a **new** chat in the Claude app: "play Led Zeppelin".

### Announcements on the speaker (optional)

To have Claude say things out loud ("tell everyone lunch is ready"), install
espeak-ng and the small host helper. The steps are in
[music/README.md → Announcements](music/README.md#announcements-plugin_music_say).

### Everyday phrases

| Say | Does |
| --- | --- |
| "play rock / Eminem / Kashmir" | queue and play |
| "next", "pause", "resume", "louder", "quieter" | transport and volume |
| "this one annoys me" | skip and never play it again (the file is **not** deleted) |
| "what did I ban?" / "bring back …" | banned list / restore |
| "play on the phone" | on the home Wi-Fi, first open `http://192.168.50.100:8000` on the phone |
| "play on the speaker" | back to the home theater |
| "rescan the music" | after adding many files at once |
| "tell everyone lunch is ready" | says it on the speaker (needs the announcements helper) |
| "what do I train today?", "log my workout" | fitness plugin |

---

## 9. Optional: AdGuard Home (ads and blocked sites per device)

```bash
curl -s -S -L https://raw.githubusercontent.com/AdguardTeam/AdGuardHome/master/scripts/install.sh | sh -s -- -v
sudo mkdir -p /etc/systemd/resolved.conf.d
printf '[Resolve]\nDNS=127.0.0.1\nDNSStubListener=no\n' | sudo tee /etc/systemd/resolved.conf.d/adguardhome.conf
sudo mv /etc/resolv.conf /etc/resolv.conf.backup
sudo ln -s /run/systemd/resolve/resolv.conf /etc/resolv.conf
sudo systemctl reload-or-restart systemd-resolved
```

Open `http://192.168.50.100:3000` for the first-run wizard: admin web on port
80, DNS on port 53. Then open **Filters → DNS blocklists** and add "AdGuard
DNS filter" and "HaGeZi Pro".

Point devices at it. Many ISP routers don't let you change the DNS
they hand out, so set it per device: DNS `192.168.50.100`, alternate
`1.1.1.1`. Reserve each device's IP in the router so AdGuard can tell them
apart. Under **Settings → Client settings**, add a device by IP to give it
its own rules, e.g. **Blocked services → YouTube** for a TV or a kid's box.

> Don't turn on AdGuard's own DHCP server next to the router's: two DHCP
> servers on one network leave Wi-Fi devices without internet.

### Run AdGuard by voice

The [AdGuard plugin](adguard/README.md) lets the Claude app manage this:
- "let the kids watch YouTube until 19:00": blocked again at 19:00 by itself;
- "YouTube only 17–19 on weekdays";
- "what was the kids' PC doing today?";
- "pause ad blocking for 10 minutes".

Install it from **Plugins → Catalog** and add its settings to
`~/shinobi-server/shinobi.env` as its README shows.

---

## 10. Reminders, memory and phone notifications

### Install the Remember plugin

Dashboard → **Plugins → Catalog** → **Install** next to Remember →
**Restart now**. The sidebar now shows **Remember** right after Music.

Memory values are encrypted with a key the plugin creates on first use at
`/data/remember.key`. It sits on the `shinobi-data` volume and in **no**
backup: the GitHub backup carries only the database, and the disk backup in
step 11 leaves the key out on purpose, so the key never lies next to the data
it protects. Keep it yourself, away from the laptop. The key is one line of 64
characters; show it once and save that line in your password manager as
"Shinobi remember.key":

```bash
docker exec --user shinobi shinobi cat /data/remember.key
```

To put it back on a new server (type or paste the line at the prompt):

```bash
read -s -p "remember.key: " K; echo
printf '%s\n' "$K" | docker exec -i --user shinobi shinobi sh -c 'umask 077 && cat > /data/remember.key'
unset K
docker restart shinobi
```

Without it, a restored backup still has the reminders and the names of the
remembered facts, but their values cannot be read. The Remember page keeps a
warning up until you press **I've backed it up**.

### Push notifications on the phone

Reminders arrive as push notifications, so the phone has to subscribe once.

**iPhone** (iOS 16.4 or newer). Push only works from the dashboard added to
the home screen, not from a Safari tab:

1. In **Safari** open `https://shinobi.example.com`.
2. **Share** (square with an arrow) → **Add to Home Screen** → **Add**. If you
   see an **Open as Web App** switch, leave it on.
3. Open **Shinobi from the home-screen icon**. The installed app does not
   share Safari's login, so it shows a sign-in page. Enter the dashboard
   token and press **Sign in**. To show the token on the laptop:
   `grep TOKEN ~/shinobi-server/shinobi.env`.
4. Tap **☰** (top left) → **Push notifications** → **Subscribe this
   device**, then **Allow** when iOS asks.
5. Tap **Test push**. A "Shinobi" notification should arrive.

If iOS never asks: **Settings → Notifications → Shinobi → Allow
Notifications**, then open the app again and repeat step 4.

If **Test push** fails, the reason is on the Push page under the device
("last error") and in the log:

```bash
docker logs shinobi 2>&1 | grep web-push | tail -3
```

| Reason | Fix |
| --- | --- |
| `410` | The subscription expired. It is removed automatically; press **Subscribe this device** again. |
| `ENOTFOUND` / timeout | The laptop cannot reach the push service. Check its internet and DNS (AdGuard). |

iOS does not show action buttons on web notifications (at least through
current reports). Tapping a reminder opens the **Remember** page, which has
**Done** and **Snooze**. Android and desktop browsers show the buttons on the
notification itself.

**Android:** open the dashboard in Chrome → **⋮ → Install app** (or Add to
Home screen), then steps 3–5 above.

### Everyday phrases

| Say (in a **new** Claude chat) | Does |
| --- | --- |
| "remember that the Wi-Fi password is XY123" | saves it, encrypted |
| "what's the Wi-Fi password?", "what do you remember about Alex?" | recall |
| "forget the parking spot" | deletes it |
| "remind me in 2 minutes to try this" | quick test of the whole chain |
| "remind me tomorrow at 9 to call the bank" | one-time reminder |
| "every Monday at 9 remind me to send the report" | repeating reminder |
| "what reminders do I have?" / "cancel the bank one" | list / cancel |

Times are in the server's time zone, the `SHINOBI_TIMEZONE` from step 2 ("set
Remember's time zone to Europe/London" chooses another one). A reminder whose
push reaches no device stays due and is pushed again a few times. Details:
[remember/README.md](remember/README.md).

---

## 11. Backup disk on USB, shared on the home network

A USB disk (here a 250 GB NTFS disk) holds:

- `00_SHINOBI/`: a nightly **encrypted** archive of Shinobi (database
  snapshot, git copy, plugins, `compose.yaml`, `shinobi.env`; last 30 days) and
  a copy of `~/Muzika`. **Not** shared on the network.
- `01_BACKUP/`: your own files (ISOs, games, app backups). Shared as
  `\\192.168.50.100\Backup`, home network only, with a password.

The disk stays NTFS, so it still works in Windows. Nothing on it is formatted.

A USB disk gets unplugged, lent and lost, and NTFS keeps no file permissions,
so the archive is protected by itself:
- it is **encrypted** (AES-256, `gpg`) with a passphrase that lives on the
  laptop and in your password manager, never on the disk. `shinobi.env` with
  the dashboard token and the plugin passwords is inside, so without the
  passphrase the disk gives nothing away;
- **`remember.key` is left out.** The key that opens the remembered values
  never lies next to the database it protects; it is in your password manager
  (step 10);
- the **GitHub token** is left out too (`git-credentials`, step 5).

The music copy is plain files: nothing in it is secret.

**Before moving the disk from Windows to the laptop**, use **Eject** in
Windows. A disk pulled out without it is left "unclean" and Linux will not
mount it safely.

### Mount it permanently

Find the disk's UUID: run `lsblk -f` and copy the value in the `UUID` column of
the `ntfs` line. Put it in place of `<DISK-UUID>` below:

```bash
sudo cp /etc/fstab /etc/fstab.bak
sudo mkdir -p /mnt/backup
echo "UUID=<DISK-UUID> /mnt/backup ntfs-3g uid=$(id -u),gid=$(id -g),umask=0022,windows_names,nofail,x-systemd.device-timeout=10s 0 0" | sudo tee -a /etc/fstab
sudo findmnt --verify                  # 0 errors; [W] lines about ntfs-3g are harmless
sudo systemctl daemon-reload && sudo mount /mnt/backup
df -h /mnt/backup
```

`nofail` lets the laptop boot normally when the disk is unplugged.
`windows_names` keeps file names Windows can read.

### Nightly copy at 04:00

First the passphrase the archives are encrypted with. Create it once, then
**save the line it prints in your password manager** as "Shinobi backup
passphrase": without it no archive can be opened, and after a dead laptop the
password manager is the only place it still exists.

```bash
sudo apt install -y gnupg
(umask 077; openssl rand -base64 32 > ~/shinobi-server/backup.pass)
cat ~/shinobi-server/backup.pass       # save this line in your password manager
```

The script writes only inside `00_SHINOBI`. If the disk is missing or a step
fails, it sends a push notification through Shinobi (step 10).

```bash
cat > ~/shinobi-server/backup-disk.sh <<'EOF'
#!/bin/bash
# Nightly copy of Shinobi + music to the USB disk. Writes only inside 00_SHINOBI.
# The Shinobi archive is encrypted; remember.key and the GitHub token are left out.
set -uo pipefail
DEST=/mnt/backup/00_SHINOBI
KEEP=30
ENV="$HOME/shinobi-server/shinobi.env"
PASS="$HOME/shinobi-server/backup.pass"

# Result for Shinobi's system_status (morning brief): {"at","ok","message"}.
status() {
  printf '{"at":"%s","ok":%s,"message":"%s"}' "$(date -u +%FT%TZ)" "$1" "$2" \
    | docker exec -i --user shinobi shinobi sh -c 'mkdir -p /data/status && cat > /data/status/disk-backup.json'
}

alert() {
  status false "$1"
  local token; token=$(grep '^SHINOBI_DASHBOARD_TOKEN=' "$ENV" | cut -d= -f2)
  curl -s -o /dev/null http://127.0.0.1:8765/mcp \
    -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"notify\",\"arguments\":{\"title\":\"Backup disk\",\"body\":\"$1\"}}}"
  echo "$(date '+%F %T') FAILED: $1"
  exit 1
}

mountpoint -q /mnt/backup || alert "USB disk is not connected - no backup tonight."
mkdir -p "$DEST/Muzika" || alert "Cannot write to the USB disk."
[ -s "$PASS" ] || alert "No backup passphrase file - no backup tonight."

# tar writes to a pipe and gpg encrypts it on the way: nothing readable ever touches the disk.
OUT="$DEST/shinobi-$(date +%F).tar.gz.gpg"
docker run --rm -v shinobi-data:/data:ro -v "$HOME/shinobi-server":/srv:ro \
  --entrypoint tar shinobiapps/shinobi:latest \
  czf - \
  --exclude=./shinobi.db --exclude=./shinobi.db-wal --exclude=./shinobi.db-shm \
  --exclude=./remember.key --exclude=./git-credentials \
  -C /data . -C /srv compose.yaml shinobi.env \
  | gpg --batch --yes --pinentry-mode loopback --passphrase-file "$PASS" \
      --symmetric --cipher-algo AES256 -o "$OUT" \
  || { rm -f "$OUT"; alert "Shinobi archive failed."; }

rsync -rt --modify-window=2 "$HOME/Muzika/" "$DEST/Muzika/" || alert "Music copy failed."

ls -1t "$DEST"/shinobi-*.tar.gz.gpg 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f --
SIZE=$(du -h "$OUT" | cut -f1)
status true "OK: Shinobi $SIZE (encrypted), music copied"
echo "$(date '+%F %T') OK: $SIZE"
EOF
chmod +x ~/shinobi-server/backup-disk.sh
~/shinobi-server/backup-disk.sh        # test run: prints "OK: <size>"
( crontab -l 2>/dev/null | grep -v backup-disk.sh; echo '0 4 * * * $HOME/shinobi-server/backup-disk.sh >> $HOME/shinobi-server/backup-disk.log 2>&1' ) | crontab -
```

The live database is excluded on purpose. The archive carries the consistent
snapshot from `sync/shinobi.db` that Shinobi writes at 03:17. Check the last
runs with `tail -3 ~/shinobi-server/backup-disk.log`. Each run also leaves its
result in Shinobi (`system_status`), so the morning brief reports it.

> **Used an earlier version of this script?** Its archives
> (`shinobi-YYYY-MM-DD.tar.gz`, without `.gpg`) are not encrypted and hold
> `remember.key`, `shinobi.env` and, if the GitHub token was inside the
> repository's address, that token. Once the new script has run, delete them:
> `rm -f /mnt/backup/00_SHINOBI/shinobi-*.tar.gz`. If the disk was ever out of
> your hands, also replace the GitHub token (step 5) and the dashboard token.

### Share `01_BACKUP` on the home network

Uses the Samba setup and password from step 7.

```bash
sudo cp /etc/samba/smb.conf /etc/samba/smb.conf.bak
sudo tee -a /etc/samba/smb.conf <<'EOF'

[Backup]
   path = /mnt/backup/01_BACKUP
   valid users = youruser
   read only = no
   browseable = yes
   hosts allow = 192.168.50. 127.0.0.1
   hosts deny = ALL
EOF
testparm -s >/dev/null && echo "SAMBA CONFIG OK"
sudo systemctl restart smbd
```

Windows: `\\192.168.50.100\Backup` → **Map network drive** → **Reconnect at
sign-in**. Only addresses `192.168.50.x` are accepted, a password is required,
and the router forwards nothing from the internet, so nobody outside the
house can reach it.

### Restore Shinobi from the disk

On a reinstalled laptop the passphrase file is gone: `gpg` asks for the
passphrase, and you paste the line from your password manager.

```bash
sudo apt install -y gnupg
mkdir -p ~/restore && chmod 700 ~/restore
gpg --pinentry-mode loopback --decrypt /mnt/backup/00_SHINOBI/shinobi-YYYY-MM-DD.tar.gz.gpg | tar xz -C ~/restore
ls ~/restore    # sync/shinobi.db, plugins/, compose.yaml, shinobi.env, ...
```

Copy `compose.yaml` and `shinobi.env` to `~/shinobi-server`, start Shinobi
once (step 2), then copy `plugins/` back with `docker cp` (the copies are
root's until the next start hands them to the account `shinobi`; the restart
in step 10 does that), put `remember.key`
back from your password manager (step 10), set up the GitHub token again
(step 5) and restore the database with `sync pull` as in
[Restore the latest snapshot](https://github.com/numbererikson/shinobi/blob/main/docs/remote-mcp.md#restore-the-latest-snapshot).
Then create `~/shinobi-server/backup.pass` again with the same line
(`(umask 077; cat > ~/shinobi-server/backup.pass)`, paste, Enter, Ctrl-D) and
delete `~/restore`.

---

## 12. Minecraft server for the kids, and the builder

A Bedrock server on the laptop that the PS5 (or a tablet) joins. Claude can
build in it on request: "build Jurassic Park next to Player1", or a photo of a
cathedral.

### The server

```bash
mkdir -p ~/minecraft && cd ~/minecraft
cat > compose.yaml <<'YAML'
services:
  minecraft:
    image: itzg/minecraft-bedrock-server
    container_name: minecraft
    tty: true                 # console output reaches the log at once (the builder reads it)
    stdin_open: true
    restart: unless-stopped
    network_mode: host
    environment:
      EULA: "TRUE"
      SERVER_NAME: "Family World"
      GAMEMODE: creative      # unlimited blocks, flying
      FORCE_GAMEMODE: "true"  # also for players who joined earlier in survival
      DIFFICULTY: easy
      ALLOW_CHEATS: "true"    # building by commands needs it
    volumes:
      - ./data:/data
YAML
docker compose up -d
```

Allow only your kids' Xbox accounts (replace `Player1` with the gamertag):

```bash
docker exec minecraft send-command "allowlist add Player1"
docker exec minecraft send-command "allowlist on"
docker exec minecraft send-command "op Player1"   # their own commands: /time set day, /weather clear, /tp …
```

Add-ons bought on the Marketplace don't load on a dedicated server: they are
encrypted and only work in the player's own worlds and in Realms. Free
add-ons (e.g. from CurseForge) can be installed in `~/minecraft/data`.

The current console edition has no LAN tab. To get the PS5 to the laptop,
point one of the featured servers at it only for the PS5, with an AdGuard
rewrite (the AdGuard plugin's `plugin_adguard_rewrite`). Then joining that
server from the PS5 opens your world.

### The builder (Minecraft plugin)

Shinobi talks to the server through `mc-bridge`, a small sidecar that holds
the Docker socket and accepts only building and chat commands (see the
[plugin README](minecraft/README.md)). It has no open port. Only Shinobi's
Docker network reaches it.

```bash
cd ~/minecraft
curl -fsSLo bridge.mjs https://raw.githubusercontent.com/numbererikson/shinobi-plugin-example/main/minecraft/bridge/bridge.mjs
T=$(openssl rand -hex 24)
(umask 077; grep -v '^BRIDGE_TOKEN=' .env 2>/dev/null > .env.new; echo "BRIDGE_TOKEN=$T" >> .env.new; mv .env.new .env)
cd ~/shinobi-server
sed -i '/^SHINOBI_MC_BRIDGE_/d' shinobi.env
printf 'SHINOBI_MC_BRIDGE_URL=http://mc-bridge:8790\nSHINOBI_MC_BRIDGE_TOKEN=%s\n' "$T" >> shinobi.env
unset T
```

Add the bridge to `~/minecraft/compose.yaml`, under `services:`, and the
network at the end:

```yaml
  mc-bridge:
    image: node:22-alpine
    container_name: mc-bridge
    restart: unless-stopped
    command: ["node", "/app/bridge.mjs"]
    environment:
      BRIDGE_TOKEN: ${BRIDGE_TOKEN}
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./bridge.mjs:/app/bridge.mjs:ro
    networks: [shinobi]

networks:
  shinobi:
    external: true
    name: shinobi-server_default
```

```bash
cd ~/minecraft && docker compose up -d
cd ~/shinobi-server && docker compose up -d     # picks up the new shinobi.env
docker logs mc-bridge                            # "mc-bridge listening on :8790"
```

Then install **Minecraft** from **Plugins → Catalog** and press **Restart now**.

### Let the kids ask from inside the game

The Majstor behavior pack adds the in-game command `/gradi`. Install it once:

```bash
cd ~/minecraft
W="data/worlds/$(sudo ls data/worlds | head -1)"
base=https://raw.githubusercontent.com/numbererikson/shinobi-plugin-example/main/minecraft/pack
sudo mkdir -p data/behavior_packs/majstor/scripts
sudo curl -fsSLo data/behavior_packs/majstor/manifest.json "$base/manifest.json"
sudo curl -fsSLo data/behavior_packs/majstor/scripts/main.js "$base/scripts/main.js"
sudo python3 - "$W/world_behavior_packs.json" <<'PY'
import json, os, sys
p = sys.argv[1]
packs = json.load(open(p)) if os.path.exists(p) else []
if not any(x.get("pack_id") == "f5bc630c-eb57-4189-a836-6ad7a3f76c47" for x in packs):
    packs.append({"pack_id": "f5bc630c-eb57-4189-a836-6ad7a3f76c47", "version": [1, 0, 0]})
json.dump(packs, open(p, "w"), indent=2)
PY
docker compose restart minecraft
```

In the game:
- `/gradi dvorac` builds a castle next to whoever typed it.
- `/gradi popis` lists what Majstor knows.
- Unknown wishes wait for Claude ("what did the kids wish for?").

### Everyday phrases

With a kid in the world:
- "who is on Minecraft?"
- "build a pyramid next to Player1"
- "build this cathedral" plus a photo
- "add a moat around build 3"
- "remove build 2"
- "tell the kids dinner is ready"
- "what did the kids wish for in Minecraft?"

The build appears block by block. The chat says "Majstor: … je gotov!" and
your phone gets a push.

---

## Maintenance

| Task | How |
| --- | --- |
| Update Shinobi | `cd ~/shinobi-server && docker compose pull && docker compose up -d` |
| Update a plugin | Dashboard → **Plugins → Check for updates → Update → Restart now** |
| Laptop reinstalled | steps 1–12 again; restore Shinobi, plugins and music from the USB disk (step 11) or the brain from GitHub (step 5); `remember.key` and the backup passphrase come from your password manager |
| Phone app asks for the token again | the sign-in lasts 30 days. Enter the token again on the sign-in page |
| Something is off | `cd ~/shinobi-server && docker compose logs --tail 30 shinobi`, `journalctl --user -u mpd -n 20` |

### Moving an older `docker run` install to compose

For a server set up before 0.8.0. The database, plugins and keys stay on
the same `shinobi-data` volume.

```bash
mkdir -p ~/shinobi-server && cd ~/shinobi-server
curl -fsSLO https://raw.githubusercontent.com/numbererikson/shinobi/main/compose.yaml
[ -f ~/shinobi.env ] && mv ~/shinobi.env shinobi.env       # the env file from the AdGuard README, if you made one
[ -f shinobi.env ] || (umask 077; echo "SHINOBI_DASHBOARD_TOKEN=$(docker exec shinobi printenv SHINOBI_DASHBOARD_TOKEN)" > shinobi.env)
grep -c '^SHINOBI_DASHBOARD_TOKEN=.\{48\}$' shinobi.env  # must print 1, or STOP
grep -q '^SHINOBI_TIMEZONE=' shinobi.env || echo "SHINOBI_TIMEZONE=Europe/Berlin" >> shinobi.env
sed -i 's|# - ${HOME}/.mpd:/mpd|- ${HOME}/.mpd:/mpd|' compose.yaml   # only if you use the music plugin
docker pull shinobiapps/shinobi:latest
docker stop shinobi && docker rm shinobi && docker compose up -d
docker compose ps                                          # (healthy) after ~20 s
crontab -l | grep -v 'sync push' | crontab -               # the nightly backup is built in now
```

In the Claude app, change the connector URL to
`https://shinobi.example.com/mcp/home`: remove the connector, add it again
and press **Connect**.

Per-plugin details: [music/README.md](music/README.md),
[fitness/README.md](fitness/README.md), [adguard/README.md](adguard/README.md),
[remember/README.md](remember/README.md).
