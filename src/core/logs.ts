import { LOG_LIMITS, type LogEntry, type LogQuery } from '@mcp-gateway/shared/types';

const TRUNCATION_MARKER = '\n[entry truncated]';
const REDACT_RULES: readonly [RegExp, string][] = [
  [
    /(authorization\s*[:=]\s*(?:(?:bearer|basic|token|digest)\s+)?)([^\s"',;}\]]+)/gi,
    '$1[REDACTED]',
  ],
  [
    /(^|[^a-z0-9_-])((?:x-api-key|[a-z0-9_-]{0,64}-(?:api-key|secret|token))\s*[:=]\s*)([^\s"',;}\]]+)/gi,
    '$1$2[REDACTED]',
  ],
  [
    /("(?:token|authorization|apiKey|api_key|secret|password|client_secret|access_token|refresh_token|x-api-key)"\s*:\s*")([^"]*)(")/gi,
    '$1[REDACTED]$3',
  ],
  [
    /([?&](?:token|api_key|apikey|key|secret|access_token|password)=)([^&#\s"',;}\]]+)/gi,
    '$1[REDACTED]',
  ],
  [
    /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
    '[REDACTED]',
  ],
];

export const redactText = (input: string, secrets?: Iterable<string>) => {
  let output = REDACT_RULES.reduce((acc, [re, rep]) => acc.replace(re, rep), input);
  if (secrets) {
    const sorted = [...new Set(secrets)]
      .filter((s) => typeof s === 'string' && s.length >= 8)
      .sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (output.includes(secret)) output = output.replaceAll(secret, '[REDACTED]');
    }
  }
  return output;
};

/** Reads data descriptors only: diagnostic capture must never invoke custom inspection or getters. */
const diagnosticText = (values: readonly unknown[]) => {
  let remaining = LOG_LIMITS.entryBytes;
  const seen = new Set<object>();
  const take = (text: string) => {
    const part = text.slice(0, remaining);
    remaining -= part.length;
    return part;
  };
  const format = (value: unknown, depth: number): string => {
    if (remaining <= 0) return '';
    if (typeof value === 'string') return take(value);
    if (typeof value === 'symbol' || typeof value === 'function') return take(`[${typeof value}]`);
    if (value === null || typeof value !== 'object') return take(String(value));
    if (seen.has(value)) return take('[circular]');
    if (depth >= 8) return take('[depth limit]');
    seen.add(value);
    let output = take('{');
    try {
      const keys = Reflect.ownKeys(value);
      for (const key of keys.slice(0, 100)) {
        if (remaining <= 0) break;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor) continue;
        output += take(`${typeof key === 'string' ? key : '[symbol]'}: `);
        output += 'value' in descriptor ? format(descriptor.value, depth + 1) : take('[accessor]');
        output += take(', ');
      }
      if (keys.length > 100) output += take('[property limit]');
    } catch {
      output += take('[unreadable object]');
    }
    return output + take('}');
  };
  let output = '';
  for (const value of values) {
    if (remaining <= 0) break;
    if (output) output += take(' ');
    output += format(value, 0);
  }
  return output;
};

export class LogBuffer {
  private entries: LogEntry[] = [];
  private readonly sizes = new WeakMap<LogEntry, number>();
  private readonly secrets = new Set<string>();
  private bytes = 0;
  private sequence = 0;
  private generation = 0;

  registerSecrets(values: Iterable<string>) {
    for (const value of values) {
      if (typeof value === 'string' && value.length >= 8) this.secrets.add(value);
    }
  }

  append(metadata: Pick<LogEntry, 'server' | 'level' | 'source'>, values: readonly unknown[]) {
    const entry = {
      ...metadata,
      id: ++this.sequence,
      time: new Date().toISOString(),
      text: redactText(diagnosticText(values), this.secrets),
      truncated: false,
    };
    let size = Buffer.byteLength(JSON.stringify(entry));
    while (size > LOG_LIMITS.entryBytes) {
      entry.truncated = true;
      const keep = Math.max(
        0,
        Math.floor((entry.text.length * LOG_LIMITS.entryBytes) / size) - 256,
      );
      entry.text = `${entry.text.slice(0, keep)}${TRUNCATION_MARKER}`;
      size = Buffer.byteLength(JSON.stringify(entry));
    }
    this.entries.push(entry);
    this.sizes.set(entry, size + 1);
    this.bytes += size + 1;
    while (this.entries.length > LOG_LIMITS.entries || this.bytes + 2 > LOG_LIMITS.bytes) {
      const removed = this.entries.shift();
      if (removed) this.bytes -= this.sizes.get(removed) ?? 0;
    }
  }

  clear() {
    this.entries = [];
    this.bytes = 0;
    this.generation++;
    return this.read({ after: this.sequence });
  }

  read(query: LogQuery) {
    const oldest = this.entries[0]?.id ?? this.sequence + 1;
    const gap = query.after < oldest - 1 || query.after > this.sequence;
    let cursor = gap ? oldest - 1 : query.after;
    const entries: LogEntry[] = [];
    let bytes = 512;
    for (const entry of this.entries) {
      if (entry.id <= cursor) continue;
      const size = this.sizes.get(entry) ?? 0;
      if (entries.length >= LOG_LIMITS.batchEntries || bytes + size > LOG_LIMITS.batchBytes) break;
      entries.push({ ...entry });
      bytes += size;
      cursor = entry.id;
    }
    return { entries, cursor, generation: this.generation, gap, hasMore: cursor < this.sequence };
  }
}
