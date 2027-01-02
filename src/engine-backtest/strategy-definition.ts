import { closest } from "../catalog/suggest";
import { EngineBacktestError } from "./errors";
import type { BacktestClientLike } from "./types";

/** A strategy as the loaded runtime describes it. */
export interface RuntimeStrategyDefinition {
  readonly id: string;
  readonly configSchemaVersion: number;
  /** JSON Schema of `{ common, strategy }`. */
  readonly configSchema?: unknown;
}

export async function resolveStrategyDefinition(
  client: Pick<BacktestClientLike, "strategyDefinitions">,
  definitionId: string,
  explicitVersion?: number
): Promise<RuntimeStrategyDefinition> {
  const { definitions } = await client.strategyDefinitions();
  const found = definitions.find(({ id }) => id === definitionId);
  if (!found && definitions.length > 0) {
    const ids = definitions.map(({ id }) => id).sort();
    const meant = closest(definitionId, ids);
    throw new EngineBacktestError({
      type: "usage",
      subtype: "unknown_definition",
      message: `Unknown strategy definition "${definitionId}"`,
      hint: `${meant ? `Did you mean ${meant}? ` : ""}Known: ${ids.join(", ")}`,
      status: 400,
    });
  }
  const version = explicitVersion ?? found?.configSchemaVersion;
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version <= 0
  ) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "config_schema_version_unresolved",
      message: `strategyDefinitions() has no configSchemaVersion for "${definitionId}"`,
      hint: "Pass --config-schema-version explicitly.",
      details: { definitionId },
    });
  }
  return {
    id: definitionId,
    configSchemaVersion: version,
    configSchema: found?.configSchema,
  };
}
