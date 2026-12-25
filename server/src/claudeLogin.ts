import { spawn } from "node:child_process";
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
 * `claude setup-token` (the one-year token) needs a real terminal and prints nothing without one. With
 * node-pty (an optional dependency with prebuilt binaries for Windows and macOS) it runs in a hidden
 * terminal: same link, same code, and the token it prints goes straight to `onToken`, never to the log
 * or the panel. Without node-pty the panel says so and the normal sign-in still works.
 */

export type LoginMode = "login" | "token";
/** The token setup-token prints. */
/**
 * The token setup-token prints, whole: real ones are ~108 characters, and the output comes in chunks (on
 * Windows the token was cut mid-way and Claude refused the saved half with 401, 2026-12-25). So it counts only
 * when long and followed by something that is not part of it, and is taken once the output has been quiet.
 */
const TOKEN_RE = /sk-ant-oat\d*-[A-Za-z0-9_-]{60,}(?=[^A-Za-z0-9_-])/;
const TOKEN_QUIET_MS = 1500;
const hideToken = (s: string) => s.replace(/sk-ant-oat\d*-[A-Za-z0-9_-]+/g, "[token]");

/** What both ways of running the CLI (a pipe or a hidden terminal) give us. */
interface Proc {
  write(s: string): void;
  kill(): void;
}

export type LoginStage = "starting" | "link" | "checking" | "done" | "failed" | "cancelled";
export interface LoginEvent { stage: LoginStage; url?: string; message?: string; mode?: LoginMode }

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

/** The sign-in link in the CLI's output (in a terminal it also comes inside OSC 8 hyperlink sequences). */
export function findLoginUrl(out: string): string | null {
  // eslint-disable-next-line no-control-regex
  const m = /https:\/\/[^\s\x07\x1b]*\/oauth\/authorize[^\s\x07\x1b]*/.exec(out);
  return m ? m[0] : null;
}

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, "").replace(/\x1b[()][0-9A-Za-z]|\x1b[=>78]/g, "").replace(/\r/g, "");

const TIMEOUT_MS = 10 * 60_000;

export class ClaudeLogin {
  private proc: Proc | null = null;
  private mode: LoginMode = "login";
  private raw = "";
  private lastCode = "";
  /** Output since the last code: the token is looked for there only (cols 2000 keeps it on one line). */
  private afterCode = "";
  private tokenTimer: ReturnType<typeof setTimeout> | null = null;
  private out = "";
  private urlSent = false;
  private url = "";
  /** Output length when the code was sent: what comes after it is the CLI's answer to the code. */
  private codeAt = -1;
  private replyTimer: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  private last: LoginEvent | null = null;

  constructor(
    private readonly exe: () => string,
    private readonly on: (e: LoginEvent) => void,
    /** The one-year token from setup-token. */
    private readonly onToken: (token: string) => void = () => {},
  ) {}

  get running(): boolean { return this.proc !== null; }
  /** What the panel should show when it opens in the middle of a sign-in. */
  get state(): LoginEvent | null { return this.last; }

  private emit(e: LoginEvent) {
    const safe = { ...e, mode: this.mode, ...(e.message ? { message: hideToken(e.message) } : {}) };
    this.last = safe;
    this.on(safe);
  }

  async start(mode: LoginMode = "login") {
    this.cancel(true);
    this.mode = mode;
    this.out = "";
    this.raw = "";
    this.urlSent = false;
    this.codeAt = -1;
    const exe = this.exe();
    // BROWSER points at nothing so the CLI does not pop a claude.ai page up over Robo on the child's screen:
    // the parent opens the link on their own device. The CLI then just prints the link (checked on 2.1.332).
    const env = { ...process.env, BROWSER: "robo-no-browser" } as Record<string, string>;
    let p: Proc;
    let onData: (cb: (d: string) => void) => void;
    let onExit: (cb: (code: number | null) => void) => void;
    let onError: (cb: (e: Error) => void) => void = () => {};
    this.emit({ stage: "starting" });
    try {
      if (mode === "token") {
        let pty: typeof import("node-pty");
        try {
          pty = await import("node-pty");
          // node-pty's macOS prebuilt helper is unpacked without the execute bit ("posix_spawnp failed"). Windows has none.
          if (process.platform === "darwin") {
            const { createRequire } = await import("node:module");
            const fs = await import("node:fs");
            const path = await import("node:path");
            const dir = path.dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
            try { fs.chmodSync(path.join(dir, "prebuilds", `darwin-${process.arch}`, "spawn-helper"), 0o755); } catch {}
          }
        } catch {
          this.emit({ stage: "failed", message: "The one-year token needs a hidden terminal (node-pty), which is not installed on this PC. Press Update now, or use the normal Sign in to Claude." });
          return;
        }
        // A very wide terminal, so the link and the token are never broken across lines.
        const t = pty.spawn(exe, ["setup-token"], { name: "xterm-256color", cols: 2000, rows: 40, cwd: process.cwd(), env });
        p = { write: (s) => t.write(s), kill: () => t.kill() };
        onData = (cb) => { t.onData(cb); };
        onExit = (cb) => { t.onExit(({ exitCode }) => cb(exitCode)); };
      } else {
        const c = spawn(exe, ["auth", "login", "--claudeai"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env });
        p = { write: (s) => { c.stdin?.write(s); }, kill: () => { c.kill(); } };
        onData = (cb) => { c.stdout?.on("data", (d: Buffer) => cb(String(d))); c.stderr?.on("data", (d: Buffer) => cb(String(d))); };
        onExit = (cb) => { c.on("exit", cb); };
        onError = (cb) => { c.on("error", cb); };
      }
    } catch (e) {
      this.emit({ stage: "failed", message: `cannot run ${exe}: ${String(e)}` });
      return;
    }
    this.proc = p;
    const read = (d: string) => {
      if (this.proc !== p) return;
      this.raw = (this.raw + d).slice(-16000);
      if (this.codeAt >= 0) this.afterCode = (this.afterCode + d).slice(-16000);
      this.out = (this.out + stripAnsi(d)).slice(-8000);
      const url = this.urlSent ? null : findLoginUrl(this.raw);
      if (url) { this.urlSent = true; this.url = url; this.emit({ stage: "link", url }); }
      if (mode === "token" && this.codeAt >= 0 && TOKEN_RE.test(stripAnsi(this.afterCode))) {
        if (this.replyTimer) clearTimeout(this.replyTimer);
        if (this.tokenTimer) clearTimeout(this.tokenTimer);
        this.tokenTimer = setTimeout(() => { if (this.proc === p) this.takeToken(p); }, TOKEN_QUIET_MS);
        return;
      }
      // A wrong code: the CLI says what is wrong ("That doesn't look like the full code…") and waits for
      // another one. Pass its words on once the output settles, and let the parent paste again.
      if (this.codeAt >= 0) {
        if (this.replyTimer) clearTimeout(this.replyTimer);
        this.replyTimer = setTimeout(() => {
          let said = this.out.slice(this.codeAt).replace(/Paste code here if prompted\s*>?/g, "").replace(/\s+/g, " ").trim();
          if (this.lastCode) said = said.split(this.lastCode).join("").trim(); // a terminal echoes what was typed
          const err = /(OAuth error|Login failed|Error)\b/i.exec(said);
          if (err && err.index > 0) said = said.slice(err.index); // ...sometimes partly masked, so cut up to the error
          // Only the echo of the code (asterisks on Windows, spinner frames): Claude has not answered yet.
          if (!/[A-Za-z]{3}/.test(said.replace(/[*·✢✳✶✻✽]/g, ""))) return;
          if (!said || this.proc !== p) return;
          this.codeAt = this.out.length;
          // setup-token then waits for Enter to start over with a new link; a fresh start is clearer for the parent.
          if (/Press Enter to retry/i.test(said)) {
            this.cancel(true);
            this.emit({ stage: "failed", message: said.replace(/Press Enter to retry\.?/i, "").trim().slice(0, 300) }); // the panel adds "press the button again"
            return;
          }
          this.emit({ stage: "link", url: this.url, message: said.slice(0, 300) });
        }, 700);
      }
    };
    onData(read);
    onError((e) => { if (this.proc === p) { this.finish(); this.emit({ stage: "failed", message: `cannot run ${exe}: ${e.message}` }); } });
    onExit((code) => {
      if (this.proc !== p) return;
      if (mode === "token" && this.takeToken(p)) return;
      this.finish();
      // setup-token that ends without printing a token has not given us anything, whatever its exit code.
      if (code === 0 && mode === "login") this.emit({ stage: "done" });
      else this.emit({ stage: "failed", message: this.tail() || `claude exited with code ${code}` });
    });
    this.timer = setTimeout(() => { if (this.proc === p) { this.cancel(true); this.emit({ stage: "failed", message: "No code within 10 minutes. Start the sign-in again." }); } }, TIMEOUT_MS);
  }

  /** The code the parent copied from the claude.ai page after signing in. */
  sendCode(code: string): boolean {
    // A code copied on a phone often carries spaces or line breaks inside; the real code has none.
    const c = code.replace(/\s+/g, "").replace(/^["'`]+|["'`]+$/g, "");
    if (!this.proc || !c) return false;
    this.codeAt = this.out.length;
    this.afterCode = "";
    this.lastCode = c;
    const p = this.proc;
    if (this.mode === "token") {
      // In a terminal the CLI takes a chunk with the code and Enter together as a paste, and the Enter in it as a
      // new line, so it sat waiting (seen on Windows, 2026-12-25). Type the code, then press Enter on its own,
      // and press it once more if Claude has said nothing after a few seconds.
      p.write(c);
      setTimeout(() => { if (this.proc === p) p.write("\r"); }, 600);
      setTimeout(() => {
        const after = stripAnsi(this.afterCode).split(c).join("").replace(/[*·✢✳✶✻✽\s]/g, "").replace(/Pastecodehereifprompted>?/g, "");
        if (this.proc === p && !/[A-Za-z]{3}/.test(after)) p.write("\r");
      }, 5000);
    } else {
      p.write(c + "\n");
    }
    this.emit({ stage: "checking" });
    return true;
  }

  /** Saves the token if the output after the code holds a whole one. */
  private takeToken(p: Proc): boolean {
    const m = TOKEN_RE.exec(stripAnsi(this.afterCode) + "\n");
    if (!m) return false;
    this.finish();
    try { p.kill(); } catch {}
    this.onToken(m[0]);
    this.emit({ stage: "done" });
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
    if (this.tokenTimer) clearTimeout(this.tokenTimer);
    this.tokenTimer = null;
    this.timer = null;
    this.replyTimer = null;
  }

  /** The CLI's last words, without the link, for the panel when something went wrong. */
  private tail(): string {
    return this.out.split("\n").map((l) => l.trim()).filter((l) => l && !/oauth\/authorize/.test(l)).slice(-3).join(" ").slice(0, 300);
  }
}
