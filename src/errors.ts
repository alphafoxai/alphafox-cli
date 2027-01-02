export interface CliErrorInput {
  readonly message: string;
  readonly type?: string;
  readonly subtype?: string;
  readonly status?: number;
  readonly code?: string | number;
  readonly hint?: string;
  readonly details?: unknown;
  readonly requestId?: string;
}

/** An error that says what the operator can do; the CLI prints all its fields. */
export class CliError extends Error {
  readonly type: string;
  readonly subtype?: string;
  readonly status?: number;
  readonly code?: string | number;
  readonly hint?: string;
  readonly details?: unknown;
  readonly requestId?: string;

  constructor(input: CliErrorInput) {
    super(input.message);
    this.name = new.target.name;
    this.type = input.type ?? "runtime";
    this.subtype = input.subtype;
    this.status = input.status;
    this.code = input.code;
    this.hint = input.hint;
    this.details = input.details;
    this.requestId = input.requestId;
  }
}
