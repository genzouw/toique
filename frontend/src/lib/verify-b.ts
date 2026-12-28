/** fallow 4 の検証用（ci-workflows#272） */
export function verifyB(rows: { name: string; price: number; count: number }[]) {
  const totals = new Map<string, number>();
  for (const row of rows) {
    const current = totals.get(row.name) ?? 0;
    totals.set(row.name, current + row.price * row.count);
  }
  const entries = Array.from(totals.entries());
  entries.sort((left, right) => right[1] - left[1]);
  const labels = entries.map(([name, total]) => `${name}: ${total}`);
  const header = `items=${entries.length}`;
  const footer = `sum=${entries.reduce((sum, [, total]) => sum + total, 0)}`;
  return [header, ...labels, footer].join("\n");
}
