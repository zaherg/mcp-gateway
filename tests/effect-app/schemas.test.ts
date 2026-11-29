import { assert, describe, it } from '@effect/vitest';
import { Exit, Redacted, Schema as S } from 'effect';

import {
  ActiveModalSchema,
  AppSnapshotRedactedSchema,
  GatewaySnapshotRedactedSchema,
  ImportOutcomeSchema,
  KeyMigrationStatusSchema,
  LoginStatusSchema,
  OperationalErrorSchema,
  toRedactedSnapshot,
  UpdateStatusSchema,
  VisibleErrorSchema,
} from '@mcp-gateway/mainview/effect-app/schemas';
import { emptyEditor } from '@mcp-gateway/mainview/effect-dialogs/server-editor-logic';
import type { AppSnapshot } from '@mcp-gateway/shared/types';

const validVisibleError = {
  occurrenceId: 'occ-1',
  code: 'InvalidConfig' as const,
  message: 'Invalid JSON',
};

const rawConfigText = '{"gateway":{},"mcpServers":{}}';

const validGatewayInput = {
  configPath: '/Users/test/.mcp-gateway/mcp.json',
  configFormat: 'json' as const,
  configText: Redacted.make(rawConfigText),
  revision: 'rev-1',
  running: true,
  interfaces: [
    { name: 'lo0', address: '127.0.0.1', kind: 'loopback' as const, netmask: '255.0.0.0' },
  ],
  network: 'loopback' as const,
  keyMigration: { gateway: false, servers: ['bear'] },
  servers: [
    {
      name: 'bear',
      endpoint: 'http://127.0.0.1:8787/mcp/bear',
      enabled: true,
      status: 'mounted' as const,
      error: null,
    },
  ],
  configError: null,
  operationalError: null,
};

const validUpdateInput = {
  supported: true,
  automaticUpdates: true,
  installedVersion: '1.0.0',
  availableVersion: '1.1.0',
  phase: 'downloading' as const,
  progressPercent: 45,
  downloadedBytes: 1024,
  totalBytes: 2048,
  error: null,
  checkedAt: '2026-11-29T12:00:00Z',
};

const validAppSnapshotInput = {
  gateway: validGatewayInput,
  login: { supported: true, enabled: true, error: null },
  update: validUpdateInput,
  whatsNew: '1.0.0',
  keyReminder: true,
  language: {
    preference: 'system',
    locale: 'en_US' as const,
    available: ['en_US' as const, 'de_DE' as const],
  },
  appearance: 'dark' as const,
};

describe('effect-app schemas', () => {
  it('decodes valid and rejects invalid VisibleErrorSchema and OperationalErrorSchema', () => {
    const validVis = S.decodeUnknownExit(VisibleErrorSchema)(validVisibleError);
    assert.isTrue(Exit.isSuccess(validVis));

    const invalidVisCode = S.decodeUnknownExit(VisibleErrorSchema)({
      ...validVisibleError,
      code: 'NotARealCode',
    });
    assert.isTrue(Exit.isFailure(invalidVisCode));

    const invalidVisMissing = S.decodeUnknownExit(VisibleErrorSchema)({
      code: 'InvalidConfig',
      message: 'missing occurrenceId',
    });
    assert.isTrue(Exit.isFailure(invalidVisMissing));

    const validOp = S.decodeUnknownExit(OperationalErrorSchema)({
      code: 'ListenerFailure',
      message: 'Port in use',
    });
    assert.isTrue(Exit.isSuccess(validOp));

    const invalidOp = S.decodeUnknownExit(OperationalErrorSchema)({
      code: 'ListenerFailure',
      message: 123,
    });
    assert.isTrue(Exit.isFailure(invalidOp));
  });

  it('decodes valid and rejects invalid LoginStatusSchema', () => {
    assert.isTrue(
      Exit.isSuccess(
        S.decodeUnknownExit(LoginStatusSchema)({
          supported: true,
          enabled: false,
          error: null,
        }),
      ),
    );
    assert.isTrue(
      Exit.isSuccess(
        S.decodeUnknownExit(LoginStatusSchema)({
          supported: false,
          enabled: false,
          error: 'Requires approval',
        }),
      ),
    );
    assert.isTrue(
      Exit.isFailure(
        S.decodeUnknownExit(LoginStatusSchema)({
          supported: true,
          enabled: 'yes',
          error: null,
        }),
      ),
    );
  });

  it('decodes valid and rejects invalid UpdateStatusSchema', () => {
    assert.isTrue(Exit.isSuccess(S.decodeUnknownExit(UpdateStatusSchema)(validUpdateInput)));
    assert.isTrue(
      Exit.isSuccess(
        S.decodeUnknownExit(UpdateStatusSchema)({
          supported: false,
          automaticUpdates: false,
          installedVersion: null,
          availableVersion: null,
          phase: 'idle',
          error: null,
          checkedAt: null,
        }),
      ),
    );
    assert.isTrue(
      Exit.isFailure(
        S.decodeUnknownExit(UpdateStatusSchema)({
          ...validUpdateInput,
          phase: 'unknown-phase',
        }),
      ),
    );
    assert.isTrue(
      Exit.isFailure(
        S.decodeUnknownExit(UpdateStatusSchema)({
          ...validUpdateInput,
          progressPercent: '50%',
        }),
      ),
    );
  });

  it('decodes valid and rejects invalid GatewaySnapshotRedactedSchema', () => {
    const decoded = S.decodeUnknownExit(GatewaySnapshotRedactedSchema)(validGatewayInput);
    assert.isTrue(Exit.isSuccess(decoded));
    if (Exit.isSuccess(decoded)) {
      assert.strictEqual(Redacted.value(decoded.value.configText), rawConfigText);
    }

    assert.isTrue(
      Exit.isSuccess(
        S.decodeUnknownExit(GatewaySnapshotRedactedSchema)({
          ...validGatewayInput,
          configFormat: 'jsonc',
          network: null,
          configError: validVisibleError,
          operationalError: validVisibleError,
          servers: [
            {
              name: 'bear',
              endpoint: 'http://127.0.0.1:8787/mcp/bear',
              enabled: false,
              status: 'error',
              error: validVisibleError,
            },
          ],
        }),
      ),
    );

    // Rejects unredacted string configText
    assert.isTrue(
      Exit.isFailure(
        S.decodeUnknownExit(GatewaySnapshotRedactedSchema)({
          ...validGatewayInput,
          configText: rawConfigText,
        }),
      ),
    );
    assert.isTrue(
      Exit.isFailure(
        S.decodeUnknownExit(GatewaySnapshotRedactedSchema)({
          ...validGatewayInput,
          configFormat: 'yaml',
        }),
      ),
    );
    assert.isTrue(
      Exit.isFailure(
        S.decodeUnknownExit(GatewaySnapshotRedactedSchema)({
          ...validGatewayInput,
          network: 'vpn',
        }),
      ),
    );
    assert.isTrue(
      Exit.isFailure(
        S.decodeUnknownExit(GatewaySnapshotRedactedSchema)({
          ...validGatewayInput,
          servers: [{ ...validGatewayInput.servers[0], status: 'crashed' }],
        }),
      ),
    );
  });

  it('decodes valid and rejects invalid AppSnapshotRedactedSchema and redacts via toRedactedSnapshot', () => {
    assert.isTrue(
      Exit.isSuccess(S.decodeUnknownExit(AppSnapshotRedactedSchema)(validAppSnapshotInput)),
    );
    assert.isTrue(
      Exit.isSuccess(
        S.decodeUnknownExit(AppSnapshotRedactedSchema)({
          ...validAppSnapshotInput,
          login: { ...validAppSnapshotInput.login, occurrenceId: 'login-occ-1' },
          whatsNew: null,
        }),
      ),
    );
    assert.isTrue(
      Exit.isFailure(
        S.decodeUnknownExit(AppSnapshotRedactedSchema)({
          ...validAppSnapshotInput,
          appearance: 'sepia',
        }),
      ),
    );
    assert.isTrue(
      Exit.isFailure(
        S.decodeUnknownExit(AppSnapshotRedactedSchema)({
          ...validAppSnapshotInput,
          language: { ...validAppSnapshotInput.language, locale: 'xx_XX' },
        }),
      ),
    );

    const rawSnapshot: AppSnapshot = {
      ...validAppSnapshotInput,
      gateway: { ...validGatewayInput, configText: rawConfigText },
      language: { ...validAppSnapshotInput.language, preference: 'system', system: 'en_US' },
    };
    const redacted = toRedactedSnapshot(rawSnapshot);
    assert.strictEqual(Redacted.value(redacted.gateway.configText), rawConfigText);
    assert.strictEqual(redacted.appearance, 'dark');
  });

  it('decodes all 4 ActiveModalSchema variants and rejects invalid modal values', () => {
    assert.isTrue(Exit.isSuccess(S.decodeUnknownExit(ActiveModalSchema)(null)));
    assert.isTrue(Exit.isSuccess(S.decodeUnknownExit(ActiveModalSchema)({ kind: 'keyMigration' })));
    assert.isTrue(Exit.isSuccess(S.decodeUnknownExit(ActiveModalSchema)({ kind: 'updates' })));
    assert.isTrue(
      Exit.isSuccess(
        S.decodeUnknownExit(ActiveModalSchema)({
          kind: 'serverEditor',
          editor: emptyEditor(),
        }),
      ),
    );

    assert.isTrue(Exit.isFailure(S.decodeUnknownExit(ActiveModalSchema)({ kind: 'unknown' })));
    assert.isTrue(Exit.isFailure(S.decodeUnknownExit(ActiveModalSchema)({ kind: 'serverEditor' })));
  });

  it('decodes valid and rejects invalid KeyMigrationStatusSchema and ImportOutcomeSchema', () => {
    for (const status of ['idle', 'moving', 'done', 'failed'] as const) {
      assert.isTrue(Exit.isSuccess(S.decodeUnknownExit(KeyMigrationStatusSchema)(status)));
    }
    assert.isTrue(Exit.isFailure(S.decodeUnknownExit(KeyMigrationStatusSchema)('pending')));

    assert.isTrue(Exit.isSuccess(S.decodeUnknownExit(ImportOutcomeSchema)({ seq: 1, count: 3 })));
    assert.isTrue(Exit.isFailure(S.decodeUnknownExit(ImportOutcomeSchema)({ seq: '1', count: 3 })));
  });
});
