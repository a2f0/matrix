/** A thrown value's message; anything thrown that is not an Error is shown as a string. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `1 rule`, `2 rules`; nouns with an irregular plural pass it. */
export function plural(count: number, noun: string, nouns = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : nouns}`;
}

/** The first `limit` items, then how many more: `a, b, c, d, and 2 more`. */
export function list(items: string[], limit = 4): string {
  return items.length <= limit ? items.join(", ") : `${items.slice(0, limit).join(", ")}, and ${items.length - limit} more`;
}
