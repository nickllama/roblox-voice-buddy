import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { costUsd, priceFor } from "../server/src/pricing.ts";
import { DailyStats } from "../server/src/stats.ts";

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("pricing: tokens times the model's price per million", () => {
  // Opus 5.5: $4 in, $5 cache write (5 min), $0.20 cache read, $20 out per million.
  close(costUsd("claude-opus-5-5", { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 100_000, output_tokens: 500 }),
    (1000 * 4 + 2000 * 5 + 100_000 * 0.2 + 500 * 20) / 1e6);
  // A 1-hour cache write costs more.
  close(costUsd("claude-sonnet-5-5", { cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 1000 } }), 1000 * 4 / 1e6);
  assert.equal(priceFor("claude-opus-5-5").price.input, 4);
  assert.equal(priceFor("claude-opus-5").price.input, 5);
  assert.equal(priceFor("claude-opus-4-1-20250805").price.input, 15);
  assert.equal(priceFor("claude-fable-5-2").price.output, 40);
  assert.equal(priceFor("claude-haiku-4-5").price.input, 1);
  assert.equal(priceFor("something-new").known, false);
});

test("pricing: Haiku 5.5 costs more above 100,000 prompt tokens per request", () => {
  close(costUsd("claude-haiku-5-5", { input_tokens: 50_000 }), 50_000 * 0.1 / 1e6);
  close(costUsd("claude-haiku-5-5", { input_tokens: 150_000 }), 150_000 * 0.5 / 1e6);
  close(costUsd("claude-haiku-5-5", { input_tokens: 150_000 }, 2), 150_000 * 0.1 / 1e6); // two requests of 75,000
});

test("stats: old days with the wrong cost are reset and marked unknown", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "robo-stats-")), "stats.json");
  fs.writeFileSync(f, JSON.stringify({ days: { "2026-12-24": { date: "2026-12-24", commands: 3, requests: 3, steps: 3, playMs: 0, tokensIn: 10, tokensOut: 5, costUsd: 173.2, breaks: 0, firstAt: null, lastAt: null } } }));
  const s = new DailyStats(f);
  const d = s.recent()[0];
  assert.equal(d.costUsd, 0);
  assert.equal(d.costUnknown, true);
  assert.equal(d.commands, 3);
});
