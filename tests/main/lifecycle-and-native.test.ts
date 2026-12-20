import './_mocks';

import type { Pointer } from 'bun:ffi';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { GatewayError } from '@mcp-gateway/core/errors';
import {
  InteractiveQuitGate,
  QuitCoordinator,
  WINDOW_REVEAL_DELAY_MS,
  WINDOW_REVEAL_FALLBACK_MS,
  WindowRevealCoordinator,
  type WindowRevealTimers,
} from '@mcp-gateway/main/lifecycle';
import { PRODUCTION_IDENTIFIER, TEST_IDENTIFIER } from '@mcp-gateway/shared/identity';
import {
  deferred,
  expectAsyncGatewayError,
  flushMicrotasks,
  registerTempDirLifecycle,
} from '../helpers/core';
import {
  ffiMockState,
  readCStringArg,
  readPointerBytes,
  registerFakeNativeLibrary,
  unregisterFakeNativeLibrary,
  writePointerBytes,
} from './_mocks';

const { openKeychain } = await import('@mcp-gateway/main/keychain');
const {
  configurationDirectory,
  installedIdentifier,
  openNativeDesktop,
  openNativeKeychain,
  postNativeNotification,
  restoreWindow,
} = await import('@mcp-gateway/main/native');

const { makeTempDir } = registerTempDirLifecycle('mcp-gateway-lifecycle-');

const registeredLibraries: string[] = [];
const registerTempLib = (dir: string, name: string, overrides = {}) => {
  const libPath = join(dir, name);
  registeredLibraries.push(libPath);
  const symbols = registerFakeNativeLibrary(libPath, overrides);
  return { libPath, symbols };
};

afterEach(() => {
  while (registeredLibraries.length > 0) {
    const libPath = registeredLibraries.pop();
    if (libPath) unregisterFakeNativeLibrary(libPath);
  }
});

describe('QuitCoordinator', () => {
  test('starts idle, returns defensive status copies, and reports updateRestartActive false', () => {
    const coordinator = new QuitCoordinator(
      async () => {},
      () => {},
      () => {},
    );

    const status = coordinator.status();
    expect(status).toEqual({ attempt: 0, phase: 'idle', error: null });
    expect(coordinator.updateRestartActive()).toBe(false);

    status.phase = 'ready';
    expect(coordinator.status().phase).toBe('idle');
  });

  test('vetoes first quit, dedupes concurrent cleanup calls, calls quitAgain, and allows ready quit (including signal)', async () => {
    const gate = deferred();
    let cleanupCalls = 0;
    let quitAgainCalls = 0;
    const failures: Array<{ error: unknown; kind: 'quit' | 'update' }> = [];

    const coordinator = new QuitCoordinator(
      async () => {
        cleanupCalls++;
        await gate.promise;
      },
      () => {
        quitAgainCalls++;
      },
      (error, kind) => failures.push({ error, kind }),
    );

    let veto1 = 0;
    let veto2 = 0;
    coordinator.handle(() => veto1++);
    coordinator.handle(() => veto2++);

    expect(veto1).toBe(1);
    expect(veto2).toBe(1);
    expect(coordinator.status()).toEqual({ attempt: 1, phase: 'pending', error: null });

    await flushMicrotasks();
    expect(cleanupCalls).toBe(1);
    expect(quitAgainCalls).toBe(0);

    gate.resolve();
    await flushMicrotasks();

    expect(cleanupCalls).toBe(1);
    expect(quitAgainCalls).toBe(1);
    expect(coordinator.status()).toEqual({ attempt: 1, phase: 'ready', error: null });
    expect(failures).toEqual([]);

    // Once ready, neither ordinary quit nor signal quit vetoes, and beginUpdateRestart returns false.
    let veto3 = 0;
    coordinator.handle(() => veto3++, false);
    expect(veto3).toBe(0);

    let vetoSignal = 0;
    coordinator.handle(() => vetoSignal++, true);
    expect(vetoSignal).toBe(0);
    expect(cleanupCalls).toBe(1);
    expect(quitAgainCalls).toBe(1);

    expect(coordinator.armQuit()).toBe(false);
    expect(await coordinator.beginUpdateRestart()).toBe(false);
  });

  test('armQuit() is idempotent while pending and overrides an unapproved update restart', async () => {
    const gate = deferred();
    const coordinator = new QuitCoordinator(
      () => gate.promise,
      () => {},
      () => {},
    );

    const updatePromise = coordinator.beginUpdateRestart();
    expect(coordinator.updateRestartActive()).toBe(true);
    expect(coordinator.status()).toEqual({ attempt: 1, phase: 'pending', error: null });

    expect(coordinator.armQuit()).toBe(true);
    expect(coordinator.updateRestartActive()).toBe(false);
    expect(coordinator.status()).toEqual({ attempt: 2, phase: 'pending', error: null });

    // Calling armQuit again while already pending quit does not bump attempt.
    expect(coordinator.armQuit()).toBe(true);
    expect(coordinator.status().attempt).toBe(2);

    gate.resolve();
    expect(await updatePromise).toBe(false);
  });

  test('handle(veto, false) overrides in-flight beginUpdateRestart() cleanup and completes ordinary quit', async () => {
    const gate = deferred();
    let cleanupCalls = 0;
    let quitAgainCalls = 0;

    const coordinator = new QuitCoordinator(
      async () => {
        cleanupCalls++;
        await gate.promise;
      },
      () => {
        quitAgainCalls++;
      },
      () => {},
    );

    const updatePromise = coordinator.beginUpdateRestart();
    expect(coordinator.updateRestartActive()).toBe(true);

    // approveUpdateRestart() is a no-op before cleanup finishes.
    coordinator.approveUpdateRestart();

    let vetoCalls = 0;
    coordinator.handle(() => vetoCalls++, false);
    expect(vetoCalls).toBe(1);
    expect(coordinator.updateRestartActive()).toBe(false);
    expect(coordinator.status()).toEqual({ attempt: 2, phase: 'pending', error: null });

    gate.resolve();
    expect(await updatePromise).toBe(false);
    await flushMicrotasks();

    expect(cleanupCalls).toBe(1);
    expect(quitAgainCalls).toBe(1);
    expect(coordinator.status()).toEqual({ attempt: 2, phase: 'ready', error: null });
  });

  test('cleanup failure after armQuit() overrode in-flight beginUpdateRestart() reports quit failure', async () => {
    const gate = deferred();
    const boom = new Error('shutdown boom');
    const failures: Array<{ error: unknown; kind: 'quit' | 'update' }> = [];

    const coordinator = new QuitCoordinator(
      () => gate.promise,
      () => {},
      (error, kind) => failures.push({ error, kind }),
    );

    const updatePromise = coordinator.beginUpdateRestart();
    expect(coordinator.armQuit()).toBe(true);
    expect(coordinator.updateRestartActive()).toBe(false);

    gate.reject(boom);
    await expect(updatePromise).rejects.toThrow('shutdown boom');

    expect(failures).toEqual([{ error: boom, kind: 'quit' }]);
    expect(coordinator.status()).toEqual({
      attempt: 2,
      phase: 'failed',
      error: 'Quit cleanup failed. The app has not exited. Retry Quit.',
    });
  });

  test('approveUpdateRestart() is a no-op when intent !== update, and clearUpdateRestart() leaves intent === quit intact', async () => {
    let quitAgainCalls = 0;
    const gate = deferred();
    const coordinator = new QuitCoordinator(
      () => gate.promise,
      () => {
        quitAgainCalls++;
      },
      () => {},
    );

    // Idle state: approveUpdateRestart() must not mark approved.
    coordinator.approveUpdateRestart();
    expect(coordinator.armQuit()).toBe(true);

    // Quit intent armed: approveUpdateRestart() and clearUpdateRestart() must not disrupt quit.
    coordinator.approveUpdateRestart();
    coordinator.clearUpdateRestart();

    let vetoCalls = 0;
    coordinator.handle(() => vetoCalls++, false);
    expect(vetoCalls).toBe(1);

    gate.resolve();
    await flushMicrotasks();
    expect(quitAgainCalls).toBe(1);
    expect(coordinator.status().phase).toBe('ready');
  });

  test('beginUpdateRestart() returns false when quit intent is already armed and deduplicates concurrent update restart calls without incrementing attempt', async () => {
    const quitCoordinator = new QuitCoordinator(
      async () => {},
      () => {},
      () => {},
    );
    expect(quitCoordinator.armQuit()).toBe(true);
    expect(quitCoordinator.status()).toEqual({ attempt: 1, phase: 'pending', error: null });
    expect(await quitCoordinator.beginUpdateRestart()).toBe(false);
    expect(quitCoordinator.updateRestartActive()).toBe(false);
    expect(quitCoordinator.status()).toEqual({ attempt: 1, phase: 'pending', error: null });

    const gate = deferred();
    let cleanupCalls = 0;
    const updateCoordinator = new QuitCoordinator(
      async () => {
        cleanupCalls++;
        await gate.promise;
      },
      () => {},
      () => {},
    );

    const first = updateCoordinator.beginUpdateRestart();
    expect(updateCoordinator.updateRestartActive()).toBe(true);
    expect(updateCoordinator.status()).toEqual({ attempt: 1, phase: 'pending', error: null });

    const second = updateCoordinator.beginUpdateRestart();
    expect(updateCoordinator.status()).toEqual({ attempt: 1, phase: 'pending', error: null });

    gate.resolve();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(cleanupCalls).toBe(1);
    expect(updateCoordinator.status().attempt).toBe(1);

    // Calling beginUpdateRestart again while intent is still 'update' (before approve/clear) also keeps attempt unchanged.
    expect(await updateCoordinator.beginUpdateRestart()).toBe(true);
    expect(cleanupCalls).toBe(1);
    expect(updateCoordinator.status().attempt).toBe(1);
  });

  test('recovers from cleanup failure on ordinary quit and allows retry', async () => {
    let attempts = 0;
    let quitAgainCalls = 0;
    const failures: Array<{ error: unknown; kind: 'quit' | 'update' }> = [];

    const coordinator = new QuitCoordinator(
      async () => {
        attempts++;
        if (attempts === 1) throw new Error('stop failed');
      },
      () => {
        quitAgainCalls++;
      },
      (error, kind) => failures.push({ error, kind }),
    );

    let veto1 = 0;
    coordinator.handle(() => veto1++);
    await flushMicrotasks();

    expect(veto1).toBe(1);
    expect(quitAgainCalls).toBe(0);
    expect(coordinator.status()).toEqual({
      attempt: 1,
      phase: 'failed',
      error: 'Quit cleanup failed. The app has not exited. Retry Quit.',
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]?.kind).toBe('quit');

    let veto2 = 0;
    coordinator.handle(() => veto2++);
    await flushMicrotasks();

    expect(veto2).toBe(1);
    expect(attempts).toBe(2);
    expect(quitAgainCalls).toBe(1);
    expect(coordinator.status()).toEqual({ attempt: 2, phase: 'ready', error: null });
  });

  test('recovers when quitAgain throws by resetting cleanup state and reporting quit failure', async () => {
    let cleanupCalls = 0;
    let quitAgainCalls = 0;
    const failures: Array<{ error: unknown; kind: 'quit' | 'update' }> = [];

    const coordinator = new QuitCoordinator(
      async () => {
        cleanupCalls++;
      },
      () => {
        quitAgainCalls++;
        if (quitAgainCalls === 1) throw new Error('native quit failed');
      },
      (error, kind) => failures.push({ error, kind }),
    );

    coordinator.handle(() => {});
    await flushMicrotasks();

    expect(cleanupCalls).toBe(1);
    expect(quitAgainCalls).toBe(1);
    expect(coordinator.status()).toEqual({
      attempt: 1,
      phase: 'failed',
      error: 'Quit cleanup failed. The app has not exited. Retry Quit.',
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]?.kind).toBe('quit');

    // Retry re-runs cleanup because cleanupDone was reset on quitAgain error.
    coordinator.handle(() => {});
    await flushMicrotasks();

    expect(cleanupCalls).toBe(2);
    expect(quitAgainCalls).toBe(2);
    expect(coordinator.status()).toEqual({ attempt: 2, phase: 'ready', error: null });
  });

  test('coordinates update restart approval, clearUpdateRestart, and signal override', async () => {
    let cleanupCalls = 0;
    let quitAgainCalls = 0;

    const coordinator = new QuitCoordinator(
      async () => {
        cleanupCalls++;
      },
      () => {
        quitAgainCalls++;
      },
      () => {},
    );

    expect(await coordinator.beginUpdateRestart()).toBe(true);
    expect(cleanupCalls).toBe(1);
    expect(quitAgainCalls).toBe(0);
    expect(coordinator.updateRestartActive()).toBe(true);

    coordinator.approveUpdateRestart();
    await expect(coordinator.beginUpdateRestart()).resolves.toBe(false);
    expect(coordinator.armQuit()).toBe(false);

    // Non-signal quit during approved update restart is allowed without veto.
    let nonSignalVeto = 0;
    coordinator.handle(() => nonSignalVeto++, false);
    expect(nonSignalVeto).toBe(0);

    // A native signal overrides approved update restart and finishes ordinary quit without re-running cleanup.
    let signalVeto = 0;
    coordinator.handle(() => signalVeto++, true);
    await flushMicrotasks();

    expect(signalVeto).toBe(1);
    expect(cleanupCalls).toBe(1);
    expect(quitAgainCalls).toBe(1);
    expect(coordinator.updateRestartActive()).toBe(false);
    expect(coordinator.status().phase).toBe('ready');
  });

  test('clearUpdateRestart clears active update intent and updateRestartFailed records failure', async () => {
    const failures: Array<{ error: unknown; kind: 'quit' | 'update' }> = [];
    const coordinator = new QuitCoordinator(
      async () => {},
      () => {},
      (error, kind) => failures.push({ error, kind }),
    );

    expect(await coordinator.beginUpdateRestart()).toBe(true);
    expect(coordinator.updateRestartActive()).toBe(true);

    coordinator.clearUpdateRestart();
    expect(coordinator.updateRestartActive()).toBe(false);

    expect(await coordinator.beginUpdateRestart()).toBe(true);
    coordinator.approveUpdateRestart();
    coordinator.updateRestartFailed('Installer launch refused.');

    expect(coordinator.updateRestartActive()).toBe(false);
    expect(coordinator.status()).toEqual({
      attempt: 2,
      phase: 'failed',
      error: 'Installer launch refused.',
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]?.kind).toBe('update');
    expect(failures[0]?.error).toBeInstanceOf(Error);
    expect((failures[0]?.error as Error | undefined)?.message).toBe('Installer launch refused.');
  });

  test('beginUpdateRestart reports update failure and rethrows when cleanup fails', async () => {
    const failures: Array<{ error: unknown; kind: 'quit' | 'update' }> = [];
    const boom = new Error('shutdown boom');
    const coordinator = new QuitCoordinator(
      async () => {
        throw boom;
      },
      () => {},
      (error, kind) => failures.push({ error, kind }),
    );

    await expect(coordinator.beginUpdateRestart()).rejects.toThrow('shutdown boom');
    expect(coordinator.updateRestartActive()).toBe(false);
    expect(coordinator.status()).toEqual({
      attempt: 1,
      phase: 'failed',
      error:
        'Update cleanup failed. The app has not exited. Use Quit, then reopen the app to retry the update.',
    });
    expect(failures).toEqual([{ error: boom, kind: 'update' }]);
  });

  test('updateRestartFailed does not overwrite ready signal quit or failed quit intent', async () => {
    const failures: Array<{ error: unknown; kind: 'quit' | 'update' }> = [];
    const coordinator = new QuitCoordinator(
      async () => {},
      () => {},
      (error, kind) => failures.push({ error, kind }),
    );

    expect(await coordinator.beginUpdateRestart()).toBe(true);
    coordinator.approveUpdateRestart();

    let signalVeto = 0;
    coordinator.handle(() => signalVeto++, true);
    await flushMicrotasks();
    expect(signalVeto).toBe(1);
    expect(coordinator.status()).toEqual({ attempt: 2, phase: 'ready', error: null });

    // Stale apply failure arriving after signal quit became ready is ignored.
    coordinator.updateRestartFailed('Update handoff failed.');
    expect(coordinator.status()).toEqual({ attempt: 2, phase: 'ready', error: null });
    expect(failures).toEqual([]);

    let followUpVeto = 0;
    coordinator.handle(() => followUpVeto++, false);
    expect(followUpVeto).toBe(0);

    // If quitAgain threw while intent === 'quit', stale updateRestartFailed must not overwrite it.
    const quitFailEvents: Array<{ error: unknown; kind: 'quit' | 'update' }> = [];
    const quitFailCoordinator = new QuitCoordinator(
      async () => {},
      () => {
        throw new Error('native quit failed');
      },
      (error, kind) => quitFailEvents.push({ error, kind }),
    );
    expect(await quitFailCoordinator.beginUpdateRestart()).toBe(true);
    quitFailCoordinator.approveUpdateRestart();
    quitFailCoordinator.handle(() => {}, true);
    await flushMicrotasks();
    expect(quitFailCoordinator.status()).toEqual({
      attempt: 2,
      phase: 'failed',
      error: 'Quit cleanup failed. The app has not exited. Retry Quit.',
    });
    expect(quitFailEvents).toHaveLength(1);
    expect(quitFailEvents[0]?.kind).toBe('quit');

    quitFailCoordinator.updateRestartFailed('Update handoff failed.');
    expect(quitFailCoordinator.status()).toEqual({
      attempt: 2,
      phase: 'failed',
      error: 'Quit cleanup failed. The app has not exited. Retry Quit.',
    });
    expect(quitFailEvents).toHaveLength(1);
  });
});

describe('InteractiveQuitGate', () => {
  const makeQuitGate = (
    overrides: {
      lifecycle?: QuitCoordinator;
      quitAgain?: () => void;
      hasUnsavedRawConfig?: () => Promise<boolean> | undefined;
      confirmDiscardQuit?: () => Promise<boolean>;
      quit?: () => void;
      signalRequested?: () => boolean;
    } = {},
  ) => {
    const lifecycle =
      overrides.lifecycle ??
      new QuitCoordinator(
        async () => {},
        overrides.quitAgain ?? (() => {}),
        () => {},
      );
    const gate = new InteractiveQuitGate(
      lifecycle,
      overrides.hasUnsavedRawConfig ?? (() => Promise.resolve(false)),
      overrides.confirmDiscardQuit ?? (async () => false),
      overrides.quit ?? (() => {}),
      overrides.signalRequested,
    );
    return { lifecycle, gate };
  };

  test('signalRequested() true delegates immediately with signal override, bypassing draft prompt', async () => {
    let quitAgainCalls = 0;
    let checkedDraft = 0;
    let prompted = 0;
    const { lifecycle, gate } = makeQuitGate({
      quitAgain: () => {
        quitAgainCalls++;
      },
      hasUnsavedRawConfig: () => {
        checkedDraft++;
        return Promise.resolve(true);
      },
      confirmDiscardQuit: async () => {
        prompted++;
        return false;
      },
      signalRequested: () => true,
    });
    await lifecycle.beginUpdateRestart();
    lifecycle.approveUpdateRestart();

    let vetoCalls = 0;
    gate.handle(() => vetoCalls++);
    await flushMicrotasks();

    expect(vetoCalls).toBe(1);
    expect(checkedDraft).toBe(0);
    expect(prompted).toBe(0);
    expect(lifecycle.updateRestartActive()).toBe(false);
    expect(lifecycle.status().phase).toBe('ready');
    expect(quitAgainCalls).toBe(1);
  });

  test('bypasses draft check when lifecycle is non-idle (ready or failed), update restart is active, or check returns undefined', async () => {
    let quitAgainCalls = 0;
    let prompted = 0;
    const { lifecycle, gate } = makeQuitGate({
      quitAgain: () => {
        quitAgainCalls++;
      },
      hasUnsavedRawConfig: () => undefined,
      confirmDiscardQuit: async () => {
        prompted++;
        return false;
      },
    });

    let vetoCalls = 0;
    gate.handle(() => vetoCalls++);
    await flushMicrotasks();

    expect(vetoCalls).toBe(1);
    expect(prompted).toBe(0);
    expect(quitAgainCalls).toBe(1);
    expect(lifecycle.status().phase).toBe('ready');

    // Subsequent handle while phase !== 'idle' delegates straight to lifecycle (no veto when ready).
    let checked = 0;
    const { gate: gateAfterReady } = makeQuitGate({
      lifecycle,
      hasUnsavedRawConfig: () => {
        checked++;
        return Promise.resolve(true);
      },
    });
    let vetoAfterReady = 0;
    gateAfterReady.handle(() => vetoAfterReady++);
    expect(vetoAfterReady).toBe(0);
    expect(checked).toBe(0);

    // Failed quit phase also bypasses draft check and retries cleanup directly.
    let failedAttempts = 0;
    let failedQuitAgain = 0;
    const failedLifecycle = new QuitCoordinator(
      async () => {
        failedAttempts++;
        if (failedAttempts === 1) throw new Error('first cleanup failed');
      },
      () => {
        failedQuitAgain++;
      },
      () => {},
    );
    failedLifecycle.handle(() => {});
    await flushMicrotasks();
    expect(failedLifecycle.status().phase).toBe('failed');

    let checkedDuringFailed = 0;
    const { gate: failedGate } = makeQuitGate({
      lifecycle: failedLifecycle,
      hasUnsavedRawConfig: () => {
        checkedDuringFailed++;
        return Promise.resolve(true);
      },
    });
    let failedRetryVeto = 0;
    failedGate.handle(() => failedRetryVeto++);
    await flushMicrotasks();
    expect(checkedDuringFailed).toBe(0);
    expect(failedRetryVeto).toBe(1);
    expect(failedAttempts).toBe(2);
    expect(failedQuitAgain).toBe(1);
    expect(failedLifecycle.status().phase).toBe('ready');

    // Approved update restart also bypasses draft check and lets native quit proceed unvetoed.
    let updateChecked = 0;
    const { lifecycle: updateLifecycle, gate: updateGate } = makeQuitGate({
      hasUnsavedRawConfig: () => {
        updateChecked++;
        return Promise.resolve(true);
      },
    });
    await updateLifecycle.beginUpdateRestart();
    updateLifecycle.approveUpdateRestart();
    let updateVeto = 0;
    updateGate.handle(() => updateVeto++);
    expect(updateChecked).toBe(0);
    expect(updateVeto).toBe(0);
  });

  test('clean raw config or rejected check quits immediately without confirmation prompt', async () => {
    for (const hasUnsavedRawConfig of [
      () => Promise.resolve(false),
      () => Promise.reject(new Error('rpc closed')),
    ]) {
      let prompted = 0;
      let quitCalls = 0;
      const { lifecycle, gate } = makeQuitGate({
        hasUnsavedRawConfig,
        confirmDiscardQuit: async () => {
          prompted++;
          return false;
        },
        quit: () => {
          quitCalls++;
        },
      });

      let vetoCalls = 0;
      gate.handle(() => vetoCalls++);
      await flushMicrotasks();

      expect(vetoCalls).toBe(1);
      expect(prompted).toBe(0);
      expect(quitCalls).toBe(1);
      expect(lifecycle.status().phase).toBe('pending');
    }
  });

  test('dirty raw config prompts for confirmation, cancels cleanly on reject, and dedupes concurrent calls with a single hasUnsavedRawConfig() call', async () => {
    let unsavedDeferred = deferred<boolean>();
    let confirmDeferred = deferred<boolean>();
    let unsavedCheckCalls = 0;
    let promptCalls = 0;
    let quitCalls = 0;
    const { lifecycle, gate } = makeQuitGate({
      hasUnsavedRawConfig: () => {
        unsavedCheckCalls++;
        return unsavedDeferred.promise;
      },
      confirmDiscardQuit: () => {
        promptCalls++;
        return confirmDeferred.promise;
      },
      quit: () => {
        quitCalls++;
      },
    });

    // Regression test: concurrent handle() calls while pending must only invoke hasUnsavedRawConfig() once.
    let veto1 = 0;
    let veto2 = 0;
    gate.handle(() => veto1++);
    gate.handle(() => veto2++);

    expect(veto1).toBe(1);
    expect(veto2).toBe(1);
    expect(unsavedCheckCalls).toBe(1);

    unsavedDeferred.resolve(true);
    await flushMicrotasks();
    expect(promptCalls).toBe(1);
    expect(quitCalls).toBe(0);

    // User cancels discard: stays idle and clears pending so a later quit can prompt again.
    confirmDeferred.resolve(false);
    await flushMicrotasks();
    expect(quitCalls).toBe(0);
    expect(lifecycle.status().phase).toBe('idle');

    // Second attempt: user confirms discard.
    unsavedDeferred = deferred<boolean>();
    confirmDeferred = deferred<boolean>();
    gate.handle(() => {});
    expect(unsavedCheckCalls).toBe(2);
    unsavedDeferred.resolve(true);
    await flushMicrotasks();
    expect(promptCalls).toBe(2);

    confirmDeferred.resolve(true);
    await flushMicrotasks();
    expect(quitCalls).toBe(1);
    expect(lifecycle.status().phase).toBe('pending');
  });

  test('confirmDiscardQuit() rejection clears pending state so subsequent quit attempts work', async () => {
    let promptCalls = 0;
    let quitCalls = 0;
    const firstConfirm = deferred<boolean>();
    let useDeferred = true;

    const { lifecycle, gate } = makeQuitGate({
      hasUnsavedRawConfig: () => Promise.resolve(true),
      confirmDiscardQuit: () => {
        promptCalls++;
        return useDeferred ? firstConfirm.promise : Promise.resolve(true);
      },
      quit: () => {
        quitCalls++;
      },
    });

    let veto1 = 0;
    gate.handle(() => veto1++);
    // Attach a rejection observer to the internal pending chain before rejecting so Bun does not treat it as unhandled.
    const pendingRef = gate as unknown as { pending?: Promise<void> };
    const observed = pendingRef.pending?.catch((err: unknown) => err);
    firstConfirm.reject(new Error('dialog failed'));

    const rejection = await observed;
    await flushMicrotasks();

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toBe('dialog failed');
    expect(veto1).toBe(1);
    expect(promptCalls).toBe(1);
    expect(quitCalls).toBe(0);
    expect(lifecycle.status().phase).toBe('idle');
    expect(pendingRef.pending).toBeUndefined();

    // Pending must have been cleared by finally, allowing a second quit prompt to proceed.
    useDeferred = false;
    let veto2 = 0;
    gate.handle(() => veto2++);
    await flushMicrotasks();
    expect(veto2).toBe(1);
    expect(promptCalls).toBe(2);
    expect(quitCalls).toBe(1);
    expect(lifecycle.status().phase).toBe('pending');
  });

  test('does not call quit() when approveUpdateRestart() completes while discard prompt or unsaved check is open', async () => {
    // Case 1: Discard confirmation dialog is open when update restart is approved.
    const confirmDeferred = deferred<boolean>();
    let quitCalls = 0;
    const { lifecycle, gate } = makeQuitGate({
      hasUnsavedRawConfig: () => Promise.resolve(true),
      confirmDiscardQuit: () => confirmDeferred.promise,
      quit: () => {
        quitCalls++;
      },
    });

    gate.handle(() => {});
    await flushMicrotasks();

    expect(await lifecycle.beginUpdateRestart()).toBe(true);
    lifecycle.approveUpdateRestart();

    confirmDeferred.resolve(true);
    await flushMicrotasks();
    expect(quitCalls).toBe(0);

    // Case 2: Unsaved check resolves false after update restart is approved.
    const unsavedDeferred = deferred<boolean>();
    let quitCalls2 = 0;
    const { lifecycle: lifecycle2, gate: gate2 } = makeQuitGate({
      hasUnsavedRawConfig: () => unsavedDeferred.promise,
      quit: () => {
        quitCalls2++;
      },
    });

    gate2.handle(() => {});
    expect(await lifecycle2.beginUpdateRestart()).toBe(true);
    lifecycle2.approveUpdateRestart();

    unsavedDeferred.resolve(false);
    await flushMicrotasks();
    expect(quitCalls2).toBe(0);
  });
});

describe('native helpers & FFI bindings', () => {
  test('installedIdentifier reads production and test identifiers from version.json', async () => {
    const prodDir = await makeTempDir();
    await writeFile(
      join(prodDir, 'version.json'),
      JSON.stringify({ identifier: PRODUCTION_IDENTIFIER }),
    );
    expect(installedIdentifier(prodDir)).toBe(PRODUCTION_IDENTIFIER);

    const testDir = await makeTempDir();
    await writeFile(join(testDir, 'version.json'), JSON.stringify({ identifier: TEST_IDENTIFIER }));
    expect(installedIdentifier(testDir)).toBe(TEST_IDENTIFIER);
  });

  test('installedIdentifier throws on missing, malformed, null, empty object, or unsupported version.json', async () => {
    const missingDir = await makeTempDir();
    expect(() => installedIdentifier(missingDir)).toThrow(
      "The app's version.json is missing or invalid.",
    );

    const invalidJsonDir = await makeTempDir();
    await writeFile(join(invalidJsonDir, 'version.json'), '{bad json');
    expect(() => installedIdentifier(invalidJsonDir)).toThrow(
      "The app's version.json is missing or invalid.",
    );

    const nullJsonDir = await makeTempDir();
    await writeFile(join(nullJsonDir, 'version.json'), 'null');
    expect(() => installedIdentifier(nullJsonDir)).toThrow(
      "The app's version.json is missing or invalid.",
    );

    const emptyObjDir = await makeTempDir();
    await writeFile(join(emptyObjDir, 'version.json'), '{}');
    expect(() => installedIdentifier(emptyObjDir)).toThrow(
      'Unsupported app identifier in version.json.',
    );

    const unknownIdDir = await makeTempDir();
    await writeFile(
      join(unknownIdDir, 'version.json'),
      JSON.stringify({ identifier: 'com.example.other' }),
    );
    expect(() => installedIdentifier(unknownIdDir)).toThrow(
      'Unsupported app identifier in version.json.',
    );
  });

  test('configurationDirectory resolves app support paths and validates configBase', () => {
    const base = '/Users/example/Library/Application Support';
    expect(configurationDirectory(base, PRODUCTION_IDENTIFIER)).toBe(join(base, 'MCP Gateway'));
    expect(configurationDirectory(base, TEST_IDENTIFIER)).toBe(join(base, 'MCP Gateway Test'));

    expect(() => configurationDirectory('relative/path', PRODUCTION_IDENTIFIER)).toThrow(
      'Configuration base must be an absolute path.',
    );
    expect(() => configurationDirectory('', TEST_IDENTIFIER)).toThrow(
      'Configuration base must be an absolute path.',
    );
    expect(() => configurationDirectory('/tmp/bad\0dir', PRODUCTION_IDENTIFIER)).toThrow(
      'Configuration base must be an absolute path.',
    );
  });

  test('restoreWindow unminimizes, shows, and activates the window in order', () => {
    const order: string[] = [];
    restoreWindow({
      unminimize: () => order.push('unminimize'),
      show: () => order.push('show'),
      activate: () => order.push('activate'),
    });
    expect(order).toEqual(['unminimize', 'show', 'activate']);
  });

  test('postNativeNotification strips NUL bytes, ignores empty messages, uses cached library, and reports load errors', async () => {
    const errors: unknown[] = [];
    expect(() =>
      postNativeNotification('Title', 'Body', undefined, (error) => errors.push(error)),
    ).not.toThrow();
    expect(errors).toEqual([]);

    const dir = await makeTempDir();
    const missingLib = join(dir, 'nonexistent.dylib');
    expect(() =>
      postNativeNotification('Title', 'Body', missingLib, (error) => errors.push(error)),
    ).not.toThrow();
    expect(errors).toHaveLength(1);

    // Without onError callback, missing library still does not throw.
    expect(() => postNativeNotification('Title', 'Body', missingLib)).not.toThrow();

    // With a loaded fake library: NUL bytes are stripped, empty/NUL-only is skipped, and dlopen is cached.
    const directCalls: Array<{ title: string; body: string }> = [];
    const { libPath } = registerTempLib(dir, 'notify.dylib', {
      mcp_post_notification: (title: Buffer, body: Buffer) => {
        directCalls.push({ title: readCStringArg(title), body: readCStringArg(body) });
        return 0;
      },
    });
    const beforeDlopen = ffiMockState.dlopenCalls.filter((p) => p === resolve(libPath)).length;

    postNativeNotification('App\0Name', 'Body\0Text', libPath);
    postNativeNotification('\0', '\0\0', libPath);
    postNativeNotification('', '', libPath);
    // Unnormalized path resolving to the same key reuses the cached dlopen handle.
    postNativeNotification('OnlyTitle', '', join(dir, '.', 'notify.dylib'));

    expect(directCalls).toEqual([
      { title: 'AppName', body: 'BodyText' },
      { title: 'OnlyTitle', body: '' },
    ]);
    const afterDlopen = ffiMockState.dlopenCalls.filter((p) => p === resolve(libPath)).length;
    expect(afterDlopen - beforeDlopen).toBe(1);

    // Omitting libraryPath uses the cached first-loaded library.
    const beforeCount = ffiMockState.notifications.length;
    postNativeNotification('Cached\0Title', 'Cached\0Body');
    expect(ffiMockState.notifications.length).toBe(beforeCount + 1);
    expect(ffiMockState.notifications.at(-1)).toEqual({
      title: 'CachedTitle',
      body: 'CachedBody',
    });
  });

  test('openNativeKeychain validates NULs, decodes UTF-8, rejects invalid UTF-8 and negative lengths, and writes exact UTF-8 byte lengths', async () => {
    const dir = await makeTempDir();
    let getCalls = 0;
    let setCalls = 0;
    let nextGetBytes: Uint8Array | null = null;
    let nextGetReturn: number | null = null;
    let nextSetReturn = 0;
    const setRecords: Array<{ service: string; account: string; value: string; byteLen: number }> =
      [];

    const { libPath } = registerTempLib(dir, 'keychain.dylib', {
      mcp_keychain_get: (
        servicePtr: Pointer,
        accountPtr: Pointer,
        bufPtr: Pointer,
        bufLen: number,
      ) => {
        getCalls++;
        expect(readCStringArg(servicePtr)).toBe('MCP Gateway APP');
        expect(readCStringArg(accountPtr)).toBe('slot-1');
        if (nextGetReturn !== null) return nextGetReturn;
        if (!nextGetBytes) return -1;
        return writePointerBytes(bufPtr, bufLen, nextGetBytes);
      },
      mcp_keychain_set: (
        servicePtr: Pointer,
        accountPtr: Pointer,
        valPtr: Pointer,
        valLen: number,
      ) => {
        setCalls++;
        setRecords.push({
          service: readCStringArg(servicePtr),
          account: readCStringArg(accountPtr),
          value: readPointerBytes(valPtr, valLen).toString('utf8'),
          byteLen: valLen,
        });
        return nextSetReturn;
      },
    });

    const nativeKc = openNativeKeychain(libPath);

    // NUL guard on get: returns null without invoking FFI.
    expect(nativeKc.get('bad\0svc', 'slot-1')).toBeNull();
    expect(nativeKc.get('MCP Gateway APP', 'bad\0acct')).toBeNull();
    expect(getCalls).toBe(0);

    // Negative length -> null.
    nextGetReturn = -1;
    expect(nativeKc.get('MCP Gateway APP', 'slot-1')).toBeNull();
    expect(getCalls).toBe(1);

    // Valid multi-byte UTF-8 secret -> decoded string.
    nextGetReturn = null;
    nextGetBytes = Buffer.from('tok-émoji-🔐', 'utf8');
    expect(nativeKc.get('MCP Gateway APP', 'slot-1')).toBe('tok-émoji-🔐');

    // Invalid UTF-8 bytes -> null (fatal TextDecoder catches it).
    nextGetBytes = new Uint8Array([0xff, 0xfe, 0xfd]);
    expect(nativeKc.get('MCP Gateway APP', 'slot-1')).toBeNull();

    // Empty value or NUL in service/account on set: returns false without invoking FFI.
    expect(nativeKc.set('MCP Gateway APP', 'slot-1', '')).toBe(false);
    expect(nativeKc.set('bad\0svc', 'slot-1', 'val')).toBe(false);
    expect(nativeKc.set('MCP Gateway APP', 'bad\0acct', 'val')).toBe(false);
    expect(setCalls).toBe(0);

    // Multi-byte UTF-8 value passes exact UTF-8 byte length.
    const multiByteSecret = 'clé-🔐';
    nextSetReturn = 0;
    expect(nativeKc.set('MCP Gateway APP', 'slot-1', multiByteSecret)).toBe(true);
    expect(setRecords.at(-1)).toEqual({
      service: 'MCP Gateway APP',
      account: 'slot-1',
      value: multiByteSecret,
      byteLen: Buffer.byteLength(multiByteSecret, 'utf8'),
    });

    // Non-zero FFI status returns false.
    nextSetReturn = -25293;
    expect(nativeKc.set('MCP Gateway APP', 'slot-1', 'secret')).toBe(false);
  });

  test('openNativeDesktop covers quit signal, idle sleep, window helpers, tray indicator, preferred languages, and MacLoginManager state machine', async () => {
    const dir = await makeTempDir();

    // Failing mcp_quit_signal_install throws immediately.
    const { libPath: failInstallLib } = registerTempLib(dir, 'fail-install.dylib', {
      mcp_quit_signal_install: () => -1,
    });
    expect(() => openNativeDesktop(failInstallLib)).toThrow(
      'Native Quit signal observation could not be installed.',
    );

    let loginStatusCode = -1;
    let loginSetReturn = 0;
    let loginSetNextStatus: number | null = null;
    let quitSignalCode = 0;
    let sleepPtr: Pointer | null = 42 as unknown as Pointer;
    const endedSleepPtrs: Pointer[] = [];
    let minSizeReturn = 0;
    const minSizeCalls: Array<[Pointer, number, number]> = [];
    const dragCalls: Pointer[] = [];
    let trayReturn = 0;
    const trayCalls: Array<{ glyph: string; size: number; running: number }> = [];
    let trayMenuStyleCalls = 0;
    const languagesBytes: Uint8Array | null = Buffer.from('fr-FR\n\nde-DE\n', 'utf8');
    let languagesReturn: number | null = null;

    const { libPath } = registerTempLib(dir, 'desktop.dylib', {
      mcp_login_status: () => loginStatusCode,
      mcp_login_set: (enabled: number) => {
        if (loginSetReturn === 0 && loginSetNextStatus !== null) {
          loginStatusCode = loginSetNextStatus;
        }
        if (loginSetReturn === 0 && loginSetNextStatus === null) {
          loginStatusCode = enabled;
        }
        return loginSetReturn;
      },
      mcp_quit_signal_requested: () => quitSignalCode,
      mcp_begin_idle_sleep_assertion: () => sleepPtr,
      mcp_end_idle_sleep_assertion: (activity: Pointer) => {
        endedSleepPtrs.push(activity);
      },
      mcp_window_set_min_content_size: (winPtr: Pointer, w: number, h: number) => {
        minSizeCalls.push([winPtr, w, h]);
        return minSizeReturn;
      },
      mcp_window_start_drag: (winPtr: Pointer) => {
        dragCalls.push(winPtr);
        return 0;
      },
      mcp_tray_set_running: (glyph: Buffer, size: number, running: number) => {
        trayCalls.push({ glyph: readCStringArg(glyph), size, running });
        return trayReturn;
      },
      mcp_tray_style_menu: () => {
        trayMenuStyleCalls++;
        return 0;
      },
      mcp_preferred_languages: (bufPtr: Pointer, bufLen: number) => {
        if (languagesReturn !== null) return languagesReturn;
        return writePointerBytes(bufPtr, bufLen, languagesBytes ?? new Uint8Array());
      },
    });

    const desktop = openNativeDesktop(libPath);

    // quitSignal
    expect(desktop.quitSignal()).toBe(false);
    quitSignalCode = 1;
    expect(desktop.quitSignal()).toBe(true);

    // preventIdleSleep: release is idempotent; null assertion throws.
    const release = desktop.preventIdleSleep();
    release();
    release();
    expect(endedSleepPtrs).toEqual([42 as unknown as Pointer]);

    sleepPtr = null;
    expect(() => desktop.preventIdleSleep()).toThrow(
      'macOS did not grant the idle sleep assertion.',
    );

    // setMinimumWindowSize
    const winPtr = 77 as unknown as Pointer;
    expect(() => desktop.setMinimumWindowSize({ ptr: null }, 800, 600)).toThrow(
      'The window no longer exists.',
    );
    desktop.setMinimumWindowSize({ ptr: winPtr }, 1120, 820);
    expect(minSizeCalls).toEqual([[winPtr, 1120, 820]]);
    minSizeReturn = -3;
    expect(() => desktop.setMinimumWindowSize({ ptr: winPtr }, 1120, 820)).toThrow(
      'The native window minimum size was refused (-3).',
    );

    // startWindowDrag
    desktop.startWindowDrag({ ptr: null });
    expect(dragCalls).toEqual([]);
    desktop.startWindowDrag({ ptr: winPtr });
    expect(dragCalls).toEqual([winPtr]);

    // openTrayIndicator
    const setRunning = desktop.openTrayIndicator('/app/tray.png', 18);
    setRunning(true);
    setRunning(false);
    expect(trayCalls).toEqual([
      { glyph: '/app/tray.png', size: 18, running: 1 },
      { glyph: '/app/tray.png', size: 18, running: 0 },
    ]);
    trayReturn = -5;
    expect(() => setRunning(true)).toThrow('The tray indicator could not be updated (-5).');

    // styleTrayMenu
    desktop.styleTrayMenu();
    expect(trayMenuStyleCalls).toBe(1);

    // readPreferredLanguages
    expect(desktop.readPreferredLanguages()).toEqual(['fr-FR', 'de-DE']);
    languagesReturn = -2;
    expect(() => desktop.readPreferredLanguages()).toThrow(
      'The preferred languages could not be read (-2).',
    );

    // MacLoginManager: status codes -1..3, unknown, occurrenceId dedupe, operationError precedence & clearing
    loginStatusCode = -1;
    const stUnsupported1 = desktop.login.status();
    expect(stUnsupported1).toEqual({
      enabled: false,
      supported: false,
      error: 'Login startup requires the signed release on macOS 13 or newer.',
      occurrenceId: 'login-1',
    });
    // Repeated identical status error keeps the same occurrenceId.
    expect(desktop.login.status().occurrenceId).toBe('login-1');

    // Unsupported setEnabled(false) keeps status error without setting operationError.
    const unsupFalse = desktop.login.setEnabled(false);
    expect(unsupFalse.error).toBe(
      'Login startup requires the signed release on macOS 13 or newer.',
    );

    // Unsupported setEnabled(true) sets operationError taking precedence over status error.
    const unsupTrue = desktop.login.setEnabled(true);
    expect(unsupTrue).toMatchObject({
      enabled: false,
      supported: false,
      error: 'Configuration saved, but login registration is unavailable in this build.',
    });

    // Clear operationError by calling setEnabled(false) while still unsupported, then test all supported codes.
    desktop.login.setEnabled(false);
    loginStatusCode = 0;
    expect(desktop.login.status()).toEqual({ enabled: false, supported: true, error: null });

    loginStatusCode = 1;
    expect(desktop.login.status()).toEqual({ enabled: true, supported: true, error: null });

    loginStatusCode = 2;
    const stPending = desktop.login.status();
    expect(stPending).toMatchObject({
      enabled: false,
      supported: true,
      error: 'Approve MCP Gateway under System Settings > General > Login Items.',
    });
    expect(stPending.occurrenceId).toBeDefined();

    loginStatusCode = 3;
    const stNotFound = desktop.login.status();
    expect(stNotFound).toMatchObject({
      enabled: false,
      supported: true,
      error: 'macOS could not locate this app for login startup.',
    });
    expect(stNotFound.occurrenceId).not.toBe(stPending.occurrenceId);

    loginStatusCode = 99;
    expect(desktop.login.status()).toEqual({ enabled: false, supported: true, error: null });

    // Supported setEnabled: refusal (mcp_login_set !== 0)
    loginStatusCode = 0;
    loginSetReturn = -1;
    const refused = desktop.login.setEnabled(true);
    expect(refused).toMatchObject({
      enabled: false,
      supported: true,
      error:
        'Configuration saved, but macOS refused the login change. Check System Settings > General > Login Items, then save again.',
    });

    // Supported setEnabled: mismatch (mcp_login_set === 0, status becomes 2 instead of 1)
    loginSetReturn = 0;
    loginSetNextStatus = 2;
    const mismatched = desktop.login.setEnabled(true);
    expect(mismatched).toMatchObject({
      enabled: false,
      supported: true,
      error:
        'Configuration saved; macOS login status does not yet match. Check approval in System Settings > General > Login Items.',
    });

    // Once macOS approves and status matches requestedState (1), operationError clears automatically!
    loginStatusCode = 1;
    expect(desktop.login.status()).toEqual({ enabled: true, supported: true, error: null });

    // Supported setEnabled: clean success enabling and disabling.
    loginSetNextStatus = null;
    expect(desktop.login.setEnabled(false)).toEqual({
      enabled: false,
      supported: true,
      error: null,
    });
    expect(desktop.login.setEnabled(true)).toEqual({
      enabled: true,
      supported: true,
      error: null,
    });
  });
});

describe('openKeychain', () => {
  const EXPECTED_UNREADABLE =
    'A Keychain key could not be read. Unlock Keychain and start the gateway, or generate a new key.';
  const EXPECTED_UNWRITABLE = 'A key could not be stored in Keychain.';

  let getSpy: ReturnType<typeof spyOn<typeof Bun.secrets, 'get'>> | undefined;
  let setSpy: ReturnType<typeof spyOn<typeof Bun.secrets, 'set'>> | undefined;
  let timeoutSpy: ReturnType<typeof spyOn<typeof globalThis, 'setTimeout'>> | undefined;

  afterEach(() => {
    getSpy?.mockRestore();
    getSpy = undefined;
    setSpy?.mockRestore();
    setSpy = undefined;
    timeoutSpy?.mockRestore();
    timeoutSpy = undefined;
  });

  test('supports default 1-argument openKeychain(identifier)', async () => {
    getSpy = spyOn(Bun.secrets, 'get').mockResolvedValue('default-path-secret');
    const keychain = openKeychain(TEST_IDENTIFIER);
    expect(await keychain.get([])).toEqual(new Map());
  });

  test('falls back to Bun.secrets when native library path exists on disk but is corrupt/non-dylib', async () => {
    const dir = await makeTempDir();
    const corruptDylib = join(dir, 'corrupt.dylib');
    await writeFile(corruptDylib, 'not a Mach-O dylib binary', 'utf8');

    getSpy = spyOn(Bun.secrets, 'get').mockResolvedValue('fallback-secret');
    const keychain = openKeychain(TEST_IDENTIFIER, corruptDylib);
    expect(await keychain.get(['ref-a'])).toEqual(new Map([['ref-a', 'fallback-secret']]));
    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  test('uses native FFI keychain when valid library exists on disk, covering get/set success and failure with fixed errors', async () => {
    const dir = await makeTempDir();
    const store = new Map<string, string>();
    let failSet = false;

    const { libPath } = registerTempLib(dir, 'valid-keychain.dylib', {
      mcp_keychain_get: (
        servicePtr: Pointer,
        accountPtr: Pointer,
        bufPtr: Pointer,
        bufLen: number,
      ) => {
        const key = `${readCStringArg(servicePtr)}::${readCStringArg(accountPtr)}`;
        const val = store.get(key);
        if (val === undefined) return -1;
        return writePointerBytes(bufPtr, bufLen, Buffer.from(val, 'utf8'));
      },
      mcp_keychain_set: (
        servicePtr: Pointer,
        accountPtr: Pointer,
        valPtr: Pointer,
        valLen: number,
      ) => {
        if (failSet) return -1;
        const key = `${readCStringArg(servicePtr)}::${readCStringArg(accountPtr)}`;
        store.set(key, readPointerBytes(valPtr, valLen).toString('utf8'));
        return 0;
      },
    });
    // Ensure existsSync(libPath) is true so openKeychain enters the native FFI branch.
    await writeFile(libPath, 'stub', 'utf8');

    getSpy = spyOn(Bun.secrets, 'get').mockRejectedValue(new Error('should not use Bun.secrets'));
    setSpy = spyOn(Bun.secrets, 'set').mockRejectedValue(new Error('should not use Bun.secrets'));

    const keychain = openKeychain(PRODUCTION_IDENTIFIER, libPath);
    await keychain.set('secret-ref-1', 'ultra-secret-token');
    expect(await keychain.get(['secret-ref-1'])).toEqual(
      new Map([['secret-ref-1', 'ultra-secret-token']]),
    );
    expect(getSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();

    // Missing native key rejects with exact fixed message (no ref/value leakage).
    const readErr = await expectAsyncGatewayError(
      () => keychain.get(['sensitive-ref-name']),
      'KeyUnavailable',
      EXPECTED_UNREADABLE,
    );
    expect(readErr.message).toBe(EXPECTED_UNREADABLE);
    expect(readErr.message).not.toContain('sensitive-ref-name');

    // Failing native set rejects with exact fixed message.
    failSet = true;
    const writeErr = await expectAsyncGatewayError(
      () => keychain.set('sensitive-ref-name', 'super-secret-val'),
      'ConfigIO',
      EXPECTED_UNWRITABLE,
    );
    expect(writeErr.message).toBe(EXPECTED_UNWRITABLE);
    expect(writeErr.message).not.toContain('sensitive-ref-name');
    expect(writeErr.message).not.toContain('super-secret-val');
  });

  test('rejects empty secret value with GatewayError ConfigIO before touching Keychain', async () => {
    const dir = await makeTempDir();
    const missingDylib = join(dir, 'no-native.dylib');

    for (const identifier of [PRODUCTION_IDENTIFIER, TEST_IDENTIFIER]) {
      const keychain = openKeychain(identifier, missingDylib);

      for (const ref of ['', 'gateway.token']) {
        let thrown: unknown;
        try {
          await keychain.set(ref, '');
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(GatewayError);
        const gatewayError = thrown as GatewayError;
        expect(gatewayError.code).toBe('ConfigIO');
        expect(gatewayError.message).toBe(EXPECTED_UNWRITABLE);
      }
    }
  });

  test('get([]) resolves to an empty Map without accessing native FFI or Bun.secrets', async () => {
    const dir = await makeTempDir();
    const keychain = openKeychain(TEST_IDENTIFIER, join(dir, 'no-native.dylib'));

    const keys = await keychain.get([]);
    expect(keys).toBeInstanceOf(Map);
    expect(keys.size).toBe(0);
  });

  test('routes service name by identifier and reads/writes non-empty secrets via Bun.secrets fallback', async () => {
    const dir = await makeTempDir();
    const missingDylib = join(dir, 'no-native.dylib');
    const getCalls: Array<{ service: string; name: string }> = [];
    const setCalls: Array<{ service: string; name: string; value: string }> = [];

    getSpy = spyOn(Bun.secrets, 'get').mockImplementation(async ({ service, name }) => {
      getCalls.push({ service, name });
      return `secret-for-${name}`;
    });
    setSpy = spyOn(Bun.secrets, 'set').mockImplementation(async ({ service, name, value }) => {
      setCalls.push({ service, name, value });
    });

    const prodKeychain = openKeychain(PRODUCTION_IDENTIFIER, missingDylib);
    const prodSecrets = await prodKeychain.get(['gw-ref', 'srv-ref']);
    expect(prodSecrets).toEqual(
      new Map([
        ['gw-ref', 'secret-for-gw-ref'],
        ['srv-ref', 'secret-for-srv-ref'],
      ]),
    );
    await prodKeychain.set('gw-ref', 'super-secret-value');

    const testKeychain = openKeychain(TEST_IDENTIFIER, missingDylib);
    expect(await testKeychain.get(['gw-ref'])).toEqual(new Map([['gw-ref', 'secret-for-gw-ref']]));
    await testKeychain.set('gw-ref', 'test-secret-value');

    expect(getCalls).toEqual([
      { service: 'MCP Gateway APP', name: 'gw-ref' },
      { service: 'MCP Gateway APP', name: 'srv-ref' },
      { service: 'MCP Gateway APP Test', name: 'gw-ref' },
    ]);
    expect(setCalls).toEqual([
      { service: 'MCP Gateway APP', name: 'gw-ref', value: 'super-secret-value' },
      { service: 'MCP Gateway APP Test', name: 'gw-ref', value: 'test-secret-value' },
    ]);
  });

  test('rejects with exact fixed messages on empty/missing/partial/failed reads, failed writes, and withDeadline timeouts without leaking secrets', async () => {
    const dir = await makeTempDir();
    const missingDylib = join(dir, 'no-native.dylib');
    const keychain = openKeychain(TEST_IDENTIFIER, missingDylib);

    // Null read
    getSpy = spyOn(Bun.secrets, 'get').mockResolvedValueOnce(null);
    const nullErr = await expectAsyncGatewayError(
      () => keychain.get(['secret-ref-null']),
      'KeyUnavailable',
      EXPECTED_UNREADABLE,
    );
    expect(nullErr.message).toBe(EXPECTED_UNREADABLE);
    expect(nullErr.message).not.toContain('secret-ref-null');

    // Empty string read
    getSpy.mockResolvedValueOnce('');
    const emptyErr = await expectAsyncGatewayError(
      () => keychain.get(['secret-ref-empty']),
      'KeyUnavailable',
      EXPECTED_UNREADABLE,
    );
    expect(emptyErr.message).toBe(EXPECTED_UNREADABLE);
    expect(emptyErr.message).not.toContain('secret-ref-empty');

    // Partial multi-ref failure: first ref resolves, second returns null -> entire get() fails.
    getSpy.mockImplementationOnce(async () => 'first-value').mockResolvedValueOnce(null);
    const partialErr = await expectAsyncGatewayError(
      () => keychain.get(['ok', 'missing']),
      'KeyUnavailable',
      EXPECTED_UNREADABLE,
    );
    expect(partialErr.message).toBe(EXPECTED_UNREADABLE);
    expect(partialErr.message).not.toContain('missing');
    expect(partialErr.message).not.toContain('first-value');

    // Underlying Keychain rejection error message must not leak.
    getSpy.mockRejectedValueOnce(
      new Error('raw-os-err: keychain locked for ref=secret-ref-locked'),
    );
    const lockedErr = await expectAsyncGatewayError(
      () => keychain.get(['secret-ref-locked']),
      'KeyUnavailable',
      EXPECTED_UNREADABLE,
    );
    expect(lockedErr.message).toBe(EXPECTED_UNREADABLE);
    expect(lockedErr.message).not.toContain('raw-os-err');
    expect(lockedErr.message).not.toContain('secret-ref-locked');

    // Failed write must not leak ref, value, or raw error.
    setSpy = spyOn(Bun.secrets, 'set').mockRejectedValueOnce(
      new Error('raw-write-err: denied for super-secret-value'),
    );
    const writeErr = await expectAsyncGatewayError(
      () => keychain.set('gw-ref-secret', 'super-secret-value'),
      'ConfigIO',
      EXPECTED_UNWRITABLE,
    );
    expect(writeErr.message).toBe(EXPECTED_UNWRITABLE);
    expect(writeErr.message).not.toContain('raw-write-err');
    expect(writeErr.message).not.toContain('gw-ref-secret');
    expect(writeErr.message).not.toContain('super-secret-value');

    // withDeadline timeout for both get() and set().
    const originalSetTimeout = globalThis.setTimeout;
    timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      cb: (...args: unknown[]) => void,
      _ms?: number,
    ) => originalSetTimeout(cb, 5)) as typeof globalThis.setTimeout);

    getSpy.mockImplementationOnce(() => new Promise(() => {}));
    const getTimeoutErr = await expectAsyncGatewayError(
      () => keychain.get(['hung-ref']),
      'KeyUnavailable',
      EXPECTED_UNREADABLE,
    );
    expect(getTimeoutErr.message).toBe(EXPECTED_UNREADABLE);
    expect(getTimeoutErr.message).not.toContain('hung-ref');

    setSpy.mockImplementationOnce(() => new Promise(() => {}));
    const setTimeoutErr = await expectAsyncGatewayError(
      () => keychain.set('hung-ref', 'hung-secret'),
      'ConfigIO',
      EXPECTED_UNWRITABLE,
    );
    expect(setTimeoutErr.message).toBe(EXPECTED_UNWRITABLE);
    expect(setTimeoutErr.message).not.toContain('hung-ref');
    expect(setTimeoutErr.message).not.toContain('hung-secret');
  });
});

describe('WindowRevealCoordinator', () => {
  const createFakeTimers = () => {
    let nextId = 1;
    let now = 0;
    const active = new Map<number, { dueAt: number; ms: number; callback: () => void }>();
    const scheduledDelays: number[] = [];
    const clearedIds: number[] = [];

    const timers: WindowRevealTimers<number> = {
      setTimeout: (callback, ms) => {
        const id = nextId++;
        scheduledDelays.push(ms);
        active.set(id, { dueAt: now + ms, ms, callback });
        return id;
      },
      clearTimeout: (handle) => {
        if (active.delete(handle)) clearedIds.push(handle);
      },
    };

    const advanceBy = (ms: number) => {
      now += ms;
      while (true) {
        let nextDue: [number, { dueAt: number; callback: () => void }] | undefined;
        for (const entry of active.entries()) {
          if (entry[1].dueAt <= now && (!nextDue || entry[1].dueAt < nextDue[1].dueAt)) {
            nextDue = entry;
          }
        }
        if (!nextDue) break;
        active.delete(nextDue[0]);
        nextDue[1].callback();
      }
    };

    return { timers, active, scheduledDelays, clearedIds, advanceBy };
  };

  test('default timers constructor schedules and cancels real global timers cleanly', async () => {
    let revealCalls = 0;
    const coordinator = new WindowRevealCoordinator(
      () => {
        revealCalls++;
      },
      undefined,
      5,
      100,
    );

    coordinator.onSnapshotSettled();
    expect(coordinator.isReady()).toBe(true);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    expect(revealCalls).toBe(1);
    expect(coordinator.isVisible()).toBe(true);
    coordinator.dispose();

    // Default 1-arg constructor also cancels its fallback timer on dispose.
    let disposedReveals = 0;
    const defaultOnly = new WindowRevealCoordinator(() => {
      disposedReveals++;
    });
    defaultOnly.dispose();
    expect(disposedReveals).toBe(0);
  });

  test('starts hidden, suppresses reopen guard until revealed, and forwards once visible', () => {
    const fake = createFakeTimers();
    let revealCalls = 0;
    let restoreCalls = 0;
    const coordinator = new WindowRevealCoordinator(() => {
      revealCalls++;
    }, fake.timers);

    const openWindowGuard = () => {
      if (coordinator.isVisible()) restoreCalls++;
    };

    expect(coordinator.isReady()).toBe(false);
    expect(coordinator.isVisible()).toBe(false);
    expect(fake.scheduledDelays).toEqual([WINDOW_REVEAL_FALLBACK_MS]);

    openWindowGuard();
    expect(restoreCalls).toBe(0);

    coordinator.onSnapshotSettled();
    fake.advanceBy(WINDOW_REVEAL_DELAY_MS - 1);
    openWindowGuard();
    expect(revealCalls).toBe(0);
    expect(restoreCalls).toBe(0);

    fake.advanceBy(1);
    expect(revealCalls).toBe(1);
    expect(coordinator.isVisible()).toBe(true);

    openWindowGuard();
    expect(restoreCalls).toBe(1);
  });

  test('first onSnapshotSettled cancels fallback, reveals once after 50ms, and is idempotent', () => {
    const fake = createFakeTimers();
    let revealCalls = 0;
    const coordinator = new WindowRevealCoordinator(() => {
      revealCalls++;
    }, fake.timers);

    expect(fake.scheduledDelays).toEqual([WINDOW_REVEAL_FALLBACK_MS]);

    coordinator.onSnapshotSettled();
    expect(coordinator.isReady()).toBe(true);
    expect(coordinator.isVisible()).toBe(false);
    expect(fake.clearedIds).toEqual([1]);
    expect(fake.scheduledDelays).toEqual([WINDOW_REVEAL_FALLBACK_MS, WINDOW_REVEAL_DELAY_MS]);

    // Repeat calls must neither reschedule the timer nor double-reveal.
    coordinator.onSnapshotSettled();
    expect(fake.scheduledDelays).toEqual([WINDOW_REVEAL_FALLBACK_MS, WINDOW_REVEAL_DELAY_MS]);

    fake.advanceBy(WINDOW_REVEAL_DELAY_MS);
    expect(revealCalls).toBe(1);
    expect(coordinator.isVisible()).toBe(true);

    coordinator.onSnapshotSettled();
    fake.advanceBy(WINDOW_REVEAL_FALLBACK_MS * 2);
    expect(revealCalls).toBe(1);
  });

  test('fallback timer reveals once after 1500ms if snapshot never settles', () => {
    const fake = createFakeTimers();
    let revealCalls = 0;
    const coordinator = new WindowRevealCoordinator(() => {
      revealCalls++;
    }, fake.timers);

    fake.advanceBy(WINDOW_REVEAL_FALLBACK_MS - 1);
    expect(revealCalls).toBe(0);
    expect(coordinator.isVisible()).toBe(false);

    fake.advanceBy(1);
    expect(revealCalls).toBe(1);
    expect(coordinator.isVisible()).toBe(true);
    expect(coordinator.isReady()).toBe(false);

    // Late snapshot settlement marks ready without revealing a second time.
    coordinator.onSnapshotSettled();
    expect(coordinator.isReady()).toBe(true);
    fake.advanceBy(WINDOW_REVEAL_DELAY_MS * 2);
    expect(revealCalls).toBe(1);
  });

  test('dispose cancels pending fallback or post-snapshot delay timers and double dispose() is idempotent', () => {
    const fallbackFake = createFakeTimers();
    let fallbackReveals = 0;
    const beforeSnapshot = new WindowRevealCoordinator(() => {
      fallbackReveals++;
    }, fallbackFake.timers);

    beforeSnapshot.dispose();
    beforeSnapshot.dispose();
    expect(fallbackFake.clearedIds).toEqual([1]);
    expect(fallbackFake.active.size).toBe(0);
    beforeSnapshot.onSnapshotSettled();
    fallbackFake.advanceBy(WINDOW_REVEAL_FALLBACK_MS * 2);
    expect(fallbackReveals).toBe(0);
    expect(beforeSnapshot.isVisible()).toBe(false);

    const delayFake = createFakeTimers();
    let delayReveals = 0;
    const afterSnapshot = new WindowRevealCoordinator(() => {
      delayReveals++;
    }, delayFake.timers);

    afterSnapshot.onSnapshotSettled();
    expect(delayFake.active.size).toBe(1);
    afterSnapshot.dispose();
    afterSnapshot.dispose();
    expect(delayFake.clearedIds).toEqual([1, 2]);
    expect(delayFake.active.size).toBe(0);
    delayFake.advanceBy(WINDOW_REVEAL_FALLBACK_MS * 2);
    expect(delayReveals).toBe(0);
    expect(afterSnapshot.isVisible()).toBe(false);
  });
});
