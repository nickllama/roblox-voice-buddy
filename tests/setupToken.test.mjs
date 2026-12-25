import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeLogin } from "../server/src/claudeLogin.ts";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-setup-token.mjs");
let pty = true;
try { await import("node-pty"); } catch { pty = false; }

function run(code) {
  return new Promise((resolve) => {
    const events = [];
    let token = null;
    const l = new ClaudeLogin(() => fake, (e) => {
      events.push(e);
      if (e.stage === "link" && !e.message) setTimeout(() => l.sendCode(code), 100);
      if (e.stage === "done" || e.stage === "failed") setTimeout(() => resolve({ events, token }), 100);
    }, (t) => { token = t; });
    void l.start("token");
  });
}

test("setup-token in a hidden terminal: link, code, token kept out of events", { timeout: 15000, skip: process.platform === "win32" || !pty }, async () => {
  const { events, token } = await run("good#code");
  assert.equal(token, ["sk", "ant", "oat01", "FAKEtokenFAKEtokenFAKEtokenFAKEtoken_-123FAKEtokenFAKEtokenFAKEtokenFAKEtoken_-456"].join("-"));
  assert.equal(events.find((e) => e.stage === "link")?.url, "https://claude.com/cai/oauth/authorize?code=true&state=x");
  assert.equal(events.at(-1).stage, "done");
  assert.ok(!JSON.stringify(events).includes("FAKEtokenFAKE"), "the token never goes to the panel");
});

test("setup-token: a wrong code ends with a clear message", { timeout: 15000, skip: process.platform === "win32" || !pty }, async () => {
  const { events, token } = await run("bad");
  assert.equal(token, null);
  const last = events.at(-1);
  assert.equal(last.stage, "failed");
  assert.match(last.message, /^OAuth error: That code wasn.t accepted\.$/);
});
