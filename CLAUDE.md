# CLAUDE.md

Guidance for AI coding agents working in this repository.

## What this is

Plugins for [Shinobi](https://github.com/numbererikson/shinobi): a minimal
example (`index.mjs`) and five plugins one household runs on its home server
(`adguard/`, `music/`, `remember/`, `minecraft/`, `fitness/`). `catalog.json`
is what the Shinobi dashboard installs from.

## This repository is public

Never write a real personal detail into any file, test fixture, comment or
commit message: no names of people (children above all), no gamertags, towns
or addresses, no names of computers or devices, no home network addresses
other than the one documented example host, no e-mail addresses, no health
data, no host name of a real server. Use invented values: `Player1`,
`Family World`, `shinobi.example.com`, `you@example.com`, `/home/youruser`,
`DESKTOP-EXAMPLE1`.

`node scripts/check-private.mjs` enforces this in CI and, once the hook is
enabled (`git config core.hooksPath scripts/hooks`), before every commit. It
also reads the owner's private word list when one exists on the machine. Do
not work around a failure: replace the value.

## Layout and tests

- Single-file plugins (`<name>/shinobi-plugin-<name>.mjs`), no dependencies.
  Tests: `node --test <name>/test/<name>.test.mjs`.
- `fitness/` is TypeScript bundled into `fitness/standalone/`; after changing
  `fitness/src/`, run `npm run bundle` there (CI fails on a stale bundle).
- `catalog.json` names each plugin's version and the SHA-256 of its published
  file. Shinobi refuses to install a file whose hash differs, so **every
  change to a plugin ends with `npm run catalog`** in the repository root
  (for fitness: `npm run bundle` first, then the catalog). `npm run
  catalog:check` and `node .github/scripts/check-catalog.mjs` (CI) fail on a
  catalog that is behind its files. The scripts have their own tests:
  `node --test scripts/test/catalog.test.mjs`.
- `test-helpers/check-action-args.mjs` is shared by every plugin's tests (the
  check Shinobi makes on tool arguments, and what a rendered page can send).
  Its own tests: `node --test test-helpers/check-action-args.test.mjs`.
- The published files (`*.mjs`, `catalog.json`) are LF in every checkout
  (`.gitattributes`): the hash is of the bytes GitHub serves. The catalog
  script stops on a file with a CR in it; fix the checkout, never the script.

## Conventions

- Tool names match `/^plugin_[a-z][a-z0-9_]*$/`.
- **The input schema is the contract.** Shinobi (0.19.0+) checks every call
  against the tool's `inputSchema` before the handler runs, also for the
  buttons, text fields and forms of a plugin page and for notification
  buttons. Every argument a handler reads is declared in its schema
  (`additionalProperties: false` stays); every `args` a page or a push
  passes, every `input` block's `arg` and every `form` field `name` is a
  declared property with a value the schema allows; a field the schema
  requires is `required` in the form. Each suite ends with the tests that
  hold this (`every page action and notification action satisfies its tool's
  input schema`, `no handler reads an argument its schema does not declare`),
  built on `test-helpers/check-action-args.mjs`. A page that gets a new button
  or form gets its state rendered in that test.
- A tool validates its own arguments before it acts and before anything is
  sent to a device: text that goes into another protocol is checked for
  control characters and length, numbers for range, choices against the
  allowed set. The schema check does not replace this: older hosts do not
  check, and a schema cannot say everything.
- A plugin runs inside the Shinobi process with full access to it. Keep
  secrets in environment variables, never in state, tool results or pages.
- Bump the plugin's `package.json` version with every behaviour change.
