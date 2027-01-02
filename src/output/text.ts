import { t } from "./language";

/** Widest cell of a table; an id of 36 characters has to fit. */
const MAX_CELL = 40;
const INDENT = "  ";

/**
 * Names and descriptions can come from other users. Without this, one of them
 * could move the cursor or rewrite lines of the terminal.
 */
export function plainText(value: string): string {
  return value
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
}

const WIDE =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u;

/** Columns in a terminal; Chinese characters take two. */
export function displayWidth(value: string): number {
  let width = 0;
  for (const char of value) width += WIDE.test(char) ? 2 : 1;
  return width;
}

function fit(value: string, width: number): string {
  if (displayWidth(value) <= width) return value;
  let result = "";
  for (const char of value) {
    if (displayWidth(result + char) > width - 1) break;
    result += char;
  }
  return `${result}…`;
}

function pad(value: string, width: number, right = false): string {
  const space = " ".repeat(Math.max(0, width - displayWidth(value)));
  return right ? space + value : value + space;
}

export interface Column {
  readonly title: string;
  readonly right?: boolean;
}

export function table(
  columns: readonly Column[],
  rows: readonly (readonly string[])[]
): string[] {
  const widths = columns.map((column, index) =>
    Math.max(
      displayWidth(column.title),
      ...rows.map((row) => displayWidth(row[index] ?? ""))
    )
  );
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => pad(cell, widths[index]!, columns[index]!.right))
      .join(INDENT)
      .trimEnd();
  return [
    line(columns.map((column) => column.title)),
    line(widths.map((width) => "─".repeat(width))),
    ...rows.map(line),
  ];
}

/** Labels on the left, values in one column. */
export function pairs(rows: readonly (readonly [string, string])[]): string[] {
  const width = Math.max(0, ...rows.map(([label]) => displayWidth(label)));
  return rows.map(([label, value]) =>
    `${pad(label, width)}${INDENT}${value}`.trimEnd()
  );
}

type Row = Readonly<Record<string, unknown>>;

const isRow = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isScalar = (value: unknown): boolean =>
  typeof value !== "object" || value === null;
const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === "";

/** Names of fields that hold a time in milliseconds. */
const TIME_NAME = /(at|time|timestamp|ms)$/i;

function scalarText(name: string, value: unknown): string {
  if (isEmpty(value)) return "–";
  if (typeof value === "boolean") return value ? t("是", "yes") : t("否", "no");
  if (typeof value === "number") {
    if (TIME_NAME.test(name) && value > 1e12 && value < 5e12) {
      return timeText(new Date(value).toISOString());
    }
    return String(Number.isInteger(value) ? value : Number(value.toPrecision(8)));
  }
  const text = plainText(String(value));
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(text) ? timeText(text) : text;
}

function timeText(iso: string): string {
  return iso.replace("T", " ").replace(/\.\d+/, "");
}

function cellText(name: string, value: unknown): string {
  const text = isScalar(value)
    ? scalarText(name, value)
    : plainText(JSON.stringify(value));
  return fit(text.replace(/\s+/g, " "), MAX_CELL);
}

/** Any answer of the API as text for a terminal of this width. */
export function renderText(
  data: unknown,
  width = process.stdout.columns || 100
): string {
  return renderValue(unwrap(data), width, 0).join("\n");
}

/** `{success, data}` says nothing that the text does not already show. */
function unwrap(data: unknown): unknown {
  if (!isRow(data) || !("data" in data)) return data;
  const rest = Object.keys(data).filter(
    (key) => !["data", "success", "ok", "requestId"].includes(key)
  );
  return rest.length === 0 ? unwrap(data.data) : data;
}

function renderValue(value: unknown, width: number, depth: number): string[] {
  if (isScalar(value)) return scalarText("", value).split("\n");
  if (Array.isArray(value)) {
    if (value.length === 0) return [t("（空）", "(none)")];
    if (value.every(isRow)) return renderRows(value, width, depth);
    return value.map((item) =>
      isScalar(item) ? scalarText("", item) : plainText(JSON.stringify(item))
    );
  }
  const entries = Object.entries(value as Row).filter(([, item]) => item !== undefined);
  const short = entries.filter(([, item]) => isShort(item));
  // A page of a list: the rows first, then what belongs to the page.
  const list = entries.find(([name, item]) => name === "items" && Array.isArray(item));
  if (list) {
    const rest = Object.fromEntries(entries.filter((entry) => entry !== list));
    return [
      ...renderValue(list[1], width, depth),
      ...(Object.values(rest).some((item) => !isEmpty(item))
        ? ["", ...renderValue(rest, width, depth)]
        : []),
    ];
  }
  const lines = pairs(
    short.map(([name, item]) => [
      name,
      Array.isArray(item)
        ? item.map((part) => scalarText("", part)).join(", ") || t("（空）", "(none)")
        : scalarText(name, item),
    ])
  );
  for (const [name, item] of entries) {
    if (isShort(item)) continue;
    if (lines.length > 0) lines.push("");
    const inner = depth < 3
      ? renderValue(item, width - INDENT.length, depth + 1)
      : [plainText(JSON.stringify(item))];
    lines.push(`${name}:`, ...inner.map((line) => (line ? INDENT + line : line)));
  }
  return lines;
}

function isShort(value: unknown): boolean {
  if (isScalar(value)) return !String(value ?? "").includes("\n");
  return (
    Array.isArray(value) &&
    value.every(isScalar) &&
    value.join(", ").length <= 80 &&
    !value.join("").includes("\n")
  );
}

function renderRows(
  rows: readonly Row[],
  width: number,
  depth: number
): string[] {
  if (rows.length === 1) return renderValue(rows[0], width, depth);
  const names = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter(
    (name) => rows.some((row) => !isEmpty(row[name]))
  );
  const simple = names.filter((name) => rows.every((row) => isScalar(row[name])));
  const columns = simple.length > 0 ? simple : names;
  const cells = rows.map((row) => columns.map((name) => cellText(name, row[name])));
  let used = 0;
  let count = 0;
  for (const [index, name] of columns.entries()) {
    used +=
      INDENT.length +
      Math.max(displayWidth(name), ...cells.map((row) => displayWidth(row[index]!)));
    if (count > 0 && used - INDENT.length > width) break;
    count += 1;
  }
  const shown = columns.slice(0, count);
  const left = names.filter((name) => !shown.includes(name));
  return [
    ...table(
      shown.map((name) => ({
        title: name,
        right: rows.every((row) => isEmpty(row[name]) || typeof row[name] === "number"),
      })),
      cells.map((row) => row.slice(0, count))
    ),
    ...(left.length > 0
      ? [
          "",
          t(
            `没有显示：${left.join(", ")}。加 --format json 看全部。`,
            `Not shown: ${left.join(", ")}. Use --format json to see everything.`
          ),
        ]
      : []),
  ];
}
