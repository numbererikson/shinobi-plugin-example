// mc-bridge: the only thing that can talk to the Minecraft Bedrock server.
//
// Runs next to the server with the Docker socket mounted, so Shinobi itself
// never gets Docker access. It accepts the six console commands the plugin
// sends (an anchor, a ticking area, fills relative to the anchor, chat, the
// player list) over HTTP with a bearer token, runs them one by one with
// `send-command` inside the server container, and hands back recent console
// lines so callers can read command output (e.g. `list`).
//
//   POST /commands  {"commands": ["say ...", ...]}  → {"ok": true, "ran": n}
//   GET  /logs?since=<unix seconds>                 → {"lines": [...]}
//   GET  /health                                     → {"ok": true}
//
// Env: BRIDGE_TOKEN (required), MC_CONTAINER (default "minecraft"),
//      PORT (default 8790), DOCKER_SOCKET (default /var/run/docker.sock).
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { timingSafeEqual } from 'node:crypto';

const MAX_COMMANDS = 500; // the plugin sends 40 at a time
const MAX_COMMAND_LENGTH = 400;
const MAX_BODY = 512 * 1024;

// The whole allow-list: each entry is one command exactly as the plugin
// writes it, matched from the first character to the last. Nothing is looked
// up by a word taken from the request, and nothing else is passed on.
const COORD = '~-?\\d{1,3}';
const NAME = '[A-Za-z0-9_]{1,48}';
const AREA = 'mc_[a-z0-9_]{1,24}';
const PLAYER = '(?:"[A-Za-z0-9 ]{1,32}"|[A-Za-z0-9]{1,32})';
const AT_ANCHOR = `execute as @e\\[type=armor_stand,name=${NAME}\\] at @s run `;
const SHAPES = [
  /^list$/,
  /^say .+$/,
  new RegExp(`^execute at ${PLAYER} run summon armor_stand ${NAME} ~ ~ ~$`),
  new RegExp(`^${AT_ANCHOR}tickingarea add circle (?:${COORD} ){3}[1-4] ${AREA}$`),
  new RegExp(`^${AT_ANCHOR}fill (?:${COORD} ){6}[a-z][a-z0-9_]{1,63}$`),
  new RegExp(`^tickingarea remove ${AREA}$`),
];

/** A console command as it is handed to the server: no leading slash, no outer spaces. */
const consoleLine = (command) => command.trim().replace(/^\//, '');

/** True when the console command is one of the six the plugin sends. */
export function isAllowedCommand(command) {
  if (typeof command !== 'string') return false;
  const cmd = consoleLine(command);
  if (!cmd || cmd.length > MAX_COMMAND_LENGTH || /[\x00-\x1f\x7f]/.test(cmd)) return false;
  return SHAPES.some((shape) => shape.test(cmd));
}

/** Docker Engine API over the unix socket. */
export function makeDocker(socketPath) {
  function call(method, path, body) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        {
          socketPath,
          path,
          method,
          headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            if ((res.statusCode ?? 500) >= 400) reject(new Error(`docker ${method} ${path}: ${res.statusCode} ${buf.toString().slice(0, 200)}`));
            else resolve(buf);
          });
        },
      );
      req.on('error', reject);
      req.setTimeout(15000, () => req.destroy(new Error('docker API timeout')));
      if (data) req.write(data);
      req.end();
    });
  }
  return { call };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run one console command in the server container and wait until it has been handed over. */
export async function sendCommand(docker, container, command) {
  const created = JSON.parse((await docker.call('POST', `/containers/${encodeURIComponent(container)}/exec`, {
    AttachStdout: false,
    AttachStderr: false,
    Cmd: ['send-command', command],
  })).toString());
  await docker.call('POST', `/exec/${created.Id}/start`, { Detach: true });
  for (let i = 0; i < 200; i++) {
    const info = JSON.parse((await docker.call('GET', `/exec/${created.Id}/json`)).toString());
    if (!info.Running) {
      if (info.ExitCode) throw new Error(`send-command exited with ${info.ExitCode} (is the Minecraft server running?)`);
      return 0;
    }
    await sleep(10);
  }
  throw new Error('send-command did not finish');
}

/** Docker log stream → text lines (handles both the multiplexed and the TTY format). */
export function demuxLogs(buf) {
  const parts = [];
  let i = 0;
  const looksMux = buf.length >= 8 && (buf[0] === 1 || buf[0] === 2) && buf[1] === 0 && buf[2] === 0 && buf[3] === 0;
  if (!looksMux) return buf.toString('utf8').split('\n').filter(Boolean);
  while (i + 8 <= buf.length) {
    const size = buf.readUInt32BE(i + 4);
    parts.push(buf.subarray(i + 8, i + 8 + size));
    i += 8 + size;
  }
  return Buffer.concat(parts).toString('utf8').split('\n').filter(Boolean);
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Path and query of a request target. The target is whatever the client put
 * on the request line, read before the token is checked, so it is taken apart
 * as plain text: nothing here can throw on it.
 */
export function splitTarget(target) {
  const text = typeof target === 'string' ? target : '/';
  const q = text.indexOf('?');
  return { path: q < 0 ? text : text.slice(0, q), query: new URLSearchParams(q < 0 ? '' : text.slice(q + 1)) };
}

export function createBridge({ token, container = 'minecraft', docker }) {
  let queue = Promise.resolve();

  function handle(req, reply, safe) {
    const { path, query } = splitTarget(req.url);
    if (path === '/health') return reply(200, { ok: true });
    if (!sameSecret(req.headers.authorization ?? '', `Bearer ${token}`)) return reply(401, { ok: false, error: 'unauthorized' });

    if (req.method === 'GET' && path === '/logs') {
      const asked = Number(query.get('since'));
      const since = Number.isFinite(asked) && asked > 0 ? Math.floor(asked) : 0;
      docker
        .call('GET', `/containers/${encodeURIComponent(container)}/logs?stdout=1&stderr=1&since=${since}&tail=400`)
        .then((buf) => reply(200, { lines: demuxLogs(buf) }))
        .catch((err) => reply(502, { ok: false, error: String(err?.message ?? err) }));
      return;
    }

    if (req.method === 'POST' && path === '/commands') {
      const chunks = [];
      let size = 0;
      let tooBig = false;
      req.on('data', safe((c) => {
        if (tooBig) return;
        size += c.length;
        if (size > MAX_BODY) {
          tooBig = true;
          chunks.length = 0;
          reply(413, { ok: false, error: `request body over ${MAX_BODY} bytes` });
          return;
        }
        chunks.push(c);
      }));
      req.on('end', safe(() => {
        if (tooBig) return;
        let commands;
        try {
          commands = JSON.parse(Buffer.concat(chunks).toString())?.commands;
        } catch {
          return reply(400, { ok: false, error: 'invalid JSON' });
        }
        if (!Array.isArray(commands) || commands.length === 0 || commands.length > MAX_COMMANDS) {
          return reply(400, { ok: false, error: `commands must be a non-empty array of at most ${MAX_COMMANDS}` });
        }
        const refused = commands.find((c) => !isAllowedCommand(c));
        if (refused !== undefined) {
          return reply(403, { ok: false, error: `command not allowed: ${typeof refused === 'string' ? refused.slice(0, 80) : 'not a string'}` });
        }
        // One batch at a time, in order, so builds never interleave.
        queue = queue.then(async () => {
          let ran = 0;
          try {
            for (const c of commands) {
              await sendCommand(docker, container, consoleLine(c));
              ran++;
            }
            reply(200, { ok: true, ran });
          } catch (err) {
            reply(502, { ok: false, ran, error: String(err?.message ?? err) });
          }
        });
      }));
      return;
    }
    reply(404, { ok: false, error: 'not found' });
  }

  return http.createServer((req, res) => {
    const reply = (status, body) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    // Whatever a request holds, it gets an answer and the bridge stays up. The
    // body arrives after this function returned, so its listeners are wrapped too.
    const safe = (fn) => (...args) => {
      try {
        return fn(...args);
      } catch {
        return reply(500, { ok: false, error: 'internal error' });
      }
    };
    safe(handle)(req, reply, safe);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const token = process.env.BRIDGE_TOKEN ?? '';
  if (token.length < 16) {
    console.error('mc-bridge: BRIDGE_TOKEN must be set (16+ characters)');
    process.exit(1);
  }
  const port = Number(process.env.PORT ?? 8790);
  const server = createBridge({
    token,
    container: process.env.MC_CONTAINER ?? 'minecraft',
    docker: makeDocker(process.env.DOCKER_SOCKET ?? '/var/run/docker.sock'),
  });
  server.listen(port, '0.0.0.0', () => console.log(`mc-bridge listening on :${port}`));
}
