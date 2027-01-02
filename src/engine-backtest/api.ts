import type { ProfileConfig } from "../config/profiles";
import { apiError, createdId } from "../http/api-error";
import type { ApiRequestOptions, ApiResponse } from "../http/client";
import type { loadTokens } from "../keychain/store";
import { EngineBacktestError } from "./errors";
import { sweepsPath } from "./persist";
import type { EngineBacktestRunArgs, SubscriptionTier } from "./types";

const EXPERIMENTS = "/api/v1/engine-backtest/experiments";
const TIERS: readonly string[] = ["free", "lite", "pro", "pro_max"] satisfies SubscriptionTier[];

export type ApiRequest = (
  options: ApiRequestOptions,
  env?: NodeJS.ProcessEnv
) => Promise<ApiResponse>;

/** What a local backtest needs from the account: its plan and a place to save. */
export class BacktestAccount {
  constructor(
    private readonly api: ApiRequest,
    private readonly profile: ProfileConfig,
    private readonly env: NodeJS.ProcessEnv,
    private readonly mintId: () => string
  ) {}

  requireSignIn(load: typeof loadTokens): void {
    if (load(this.profile.name, this.env)?.accessToken?.trim()) return;
    throw new EngineBacktestError({
      type: "http",
      status: 401,
      subtype: "unauthenticated",
      message: "Not authenticated. Run alphafox auth login.",
      hint: "To run without an account, add --no-persist.",
    });
  }

  /** The plan of the account; a different `--tier` needs `--no-persist`. */
  async tier(requested: SubscriptionTier | undefined): Promise<SubscriptionTier> {
    const res = await this.api(
      { method: "GET", path: "/api/v1/subscriptions/me", profile: this.profile },
      this.env
    );
    if (res.status >= 400) throw apiError(res);
    const answer = (res.json ?? {}) as {
      subscriptionTier?: unknown;
      data?: { subscriptionTier?: unknown };
    };
    const tier = answer.subscriptionTier ?? answer.data?.subscriptionTier;
    if (typeof tier !== "string" || !TIERS.includes(tier)) {
      throw new EngineBacktestError({
        subtype: "subscription_tier_unresolved",
        message:
          "subscriptions.me response did not include a valid subscriptionTier",
        details: res.json,
      });
    }
    if (requested !== undefined && requested !== tier) {
      throw new EngineBacktestError({
        type: "usage",
        subtype: "subscription_tier_mismatch",
        message: `--tier ${requested} does not match account subscription tier ${tier}`,
        hint: "Remove --tier, or use --no-persist to simulate another tier.",
        status: 400,
        details: { requestedTier: requested, accountTier: tier },
      });
    }
    return tier as SubscriptionTier;
  }

  createExperiment(args: EngineBacktestRunArgs): Promise<string> {
    const label = args.definitionId ?? "strategy";
    return this.create("experiment", EXPERIMENTS, {
      name: args.name,
      strategyDefinitionId: args.definitionId,
      strategyDefinitionDisplay: {
        zh: args.definitionLabelZh?.trim() || label,
        en: args.definitionLabelEn?.trim() || label,
      },
    });
  }

  saveRun(experimentId: string, body: unknown): Promise<string> {
    return this.create("run", `${EXPERIMENTS}/${encodeURIComponent(experimentId)}/runs`, body);
  }

  saveSweep(experimentId: string, body: unknown): Promise<string> {
    return this.create("sweep", sweepsPath(experimentId), body);
  }

  private async create(
    what: "experiment" | "run" | "sweep",
    path: string,
    body: unknown
  ): Promise<string> {
    const res = await this.api(
      {
        method: "POST",
        path,
        body,
        profile: this.profile,
        idempotencyKey: this.mintId(),
      },
      this.env
    );
    if (res.status >= 400) throw apiError(res);
    const id = createdId(res.json);
    if (!id) {
      throw new EngineBacktestError({
        subtype: `create_${what}_no_id`,
        message: `${what}s.create response did not include an id`,
        details: res.json,
      });
    }
    return id;
  }
}

export function missingExperiment(): EngineBacktestError {
  return new EngineBacktestError({
    type: "usage",
    subtype: "missing_experiment",
    message: "Provide --experiment <uuid> or --create-experiment --name <name>",
    hint: "To run without saving, add --no-persist.",
    status: 400,
  });
}
