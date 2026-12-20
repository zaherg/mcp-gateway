import type { QuitStatus } from '@mcp-gateway/shared/types';

type Intent = 'quit' | 'update' | undefined;
const QUIT_FAILED = 'Quit cleanup failed. The app has not exited. Retry Quit.';
const UPDATE_FAILED =
  'Update cleanup failed. The app has not exited. Use Quit, then reopen the app to retry the update.';

/** Serializes terminal cleanup and keeps an update restart distinct from an ordinary quit. */
export class QuitCoordinator {
  private state: QuitStatus = { attempt: 0, phase: 'idle', error: null };
  private intent: Intent;
  private approved = false;
  private cleanupDone = false;
  private cleanupInFlight: Promise<void> | undefined;
  private sequence = 0;

  constructor(
    private readonly cleanup: () => Promise<void>,
    private readonly quitAgain: () => void,
    private readonly onFailure: (error: unknown, kind: 'quit' | 'update') => void,
  ) {}

  status = () => ({ ...this.state });
  updateRestartActive = () => this.intent === 'update';

  /** Runs cleanup for an update restart; false means an ordinary quit won. */
  async beginUpdateRestart() {
    if (this.approved || this.state.phase === 'ready' || this.intent === 'quit') return false;
    if (this.intent !== 'update') {
      this.intent = 'update';
      this.state = { attempt: ++this.sequence, phase: 'pending', error: null };
    }
    await this.ensureCleanup();
    return this.intent === 'update' && this.cleanupDone;
  }

  approveUpdateRestart() {
    if (this.intent === 'update' && this.cleanupDone) this.approved = true;
  }

  clearUpdateRestart() {
    this.approved = false;
    if (this.intent === 'update') this.intent = undefined;
  }

  updateRestartFailed(message: string) {
    if (this.intent === 'quit' || this.state.phase === 'ready') return;
    this.approved = false;
    this.intent = undefined;
    this.recordFailure(new Error(message), 'update', message);
  }

  /** A normal user quit must never inherit a previously selected update. */
  armQuit() {
    if (this.approved || this.state.phase === 'ready') return false;
    if (this.intent === 'quit' && this.state.phase === 'pending') return true;
    this.intent = 'quit';
    this.state = { attempt: ++this.sequence, phase: 'pending', error: null };
    return true;
  }

  /** Native events are synchronous: veto now and request quit again after cleanup. */
  handle(veto: () => void, signal = false) {
    if (this.approved && !signal) return;
    if (signal) this.clearUpdateRestart();
    if (this.state.phase === 'ready') return;
    veto();
    if (!this.armQuit()) return;
    if (this.cleanupDone) void this.finishAfterCleanup();
    else void this.ensureCleanup().catch(() => undefined);
  }

  private recordFailure(error: unknown, kind: 'quit' | 'update', message: string) {
    this.state = { attempt: this.state.attempt, phase: 'failed', error: message };
    this.onFailure(error, kind);
  }

  private ensureCleanup() {
    if (this.cleanupDone) return Promise.resolve();
    if (this.cleanupInFlight) return this.cleanupInFlight;
    const operation = Promise.resolve()
      .then(this.cleanup)
      .then(() => {
        this.cleanupDone = true;
        if (this.intent === 'quit') void this.finishAfterCleanup();
      })
      .catch((error) => {
        const kind = this.intent === 'update' ? 'update' : 'quit';
        this.intent = undefined;
        this.recordFailure(error, kind, kind === 'update' ? UPDATE_FAILED : QUIT_FAILED);
        throw error;
      })
      .finally(() => {
        if (this.cleanupInFlight === operation) this.cleanupInFlight = undefined;
      });
    this.cleanupInFlight = operation;
    return operation;
  }

  private async finishAfterCleanup() {
    if (this.intent !== 'quit') return;
    this.state = { attempt: this.state.attempt, phase: 'ready', error: null };
    try {
      this.quitAgain();
    } catch (error) {
      this.cleanupDone = false;
      this.recordFailure(error, 'quit', QUIT_FAILED);
    }
  }
}

/** Quits immediately unless `RawConfig` currently holds unapplied raw text edits. */
export class InteractiveQuitGate {
  private pending: Promise<void> | undefined;

  constructor(
    private readonly lifecycle: QuitCoordinator,
    private readonly hasUnsavedRawConfig: () => Promise<boolean> | undefined,
    private readonly confirmDiscardQuit: () => Promise<boolean>,
    private readonly quit: () => void,
    private readonly signalRequested: () => boolean = () => false,
  ) {}

  handle(veto: () => void) {
    // A native signal is terminal intent and must never inherit install-on-quit.
    if (this.signalRequested()) return this.lifecycle.handle(veto, true);
    if (this.lifecycle.status().phase !== 'idle' || this.lifecycle.updateRestartActive())
      return this.lifecycle.handle(veto);
    if (this.pending) {
      veto();
      return;
    }
    const unsavedCheck = this.hasUnsavedRawConfig();
    if (unsavedCheck === undefined) return this.lifecycle.handle(veto);
    veto();
    this.pending = Promise.resolve()
      .then(async () => {
        if (!(await unsavedCheck.catch(() => false)) || (await this.confirmDiscardQuit())) {
          this.lifecycle.armQuit();
          this.quit();
        }
      })
      .finally(() => {
        this.pending = undefined;
      });
  }
}

export const WINDOW_REVEAL_DELAY_MS = 50;
export const WINDOW_REVEAL_FALLBACK_MS = 1_500;
export const WINDOW_REVEAL_DEV_FALLBACK_MS = 6_000;
export interface WindowRevealTimers<T = ReturnType<typeof setTimeout>> {
  readonly setTimeout: (callback: () => void, ms: number) => T;
  readonly clearTimeout: (handle: T) => void;
}

/** Coordinates delayed reveal of a hidden window until its first snapshot settles or fallback expires. */
export class WindowRevealCoordinator<T = ReturnType<typeof setTimeout>> {
  private ready = false;
  private visible = false;
  private disposed = false;
  private timer: T | undefined;

  constructor(
    private readonly reveal: () => void,
    private readonly timers: WindowRevealTimers<T> = {
      setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms) as T,
      clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    private readonly delayMs = WINDOW_REVEAL_DELAY_MS,
    private readonly fallbackMs = WINDOW_REVEAL_FALLBACK_MS,
  ) {
    this.timer = this.timers.setTimeout(() => this.revealNow(), this.fallbackMs);
  }

  isReady = () => this.ready;
  isVisible = () => this.visible;

  onSnapshotSettled() {
    if (this.disposed || this.ready) return;
    this.ready = true;
    if (this.visible) return;
    this.clearTimer();
    this.timer = this.timers.setTimeout(() => this.revealNow(), this.delayMs);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
  }

  private clearTimer() {
    if (this.timer === undefined) return;
    this.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private revealNow() {
    this.timer = undefined;
    if (this.disposed || this.visible) return;
    this.visible = true;
    this.reveal();
  }
}
