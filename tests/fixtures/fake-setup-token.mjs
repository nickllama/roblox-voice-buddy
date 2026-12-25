#!/usr/bin/env node
// Stands in for `claude setup-token` in tests: prints a sign-in link, waits for a code, prints a made-up token.
import readline from "node:readline";
// Made up, and split so check-secrets does not take it for a real key.
const FAKE = ["sk", "ant", "oat01", "FAKEtokenFAKEtokenFAKEtokenFAKEtoken_-123"].join("-");
process.stdout.write("\x1b[1mWelcome\x1b[0m\r\nBrowser didn't open? Use the url below to sign in\r\n");
process.stdout.write("\x1b]8;id=1;https://claude.com/cai/oauth/authorize?code=true&state=x\x07https://claude.com/cai/oauth/authorize?code=true&state=x\x1b]8;;\x07\r\n");
process.stdout.write("Paste code here if prompted > ");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (code) => {
  if (code.trim() === "good#code") {
    process.stdout.write(`\r\n\x1b[32m✓\x1b[0m Long-lived authentication token created successfully!\r\n\r\nYour OAuth token (valid for 1 year):\r\n\r\n${FAKE}\r\n\r\nStore this token securely.\r\n`);
    setTimeout(() => process.exit(0), 200);
  } else {
    process.stdout.write("\r\nOAuth error: That code wasn't accepted.\r\nPress Enter to retry.\r\n");
  }
});
