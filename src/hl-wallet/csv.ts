/** Fill columns written per day, in this order. Values stay the archive's strings. */
export const FILL_COLUMNS = [
  "day",
  "event_time",
  "coin",
  "dex",
  "asset_class",
  "side",
  "direction",
  "price",
  "size",
  "start_position",
  "realized_pnl",
  "fee",
  "fee_token",
  "builder_fee",
  "order_id",
  "trade_id",
  "client_order_id",
  "twap_id",
  "tx_hash",
  "crossed",
  "is_liquidation",
] as const;

export type FillColumn = (typeof FILL_COLUMNS)[number];
export type FillRow = Partial<Record<FillColumn, string>>;

function cell(value: unknown): string {
  if (value === undefined || value === null) return "";
  const text = String(value);
  return /[",\r\n]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text;
}

export function csvLine(values: readonly unknown[]): string {
  return `${values.map(cell).join(",")}\n`;
}

export function fillToCsvLine(fill: Record<string, unknown>): string {
  return csvLine(FILL_COLUMNS.map((column) => fill[column]));
}

/** Parses CSV text written by csvLine: quoted cells, doubled quotes, LF rows. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          value += '"';
          i += 1;
        } else quoted = false;
      } else value += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(value);
      value = "";
    } else if (ch === "\n") {
      row.push(value);
      rows.push(row);
      row = [];
      value = "";
    } else if (ch !== "\r") value += ch;
  }
  if (value.length > 0 || row.length > 0) {
    row.push(value);
    rows.push(row);
  }
  return rows;
}

export function parseFillCsv(text: string): FillRow[] {
  const [header, ...rows] = parseCsv(text);
  if (!header) return [];
  return rows.map((cells) => {
    const fill: FillRow = {};
    header.forEach((name, index) => {
      const v = cells[index];
      if (v !== undefined && v !== "") fill[name as FillColumn] = v;
    });
    return fill;
  });
}
