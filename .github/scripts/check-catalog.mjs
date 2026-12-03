// CI check for catalog.json, the list Shinobi's dashboard installs plugins from.
// Fails when the file is not valid JSON, an entry is incomplete, a URL does not
// point at a file that exists in this repository, or an entry's "version" or
// "sha256" is not that of the file: a commit that changes a plugin file
// without refreshing the catalog (`npm run catalog`) fails here.
//
//   node .github/scripts/check-catalog.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { SEMVER, SHA256, pinFor, repoPath } from '../../scripts/update-catalog.mjs';

// The file names Shinobi's installer accepts for a single-file plugin.
const FILE_NAME = /^[a-z0-9][a-z0-9._-]{0,80}\.m?js$/i;

/** Every problem in the catalog `text`, checked against the repository at `root`. Empty when it is fine. */
export function checkCatalog(text, root) {
  let catalog;
  try {
    catalog = JSON.parse(text);
  } catch (err) {
    return [`catalog.json is not valid JSON: ${err.message}`];
  }
  const plugins = catalog?.plugins;
  if (!Array.isArray(plugins) || plugins.length === 0) return ['catalog.json needs a non-empty "plugins" array'];

  const errors = [];
  const ids = new Set();
  plugins.forEach((plugin, index) => {
    if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) {
      errors.push(`plugins[${index}]: must be an object`);
      return;
    }
    const where = `plugins[${index}]${typeof plugin.id === 'string' ? ` (${plugin.id})` : ''}`;
    const filled = (field) => typeof plugin[field] === 'string' && plugin[field].trim() !== '';
    for (const field of ['id', 'name', 'description', 'url', 'version', 'sha256']) {
      if (!filled(field)) errors.push(`${where}: "${field}" must be a non-empty string`);
    }
    if (typeof plugin.id === 'string') {
      if (ids.has(plugin.id)) errors.push(`${where}: duplicate id`);
      ids.add(plugin.id);
    }
    if (filled('version') && !SEMVER.test(plugin.version)) {
      errors.push(`${where}: "version" must be a plain semver string such as "1.2.3", got ${JSON.stringify(plugin.version)}`);
    }
    if (filled('sha256') && !SHA256.test(plugin.sha256)) errors.push(`${where}: "sha256" must be 64 lowercase hex characters`);
    if (!filled('url')) return;

    let segments;
    try {
      segments = repoPath(plugin.url);
    } catch (err) {
      errors.push(`${where}: ${err.message}`);
      return;
    }
    const fileName = segments.at(-1);
    if (!FILE_NAME.test(fileName)) errors.push(`${where}: "${fileName}" is not a file name the installer accepts (.mjs or .js)`);

    // The comparison `npm run catalog:check` makes: what the catalog says against the file itself.
    let pin;
    try {
      pin = pinFor(root, plugin.url);
    } catch (err) {
      errors.push(`${where}: ${err.message}`);
      return;
    }
    for (const field of ['version', 'sha256']) {
      if (filled(field) && plugin[field] !== pin[field]) {
        errors.push(
          `${where}: "${field}" is ${JSON.stringify(plugin[field])} but ${segments.join('/')} gives ${JSON.stringify(pin[field])}: run "npm run catalog" and commit catalog.json`,
        );
      }
    }
  });
  return errors;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  let text = null;
  try {
    text = readFileSync(join(root, 'catalog.json'), 'utf8');
  } catch (err) {
    console.error(`catalog check: cannot read catalog.json: ${err.message}`);
    process.exit(1);
  }
  const errors = checkCatalog(text, root);
  if (errors.length > 0) {
    for (const e of errors) console.error(`catalog check: ${e}`);
    process.exit(1);
  }
  console.log(`catalog check: ${JSON.parse(text).plugins.length} plugins, every URL maps to a file and every version and sha256 matches it`);
}
