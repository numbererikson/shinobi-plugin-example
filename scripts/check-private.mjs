#!/usr/bin/env node
// Fails when a tracked file holds something that should never be public.
//
// This repository is public. Examples in code, tests and docs use invented
// values (shinobi.example.com, you@example.com, /home/user, Europe/Berlin).
// This check is the net under that rule. It runs in CI and in `npm test`,
// and before every commit when the hook is enabled:
//
//   git config core.hooksPath scripts/hooks
//
// Two kinds of rules:
//   1. Patterns that are private whatever the value: e-mail addresses,
//      personal home folders, machine names Windows generates, host names of
//      a real server, credentials.
//   2. Your own list of words that must never appear (names, places, …). It
//      lives outside the repository, one term per line, in the file named by
//      SHINOBI_PRIVATE_TERMS or in ~/.shinobi-private-terms.txt. Without that
//      file only the patterns run.
//
// A deliberate exception goes into ALLOWED below, with the reason.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SKIP_FILES = [/(^|\/)package-lock\.json$/, /\.(png|jpg|jpeg|gif|webp|ico|mp4|woff2?|ttf|pdf|zip|gz)$/i, /^fitness\/standalone\//, /^dist\//];

/** Values that look private to a pattern but are meant to be public. */
const ALLOWED = [
  /@example\.(com|org|net)$/i, // documentation addresses
  /@users\.noreply\.github\.com$/i,
  /^noreply@(anthropic|github)\.com$/i,
  /^contact@shinobi-apps\.com$/i, // the project's public contact address
  /^operator@shinobi\.local$/i, // default VAPID subject
  /^git@github\.com$/i, // ssh remote syntax
];

const PATTERNS = [
  { name: 'e-mail address', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g },
  // C:\Users\<name>\…, /Users/<name>/…, /home/<name>/… with a real-looking name.
  { name: 'personal home folder', re: /(?:[A-Za-z]:[\\/]+Users[\\/]+|\/Users\/|\/home\/)(?!(?:you|user|u|me|name|username|youruser|runner|node|ubuntu|app|shinobi|example|alice|bob)(?:[\\/"'`\s)]|$))[A-Za-z][A-Za-z0-9._-]{1,30}(?=[\\/])/g },
  { name: 'Windows machine name', re: /\b(?:DESKTOP|LAPTOP)-(?!EXAMPLE)[A-Z0-9]{7,8}\b/g },
  { name: 'host name of a real server', re: /\b[a-z0-9-]+\.shinobi-apps\.(?:com|hr)\b/gi },
  { name: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/g },
  { name: 'API key', re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{24,}\b|\bgsk_[A-Za-z0-9]{24,}\b|\bAKIA[0-9A-Z]{16}\b|\bnpm_[A-Za-z0-9]{30,}\b|\bdckr_pat_[A-Za-z0-9_-]{20,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'private key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |)PRIVATE KEY-----/g },
  { name: 'Telegram bot token', re: /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/g },
];

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter((f) => f && !SKIP_FILES.some((re) => re.test(f)) && existsSync(f));
}

function privateTerms() {
  const file = process.env.SHINOBI_PRIVATE_TERMS || join(homedir(), '.shinobi-private-terms.txt');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 3 && !l.startsWith('#'));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A term matches as a whole word or phrase, in any letter case. */
const termRe = (term) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(term).replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`, 'giu');

const terms = privateTerms().map((t) => ({ term: t, re: termRe(t) }));
const findings = [];

for (const file of trackedFiles()) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  if (text.includes('\u0000')) continue; // binary
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const { name, re } of PATTERNS) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) {
        if (ALLOWED.some((ok) => ok.test(m[0]))) continue;
        // "https://user:secret@host/…" is a URL with credentials in a placeholder or a test, not an address.
        if (name === 'e-mail address' && /[a-z][a-z0-9+.-]*:\/\/[^\s/@]*$/i.test(line.slice(0, m.index))) continue;
        findings.push({ file, line: i + 1, rule: name, shown: `${m[0].slice(0, 4)}…` });
      }
    }
    for (const { term, re } of terms) {
      re.lastIndex = 0;
      if (re.test(line)) findings.push({ file, line: i + 1, rule: 'your private term', shown: term });
    }
  });
}

if (findings.length > 0) {
  console.error(`check-private: ${findings.length} place(s) hold something that should not be public:\n`);
  for (const f of findings.slice(0, 60)) console.error(`  ${f.file}:${f.line}  ${f.rule}: ${f.shown}`);
  if (findings.length > 60) console.error(`  … and ${findings.length - 60} more`);
  console.error('\nUse an invented value (shinobi.example.com, you@example.com, /home/user). A deliberate exception goes into ALLOWED in scripts/check-private.mjs, with its reason.');
  process.exit(1);
}
console.log(`check-private: ${terms.length ? `${terms.length} private term(s) and ` : ''}${PATTERNS.length} patterns, nothing found`);
