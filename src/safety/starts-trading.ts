/**
 * Operations after which a strategy trades on its own. The catalog lists some of
 * them as plain writes, so the CLI asks for `--yes` and says what will happen.
 */

const STARTS_TRADING: ReadonlySet<string> = new Set([
  "lite.xyz_strategies.create",
  "trading.hl_copy_traders.create",
  "trading.rebate_copy_traders.create",
  "trading.traders.byId.start",
  "trading.traders.byId.update_and_start.create",
]);

/** Starts only with `autoStart: true`; the server does not start by default. */
const CREATE_TRADER = "trading.traders.create";

/** The CLI raises the risk of an operation and never lowers it. */
export function raisedRisk(operationId: string, catalogRisk: string): string {
  return STARTS_TRADING.has(operationId) && catalogRisk === "write"
    ? "high-risk-write"
    : catalogRisk;
}

export interface TradingStart {
  readonly startsTrading: boolean;
  readonly notice: string;
}

/** What the operator has to know before and after; null for other operations. */
export function describeTradingStart(
  operationId: string | undefined,
  body: unknown
): TradingStart | null {
  if (!operationId) return null;
  if (operationId === CREATE_TRADER && !hasAutoStart(body)) {
    return {
      startsTrading: false,
      notice:
        "只创建，不启动（autoStart 不是 true）。 / Created without starting, because autoStart is not true.",
    };
  }
  if (operationId !== CREATE_TRADER && !STARTS_TRADING.has(operationId)) {
    return null;
  }
  return {
    startsTrading: true,
    notice:
      "策略会立即开始交易；绑定实盘账户时会用真实资金下单。 / The strategy starts trading at once; on a live account it places orders with real funds.",
  };
}

function hasAutoStart(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { autoStart?: unknown }).autoStart === true
  );
}
