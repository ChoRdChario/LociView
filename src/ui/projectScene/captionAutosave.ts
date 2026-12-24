export interface CaptionAutosaveHost {
  hasInput(): boolean;
  composing(): boolean;
  saveNext(): Promise<'saved' | 'blocked' | 'failed'>;
  retry(): Promise<boolean>;
  changed(): void;
}

/** UI scheduling only. The host retains immutable commands and all write fences. */
export function createCaptionAutosave(host: CaptionAutosaveHost, pause = 600) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<boolean> | undefined;
  let failed = false, disposed = false;
  let moving = false, resumeAt = 0, explicit = false;

  function schedule(delay: number) {
    cancelTimer();
    if (moving || active || failed || disposed || host.composing() || !host.hasInput()) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (performance.now() < resumeAt) schedule(0);
      else void start(false, false);
    }, Math.ceil(Math.max(delay, resumeAt - performance.now())));
  }

  function cancelTimer(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }
  async function drain(): Promise<boolean> {
    while (!disposed && host.hasInput()) {
      if (host.composing() || moving || !explicit && performance.now() < resumeAt) return false;
      const result = await host.saveNext();
      if (result === 'failed') failed = true;
      if (result !== 'saved') return false;
    }
    return !disposed;
  }
  function start(retry: boolean, requested = true): Promise<boolean> {
    if (disposed || moving || host.composing()) return Promise.resolve(false);
    cancelTimer();
    if (requested) explicit = true;
    if (active) return active;
    if (failed && !retry) { explicit = false; return Promise.resolve(false); }
    const work = Promise.resolve().then(async () => {
      if (retry) {
        if (!await host.retry()) return false;
        failed = false;
      }
      return drain();
    });
    active = work;
    host.changed();
    void work.finally(() => {
      if (active === work) {
        active = undefined;
        explicit = false;
        if (resumeAt > performance.now()) schedule(0);
      }
      if (!disposed) host.changed();
    }).catch(() => { /* The caller observes the same failed operation. */ });
    return work;
  }
  return {
    get saving() { return active !== undefined; },
    get failed() { return failed; },
    changed() { schedule(pause); },
    finishInput() { schedule(0); },
    cameraActivity(state: 'moving' | 'stopped') {
      moving = state === 'moving';
      // A started transaction still finishes. No camera operation creates an edit.
      resumeAt = moving ? 0 : performance.now() + 3000;
      if (moving) cancelTimer();
      else schedule(0);
    },
    flush: () => start(false),
    retry: () => start(true),
    cancel: cancelTimer,
    clearFailure() { if (!active) failed = false; },
    dispose() { disposed = true; cancelTimer(); return active ?? Promise.resolve(true); },
  };
}
