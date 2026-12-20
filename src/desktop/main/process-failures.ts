// A helper process the app's executable runs for main (the design renderer, a print host) installs none of main's failure
// handlers, so without these Electron would show its error dialog.

/** Logs an uncaught exception under `tag` and exits with 1; logs an unhandled rejection. */
export function reportFailures(target: Pick<NodeJS.Process, 'on'>, tag: string, log: (line: string) => void, exit: (code: number) => void): void {
  target.on('uncaughtException', (err) => {
    log(`[${tag}] uncaught exception: ${err.stack ?? err.message}`);
    exit(1);
  });
  target.on('unhandledRejection', (reason) => {
    log(`[${tag}] unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
  });
}
