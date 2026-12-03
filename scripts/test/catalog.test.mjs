// Tests for the catalog scripts: scripts/update-catalog.mjs (writes the pins)
// and .github/scripts/check-catalog.mjs (CI compares them).
//
//   node --test scripts/test/catalog.test.mjs
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { pinFor, refreshCatalog, repoPath } from '../update-catalog.mjs';
import { checkCatalog } from '../../.github/scripts/check-catalog.mjs';

const RAW = 'https://raw.githubusercontent.com/someone/plugins/main/';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const DEMO = '// demo plugin\nexport default function register() {}\n';
const BUNDLE = '// bundled\nexport default function register() {}\n';

let root;
const put = (path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const catalogOf = (...plugins) => JSON.stringify({ plugins });
const demoEntry = (extra = {}) => ({ id: 'demo', name: 'Demo', description: 'A demo.', url: `${RAW}demo/shinobi-plugin-demo.mjs`, ...extra });
const builtEntry = (extra = {}) => ({ id: 'built', name: 'Built', description: 'Bundled from sources.', url: `${RAW}built/standalone/shinobi-plugin-built.mjs`, ...extra });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'catalog-test-'));
  put('package.json', '{"version":"9.9.9"}');
  put('demo/package.json', '{"name":"shinobi-plugin-demo","version":"1.2.3"}');
  put('demo/shinobi-plugin-demo.mjs', DEMO);
  put('built/package.json', '{"name":"shinobi-plugin-built","version":"2.0.0"}');
  put('built/standalone/shinobi-plugin-built.mjs', BUNDLE);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test('a pin is the plugin\'s own version and the SHA-256 of the file as it is', () => {
  assert.deepEqual(pinFor(root, demoEntry().url), { version: '1.2.3', sha256: sha(DEMO) });
  // a bundle below the plugin folder takes the version of the plugin, not of the repository
  assert.deepEqual(pinFor(root, builtEntry().url), { version: '2.0.0', sha256: sha(BUNDLE) });
});

test('refreshing writes only version and sha256, and keeps the order of everything else', () => {
  const before = JSON.stringify({ note: 'kept', plugins: [{ ...demoEntry(), extra: 'kept too' }, builtEntry({ version: '1.0.0', sha256: sha('old') })] });
  const { text, stale, errors } = refreshCatalog(before, root);
  assert.deepEqual(errors, []);
  assert.equal(stale.length, 4);
  assert.match(stale[0], /^plugins\[0\] \(demo\): "version" is missing, the file gives "1\.2\.3"$/);
  assert.match(stale[3], /^plugins\[1\] \(built\): "sha256" is "[0-9a-f]{64}", the file gives "[0-9a-f]{64}"$/);
  const after = JSON.parse(text);
  assert.deepEqual(Object.keys(after), ['note', 'plugins']);
  assert.deepEqual(Object.keys(after.plugins[0]), ['id', 'name', 'description', 'url', 'extra', 'version', 'sha256']);
  assert.deepEqual(Object.keys(after.plugins[1]), ['id', 'name', 'description', 'url', 'version', 'sha256']);
  assert.deepEqual(after.plugins[0], { ...demoEntry(), extra: 'kept too', version: '1.2.3', sha256: sha(DEMO) });
  assert.deepEqual(after.plugins[1], builtEntry({ version: '2.0.0', sha256: sha(BUNDLE) }));
  // two-space JSON, LF, one final newline
  assert.equal(text, `${JSON.stringify(after, null, 2)}\n`);
  assert.ok(!text.includes('\r'));
  // a catalog that is up to date comes back as it is
  const again = refreshCatalog(text, root);
  assert.deepEqual(again.stale, []);
  assert.equal(again.text, text);
});

test('a file with a CR in it is an error, never hashed and never normalised', () => {
  put('demo/shinobi-plugin-demo.mjs', DEMO.replaceAll('\n', '\r\n'));
  assert.throws(() => pinFor(root, demoEntry().url), /demo\/shinobi-plugin-demo\.mjs contains a CR byte/);
  const { errors, stale } = refreshCatalog(catalogOf(demoEntry({ version: '1.2.3', sha256: sha(DEMO) })), root);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^plugins\[0\] \(demo\): .*contains a CR byte/);
  assert.deepEqual(stale, []);
  assert.match(checkCatalog(catalogOf(demoEntry({ version: '1.2.3', sha256: sha(DEMO) })), root).join('\n'), /contains a CR byte/);
});

test('the check passes on a catalog that matches its files', () => {
  const { text } = refreshCatalog(catalogOf(demoEntry(), builtEntry()), root);
  assert.deepEqual(checkCatalog(text, root), []);
});

test('the check fails when a plugin file changed and the catalog did not', () => {
  const { text } = refreshCatalog(catalogOf(demoEntry(), builtEntry()), root);
  put('demo/shinobi-plugin-demo.mjs', `${DEMO}// one more line\n`);
  const errors = checkCatalog(text, root);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^plugins\[0\] \(demo\): "sha256" is "[0-9a-f]{64}" but demo\/shinobi-plugin-demo\.mjs gives "[0-9a-f]{64}": run "npm run catalog"/);
  // and when only the version was bumped
  put('demo/shinobi-plugin-demo.mjs', DEMO);
  put('demo/package.json', '{"version":"1.2.4"}');
  assert.match(checkCatalog(text, root).join('\n'), /"version" is "1\.2\.3" but demo\/shinobi-plugin-demo\.mjs gives "1\.2\.4"/);
});

test('the check names what an entry lacks or gets wrong', () => {
  const problems = (entry) => checkCatalog(catalogOf(entry), root).join('\n');
  assert.match(problems(demoEntry()), /"version" must be a non-empty string[\s\S]*"sha256" must be a non-empty string/);
  assert.match(problems(demoEntry({ version: 'v1', sha256: sha(DEMO) })), /"version" must be a plain semver string/);
  assert.match(problems(demoEntry({ version: '1.2.3', sha256: sha(DEMO).toUpperCase() })), /"sha256" must be 64 lowercase hex characters/);
  assert.match(problems({ ...demoEntry({ version: '1.2.3', sha256: sha(DEMO) }), url: `${RAW}demo/missing.mjs` }), /"demo\/missing\.mjs", which is not a file in this repository/);
  assert.match(problems({ ...demoEntry({ version: '1.2.3', sha256: sha(DEMO) }), url: 'https://example.com/x.mjs' }), /url must be https:\/\/raw\.githubusercontent\.com/);
  assert.match(checkCatalog(catalogOf(demoEntry({ version: '1.2.3', sha256: sha(DEMO) }), demoEntry({ version: '1.2.3', sha256: sha(DEMO) })), root).join('\n'), /duplicate id/);
  assert.match(checkCatalog('{', root).join('\n'), /not valid JSON/);
  assert.match(checkCatalog('{"plugins":[]}', root).join('\n'), /non-empty "plugins" array/);
});

test('a url that leaves the repository is refused', () => {
  for (const path of ['../x.mjs', 'a/../../x.mjs', 'a//x.mjs', './x.mjs', 'a%2F..%2Fx.mjs/..', '%E0%A4%A']) {
    assert.throws(() => repoPath(`${RAW}${path}`), /plain path inside the repository|not valid percent-encoding/, path);
  }
  assert.deepEqual(repoPath(`${RAW}demo/shinobi-plugin-demo.mjs`), ['demo', 'shinobi-plugin-demo.mjs']);
});

test('a plugin without a plain semver version cannot be pinned', () => {
  put('demo/package.json', '{"version":"latest"}');
  assert.throws(() => pinFor(root, demoEntry().url), /demo\/package\.json has no plain semver "version"/);
});
