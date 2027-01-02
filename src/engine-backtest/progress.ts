import { t } from "../output/language";

export const PROGRESS_MILESTONE_COUNT = 10;

type ProgressFormat = "json" | "jsonl" | "text";
type WriteLine = (value: unknown) => void;

export interface ProgressEmitter {
  (stage: string, fraction: number, detail?: string): void;
  /** Takes the progress line off the terminal. */
  end(): void;
}

/**
 * `jsonl` gets milestones on stdout, a terminal one line on stderr that
 * changes in place, and `json` nothing.
 */
export function createProgressEmitter(
  format: ProgressFormat,
  writeLine: WriteLine,
  terminal: ProgressTerminal = process.stderr
): ProgressEmitter {
  if (format === "jsonl") return milestones(writeLine);
  if (format === "text" && terminal.isTTY) return progressLine(terminal);
  return Object.assign(() => {}, { end: () => {} });
}

/**
 * Keeps JSONL useful for monitoring long runs without forwarding every
 * high-frequency runtime callback to stdout.
 */
function milestones(writeLine: WriteLine): ProgressEmitter {
  const lastMilestoneByStage = new Map<string, number>();
  const completedStages = new Set<string>();

  const emit = (stage: string, fraction: number, detail?: string): void => {
    const milestone = Math.floor(fraction * PROGRESS_MILESTONE_COUNT);
    const lastMilestone = lastMilestoneByStage.get(stage);
    const isFirstUpdate = lastMilestone === undefined;
    const isNewMilestone = !isFirstUpdate && milestone > lastMilestone;
    const isNewCompletion = fraction === 1 && !completedStages.has(stage);
    if (!isFirstUpdate && !isNewMilestone && !isNewCompletion) return;

    lastMilestoneByStage.set(stage, milestone);
    if (fraction === 1) completedStages.add(stage);
    writeLine({
      event: "progress",
      stage,
      fraction,
      ...(detail ? { detail } : {}),
    });
  };
  return Object.assign(emit, { end: () => {} });
}

export interface ProgressTerminal {
  readonly isTTY?: boolean;
  write(text: string): unknown;
}

const REDRAW_MS = 100;
const BAR = 20;
const CLEAR_LINE = "\r\u001b[K";

function progressLine(terminal: ProgressTerminal): ProgressEmitter {
  let drawnAt = 0;
  let drawnStage = "";
  let drawn = false;
  const emit = (stage: string, fraction: number): void => {
    const now = Date.now();
    if (stage === drawnStage && fraction < 1 && now - drawnAt < REDRAW_MS) return;
    drawnAt = now;
    drawnStage = stage;
    drawn = true;
    const part = Math.min(1, Math.max(0, fraction));
    const full = Math.round(part * BAR);
    terminal.write(
      `${CLEAR_LINE}${"█".repeat(full)}${"░".repeat(BAR - full)} ${String(
        Math.round(part * 100)
      ).padStart(3)}%  ${stageLabel(stage)}`
    );
  };
  return Object.assign(emit, {
    end: () => {
      if (drawn) terminal.write(CLEAR_LINE);
      drawn = false;
    },
  });
}

function stageLabel(stage: string): string {
  switch (stage) {
    case "runtime":
      return t("下载回测程序", "Downloading the backtest program");
    case "planning":
      return t("检查参数组合", "Checking the combinations");
    case "replay":
      return t("回放行情", "Replaying the market");
    case "sweep":
      return t("测试参数组合", "Testing the combinations");
    case "persist":
      return t("保存结果", "Saving the result");
    default:
      return t("准备行情数据", "Preparing market data");
  }
}
