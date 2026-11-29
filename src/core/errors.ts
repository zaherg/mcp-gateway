import type { GatewayErrorCode, VisibleError } from '@mcp-gateway/shared/types';

export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  readonly occurrenceId: string;
  constructor({ code, message, occurrenceId }: VisibleError) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    this.occurrenceId = occurrenceId;
  }
}

export class RequestError extends Error {
  readonly code = 'InvalidRequest';
}

let issueSequence = 0;

export const failure = (code: GatewayErrorCode, message: string) =>
  new GatewayError({ code, message, occurrenceId: `issue-${++issueSequence}` });

export const visible = (error: unknown): VisibleError =>
  error instanceof GatewayError
    ? { code: error.code, message: error.message, occurrenceId: error.occurrenceId }
    : {
        code: 'BackendFailure',
        message: 'The operation failed. Open Logs for details.',
        occurrenceId: `issue-${++issueSequence}`,
      };

export const sanitizeErrorText = (raw: unknown, fallback: string, maxLength = 240) => {
  const source = typeof raw === 'string' ? raw : raw instanceof Error ? raw.message : '';
  const cleaned = source
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of ASCII control characters from upstream error strings
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/:\/\/[^/\s@]+@/g, '://[REDACTED]@')
    .replace(
      /([?&](?:token|api_key|apikey|key|secret|access_token|password)=)[^&#\s]+/gi,
      '$1[REDACTED]',
    )
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [REDACTED]')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length <= maxLength
    ? cleaned
    : `${cleaned.slice(0, Math.max(0, maxLength - 3))}...`;
};
