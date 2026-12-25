/**
 * Calls back once nothing has happened for a while.
 *
 * The time is made up of short waits. The clock goes on while a computer sleeps, so one long wait would
 * be over the moment it wakes up, and end a download that is just about to go on. This way at most one
 * of the short ones is.
 */
const STEPS = 30;

export class SilenceTimer {
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly ms: number,
    private readonly onSilence: () => void,
  ) {
    this.touch();
  }

  /** Something happened: the time starts anew. */
  touch(): void {
    this.stop();
    this.wait(STEPS);
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  private wait(steps: number): void {
    this.timer = setTimeout(() => {
      if (steps > 1) this.wait(steps - 1);
      else this.onSilence();
    }, this.ms / STEPS);
  }
}
