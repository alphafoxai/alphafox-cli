import { CliError } from "../errors";

export class EngineBacktestError extends CliError {}

export function isEngineBacktestError(value: unknown): value is EngineBacktestError {
  return value instanceof EngineBacktestError;
}
