import { t } from "../output/language";
import { pairs, plainText, table } from "../output/text";
import type { EngineBacktestRunSuccess, EngineBacktestSweepSuccess } from "./types";

type Report = EngineBacktestRunSuccess | EngineBacktestSweepSuccess;

/** Combinations in the table; `--format json` has all of them. */
const SHOWN_POINTS = 10;

/** The result of a backtest for a person at the terminal. */
export function runReport(result: EngineBacktestRunSuccess): string {
  const { metrics } = result;
  const rows: [string, string][] = [
    [t("收益率", "Return"), `${percent(metrics.returnPct, true)}  (${money(metrics.netPnl, true)})`],
    [
      t("资金", "Equity"),
      `${money(metrics.initialEquity)} → ${money(metrics.finalEquity)}`,
    ],
    [t("最大回撤", "Max drawdown"), percent(metrics.maxDrawdownPct)],
    [t("夏普比率", "Sharpe ratio"), metrics.sharpeRatio.toFixed(2)],
    [
      t("交易", "Trades"),
      t(
        `${metrics.tradeCount} 笔，胜率 ${percent(metrics.winRatePct)}`,
        `${metrics.tradeCount}, ${percent(metrics.winRatePct)} won`
      ),
    ],
    [t("手续费", "Fees"), money(-Math.abs(metrics.feesPaid), true)],
  ];
  if (metrics.fundingPnl !== undefined) {
    rows.push([t("资金费", "Funding"), money(metrics.fundingPnl, true)]);
  }
  if (metrics.maxLeverage !== undefined) {
    rows.push([t("最高杠杆", "Highest leverage"), `${metrics.maxLeverage.toFixed(1)}x`]);
  }
  return [
    heading(t("回测完成", "Backtest finished"), result),
    "",
    ...pairs(rows),
    ...(metrics.liquidated
      ? ["", t("这段时间内发生过强平。", "The account was liquidated in this period.")]
      : []),
    ...(result.fundingIncomplete
      ? ["", t("部分资金费历史缺失，结果没有全部计入。", "Part of the funding history is missing and not in the result.")]
      : []),
    ...remarks(result, result.warnings),
  ].join("\n");
}

/** The best combinations of a parameter search. */
export function sweepReport(result: EngineBacktestSweepSuccess): string {
  const ranked = result.points
    .filter((point) => point.status === "ok" && point.metrics)
    .sort(
      (a, b) =>
        Number(a.metrics!.liquidationCount > 0) - Number(b.metrics!.liquidationCount > 0) ||
        b.metrics!.returnPct - a.metrics!.returnPct
    );
  const names = result.axes.map((axis) => axis.path.join("."));
  const short = result.axes.map((axis) => axis.path.at(-1) ?? "");
  const titles = new Set(short).size === short.length ? short : names;
  return [
    heading(t("参数寻优完成", "Parameter search finished"), result),
    t(
      `测试了 ${result.combinationCount} 组：${result.liquidatedCount} 组强平，${result.failedCount} 组失败，用时 ${(result.elapsedMs / 1000).toFixed(1)} 秒`,
      `${result.combinationCount} combinations: ${result.liquidatedCount} liquidated, ${result.failedCount} failed, ${(result.elapsedMs / 1000).toFixed(1)} s`
    ),
    "",
    ...table(
      [
        ...titles.map((title) => ({ title, right: true })),
        { title: t("收益率", "Return"), right: true },
        { title: t("最大回撤", "Max drawdown"), right: true },
        { title: t("夏普比率", "Sharpe"), right: true },
        { title: t("交易", "Trades"), right: true },
        { title: "" },
      ],
      ranked.slice(0, SHOWN_POINTS).map(({ coordinate, metrics }) => [
        ...coordinate.values.map(String),
        percent(metrics!.returnPct, true),
        percent(metrics!.maxDrawdownPct),
        metrics!.sharpeRatio.toFixed(2),
        String(metrics!.tradeCount),
        metrics!.liquidationCount > 0 ? t("强平", "liquidated") : "",
      ])
    ),
    ...(ranked.length > SHOWN_POINTS
      ? [
          "",
          t(
            `显示前 ${SHOWN_POINTS} 组。加 --format json 看全部。`,
            `The first ${SHOWN_POINTS}. Use --format json to see all.`
          ),
        ]
      : []),
    ...remarks(result, []),
  ].join("\n");
}

function heading(title: string, result: Report): string {
  return [
    title,
    result.definitionId,
    result.symbols.slice(0, 5).join(", ") +
      (result.symbols.length > 5 ? t(` 等 ${result.symbols.length} 个`, ` and ${result.symbols.length - 5} more`) : ""),
    `${result.exchange} ${result.replayTimeframe}`,
    `${result.rangeStart} – ${result.rangeEnd} UTC`,
  ]
    .map(plainText)
    .join(" · ");
}

function remarks(result: Report, warnings: readonly string[]): string[] {
  const notes = [
    ...result.coverageNotice.messages,
    ...warnings,
    ...(result.runtimeNote ? [result.runtimeNote] : []),
  ].map((note) => `• ${plainText(note)}`);
  return [
    ...(notes.length > 0 ? ["", ...notes] : []),
    "",
    result.persisted && result.experimentUrl
      ? t(`已保存：${result.experimentUrl}`, `Saved: ${result.experimentUrl}`)
      : t("没有保存到网站。", "Not saved to the website."),
  ];
}

function percent(value: number, signed = false): string {
  return `${signed && value > 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function money(value: number, signed = false): string {
  const text = value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return signed && value > 0 ? `+${text}` : text;
}
