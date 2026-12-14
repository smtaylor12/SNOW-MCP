/** Error raised for any non-2xx ServiceNow response, with a message safe to show the model. */
export class ServiceNowError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly detail?: string,
    readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = 'ServiceNowError';
  }
}

/** Bad input from the model (invalid number, disallowed value, etc). Shown to the model verbatim. */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export class NotFoundError extends ToolInputError {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = 'NotFoundError';
  }
}
