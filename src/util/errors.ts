export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = 2,
  ) {
    super(message);
    this.name = "CliError";
  }
}

export class ApiError extends CliError {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(message, 1);
    this.name = "ApiError";
  }
}

export class AuthError extends CliError {
  constructor(message: string) {
    super(message, 3);
    this.name = "AuthError";
  }
}

export function isAbortError(e: unknown): boolean {
  if (e instanceof Error) {
    if (e.name === "AbortError") return true;
    if (e instanceof DOMException && e.code === DOMException.ABORT_ERR)
      return true;
  }
  return false;
}
