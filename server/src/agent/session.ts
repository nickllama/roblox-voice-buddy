import { costUsd } from "../pricing.js";
import { query, type McpSdkServerConfigWithInstance, type McpStdioServerConfig, type Options, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import fs from "node:fs";
import path from "node:path";
import { type Config, ensureWorkspace, loadNotes, loadPrompt, notesPath, ROOT } from "../config.js";
import { phrases } from "../i18n.js";
import { log } from "../log.js";
import { buildCanUseTool, buildPreToolUseHooks, type ParentGate } from "../policy/canUseTool.js";
import { allowedTools, disallowedTools } from "../policy/rules.js";
import { StreamCleaner } from "../speech/streamCleaner.js";
import type { TtsStreamer, TtsStreamFactory } from "../speech/tts/elevenlabsStream.js";
import { cleanForSpeech, SentenceSplitter, type RoboState, type UiEvent, type UsageTotals } from "./events.js";

const SESSION_FILE = "session.json";

/** MCP server config for Studio. ROBO_FAKE_STUDIO=1 substitutes the fake Studio from tools/. */
function studioServer(cfg: Config): McpStdioServerConfig {
  if (process.env.ROBO_FAKE_STUDIO) {
    return { type: "stdio", command: process.execPath, args: [path.join(ROOT, "tools", "fake-studio-mcp.mjs")], env: { ...process.env as Record<string, string> }, alwaysLoad: true };
  }
  return { type: "stdio", command: "cmd.exe", args: ["/c", cfg.roblox.mcpBat], alwaysLoad: true };
}

type Emit = (e: UiEvent) => void;

/** Queue of user messages as an AsyncIterable for the SDK streaming input. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: Array<(v: IteratorResult<SDKUserMessage>) => void> = [];
  private closed = false;
  push(text: string) {
    const msg: SDKUserMessage = { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
    const w = this.waiters.shift();
    if (w) w({ value: msg, done: false });
    else this.items.push(msg);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/**
 * The full system prompt. Order matters: the language rule first, because everything Claude says is read
 * aloud to the child; then the prompt from config; then the work rules the server owns (playtesting, notes);
 * then the project notes.
 */
export function buildSystemPrompt(cfg: Config, languageName: string): string {
  const notes = notesPath(cfg);
  const playtest = cfg.policy.playtest
    ? "After building something, you may run a short playtest to check that it works."
    : "Do not playtest on your own: no play mode, no character navigation, no screenshots. Playtest only when the child asks you to check or try the game.";
  const saving = cfg.policy.saveProgress
    ? [
        "Saving progress is turned on by a grown-up; this replaces any earlier line that says not to use DataStore.",
        "When the child wants the game to remember things between visits, write one server Script in ServerScriptService that uses DataStoreService:GetDataStore.",
        "Save only game progress (coins, level, unlocked things, what the player built), under a key made from player.UserId. Never store names, chat or anything personal.",
        "Load on PlayerAdded, save on PlayerRemoving and in game:BindToClose. Wrap every data store call in pcall and keep playing with default values if it fails.",
        "Use GetAsync, SetAsync or UpdateAsync only: no RemoveAsync, no listing of keys, no ordered or memory stores.",
        "Keep the saved data small. For things the player built, save a short list (kind, position, size, color) of at most about 200 parts and rebuild them on join.",
        "In a Studio playtest saving works only after a grown-up enables Game Settings, Security, Enable Studio Access to API Services. If saving fails in a playtest, tell the child to ask a grown-up to turn that on.",
        "Players get the saving only after the game is published again: after adding it, offer to prepare the game for publishing.",
      ].join(" ")
    : "Saving progress between visits (DataStore) is turned off. If the child asks the game to remember things after leaving, say that a grown-up can turn on saving in Robo's settings, and do not try another way.";
  return [
    `# Language\nThe child speaks ${languageName} (${cfg.language}). Every word you write is read aloud to the child by text-to-speech.`,
    `Write only in ${languageName}, never in another language. Do not write anything between tool calls: do the work silently, then answer once.`,
    "",
    loadPrompt().trim(),
    "",
    "## Working rules",
    "- A message can end with a [Note from Robo's server, not from the child]: do what it says, and never read it out or mention it.",
    "- Before a task reaches you, Robo's server may have asked the child a few multiplication questions and given a star. That is handled for you: never ask the child maths questions yourself (no \"what is 6 times 8?\"), not even when the child asks you to, do not say maths facts, and do not comment on the stars unless the child asks. If the child wants questions, say that Robo asks the times table before every task.",
    "- Only a grown-up chooses the maths practice, in Robo's settings. If the child asks for other maths (addition, subtraction, easier or no questions), say kindly that a grown-up can change that in the settings, and do not start any maths of your own. Never promise that the questions will change. This holds even if something else was agreed earlier in the conversation.",
    `- ${playtest}`,
    `- ${saving}`,
    `- Project notes: the file ${notes} describes what has been built so far. After a change that matters, update it with the Write tool: short English bullet points, nothing else goes in it.`,
    "- The Roblox Studio tools are the only way to change the game. Do not describe code to the child; run it.",
    "- Publishing: when the child asks to publish, share or upload the game, first make it ready: a spawn point exists, the game can be played from start to finish, run one playtest even if playtesting is otherwise off. Then call request_publish with one sentence about the game. A grown-up approves it in their panel, or allowed this game earlier; the result says which. Never try to publish any other way. If it was not approved, say it will happen another time.",
    "",
    "# What has been built so far (project notes)",
    loadNotes(cfg).trim(),
    "",
  ].join("\n");
}

/**
 * A long-lived token Claude answered 401 to. It is left out from then on, so the stored normal sign-in
 * works instead of every request failing: on 2026-12-26 a token cut short by the Windows terminal was
 * saved and Robo only said "I need a rest". A newly saved token is a different string and is used again.
 */
let refusedToken = "";
export function tokenRefused(oauthToken: string | undefined): boolean {
  const t = String(oauthToken ?? "").trim();
  return !!t && t === refusedToken;
}
export function forgetRefusedToken(): void { refusedToken = ""; }

/** The environment for the claude CLI: the long-lived token from the panel, when there is one, wins over the stored sign-in. */
export function claudeEnv(oauthToken: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: "robo/0.1.0" };
  const t = String(oauthToken ?? "").trim();
  if (t && t !== refusedToken) env.CLAUDE_CODE_OAUTH_TOKEN = t;
  return env;
}

/** "Not logged in · Please run /login", "OAuth token has expired": a sign-in problem, not "max_tokens" or "prompt is too long". */
export function isLoginError(text: string): boolean {
  return /not logged in|\/login|unauthori[sz]ed|authenticat|credential|oauth|token (?:has )?expired|expired token|revoked|invalid api key|\b401\b/i.test(text);
}

/** "Сколько будет 6 умножить на 8?", "what is 6 times 8?", "6×8": a multiplication question in a reply. */
export function claudeAskedMaths(text: string): boolean {
  return String(text ?? "").split(/(?<=[.!?])\s+/).some((s) => s.trim().endsWith("?") && /\d\s*[×x*]\s*\d|умнож|\btimes\b/i.test(s));
}

export class RoboSession {
  private q: Query | null = null;
  private input: InputQueue | null = null;
  private loop: Promise<void> | null = null;
  private splitter = new SentenceSplitter();
  private speakId = 0;
  private state: RoboState = "offline";
  private busy = false;
  private studioConnected: boolean | null = null; // null: init has not arrived yet
  private sessionId: string | null = null;
  private buildTimer: NodeJS.Timeout | null = null;
  private thinkTimer: NodeJS.Timeout | null = null;
  // Streaming TTS: one stream per text block of a reply, words go out as they arrive.
  private tts: TtsStreamer | null = null;
  private ttsId = 0;
  private ttsBroken = false; // the stream broke; sentence-by-sentence speech until the end of this reply
  private cleaner = new StreamCleaner();
  private blockType: string | null = null;
  private interrupted = false; // the child pressed the button mid-turn: the resulting error is expected
  private modelName: string | null = null;
  private usageTotals: UsageTotals = { requests: 0, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, last: null };
  private rateLimit: { status: string; type: string | null; utilization: number | null; resetsAt: number | null; at: number } | null = null;

  constructor(
    private getCfg: () => Config,
    private emit: Emit,
    private gate: ParentGate,
    private ttsFactory: TtsStreamFactory = () => null,
    /** Robo's own in-process tools (request_publish), built by index.ts with the parent gate. */
    private extraServers: Record<string, McpSdkServerConfigWithInstance> = {},
  ) {}

  get isBusy() { return this.busy; }
  get currentState() { return this.state; }
  /** true/false after init, null while unknown. */
  get studio() { return this.studioConnected; }
  get model() { return this.modelName; }
  get usage() { return this.usageTotals; }
  get lastRateLimit() { return this.rateLimit; }
  /** Robo's last reply ended with a question to the child: the next phrase answers it, it is not a new task. */
  private replyAsked = false;
  get lastReplyAsked(): boolean { return this.replyAsked; }
  /** The last turn did its job: a real answer, not an API error, not stopped. Things that follow a task (the maths line) wait for this. */
  get lastTurnOk() { return this.turnOk; }
  /** Why the last turn failed, for the parent's Health; null after a good turn. */
  get lastError() { return this.turnError; }
  /** After a new sign-in the old error no longer applies. */
  clearError() { this.turnError = null; }
  private turnOk = false;
  private turnError: { kind: "login" | "limit" | "other"; text: string; at: number } | null = null;

  private get lang() { return this.getCfg().language; }
  private get p() { return phrases(this.lang); }

  private setState(s: RoboState) {
    if (this.state === s) return;
    this.state = s;
    this.emit({ type: "state", state: s });
  }

  private sessionFile(): string {
    return path.join(this.getCfg().claude.workspace, SESSION_FILE);
  }

  private loadSavedSession(): string | null {
    try {
      const j = JSON.parse(fs.readFileSync(this.sessionFile(), "utf8")) as { session_id?: string };
      return j.session_id ?? null;
    } catch { return null; }
  }

  private saveSession(id: string) {
    this.sessionId = id;
    fs.writeFileSync(this.sessionFile(), JSON.stringify({ session_id: id, saved_at: new Date().toISOString() }));
  }

  private buildOptions(resume: string | null): Options {
    const cfg = this.getCfg();
    // Robo's own system prompt, not the Claude Code preset: the preset is a long English coding-agent
    // prompt that pushed the language rule and the three-sentence limit to the tail, where they got lost.
    const systemPrompt = buildSystemPrompt(cfg, this.p.languageName);
    const opts: Options = {
      cwd: cfg.claude.workspace,
      pathToClaudeCodeExecutable: fs.existsSync(cfg.claude.executable) ? cfg.claude.executable : undefined,
      env: claudeEnv(cfg.claude.oauthToken),
      settingSources: [],
      systemPrompt,
      tools: ["Read", "Write"],
      allowedTools: allowedTools(cfg),
      disallowedTools: disallowedTools(cfg),
      permissionMode: "default",
      canUseTool: buildCanUseTool(this.getCfg, this.gate, { onChildNotice: (t) => this.emit({ type: "notice", text: t }) }),
      hooks: { PreToolUse: buildPreToolUseHooks(this.getCfg) },
      mcpServers: { [cfg.roblox.serverName]: studioServer(cfg), ...this.extraServers },
      strictMcpConfig: true,
      includePartialMessages: true,
      maxTurns: cfg.claude.maxTurns,
      verbatimPrompts: true,
      title: "Robo",
    };
    if (cfg.claude.model) opts.model = cfg.claude.model;
    if (resume) opts.resume = resume;
    return opts;
  }

  /** Starts the long-lived session. Resumes the previous one if there is one. */
  async start(fresh = false): Promise<void> {
    await this.stop();
    const cfg = this.getCfg();
    ensureWorkspace(cfg);
    const resume = fresh ? null : this.loadSavedSession();
    if (fresh) { try { fs.unlinkSync(this.sessionFile()); } catch {} }
    this.input = new InputQueue();
    this.q = query({ prompt: this.input, options: this.buildOptions(resume) });
    this.setState("idle");
    log("system", `session started${resume ? ` (resume ${resume})` : ""}`);
    this.loop = this.consume(this.q).catch((e) => {
      log("error", `agent loop crashed: ${String(e)}`);
      this.emit({ type: "error", text: String(e) });
      this.setState("offline");
    });
  }

  async stop(): Promise<void> {
    this.clearTimers();
    this.abortTts();
    this.input?.close();
    this.q?.close();
    this.q = null;
    this.input = null;
    this.busy = false;
    if (this.loop) { await this.loop.catch(() => {}); this.loop = null; }
  }

  /**
   * An utterance from the child or the parent. quiet: do not say "let me think" while waiting (hands-free mode).
   * note: an instruction from the server added to the message (the multiplication bonus); text may then be empty.
   */
  /** The last request, to send again once after a refused long-lived token. */
  private lastSay: { text: string; from: "child" | "parent"; quiet: boolean; note: string } | null = null;

  say(text: string, from: "child" | "parent" = "child", quiet = false, note = ""): boolean {
    if (!this.input || !this.q) { this.emit({ type: "error", text: "Robo is not running" }); return false; }
    if (this.busy) return false;
    this.lastSay = { text, from, quiet, note };
    if (text) log(from, text);
    if (note) log("system", `note to Robo: ${note}`);
    this.busy = true;
    this.splitter = new SentenceSplitter();
    this.ttsBroken = false;
    this.interrupted = false;
    this.openTts(); // open the TTS connection while Claude thinks: first sound comes earlier
    this.setState("think");
    this.thinkTimer = setTimeout(() => {
      if (this.state === "think" && !quiet) this.speak(this.p.thinking);
    }, 4000);
    const said = from === "parent" ? `[Message from the parent] ${text}` : text;
    this.input.push([text ? said : "", note ? `[Note from Robo's server, not from the child] ${note}` : ""].filter(Boolean).join("\n\n"));
    return true;
  }

  async interrupt(): Promise<void> {
    this.abortTts();
    this.emit({ type: "speak.cancel" });
    if (this.q && this.busy) {
      this.interrupted = true;
      log("system", "interrupted by the button");
      try { await this.q.interrupt(); } catch (e) { log("error", `interrupt: ${String(e)}`); }
    }
  }

  /** voiced: the audio is already streaming, the page only shows the caption. */
  private speak(text: string, voiced = false) {
    const clean = cleanForSpeech(text, this.lang);
    if (!clean) return;
    this.speakId += 1;
    this.emit({ type: "caption", text: clean });
    this.emit(voiced ? { type: "speak", text: clean, id: this.speakId, voiced: true } : { type: "speak", text: clean, id: this.speakId });
  }

  /** Sentences from Claude's stream: with a live TTS stream they are already voiced word by word, otherwise sentence by sentence. */
  private speakSentences(sentences: string[]) {
    for (const s of sentences) this.speak(s, this.tts !== null);
  }

  // ---------- streaming TTS ----------

  private openTts() {
    if (this.tts || this.ttsBroken) return;
    const id = ++this.ttsId;
    let stream: TtsStreamer | null = null;
    stream = this.ttsFactory({
      onAudio: (chunk) => this.emit({ type: "audio.chunk", id, dataBase64: chunk.toString("base64") }),
      onEnd: () => {
        this.emit({ type: "audio.end", id });
        if (this.tts === stream) this.tts = null; // closed on its own (idle); the next text opens a new one
      },
      onError: (e) => {
        log("error", `streaming TTS: ${e.message}; speaking sentence by sentence until the end of this reply`);
        this.ttsBroken = true;
        if (this.tts === stream) this.tts = null;
        this.emit({ type: "audio.end", id });
      },
    });
    if (!stream) return;
    this.tts = stream;
    this.cleaner = new StreamCleaner(this.lang);
    this.emit({ type: "audio.begin", id });
  }

  /** A text block ended: send the tail and close the stream. An unused stream is closed only when forced. */
  private endTts(force = false) {
    const s = this.tts;
    if (!s) return;
    const rest = this.cleaner.flush();
    if (rest) s.push(rest);
    if (s.used) { s.end(); this.tts = null; }
    else if (force) { s.abort(); this.tts = null; this.emit({ type: "audio.end", id: this.ttsId }); }
  }

  private abortTts() {
    if (!this.tts) return;
    this.tts.abort();
    this.tts = null;
  }

  /** Sums the usage the SDK reports with every result; one line per request goes to the log for the parent. */
  private addUsage(m: Extract<SDKMessage, { type: "result" }>) {
    const u = m.usage;
    if (!u) return;
    const last = {
      inputTokens: u.input_tokens ?? 0,
      outputTokens: u.output_tokens ?? 0,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      // From the tokens at list price, not total_cost_usd: that is a running total for the session, and adding it up
      // after every reply counted the same requests over and over (see pricing.ts).
      costUsd: costUsd(this.modelName ?? Object.keys(m.modelUsage ?? {})[0], u, m.num_turns ?? 1),
      durationMs: m.duration_ms ?? 0,
      turns: m.num_turns ?? 0,
      contextWindow: Object.values(m.modelUsage ?? {})[0]?.contextWindow ?? null,
      at: Date.now(),
    };
    const t = this.usageTotals;
    t.requests += 1;
    t.turns += last.turns;
    t.inputTokens += last.inputTokens;
    t.outputTokens += last.outputTokens;
    t.cacheReadTokens += last.cacheReadTokens;
    t.cacheWriteTokens += last.cacheWriteTokens;
    t.costUsd += last.costUsd;
    t.last = last;
    log("system", `usage: in ${last.inputTokens} + cache ${last.cacheReadTokens}/${last.cacheWriteTokens}, out ${last.outputTokens}, ${last.turns} steps, ${(last.durationMs / 1000).toFixed(1)} s, ~$${last.costUsd.toFixed(3)}`);
  }

  private clearTimers() {
    if (this.buildTimer) clearInterval(this.buildTimer);
    if (this.thinkTimer) clearTimeout(this.thinkTimer);
    this.buildTimer = null;
    this.thinkTimer = null;
  }

  private startBuildHeartbeat() {
    if (this.buildTimer) return;
    this.buildTimer = setInterval(() => {
      if (this.state === "build") this.speak(this.p.stillBuilding);
    }, 15000);
  }

  private async consume(q: Query): Promise<void> {
    for await (const m of q) this.handle(m);
    log("system", "agent stream ended");
    this.setState("offline");
  }

  private handle(m: SDKMessage) {
    switch (m.type) {
      case "system": {
        if (m.subtype === "init") {
          this.saveSession(m.session_id);
          const cfg = this.getCfg();
          const srv = m.mcp_servers.find((s) => s.name === cfg.roblox.serverName);
          this.studioConnected = !!srv && srv.status === "connected";
          this.modelName = m.model;
          this.emit({ type: "studio", connected: this.studioConnected === true });
          log("system", `init: model ${m.model}, key ${m.apiKeySource}, studio ${srv?.status ?? "none"}, version ${m.claude_code_version}`);
          if (m.apiKeySource === "ANTHROPIC_API_KEY") log("system", "billing by API key, not by subscription");
        }
        break;
      }
      case "stream_event": {
        if (m.parent_tool_use_id) break;
        const ev = m.event as { type: string; delta?: { type?: string; text?: string } };
        if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
          if (this.thinkTimer) { clearTimeout(this.thinkTimer); this.thinkTimer = null; }
          if (this.state !== "speak") this.setState("speak");
          this.openTts();
          if (this.tts) {
            const words = this.cleaner.push(ev.delta.text);
            if (words) this.tts.push(words);
          }
          const sentences = this.splitter.push(ev.delta.text);
          this.speakSentences(sentences);
          if (sentences.length && this.tts) this.tts.flush(); // sentence end: voice what is buffered now
        }
        if (ev.type === "content_block_start") {
          const cb = (m.event as { content_block?: { type?: string; name?: string } }).content_block;
          this.blockType = cb?.type ?? null;
          if (cb?.type === "tool_use") {
            this.speakSentences(this.splitter.flush());
            this.endTts();
            this.setState("build");
            this.startBuildHeartbeat();
            this.emit({ type: "tool", name: cb.name ?? "" });
          }
        }
        if (ev.type === "content_block_stop" && this.blockType === "text") {
          this.speakSentences(this.splitter.flush());
          this.endTts();
          this.blockType = null;
        }
        break;
      }
      case "assistant": {
        if (m.parent_tool_use_id) break;
        for (const block of m.message.content) {
          if (block.type === "tool_use") log("tool", `call ${block.name}`);
        }
        break;
      }
      case "result": {
        this.clearTimers();
        this.speakSentences(this.splitter.flush());
        this.endTts(true);
        this.addUsage(m);
        this.turnOk = false;
        this.replyAsked = false;
        if (m.subtype === "success" && m.is_error) {
          // The turn ended on an API error and result holds its text: "Not logged in · Please run /login",
          // a usage limit, an unknown model. It is not an answer: nothing was built, nothing was said.
          const text = String(m.result ?? "").slice(0, 300);
          // "token" alone also matched "max_tokens" and "prompt is too long: N tokens", and Robo asked for a new sign-in while signed in.
          const kind = isLoginError(text) ? "login" : /limit|quota|usage|credit|billing|exceeded/i.test(text) ? "limit" : "other";
          this.turnError = { kind, text, at: Date.now() };
          log("error", `Claude could not answer (${kind}): ${text}`);
          const token = String(this.getCfg().claude.oauthToken ?? "").trim();
          if (kind === "login" && token && token !== refusedToken && !this.interrupted) {
            // The long-lived token was refused: leave it out, start again with the normal sign-in and ask once more.
            refusedToken = token;
            log("error", `Claude refused the long-lived token (${token.length} characters${token.length < 100 ? ", looks cut off: a whole one is about 108" : ""}); Robo goes back to the normal sign-in and asks again. Make a new token in the panel.`);
            const again = this.lastSay;
            setTimeout(() => {
              void this.start().then(() => { if (again && !this.busy) this.say(again.text, again.from, true, again.note); });
            }, 0);
            this.emit({ type: "error", text: `Claude: ${text}` });
            break;
          }
          if (!this.interrupted) this.speak(kind === "other" ? this.p.wentWrong : this.p.needRest);
          this.emit({ type: "error", text: `Claude: ${text}` });
        } else if (m.subtype === "success") {
          log("robo", m.result);
          this.replyAsked = /\?\s*$/.test(String(m.result ?? "").trim());
          // The quiz belongs to the server (math.ts). A multiplication question in Claude's own reply is
          // outside the parent's tables, so the parent sees it in the log (2026-12-08: "6 times 8" was heard).
          if (claudeAskedMaths(m.result)) log("error", "Claude asked a maths question itself, outside the multiplication settings");
          this.turnOk = !this.interrupted;
          this.turnError = null;
        } else {
          const sub: string = m.subtype;
          const errs = "errors" in m && Array.isArray(m.errors) ? (m.errors as string[]).join("; ") : sub;
          if (this.interrupted) log("system", `turn stopped after the interrupt (${sub})`);
          else {
            log("error", `result ${sub}: ${errs}`);
            if (sub === "error_max_turns") this.speak(this.p.tired);
            else this.speak(this.p.wentWrong);
          }
        }
        this.busy = false;
        this.setState("idle");
        break;
      }
      case "rate_limit_event": {
        const info = m.rate_limit_info;
        this.rateLimit = { status: info.status, type: info.rateLimitType ?? null, utilization: info.utilization ?? null, resetsAt: info.resetsAt ? info.resetsAt * 1000 : null, at: Date.now() };
        log("system", `rate limit: ${info.status} ${info.rateLimitType ?? ""} ${info.utilization ?? ""}`);
        if (info.status === "rejected") {
          this.speak(this.p.needRest);
          this.emit({ type: "error", text: `Subscription limit reached (${info.rateLimitType ?? ""}), resets ${info.resetsAt ? new Date(info.resetsAt * 1000).toLocaleTimeString() : "?"}` });
        }
        break;
      }
      default:
        break;
    }
  }
}
