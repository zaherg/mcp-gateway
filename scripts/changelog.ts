import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import packageInfo from '../package.json';
import { STABLE_VERSION_PATTERN } from './build-config';
import { captureCommand, PROJECT_ROOT } from './toolchain';

const changelogPath = join(PROJECT_ROOT, 'CHANGELOG.md');
const repository = packageInfo.repository.url;
const UNRELEASED_HEADING = /^## \[Unreleased\]$/m;
const VERSION_HEADING = /^## \[([0-9]+\.[0-9]+\.[0-9]+)\]/m;
const UNRELEASED_LINK = /^\[Unreleased\]: .*$/m;
const PREVIOUS_NOTE = /^Changes after `[^`]*`\.[ \t]*$/m;

const { tag } = parseArgs({
  args: process.argv.slice(2),
  options: { tag: { type: 'string' } },
}).values;

const normalize = (text: string) => text.replace(/\n{3,}/g, '\n\n').trim();
const splice = (original: string, start: number, end: number, text: string) =>
  `${original.slice(0, start)}${text}\n\n${original.slice(end)}`;

const unreleasedRange = (text: string) => {
  const match = UNRELEASED_HEADING.exec(text);
  if (!match) throw new Error('CHANGELOG.md has no ## [Unreleased] section.');
  const start = match.index;
  const next = /^## \[/m.exec(text.slice(start + match[0].length));
  return { start, end: next ? start + match[0].length + next.index : text.length };
};

const render = async () => {
  let result: Awaited<ReturnType<typeof captureCommand>>;
  try {
    result = await captureCommand([
      'git-cliff',
      '--repository',
      PROJECT_ROOT,
      '--config',
      join(PROJECT_ROOT, 'cliff.toml'),
      '--unreleased',
    ]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('git-cliff is not installed. Install it, then run this again.');
    throw error;
  }
  if (result.exitCode !== 0) throw new Error(`git-cliff failed: ${result.stderr.trim()}`);
  return normalize(result.stdout.replace(/[ \t]+$/gm, ''));
};

const refresh = async (original: string) => {
  const { start, end } = unreleasedRange(original);
  const rendered = await render();
  if (!/^## \[/m.test(rendered)) throw new Error('No changelog-worthy commits since the last tag.');
  return splice(original, start, end, rendered);
};

const stamp = (original: string, version: string) => {
  if (!STABLE_VERSION_PATTERN.test(version))
    throw new Error('The tag must be a version, such as 0.8.0.');
  if (version !== packageInfo.version)
    throw new Error(
      `CHANGELOG.md takes the version from package.json, which is ${packageInfo.version}.`,
    );
  if (new RegExp(`^## \\[${version.replaceAll('.', '\\.')}\\]`, 'm').test(original))
    throw new Error(`CHANGELOG.md already has a section for ${version}.`);
  const { start, end } = unreleasedRange(original);
  const body = normalize(
    original.slice(start, end).replace(UNRELEASED_HEADING, '').replace(PREVIOUS_NOTE, ''),
  );
  if (!body) throw new Error('The Unreleased section has no entries to release.');
  const previous = VERSION_HEADING.exec(original.slice(end))?.[1];
  if (!previous) throw new Error('No released version follows the Unreleased section.');
  const date = new Date().toLocaleDateString('en-CA');
  const reopened = `## [Unreleased]\n\nChanges after \`${version}\`.\n\n## [${version}] - ${date}\n\n${body}`;
  const linked = splice(original, start, end, reopened);
  if (!UNRELEASED_LINK.test(linked)) throw new Error('CHANGELOG.md has no [Unreleased] link.');
  const refs = `[Unreleased]: ${repository}/compare/${version}...HEAD\n[${version}]: ${repository}/compare/${previous}...${version}`;
  return linked.replace(UNRELEASED_LINK, () => refs);
};

try {
  const original = await readFile(changelogPath, 'utf8');
  const next = tag === undefined ? await refresh(original) : stamp(original, tag);
  if (next === original) console.log('CHANGELOG.md is already current.');
  else {
    await writeFile(changelogPath, next);
    console.log(`Updated CHANGELOG.md${tag === undefined ? '' : ` for ${tag}`}.`);
  }
} catch (error) {
  console.error(`\nCHANGELOG.md unchanged: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
