// The script of the partial-write scenario in bench/fallback.mjs, written by hand: one append per day, so when a
// later day's read drifts, the earlier days are already in the sheet and the agent has to finish without them.
export const inputSchema = {
  type: "object",
  properties: {
    days: { type: "integer", minimum: 1, maximum: 30, default: 3, description: "How many days to backfill, ending yesterday" },
  },
  additionalProperties: false,
} as const;

const DAY_SECONDS = 86400;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  const sheet = await tools.sheets.get_rows({ spreadsheet: "Finance", tab: "Payouts" });
  const header: string[] = (sheet.rows[0] ?? []).map(String);
  const todayStart = Math.floor(Date.now() / 1000 / DAY_SECONDS) * DAY_SECONDS;
  const appended: { date: string; rows: number }[] = [];

  for (let back = input.days; back >= 1; back--) {
    const start = todayStart - back * DAY_SECONDS;
    const date = new Date(start * 1000).toISOString().slice(0, 10);
    const page = await tools.payments.list_payouts({ created_gte: start, created_lt: start + DAY_SECONDS, limit: 100 });
    const payouts = [...page.data].sort((a, b) => a.created - b.created);
    if (payouts.length === 0) continue;
    const limit = 3 * median(payouts.map((p) => p.amount));
    const rows = payouts.map((p) => header.map((column: string) => {
      switch (column) {
        case "date": return date;
        case "payout_id": return p.id;
        case "seller": return p.destination;
        case "amount_eur": return p.amount / 100;
        case "status": return p.status;
        case "flag": return p.status === "failed" ? "failed" : p.amount > limit ? "unusually large" : "";
        default: throw new Error(`Unknown column "${column}"`);
      }
    }));
    await tools.sheets.append_rows({ spreadsheet: "Finance", tab: "Payouts", rows });
    appended.push({ date, rows: rows.length });
  }
  return { appended };
}
