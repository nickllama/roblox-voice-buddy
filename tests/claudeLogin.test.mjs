import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeLogin, claudeExe, findLoginUrl } from "../server/src/claudeLogin.ts";

test("claude login: the link is found in the CLI's output", () => {
  const out = "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?code=true&client_id=x&state=y\nPaste code here if prompted > ";
  assert.equal(findLoginUrl(out), "https://claude.ai/oauth/authorize?code=true&client_id=x&state=y");
  assert.equal(findLoginUrl("Opening browser…"), null);
});

test("claude login: the configured CLI first, then the one bundled with the SDK", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "robo-exe-"));
  const bundled = path.join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk-win32-x64");
  fs.mkdirSync(bundled, { recursive: true });
  fs.writeFileSync(path.join(bundled, "claude.exe"), "");
  assert.equal(claudeExe("C:\\nowhere\\claude.exe", root), path.join(bundled, "claude.exe"));
  const own = path.join(root, "claude-own");
  fs.writeFileSync(own, "");
  assert.equal(claudeExe(own, root), own);
  assert.equal(claudeExe("", fs.mkdtempSync(path.join(os.tmpdir(), "robo-none-"))), "claude");
});

test("claude login: link, code, done with a stand-in CLI", async () => {
  // A tiny script that behaves like "claude auth login": prints a link, reads a code, exits 0 for the right one.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "robo-login-"));
  const fake = path.join(dir, "fake-claude.mjs");
  fs.writeFileSync(fake, `
    process.stdout.write("Opening browser to sign in…\\nIf the browser didn't open, visit:\\nhttps://claude.ai/oauth/authorize?state=abc\\nPaste code here if prompted > ");
    process.stdin.on("data", (d) => {
      const c = String(d).trim();
      if (c === "good-code") process.exit(0);
      if (c === "give-up") process.exit(1);
      process.stdout.write("That doesn't look like the full code.\\nPaste code here if prompted > ");
    });
  `);
  // ClaudeLogin runs "<exe> auth login --claudeai"; with node as the exe, "auth" is the script it runs.
  const run = (code) => new Promise((resolve) => {
    const events = [];
    let url = null;
    const login = new ClaudeLogin(() => process.execPath, (e) => {
      events.push(e.stage);
      if (e.url) url = e.url;
      if (e.stage === "link") login.sendCode(code);
      if (e.stage === "done" || e.stage === "failed") resolve({ events, url });
    });
    login.start();
  });
  fs.writeFileSync(path.join(dir, "auth"), fs.readFileSync(fake));
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const ok = await run("good-code");
    assert.deepEqual(ok.events, ["starting", "link", "checking", "done"]);
    assert.equal(ok.url, "https://claude.ai/oauth/authorize?state=abc");
    const bad = await run("give-up");
    assert.deepEqual(bad.events, ["starting", "link", "checking", "failed"]);
    // a wrong code: the CLI's words come back with the link, and the next code works
    const retry = await new Promise((resolve) => {
      const seen = [];
      const codes = ["wrong", "good-code"];
      const login = new ClaudeLogin(() => process.execPath, (e) => {
        seen.push(e.message ? `${e.stage}: ${e.message}` : e.stage);
        if (e.stage === "link") login.sendCode(codes.shift());
        if (e.stage === "done" || e.stage === "failed") resolve(seen);
      });
      login.start();
    });
    assert.deepEqual(retry, ["starting", "link", "checking", "link: That doesn't look like the full code.", "checking", "done"]);
  } finally {
    process.chdir(cwd);
  }
});
