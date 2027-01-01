import os from "node:os";

/**
 * Ends the process on a stop signal, after `beforeEnd`: what has to be done first.
 * Needed even when that is nothing. In a container the server is process 1, and
 * the kernel ignores a signal to process 1 that it does not handle itself:
 * `docker stop` would wait ten seconds and then kill it.
 */
export function endOnSignal(beforeEnd: () => Promise<void>): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void beforeEnd().finally(() => {
        // The exit code a shell gives for a process that the signal ended.
        if (process.pid === 1) process.exit(128 + os.constants.signals[signal]);
        // The handler is gone by now, so the signal ends the process the way it normally does.
        process.kill(process.pid, signal);
      });
    });
  }
}
