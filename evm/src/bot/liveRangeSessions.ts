type Scheduler<TimeoutHandle> = {
  readonly intervalMs: number;
  readonly durationMs: number;
  readonly now?: () => number;
  readonly setTimeout: (fn: () => void, delay: number) => TimeoutHandle;
  readonly clearTimeout: (handle: TimeoutHandle) => void;
  readonly onError?: (error: unknown) => void;
};

type Session<TimeoutHandle> = {
  readonly startedAt: number;
  timer: TimeoutHandle | null;
  readonly controller: AbortController;
  readonly run: (signal: AbortSignal) => Promise<void>;
  readonly onExpire: () => Promise<void>;
};

export class LiveRangeSessions<TimeoutHandle> {
  private readonly sessions = new Map<number, Session<TimeoutHandle>>();
  private readonly intervalMs: number;
  private readonly durationMs: number;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, delay: number) => TimeoutHandle;
  private readonly cancel: (handle: TimeoutHandle) => void;
  private readonly onError: (error: unknown) => void;

  constructor(options: Scheduler<TimeoutHandle>) {
    this.intervalMs = options.intervalMs;
    this.durationMs = options.durationMs;
    this.now = options.now ?? Date.now;
    this.schedule = options.setTimeout;
    this.cancel = options.clearTimeout;
    this.onError = options.onError ?? (() => undefined);
  }

  has(chatId: number): boolean {
    return this.sessions.has(chatId);
  }

  async start(
    chatId: number,
    run: (signal: AbortSignal) => Promise<void>,
    onExpire: () => Promise<void> = async () => undefined,
  ): Promise<void> {
    this.stop(chatId);
    const session: Session<TimeoutHandle> = {
      startedAt: this.now(),
      timer: null,
      controller: new AbortController(),
      run,
      onExpire,
    };
    this.sessions.set(chatId, session);
    await this.tick(chatId, session);
  }

  async startAfterInterval(
    chatId: number,
    run: (signal: AbortSignal) => Promise<void>,
    onExpire: () => Promise<void> = async () => undefined,
  ): Promise<void> {
    this.stop(chatId);
    const session: Session<TimeoutHandle> = {
      startedAt: this.now(),
      timer: null,
      controller: new AbortController(),
      run,
      onExpire,
    };
    this.sessions.set(chatId, session);
    session.timer = this.schedule(() => void this.tick(chatId, session), this.intervalMs);
  }

  stop(chatId: number): boolean {
    const session = this.sessions.get(chatId);
    if (!session) return false;
    session.controller.abort();
    if (session.timer) this.cancel(session.timer);
    this.sessions.delete(chatId);
    return true;
  }

  stopAll(): void {
    for (const chatId of this.sessions.keys()) this.stop(chatId);
  }

  private async tick(chatId: number, session: Session<TimeoutHandle>): Promise<void> {
    if (this.sessions.get(chatId) !== session) return;
    if (this.now() - session.startedAt >= this.durationMs) {
      await this.expire(chatId, session);
      return;
    }
    const failed = await session.run(session.controller.signal).then(
      () => false,
      (error: unknown) => {
        this.onError(error);
        return true;
      },
    );
    if (failed) {
      this.stop(chatId);
      return;
    }
    if (this.sessions.get(chatId) !== session) return;
    if (this.now() - session.startedAt >= this.durationMs) {
      await this.expire(chatId, session);
      return;
    }
    session.timer = this.schedule(() => void this.tick(chatId, session), this.intervalMs);
  }

  private async expire(chatId: number, session: Session<TimeoutHandle>): Promise<void> {
    if (this.sessions.get(chatId) !== session) return;
    this.stop(chatId);
    await session.onExpire().catch(this.onError);
  }
}
