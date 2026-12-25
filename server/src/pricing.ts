/**
 * What a reply would cost at Anthropic's list prices, worked out from its tokens.
 *
 * On a Claude subscription nothing is billed per token: this is only "what it would cost on the API",
 * for the parent's statistics. It used to be the SDK's total_cost_usd, which is a running total for the
 * whole session (and a resumed session starts from the total its transcript saved). Robo added that total
 * after every reply, so the same requests were counted again and again: $173 for a few minutes on 2026-12-25.
 * Now: tokens of each kind times the model's price per million tokens.
 *
 * Prices: https://platform.claude.com/docs/en/about-claude/pricing (read 2026-12-25), USD per million tokens.
 */

export interface Price {
  input: number;
  /** Cache writes: 5-minute and 1-hour. */
  write5m: number;
  write1h: number;
  /** Cache hits and refreshes. */
  read: number;
  output: number;
}

const p = (input: number, write5m: number, write1h: number, read: number, output: number): Price => ({ input, write5m, write1h, read, output });

/** Most specific first: "opus-5-5" must not fall into "opus-5". */
const PRICES: [RegExp, Price][] = [
  [/(fable|mythos)-5-2/, p(8, 10, 16, 0.2, 40)],
  [/(fable|mythos)-5-1/, p(10, 12.5, 20, 0.25, 50)],
  [/(fable|mythos)-5/, p(10, 12.5, 20, 1, 50)],
  [/opus-5-[56]/, p(4, 5, 8, 0.2, 20)],
  [/opus-5/, p(5, 6.25, 10, 0.5, 25)],
  [/opus-4-[5-8]/, p(5, 6.25, 10, 0.5, 25)],
  [/opus-4/, p(15, 18.75, 30, 1.5, 75)],
  [/sonnet-5-[56]/, p(2, 2.5, 4, 0.1, 10)],
  [/sonnet-5/, p(2, 2.5, 4, 0.2, 10)],
  [/sonnet-4/, p(3, 3.75, 6, 0.3, 15)],
  [/haiku-5-5/, p(0.1, 0.125, 0.2, 0.01, 0.5)],
  [/haiku-4/, p(1, 1.25, 2, 0.1, 5)],
];
/** Haiku 5.5 above 100,000 prompt tokens in one request. */
const HAIKU_55_LONG = p(0.5, 0.625, 1, 0.05, 2.5);
/** An unknown model (a new name, an alias): priced like Opus 5.5, Claude Code's usual model. */
export const FALLBACK = p(4, 5, 8, 0.2, 20);

export function priceFor(model: string | null | undefined): { price: Price; known: boolean } {
  const m = String(model ?? "").toLowerCase().replace(/\./g, "-");
  for (const [re, price] of PRICES) if (re.test(m)) return { price, known: true };
  return { price: FALLBACK, known: false };
}

export interface TokenUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  /** The split of cache writes, when the API reports it. */
  cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null;
}

/** USD at list price for these tokens. requests: model calls they came from (for Haiku 5.5's long-prompt price). */
export function costUsd(model: string | null | undefined, u: TokenUsage, requests = 1): number {
  const input = u.input_tokens ?? 0, output = u.output_tokens ?? 0, read = u.cache_read_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  const w1h = Math.min(write, u.cache_creation?.ephemeral_1h_input_tokens ?? 0);
  const w5m = write - w1h;
  let { price } = priceFor(model);
  if (/haiku-5-5/.test(String(model ?? "").toLowerCase().replace(/\./g, "-")) && (input + read + write) / Math.max(1, requests) > 100_000) price = HAIKU_55_LONG;
  return (input * price.input + w5m * price.write5m + w1h * price.write1h + read * price.read + output * price.output) / 1_000_000;
}
