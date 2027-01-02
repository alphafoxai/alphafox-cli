import { t } from "../output/language";
import { pairs, plainText, table } from "../output/text";
import type { SweepStretchMetrics } from "./sweep-kernel";
import type {
  EngineBacktestRunSuccess,
  EngineBacktestSweepSuccess,
  HoldFigures,
} from "./types";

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
    ...(result.hold
      ? [[t("持有不动", "Buy and hold"), holdText(result.hold)] as [string, string]]
      : []),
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
      ? ["", fundingNote()]
      : []),
    ...remarks(result, result.warnings),
  ].join("\n");
}

/** The best combinations of a parameter search. */
export function sweepReport(result: EngineBacktestSweepSuccess): string {
  const { split } = result;
  const ranked = result.points.filter((point) => point.rank !== null);
  const names = axisNames(result);
  return [
    heading(t("参数寻优完成", "Parameter search finished"), result),
    t(
      `测试了 ${result.combinationCount} 组：${result.liquidatedCount} 组强平，${result.failedCount} 组失败，用时 ${(result.elapsedMs / 1000).toFixed(1)} 秒`,
      `${result.combinationCount} combinations: ${result.liquidatedCount} liquidated, ${result.failedCount} failed, ${(result.elapsedMs / 1000).toFixed(1)} s`
    ),
    split
      ? t(
          `按前 ${split.selectionDays} 天（${split.selectionStart} 至 ${split.selectionEnd}）的收益 ÷ 最大回撤排名，后 ${split.validationDays} 天（${split.validationStart} 至 ${split.validationEnd}）只用来检验。`,
          `Ranked by return ÷ max drawdown of the first ${split.selectionDays} days (${split.selectionStart} to ${split.selectionEnd}). The last ${split.validationDays} days (${split.validationStart} to ${split.validationEnd}) only check it.`
        )
      : t(
          "按整段区间的收益 ÷ 最大回撤排名。没有分段检验，排名靠前的组合可能只是碰巧。",
          "Ranked by return ÷ max drawdown of the whole range. No days were kept back as a check, so a high place may be luck."
        ),
    "",
    ...table(
      [
        { title: t("名次", "Place"), right: true },
        ...names.map((title) => ({ title, right: true })),
        ...(split
          ? [
              { title: t("排名段收益", "Ranking return"), right: true },
              { title: t("检验段收益", "Check return"), right: true },
              { title: t("整段收益", "Whole return"), right: true },
              { title: t("整段回撤", "Whole drawdown"), right: true },
            ]
          : [
              { title: t("收益率", "Return"), right: true },
              { title: t("最大回撤", "Max drawdown"), right: true },
            ]),
        { title: t("交易", "Trades"), right: true },
        { title: "" },
      ],
      ranked.slice(0, SHOWN_POINTS).map(({ rank, coordinate, metrics }) => [
        String(rank),
        ...coordinate.values.map(String),
        ...(split
          ? [stretchReturn(metrics!.selection), stretchReturn(metrics!.validation)]
          : []),
        percent(metrics!.returnPct, true),
        percent(metrics!.maxDrawdownPct),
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
    ...findings(result, names),
    ...(result.fundingIncomplete ? ["", fundingNote()] : []),
    ...remarks(result, []),
  ].join("\n");
}

/** What the ranking is worth. */
function findings(result: EngineBacktestSweepSuccess, names: readonly string[]): string[] {
  const { check, hold } = result;
  const name = (path: string) =>
    plainText(names[result.axes.findIndex((axis) => axis.path.join(".") === path)] ?? path);
  const lines = [
    ...(hold
      ? [`${t("持有不动：", "Buy and hold: ")}${holdText(hold)}`]
      : []),
    ...(check
      ? [
          t(
            `前 ${check.places} 名里，有 ${check.profitable} 组在检验段赚钱。`,
            `${check.profitable} of the first ${check.places} places made money in the check.`
          ),
        ]
      : []),
    ...(result.fragileAxis
      ? [
          t(
            `${name(result.fragileAxis)} 换到相邻的取值，结果会差很多。`,
            `Moving ${name(result.fragileAxis)} to the next value changes the result a lot.`
          ),
        ]
      : []),
    ...(result.inertAxes.length > 0
      ? [
          t(
            `${result.inertAxes.map(name).join("、")} 换成哪个取值结果都一样，下次可以不选。`,
            `${result.inertAxes.map(name).join(", ")} changed nothing, whatever the value. Leave it out next time.`
          ),
        ]
      : []),
  ];
  return lines.length > 0 ? ["", ...lines] : [];
}

/** The last part of each path, and more of it when two would look the same. */
function axisNames(result: EngineBacktestSweepSuccess): string[] {
  const paths = result.axes.map((axis) => axis.path);
  const longest = Math.max(...paths.map((path) => path.length));
  for (let parts = 1; parts < longest; parts += 1) {
    const names = paths.map((path) => path.slice(-parts).join("."));
    if (new Set(names).size === names.length) return names;
  }
  return paths.map((path) => path.join("."));
}

function stretchReturn(stretch: SweepStretchMetrics | undefined): string {
  if (!stretch) return "—";
  return stretch.liquidated ? t("强平", "liquidated") : percent(stretch.returnPct, true);
}

function holdText(hold: HoldFigures): string {
  return t(
    `${percent(hold.returnPct, true)}，最大回撤 ${percent(hold.maxDrawdownPct)}`,
    `${percent(hold.returnPct, true)}, max drawdown ${percent(hold.maxDrawdownPct)}`
  );
}

function fundingNote(): string {
  return t(
    "部分资金费历史缺失，结果没有全部计入。",
    "Part of the funding history is missing and not in the result."
  );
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
