#!/usr/bin/env node
// Writes into catalog.json what Shinobi checks before it installs a plugin:
// the plugin's version and the SHA-256 of the file its `url` serves.
//
//   node scripts/update-catalog.mjs          refresh "version" and "sha256" of every entry
//   node scripts/update-catalog.mjs --check  change nothing; exit 1 and name the entries that are stale
//
// Shinobi downloads the file, hashes the bytes it received and refuses the
// install or update when the hash differs from the catalog. So the hash here
// must be of the exact bytes GitHub serves, which are the committed bytes:
// LF line endings (.gitattributes keeps the published files LF in every
// checkout). A file with a CR in it is an error, never normalised silently.
//
// Run it last: after the plugin file is final and, for fitness, after
// `npm run bundle` rebuilt fitness/standalone/.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path in the repository>
const RAW_URL = /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\/(.+)$/;
export const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const SHA256 = /^[0-9a-f]{64}$/;

/** The path inside the repository a catalog `url` serves, as its segments. Throws when the URL is not such a path. */
export function repoPath(url) {
  const match = RAW_URL.exec(typeof url === 'string' ? url : '');
  if (!match) throw new Error(`url must be https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>, got ${url}`);
  let path;
  try {
    path = decodeURIComponent(match[1]);
  } catch {
    throw new Error('the url path is not valid percent-encoding');
  }
  const segments = path.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s.includes('\\'))) {
    throw new Error(`url path "${path}" must be a plain path inside the repository`);
  }
  return segments;
}

/** The version of the plugin a file belongs to: the nearest package.json at or above the file's folder. */
function versionOf(root, segments) {
  for (let depth = segments.length - 1; depth >= 0; depth--) {
    const file = join(root, ...segments.slice(0, depth), 'package.json');
    if (!existsSync(file)) continue;
    const where = [...segments.slice(0, depth), 'package.json'].join('/');
    let version;
    try {
      version = JSON.parse(readFileSync(file, 'utf8')).version;
    } catch (err) {
      throw new Error(`${where} is not valid JSON: ${err.message}`);
    }
    if (typeof version !== 'string' || !SEMVER.test(version) || version.length > 40) throw new Error(`${where} has no plain semver "version"`);
    return version;
  }
  throw new Error(`no package.json at or above ${segments.join('/')}`);
}

/**
 * What the catalog must say about the file a `url` serves: the plugin's
 * version and the SHA-256 (lowercase hex) of the file's bytes, as they are.
 * Throws when the file is missing or holds a CR byte.
 */
export function pinFor(root, url) {
  const segments = repoPath(url);
  const path = segments.join('/');
  let bytes;
  try {
    bytes = readFileSync(join(root, ...segments));
  } catch {
    throw new Error(`url points at "${path}", which is not a file in this repository`);
  }
  if (bytes.includes(0x0d)) {
    throw new Error(`${path} contains a CR byte: the catalog hash is of the LF file GitHub serves. Check the file out with LF (see .gitattributes) and run again`);
  }
  return { version: versionOf(root, segments), sha256: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * The catalog with every entry's "version" and "sha256" brought up to date.
 * Nothing else is touched: entries and fields keep their order. `stale`
 * names what differed, `errors` what could not be worked out.
 */
export function refreshCatalog(text, root) {
  const catalog = JSON.parse(text);
  if (!Array.isArray(catalog?.plugins)) throw new Error('catalog.json needs a "plugins" array');
  const stale = [];
  const errors = [];
  catalog.plugins.forEach((plugin, index) => {
    const where = `plugins[${index}]${typeof plugin?.id === 'string' ? ` (${plugin.id})` : ''}`;
    let pin;
    try {
      pin = pinFor(root, plugin?.url);
    } catch (err) {
      errors.push(`${where}: ${err.message}`);
      return;
    }
    for (const field of ['version', 'sha256']) {
      if (plugin[field] === pin[field]) continue;
      stale.push(`${where}: "${field}" is ${plugin[field] === undefined ? 'missing' : JSON.stringify(plugin[field])}, the file gives ${JSON.stringify(pin[field])}`);
      plugin[field] = pin[field];
    }
  });
  return { text: `${JSON.stringify(catalog, null, 2)}\n`, stale, errors };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const check = process.argv.includes('--check');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const file = join(root, 'catalog.json');
  let result;
  let before;
  try {
    before = readFileSync(file, 'utf8');
    result = refreshCatalog(before, root);
  } catch (err) {
    console.error(`catalog: ${err.message}`);
    process.exit(1);
  }
  for (const e of result.errors) console.error(`catalog: ${e}`);
  if (result.errors.length > 0) process.exit(1);

  const count = JSON.parse(result.text).plugins.length;
  if (check) {
    for (const s of result.stale) console.error(`catalog: stale: ${s}`);
    if (result.stale.length > 0) {
      console.error('catalog: run "npm run catalog" (for fitness, "npm run bundle" in fitness/ first) and commit catalog.json');
      process.exit(1);
    }
    if (before !== result.text) {
      console.error('catalog: catalog.json is not written as 2-space JSON with LF line endings and a final newline; run "npm run catalog"');
      process.exit(1);
    }
    console.log(`catalog: ${count} plugins, every version and sha256 matches its file`);
  } else {
    for (const s of result.stale) console.log(`catalog: updated ${s}`);
    if (before !== result.text) writeFileSync(file, result.text);
    console.log(before === result.text ? `catalog: ${count} plugins, nothing to update` : `catalog: ${count} plugins, catalog.json written`);
  }
}
