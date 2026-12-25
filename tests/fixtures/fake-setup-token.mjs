#!/usr/bin/env node
// Stands in for `claude setup-token` in tests: prints a sign-in link, waits for a code, prints a made-up token.
// Like the real one on Windows it reads the terminal in raw mode, echoes the code as asterisks, and treats a
// chunk that holds both the code and Enter as a paste: that Enter is a new line, not "submit".
// Made up, and split so check-secrets does not take it for a real key.
const FAKE = ["sk", "ant", "oat01", "FAKEtokenFAKEtokenFAKEtokenFAKEtoken_-123FAKEtokenFAKEtokenFAKEtokenFAKEtoken_-456"].join("-");
process.stdout.write("\x1b[1mWelcome\x1b[0m\r\nBrowser didn't open? Use the url below to sign in\r\n");
process.stdout.write("\x1b]8;id=1;https://claude.com/cai/oauth/authorize?code=true&state=x\x07https://claude.com/cai/oauth/authorize?code=true&state=x\x1b]8;;\x07\r\n");
process.stdout.write("Paste code here if prompted > ");
process.stdin.setRawMode(true);
let code = "";
process.stdin.on("data", (d) => {
  const s = String(d);
  if (s === "\r" || s === "\n") return submit();
  for (const ch of s) if (ch !== "\r" && ch !== "\n") { code += ch; process.stdout.write("*"); }
});
function submit() {
  if (code === "good#code") {
    // The token comes in two chunks with a pause between, as the Windows terminal sent it.
    process.stdout.write(`\r\n\x1b[32m✓\x1b[0m Long-lived authentication token created successfully!\r\n\r\nYour OAuth token (valid for 1 year):\r\n\r\n${FAKE.slice(0, 40)}`);
    setTimeout(() => process.stdout.write(`${FAKE.slice(40)}\r\n\r\nStore this token securely.\r\n`), 300);
    setTimeout(() => process.exit(0), 5000);
  } else {
    setTimeout(() => process.stdout.write("\r\nOAuth error: That code wasn't accepted.\r\nPress Enter to retry.\r\n"), 1200);
  }
  code = "";
}
