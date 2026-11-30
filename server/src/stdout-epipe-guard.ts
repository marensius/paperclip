// A container's stdout/stderr is a pipe owned by the container runtime. If that
// pipe closes underneath the process (log driver restart, runtime eviction,
// log rotation) the next write emits an `error` event on the underlying Socket.
// With no listener, Node treats it as an unhandled `error` event and crashes
// the whole server with `write EPIPE`.
//
// The fix is intentionally narrow: ignore only EPIPE on the process output
// streams and surface everything else, so a real stream failure is still
// visible without turning a lost log pipe into a process restart.

type ProcessOutputStream = NodeJS.WritableStream & {
  on(event: "error", listener: (error: unknown) => void): unknown;
};

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

function reportStreamError(name: string, error: unknown): void {
  try {
    process.stderr.write(
      `[paperclip] ${name} stream error (${errorCode(error) ?? "unknown"}): ${describeError(error)}\n`,
    );
  } catch {
    // The stream that failed may be stderr itself; never throw from a handler.
  }
}

/**
 * Attach an EPIPE-tolerant `error` listener to a process output stream.
 *
 * Exported for tests; production installs it on `process.stdout` and
 * `process.stderr` via {@link installStdoutEpipeGuard}.
 */
export function installStreamEpipeGuard(
  stream: ProcessOutputStream,
  name: string,
): void {
  stream.on("error", (error) => {
    if (errorCode(error) === "EPIPE") return;
    reportStreamError(name, error);
  });
}

/**
 * Install the EPIPE guard on the process output streams. Call this as early as
 * possible in the server entrypoint, before anything starts logging.
 */
export function installStdoutEpipeGuard(): void {
  installStreamEpipeGuard(
    process.stdout as unknown as ProcessOutputStream,
    "stdout",
  );
  installStreamEpipeGuard(
    process.stderr as unknown as ProcessOutputStream,
    "stderr",
  );
}
