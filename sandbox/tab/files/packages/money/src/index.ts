/** Shares a number of pence between people. Nobody pays over a penny more than anyone else. */
export function split(pence: number, people: number): number[] {
  if (!Number.isInteger(pence) || pence < 0) throw new RangeError("pence must be 0 or more");
  if (!Number.isInteger(people) || people < 1) throw new RangeError("people must be 1 or more");
  const least = Math.floor(pence / people);
  const extra = pence % people;
  return Array.from({ length: people }, (_, i) => (i < extra ? least + 1 : least));
}

/** Pence as people read them, such as £12.50. */
export const format = (pence: number): string => `£${(pence / 100).toFixed(2)}`;

/** Reads an amount someone typed, such as 12.50, as pence. Undefined if it isn't one. */
export function parse(text: string): number | undefined {
  const m = /^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(text.trim());
  return m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) : undefined;
}
