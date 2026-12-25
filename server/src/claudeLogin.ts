import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Signing in to Claude from the parent panel instead of PowerShell on the child's PC.
 *
 * `claude auth login` works without a terminal: it prints a claude.ai link and then reads the code
 * from stdin ("Paste code here if prompted"). The server runs it, the panel shows the link (the parent
 * opens it on a phone), the parent pastes the code back into the panel and the server types it in.
 * The credentials end up where the CLI keeps them, the same place the Agent SDK reads.
 *
 * `claude setup-token` (the one-year token) needs a real terminal and prints nothing without one,
 * so it cannot be offered here.
 */

export type LoginStage = "starting" | "link" | "checking" | "done" | "failed" | "cancelled";
export interface LoginEvent { stage: LoginStage; url?: string; message?: string }

/** The claude CLI: the configured one, else the one bundled with the Agent SDK, else whatever is on PATH. */
export function claudeExe(configured: string, root: string): string {
  if (configured && fs.existsSync(configured)) return configured;
  const dir = path.join(root, "node_modules", "@anthropic-ai");
  try {
    for (const d of fs.readdirSync(dir)) {
      if (!d.startsWith("claude-agent-sdk-")) continue;
      for (const name of ["claude.exe", "claude"]) {
        const p = path.join(dir, d, name);
        if (fs.existsSync(p)) return p;
      }
    }
  } catch {}
  return "claude";
}

/** The sign-in link in the CLI's output. */
export function findLoginUrl(out: string): string | null {
  const m = /https:\/\/\S*\/oauth\/authorize\S*/.exec(out);
  return m ? m[0] : null;
}

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");

const TIMEOUT_MS = 10 * 60_000;

export class ClaudeLogin {
  private proc: ChildProcess | null = null;
  private out = "";
  private urlSent = false;
  private url = "";
  /** Output length when the code was sent: what comes after it is the CLI's answer to the code. */
  private codeAt = -1;
  private replyTimer: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  private last: LoginEvent | null = null;

  constructor(private readonly exe: () => string, private readonly on: (e: LoginEvent) => void) {}

  get running(): boolean { return this.proc !== null; }
  /** What the panel should show when it opens in the middle of a sign-in. */
  get state(): LoginEvent | null { return this.last; }

  private emit(e: LoginEvent) { this.last = e; this.on(e); }

  start() {
    this.cancel(true);
    this.out = "";
    this.urlSent = false;
    this.codeAt = -1;
    const exe = this.exe();
    let p: ChildProcess;
    try {
      // BROWSER points at nothing so the CLI does not pop a claude.ai page up over Robo on the child's screen:
      // the parent opens the link on their own device. The CLI then just prints the link (checked on 2.1.332).
      p = spawn(exe, ["auth", "login", "--claudeai"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, BROWSER: "robo-no-browser" } });
    } catch (e) {
      this.emit({ stage: "failed", message: `cannot run ${exe}: ${String(e)}` });
      return;
    }
    this.proc = p;
    this.emit({ stage: "starting" });
    const read = (d: Buffer) => {
      this.out = (this.out + stripAnsi(String(d))).slice(-8000);
      const url = this.urlSent ? null : findLoginUrl(this.out);
      if (url) { this.urlSent = true; this.url = url; this.emit({ stage: "link", url }); }
      // A wrong code: the CLI says what is wrong ("That doesn't look like the full code…") and waits for
      // another one. Pass its words on once the output settles, and let the parent paste again.
      if (this.codeAt >= 0) {
        if (this.replyTimer) clearTimeout(this.replyTimer);
        this.replyTimer = setTimeout(() => {
          const said = this.out.slice(this.codeAt).replace(/Paste code here if prompted\s*>?/g, "").trim();
          if (said && this.proc === p) { this.codeAt = this.out.length; this.emit({ stage: "link", url: this.url, message: said.slice(0, 300) }); }
        }, 700);
      }
    };
    p.stdout?.on("data", read);
    p.stderr?.on("data", read);
    p.on("error", (e) => { if (this.proc === p) { this.finish(); this.emit({ stage: "failed", message: `cannot run ${exe}: ${e.message}` }); } });
    p.on("exit", (code) => {
      if (this.proc !== p) return;
      this.finish();
      if (code === 0) this.emit({ stage: "done" });
      else this.emit({ stage: "failed", message: this.tail() || `claude exited with code ${code}` });
    });
    this.timer = setTimeout(() => { if (this.proc === p) { this.cancel(true); this.emit({ stage: "failed", message: "No code within 10 minutes. Start the sign-in again." }); } }, TIMEOUT_MS);
  }

  /** The code the parent copied from the claude.ai page after signing in. */
  sendCode(code: string): boolean {
    // A code copied on a phone often carries spaces or line breaks inside; the real code has none.
    const c = code.replace(/\s+/g, "").replace(/^["'`]+|["'`]+$/g, "");
    if (!this.proc?.stdin || !c) return false;
    this.codeAt = this.out.length;
    this.proc.stdin.write(c + "\n");
    this.emit({ stage: "checking" });
    return true;
  }

  cancel(silent = false) {
    const p = this.proc;
    if (!p) return;
    this.finish();
    try { p.kill(); } catch {}
    if (!silent) this.emit({ stage: "cancelled" });
  }

  private finish() {
    this.proc = null;
    this.codeAt = -1;
    if (this.timer) clearTimeout(this.timer);
    if (this.replyTimer) clearTimeout(this.replyTimer);
    this.timer = null;
    this.replyTimer = null;
  }

  /** The CLI's last words, without the link, for the panel when something went wrong. */
  private tail(): string {
    return this.out.split("\n").map((l) => l.trim()).filter((l) => l && !/oauth\/authorize/.test(l)).slice(-3).join(" ").slice(0, 300);
  }
}
