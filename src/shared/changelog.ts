const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const MAX_RELEASE_NOTES_CHARS = 16_384;

/** Validates and normalizes release notes text, stripping control characters except newline/tab. */
export const sanitizeReleaseNotes = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  let cleaned = '';
  for (const ch of raw.replace(/\r\n?/g, '\n')) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\n' || ch === '\t' || (code >= 0x20 && code !== 0x7f)) cleaned += ch;
  }
  const trimmed = cleaned.trim();
  if (!trimmed) return null;
  return trimmed.length <= MAX_RELEASE_NOTES_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_RELEASE_NOTES_CHARS - 1).trimEnd()}…`;
};

/** The body of the dated `## [version] - YYYY-MM-DD` section, or null when there is none. */
export const changelogSection = (changelog: string, version: string) => {
  const heading = new RegExp(
    `^## \\[${escapeRegex(version)}\\] - \\d{4}-\\d{2}-\\d{2}\\r?$`,
    'm',
  ).exec(changelog);
  if (!heading) return null;
  const rest = changelog.slice(heading.index + heading[0].length);
  const next = /^(?:## \[|\[[^\]\r\n]+\]: )/m.exec(rest);
  return (next ? rest.slice(0, next.index) : rest).trim();
};

/** Splits a section into `###` headings, `- ` lists with indented continuations, and paragraphs. */
export const changelogBlocks = (section: string) => {
  const blocks: (
    | { kind: 'heading' | 'paragraph'; text: string }
    | { kind: 'list'; items: string[] }
  )[] = [];
  for (const line of section.split(/\r?\n/)) {
    const last = blocks.at(-1);
    const trimmed = line.trim();
    if (line.startsWith('### ')) blocks.push({ kind: 'heading', text: line.slice(4).trim() });
    else if (line.startsWith('- '))
      last?.kind === 'list'
        ? last.items.push(line.slice(2).trim())
        : blocks.push({ kind: 'list', items: [line.slice(2).trim()] });
    else if (trimmed && line.startsWith('  ') && last?.kind === 'list')
      last.items[last.items.length - 1] += ` ${trimmed}`;
    else if (trimmed && last?.kind === 'paragraph') last.text += ` ${trimmed}`;
    else if (trimmed) blocks.push({ kind: 'paragraph', text: trimmed });
  }
  return blocks;
};
