import { CATALOG_OPERATIONS, type CatalogOperation } from "../catalog/operations";
import { writeSuccess } from "../envelope";
import { t } from "../output/language";
import { pairs, plainText } from "../output/text";
import { CLI_NAME, CLI_VERSION } from "../version";

export interface HelpData {
  readonly name: string;
  readonly description?: string;
  readonly usage: readonly string[];
  readonly notes?: readonly string[];
}

interface OutputFlags {
  readonly format: "json" | "jsonl" | "text";
  readonly jq?: string;
}

interface Command {
  readonly zh: string;
  readonly en: string;
  readonly usage: readonly string[];
}

/** Commands of the CLI itself, in the order of the help. */
const COMMANDS: Readonly<Record<string, Command>> = {
  install: {
    zh: "安装命令行和 AI 技能",
    en: "Install the CLI and the agent Skills",
    usage: ["alphafox install [--no-auth|--dry-run]"],
  },
  update: {
    zh: "更新命令行和 AI 技能",
    en: "Update the CLI and the agent Skills",
    usage: ["alphafox update [--check|--version VERSION]"],
  },
  skills: {
    zh: "查看或同步 AI 技能",
    en: "Show or sync the agent Skills",
    usage: ["alphafox skills status|sync [--force --yes]"],
  },
  doctor: {
    zh: "检查安装和登录状态",
    en: "Check the installation and the sign-in",
    usage: ["alphafox doctor"],
  },
  version: {
    zh: "显示版本",
    en: "Show the version",
    usage: ["alphafox version", "alphafox --version"],
  },
  auth: {
    zh: "登录、查看登录状态、退出",
    en: "Sign in, show the session, sign out",
    usage: [
      "alphafox auth login [--no-wait|--device-code CODE|--browser]",
      "alphafox auth status [--verify]",
      "alphafox auth logout",
    ],
  },
  whoami: {
    zh: "显示当前账户",
    en: "Show the account",
    usage: ["alphafox whoami"],
  },
  profile: {
    zh: "查看或切换环境",
    en: "Show or change the environment",
    usage: ["alphafox profile list|use <name>"],
  },
  "engine-backtest": {
    zh: "在本机回测或寻优参数",
    en: "Backtest or search parameters on this computer",
    usage: [
      "alphafox engine-backtest run --definition <id> --config @file --exchange <id> --range 30d --no-persist",
      "alphafox engine-backtest sweep --definition <id> --config @file --axes @file --exchange <id> --range 30d --no-persist",
    ],
  },
  cache: {
    zh: "查看或清理回测缓存",
    en: "Show or clean the backtest cache",
    usage: ["alphafox cache status|clean [--tape|--runtime|--all]"],
  },
  "resolve-symbols": {
    zh: "查找交易对",
    en: "Find trading pairs",
    usage: [
      "alphafox resolve-symbols <query...> [--exchange binance] [--asset-class equity_perp]",
    ],
  },
  "hl_wallet export": {
    zh: "导出 Hyperliquid 钱包成交",
    en: "Export the fills of a Hyperliquid wallet",
    usage: [
      "alphafox hl_wallet export --address 0x… --from YYYY-MM-DD [--to YYYY-MM-DD] --out DIR",
    ],
  },
  catalog: {
    zh: "列出全部接口",
    en: "List every API operation",
    usage: ["alphafox catalog"],
  },
  schema: {
    zh: "查看一个接口的参数",
    en: "Show the parameters of an operation",
    usage: ["alphafox schema [operationId]"],
  },
  api: {
    zh: "直接调用接口",
    en: "Call the API by path",
    usage: ["alphafox api METHOD PATH [--body JSON|--config @file]"],
  },
};

/** First words of the commands that are not part of the API catalog. */
export const COMMAND_NAMES: readonly string[] = Object.keys(COMMANDS).map(
  (name) => name.split(" ")[0]!
);

export function commandHelp(name: string): HelpData | undefined {
  const command = COMMANDS[name];
  return command && {
    name,
    description: t(command.zh, command.en),
    usage: command.usage,
  };
}

export function writeHelp(data: HelpData, flags: OutputFlags): void {
  writeSuccess(data, { ...flags, text: () => helpText(data) });
}

function helpText(data: HelpData): string {
  return [
    ...(data.description ? [data.description, ""] : []),
    t("用法：", "Usage:"),
    ...data.usage.map((line) => `  ${line}`),
    ...(data.notes?.length ? ["", ...data.notes.map((note) => `• ${note}`)] : []),
  ].join("\n");
}

export function writeGeneralHelp(flags: OutputFlags): void {
  const domains = [
    ...new Set(CATALOG_OPERATIONS.map((op) => op.operationId.split(".")[0]!)),
  ].sort();
  writeSuccess(
    {
      name: CLI_NAME,
      usage: [
        ...Object.values(COMMANDS).flatMap((command) => command.usage),
        "alphafox <domain> <resource> <action> [flags]",
      ],
      domains,
    },
    {
      ...flags,
      text: () =>
        [
          `${CLI_NAME} ${CLI_VERSION}`,
          "",
          t("命令（加 --help 看用法）：", "Commands (--help shows how to use one):"),
          ...pairs(
            Object.entries(COMMANDS).map(([name, { zh, en }]) => [`  ${name}`, t(zh, en)])
          ),
          "",
          t(
            "账户和交易：alphafox <领域> <资源> <动作>，例如 alphafox trading traders list",
            "Account and trading: alphafox <domain> <resource> <action>, for example alphafox trading traders list"
          ),
          ...wrap(domains, 76).map((line) => `  ${line}`),
          "",
          t("所有命令都可以加：", "Flags of every command:"),
          ...pairs([
            ["  --format json|jsonl|text", t("输出格式；终端里默认 text，其他情况默认 json", "Output; text in a terminal, otherwise json")],
            ["  --dry-run", t("只显示会做什么", "Only show what would happen")],
            ["  --yes", t("确认有风险的操作", "Confirm an operation with risk")],
            ["  --no-input", t("不提问，给脚本用", "Never ask, for scripts")],
            ["  --jq FILTER", t("用 jq 筛选输出", "Filter the output with jq")],
            ["  --profile NAME", t("production、staging 或 local", "production, staging or local")],
          ]),
        ].join("\n"),
    }
  );
}

function wrap(words: readonly string[], width: number): string[] {
  const lines: string[] = [];
  for (const word of words) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + word.length + 2 <= width) {
      lines[lines.length - 1] = `${last}, ${word}`;
    } else {
      lines.push(word);
    }
  }
  return lines;
}

type Schema = {
  readonly type?: string | readonly string[];
  readonly enum?: readonly unknown[];
  readonly description?: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly items?: Schema;
};

/** One API operation: how to call it and the fields of its body. */
export function operationText(
  op: CatalogOperation,
  examples: { readonly typed: string; readonly config?: string },
  body: unknown
): string {
  const { properties, required = [] } = (body ?? {}) as Schema;
  return [
    `${op.operationId}  (${op.method} ${op.path}, ${op.risk})`,
    "",
    t("用法：", "Usage:"),
    `  ${examples.typed}`,
    ...(examples.config ? [`  ${examples.config}`] : []),
    ...(properties
      ? [
          "",
          t("内容（* 必填）：", "Body (* required):"),
          ...pairs(
            Object.entries(properties).map(([name, schema]) => [
              `  ${required.includes(name) ? "*" : " "} ${name}`,
              `${typeText(schema)}${schema.description ? `  ${plainText(schema.description)}` : ""}`,
            ])
          ),
        ]
      : []),
  ].join("\n");
}

function typeText(schema: Schema): string {
  if (schema.enum) return schema.enum.join("|");
  if (schema.type === "array" && schema.items) return `${typeText(schema.items)}[]`;
  return [schema.type ?? "any"].flat().join("|");
}

/** The operations below a prefix such as `trading traders`. */
export function operationsText(operations: readonly CatalogOperation[]): string {
  return [
    ...pairs(
      operations.map((op) => [
        `alphafox ${op.operationId.split(".").join(" ")}`,
        op.risk === "read" ? "" : op.risk,
      ])
    ),
    "",
    t("加 --help 看某一个命令的参数。", "Add --help to a command to see its parameters."),
  ].join("\n");
}
