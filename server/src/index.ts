import { execFile } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { buildRoboServer, ROBO_SERVER } from "./agent/roboTools.js";
import { RoboSession } from "./agent/session.js";
import type { Health, UiCommand, UiEvent } from "./agent/events.js";
import { probeStudio } from "./studioProbe.js";
import { type Config, loadConfig, loadPrompt, ROOT, saveConfigPatch, savePrompt } from "./config.js";
import { HandsFree } from "./handsFree.js";
import { isStopCommand } from "./stopCommand.js";
import { Bedtime, localClock, parseHM, validTimeZone } from "./bedtime.js";
import { ClaudeLogin, claudeExe } from "./claudeLogin.js";
import { claudeEnv, tokenRefused } from "./agent/session.js";
import { PublishPermission } from "./publishPermission.js";
import { EnglishTrainer, isDontKnowEn, matchesPhrase, MAX_MISSES as EN_MAX_MISSES, type Phrase, type Question } from "./english.js";
import { type Fact, hasCommand, isDontKnow, lastNumber, MathTrainer, MAX_MISSES, parseTables } from "./math.js";
import { startHotkey } from "./hotkey.js";
import { minutes, phrases } from "./i18n.js";
import { log, recent } from "./log.js";
import type { ParentGate } from "./policy/canUseTool.js";
import { TtsCache } from "./speech/cache.js";
import { pcmToWav, transcribe } from "./speech/stt/deepgram.js";
import { DeepgramStream } from "./speech/stt/deepgramStream.js";
import { applyUpdate, checkForUpdate, currentVersion, getStatus, relaunch } from "./update.js";
import { synthesize } from "./speech/tts/elevenlabs.js";
import { ElevenStream, type TtsStreamFactory } from "./speech/tts/elevenlabsStream.js";
import { type FishConfig, FishStream, lookupFishVoice, parseVoiceIds, resolveFishVoice, synthesizeFish } from "./speech/tts/fish.js";
import { DailyStats } from "./stats.js";

let cfg: Config = loadConfig();
const getCfg = () => cfg;
const UI_DIR = path.join(ROOT, "ui");
const ttsCache = new TtsCache(path.join(ROOT, "workspace", "tts-cache"));
const stats = new DailyStats(path.join(cfg.claude.workspace, "stats.json"));
const math = new MathTrainer(path.join(cfg.claude.workspace, "math.json"));
const english = new EnglishTrainer(path.join(cfg.claude.workspace, "english.json"));
const publishPermission = new PublishPermission(path.join(cfg.claude.workspace, "publish.json"));
const lang = () => cfg.language.split("-")[0];
const P = () => phrases(cfg.language);

// ---------- WebSocket hub ----------
/**
 * stt: a recording from this client is in progress (Deepgram stream plus a copy of the chunks for the batch fallback).
 * handsFree: the recording is a phrase cut out of the open microphone, not a button press; rate: it is raw PCM at this sample rate.
 */
type Client = { ws: WebSocket; parent: boolean; stt?: { stream: DeepgramStream | null; chunks: Buffer[]; mime: string; test: boolean; bytes: number; startedAt: number; handsFree: boolean; rate?: number } };
const clients = new Set<Client>();

const hf = new HandsFree();

function broadcast(e: UiEvent, onlyParents = false) {
  if (e.type === "speak" || e.type === "notice") hf.said(e.text); // hands-free: Robo's own words heard back are not commands
  const data = JSON.stringify(e);
  const audio = e.type.startsWith("audio."); // the parent panel does not need audio chunks
  for (const c of clients) {
    if (onlyParents && !c.parent) continue;
    if (audio && c.parent) continue;
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(data);
  }
}

/** Fish Audio settings with the voice resolved: the parent's choice, else the first preset for the child's language. */
const fishCfg = (): FishConfig => ({ ...cfg.tts.fish, referenceId: resolveFishVoice(cfg.tts.fish, lang()) });

/** Streaming TTS is on for ElevenLabs and Fish Audio when a key is present. Otherwise speech goes sentence by sentence. */
const ttsStreamFactory: TtsStreamFactory = (h) => {
  if (cfg.tts.provider === "elevenlabs" && cfg.tts.elevenlabs.apiKey) return new ElevenStream(cfg.tts.elevenlabs, lang(), h);
  if (cfg.tts.provider === "fish" && cfg.tts.fish.apiKey) return new FishStream(fishCfg(), lang(), h);
  return null;
};

/** Batch synthesis for the current server-side provider (cached system phrases, streaming fallback). */
function synthesizeServer(text: string): Promise<Buffer> {
  if (cfg.tts.provider === "elevenlabs") return synthesize(cfg.tts.elevenlabs, text, lang());
  if (cfg.tts.provider === "fish") return synthesizeFish(fishCfg(), text, lang());
  throw new Error("server-side TTS is off");
}

// ---------- channel to the parent ----------
let askId = 0;
const pendingAsks = new Map<number, (ok: boolean, always: boolean) => void>();
const gate: ParentGate = {
  ask(question, timeoutMs, alwaysLabel) {
    const id = ++askId;
    const parents = [...clients].filter((c) => c.parent);
    if (parents.length === 0) return Promise.resolve(false);
    broadcast({ type: "parent.ask", id, question, ...(alwaysLabel ? { always: alwaysLabel } : {}) }, true);
    return new Promise<boolean | "always">((resolve) => {
      const t = setTimeout(() => { pendingAsks.delete(id); resolve(false); }, timeoutMs);
      pendingAsks.set(id, (ok, always) => { clearTimeout(t); pendingAsks.delete(id); resolve(ok && always && alwaysLabel ? "always" : ok); });
    });
  },
};

/** Alt+P to the Studio window via scripts/publish.ps1. Called from the panel button and from request_publish after the parent's yes. */
function runPublish(): Promise<string> {
  return new Promise((resolve, reject) => {
    if (process.platform !== "win32") { reject(new Error("Publishing works only on the Windows PC with Studio")); return; }
    const script = path.join(ROOT, "scripts", "publish.ps1");
    execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { timeout: 15_000, windowsHide: true }, (err, stdout) => {
      const out = String(stdout).trim();
      if (err) reject(new Error(out || err.message)); else resolve(out);
    });
  });
}

// ---------- hands-free mode ----------
// The page keeps the microphone open and sends every phrase it hears; hf (declared next to broadcast) decides whether the phrase is for Robo.
const pauseMs = () => Math.min(4000, Math.max(600, Number(cfg.handsFree.pauseMs) || 1500));
function handsFreeEvent(): UiEvent {
  return { type: "handsfree", on: !!cfg.handsFree.enabled, awake: hf.awake, pauseMs: pauseMs() };
}
function pushHandsFree() { broadcast(handsFreeEvent()); pushHealth(); }

// ---------- multiplication before a task ----------
// With the practice on, a task from the child waits behind a short quiz (see math.ts): Robo keeps the task,
// asks until the child has given perTask right answers, then starts it.
const mathTables = () => parseTables(cfg.math.tables);
const mathOn = () => !!cfg.math.enabled && mathTables().length > 0;
const mathPerTask = () => Math.min(10, Math.max(1, Math.round(Number(cfg.math.perTask) || 1)));
const mathBonusAfter = () => Math.max(0, Math.round(Number(cfg.math.bonusAfterRight) || 0));
type MathPhrase = "mathFirst" | "mathRightNext" | "mathWrongNext" | "mathAgain" | "mathDone" | "mathGiveUp";
function mathText(kind: MathPhrase, q: Fact | null, prev?: Fact): string {
  let t = P()[kind];
  if (q) t = t.replace("{a}", String(q.a)).replace("{b}", String(q.b));
  if (prev) t = t.replace("{pa}", String(prev.a)).replace("{pb}", String(prev.b)).replace("{pc}", String(prev.a * prev.b));
  return t.replace("{stars}", String(math.stars));
}
/** Numbers in Robo's last quiz phrase: a phrase that ends on one of them is Robo heard back, not an answer. */
let mathSaid = new Set<number>();
function sayMath(text: string) {
  mathSaid = new Set((text.match(/\d+/g) ?? []).map(Number));
  broadcast({ type: "speak", text, id: -1 });
}
// ---------- English phrases before a task ----------
// The same idea as the multiplication quiz (see english.ts): repeat-after-me for new phrases, translate for familiar ones.
// The meanings are Russian, so it runs only for a Russian-speaking child.
const englishOn = () => !!cfg.english?.enabled && lang() === "ru";
const englishPerTask = () => Math.min(10, Math.max(1, Math.round(Number(cfg.english?.perTask) || 2)));
const englishBonusAfter = () => Math.max(0, Math.round(Number(cfg.english?.bonusAfterRight) || 0));
type SpeakPart = { text: string; lang?: string };
/** The phrase as Robo says it inside a sentence: with a full stop, so the Russian after it starts a new sentence. */
const enSaid = (p: Phrase) => (/[.!?]$/.test(p.en) ? p.en : `${p.en}.`);
const enBare = (p: Phrase) => p.en.replace(/[.!?]+$/, "");
const enQuestion = (q: Question) => (q.mode === "repeat" ? P().enRepeat : P().enTranslate);
/**
 * A quiz line in parts: the English phrase is its own part with lang en-US, so browser voices say it with an
 * English voice (a Russian voice mangles "Hello"); a server voice gets the whole line at once.
 */
function englishLine(template: string, q: Question | null, prev?: Phrase): SpeakPart[] {
  const parts: SpeakPart[] = [];
  const re = /\{(en|pen)\}/g;
  let last = 0;
  const ru = (t: string) => t.replace("{ru}", q?.phrase.ru ?? "").replace("{stars}", String(english.stars));
  for (let m = re.exec(template); m; m = re.exec(template)) {
    parts.push({ text: ru(template.slice(last, m.index)) });
    const p = m[1] === "en" ? q?.phrase : prev;
    if (p) parts.push({ text: m[1] === "en" ? enSaid(p) : enBare(p), lang: "en-US" });
    last = m.index + m[0].length;
  }
  parts.push({ text: ru(template.slice(last)) });
  // "Правильно так: {pen}. Повтори…" leaves the "." after the phrase at the start of the next part: it joins the phrase.
  const out: SpeakPart[] = [];
  for (const x of parts.map((y) => ({ ...y, text: y.text.trim() })).filter((y) => y.text)) {
    const lead = /^([.,!?»]+)\s*/.exec(x.text);
    if (lead && out.length) { out[out.length - 1].text += lead[1]; x.text = x.text.slice(lead[0].length); }
    if (x.text) out.push(x);
  }
  return out;
}
function sayEnglish(parts: SpeakPart[]) {
  mathSaid = new Set();
  broadcast({ type: "speak", text: parts.map((x) => x.text).join(" "), parts, id: -1 });
}
const englishBonusNote = () => `The child has just reached another ${englishBonusAfter()} right answers in the English practice. As the bonus, add one small fun surprise to the game near where the child is building (for example a golden star statue, a little fountain of sparkles or a treasure chest), at most 20 parts, and say in one short sentence that this is the bonus for the English. Then do the child's task as usual.`;

/** With both practices on, tasks take turns between them. */
let lastPractice: "math" | "english" | null = null;
function nextPractice(): "math" | "english" | null {
  const on = [mathOn() && "math", englishOn() && "english"].filter(Boolean) as ("math" | "english")[];
  if (on.length < 2) return on[0] ?? null;
  return lastPractice === "math" ? "english" : "math";
}
const practiceOpen = () => math.expectsAnswer || english.expectsAnswer;
function cancelPractice() { math.cancel(); english.cancel(); }

const mathBonusNote = () => `The child has just reached another ${mathBonusAfter()} right answers in the multiplication quiz. As the bonus, add one small fun surprise to the game near where the child is building (for example a golden star statue, a little fountain of sparkles or a treasure chest), at most 20 parts, and say in one short sentence that this is the bonus for the right answers. Then do the child's task as usual.`;

const session = new RoboSession(getCfg, (e) => {
  if (e.type === "notice") log("robo", e.text);
  broadcast(e);
  // A refused long-lived token is left out from now on (session.ts): Health shows which sign-in is really used.
  if (e.type === "error" && tokenRefused(cfg.claude.oauthToken)) void checkClaudeAuth().then(pushHealth);
  if (e.type === "state" && e.state === "idle") bedtimeTick(); // the reply is done: good night now if it is bedtime
  if (e.type === "state" && e.state === "idle") hf.touch(); // the quiet-time countdown starts when Robo finishes, not when the child asked
  if (e.type === "state" && e.state === "idle") stats.syncUsage(session.usage); // a request finished: add it to today's counters
  if (e.type === "studio" || (e.type === "state" && e.state === "idle")) pushHealth(); // init arrived, or a request finished: usage and model changed
}, gate, ttsStreamFactory, {
  [ROBO_SERVER]: buildRoboServer(gate, {
    publish: runPublish,
    notice: (t) => { log("robo", t); broadcast({ type: "notice", text: t }); },
    askParentPhrase: () => P().askParent,
    publishAllowed: () => publishPermission.allowed,
    allowPublishing: () => { publishPermission.allow(); pushHealth(); },
  }),
});

function configEvent(): UiEvent {
  return {
    type: "config",
    stt: cfg.stt.provider,
    tts: cfg.tts.provider,
    hotkey: cfg.hotkey,
    language: cfg.language,
    ttsVoiceMatch: cfg.tts.edge.voiceMatch,
  };
}

// ---------- health for the parent panel ----------
const health: Health = {
  claude: null, claudeError: null, studioLauncher: null, studio: null, studioSession: null, browser: null, sttError: null, sttTest: null,
  sttProvider: cfg.stt.provider, ttsProvider: cfg.tts.provider, ttsVoicePinned: true, ttsError: null, ttsTest: null,
  model: null, configuredModel: null, usage: { requests: 0, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, last: null }, rateLimit: null,
  play: { startedAt: null, breakUntil: null, onBreak: false, maxMinutes: cfg.session.maxMinutes, breakMinutes: cfg.session.breakMinutes },
  handsFree: { on: false, awake: false },
  math: null,
  english: null,
  bedtime: null,
  days: [],
  publishAllowed: null,
};

function ttsHint(code: string, voice: string | null): string {
  if (/no-start|ended-without-start/.test(code)) return `The voice "${voice ?? "?"}" never started. Edge "Online (Natural)" voices need internet; Robo skips a failed voice and tries the next one. If every voice fails, restart the Robo window, or pick ElevenLabs below.`;
  if (/network|synthesis-failed|synthesis-unavailable/.test(code)) return "The neural voice could not be fetched (internet or Microsoft service). Robo tries another voice of the same language; otherwise pick ElevenLabs below.";
  if (/not-allowed|NotAllowedError/.test(code)) return "Audio is blocked in the Robo window until someone clicks in it once. Click the big button once, then test again.";
  if (/unsupported/.test(code)) return "This browser has no speech output. Open Robo in Microsoft Edge.";
  if (/tts 5\d\d|tts 4\d\d/.test(code)) return "The speech service request failed. Check the key, the voice ID and the credit balance below.";
  return "Check the Windows volume and output device, and that the Robo window is not muted.";
}

const STT_HINTS: Record<string, string> = {
  network: "Edge could not reach Microsoft's speech service. Windows Settings -> Privacy & security -> Speech -> turn on \"Online speech recognition\", check the internet connection, or switch recognition to Deepgram below.",
  "language-not-supported": "Edge cannot recognize this language on this PC. Switch recognition to Deepgram below.",
  "not-allowed": "The microphone is blocked for the Robo window. Click the lock icon at the top of the Robo window and allow the microphone.",
  "audio-capture": "No microphone found. Plug one in and start Robo again.",
  unsupported: "This browser has no speech recognition. Open Robo in Microsoft Edge.",
  "no-audio": "The Robo window recorded no sound at all, so Deepgram got nothing to recognize. Robo takes the microphone again on the next press. If it repeats: check that the microphone is plugged in and picked in Windows Settings -> Sound -> Input, then close the Robo window and start it from the desktop shortcut.",
  "audio-suspended": "Hands-free listening waits for one click in the Robo window. Click the window once, or start Robo from the desktop shortcut.",
};

/** Fish Audio with neither a chosen voice nor a preset for the language has no reference voice: the timbre can differ between replies. */
function voicePinned(): boolean {
  return cfg.tts.provider !== "fish" || !!fishCfg().referenceId;
}

function healthSnapshot(): Health {
  return {
    ...health,
    studioLauncher: process.platform === "win32" ? fs.existsSync(cfg.roblox.mcpBat) : null,
    studioSession: session.studio,
    publishAllowed: publishPermission.allowedAt ? { at: publishPermission.allowedAt } : null,
    sttProvider: cfg.stt.provider,
    ttsProvider: cfg.tts.provider,
    ttsVoicePinned: voicePinned(),
    model: session.model,
    claudeError: session.lastError,
    configuredModel: cfg.claude.model,
    usage: session.usage,
    rateLimit: session.lastRateLimit,
    play: { startedAt: play.startedAt, breakUntil: play.breakUntil, onBreak: play.onBreak, maxMinutes: cfg.session.maxMinutes, breakMinutes: cfg.session.breakMinutes },
    handsFree: { on: !!cfg.handsFree.enabled, awake: hf.awake },
    math: mathOn() ? math.progress(mathTables()) : null,
    english: englishOn() ? english.progress() : null,
    bedtime: cfg.bedtime.enabled ? {
      local: localClock(realNow(), cfg.bedtime.timeZone).hm, timeZone: cfg.bedtime.timeZone || "PC time zone",
      warnAt: cfg.bedtime.warnAt, at: cfg.bedtime.at, wakeAt: cfg.bedtime.wakeAt, clockOffsetSec: Math.round(clockOffset / 1000),
      tonight: play.onBreak && play.bedtime ? "sleeping" : null,
    } : null,
    days: stats.recent(14),
  };
}
function pushHealth() { broadcast({ type: "parent.health", health: healthSnapshot() }, true); }

/** `claude auth status` prints JSON; exit code 1 when not signed in, so read stdout from the error too. */
function checkClaudeAuth(): Promise<void> {
  const exe = claudeExe(cfg.claude.executable, ROOT);
  return new Promise((resolve) => {
    execFile(exe, ["auth", "status"], { timeout: 15_000, windowsHide: true, env: claudeEnv(cfg.claude.oauthToken) }, (err, stdout) => {
      try {
        const j = JSON.parse(String(stdout).replace(/^﻿/, "")) as { loggedIn?: boolean; authMethod?: string };
        health.claude = { loggedIn: !!j.loggedIn, method: (j.authMethod === "oauth_token" ? "long-lived token" : String(j.authMethod ?? "")) + (tokenRefused(cfg.claude.oauthToken) ? "; the saved long-lived token was refused, make a new one" : "") };
        // Signed in again (PowerShell, the panel, a token): an old "signed out" from a failed reply must not keep asking for a sign-in.
        // Not with the token: "auth status" says signed in for any token without checking it, so its refusal must stay visible.
        if (j.loggedIn && j.authMethod !== "oauth_token" && session.lastError?.kind === "login") { session.clearError(); log("system", "Claude is signed in again: the old sign-in error is cleared"); }
      } catch {
        health.claude = { loggedIn: false, method: err ? `cannot run ${exe}` : "unknown" };
      }
      resolve();
    });
  });
}

// ---------- Claude sign-in from the panel ----------
const claudeLogin = new ClaudeLogin(() => claudeExe(cfg.claude.executable, ROOT), (e) => {
  broadcast({ type: "parent.claude.login", ...e }, true);
  if (e.stage === "failed") log("error", `Claude sign-in failed: ${e.message ?? ""}`);
  if (e.stage === "link" && e.message) log("system", `Claude sign-in: Claude says ${e.message}`);
  if (e.stage === "done") void afterClaudeLogin();
}, (token) => {
  // From "Get a one-year token": kept in config.json only, never logged.
  cfg = saveConfigPatch({ claude: { oauthToken: token } });
  // The length shows whether it arrived whole (about 108 characters); the token itself never goes to the log.
  log("parent", `one-year Claude token received from the panel and saved (${token.length} characters)`);
  for (const c of clients) if (c.parent) c.ws.send(JSON.stringify({ type: "parent.config", config: redact(cfg) }));
});
async function afterClaudeLogin() {
  await checkClaudeAuth();
  log("parent", `Claude sign-in from the panel: ${health.claude?.loggedIn ? `signed in (${health.claude.method})` : "the CLI finished but still reports not signed in"}`);
  if (health.claude?.loggedIn) {
    session.clearError();
    if (!session.isBusy) await session.start(); // a fresh Claude process picks the new sign-in up
  }
  pushHealth();
}

let studioTimer: NodeJS.Timeout | null = null;
async function refreshStudio(): Promise<void> {
  const r = await probeStudio(cfg);
  const was = health.studio?.connected;
  health.studio = { ...r, at: Date.now() };
  if (was !== r.connected) log("system", `Studio probe: ${r.connected ? "connected" : "not connected"} (${r.detail})`);
  if (session.studio === null) broadcast({ type: "studio", connected: r.connected });
  pushHealth();
}
/** Probe at start, then every minute until Studio shows up (the parent may enable MCP later). */
function scheduleStudioProbe() {
  if (studioTimer) clearInterval(studioTimer);
  studioTimer = setInterval(() => { if (!health.studio?.connected && !session.isBusy) void refreshStudio(); }, 60_000);
}

/** Drops redacted "***" values so saving the panel never overwrites a stored key with asterisks. */
function stripRedacted(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === "***") continue;
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? stripRedacted(v as Record<string, unknown>) : v;
  }
  return out;
}

// ---------- play timer ----------
// The play time counts from the child's first command of a sitting, not from the server start
// (the server often runs for hours before the child sits down). After maxMinutes Robo takes a break:
// the page shows a countdown and the button is off; after breakMinutes (or the parent's Continue)
// a new sitting begins. The Claude session stays alive, so the game is not forgotten.
const play = { startedAt: null as number | null, breakUntil: null as number | null, onBreak: false, bedtime: false };

function breakEvent(): UiEvent {
  return { type: "break", on: play.onBreak, until: play.breakUntil, reason: play.bedtime ? "bedtime" : "play" };
}

// ---------- bedtime ----------
// clockOffset: how far the PC clock is from the real time, from the Date header of an HTTPS answer.
// The child's PC may be set to the wrong zone or drift; bedtime goes by the real time in the family's zone.
let clockOffset = 0;
const realNow = () => Date.now() + clockOffset;
async function syncClock() {
  try {
    const t0 = Date.now();
    const res = await fetch("https://www.google.com/generate_204", { method: "HEAD", signal: AbortSignal.timeout(8000) });
    const date = Date.parse(res.headers.get("date") ?? "");
    if (!Number.isFinite(date)) return;
    const off = date + 500 - (t0 + Date.now()) / 2; // the header has whole seconds: aim at the middle of that second
    const was = clockOffset;
    clockOffset = Math.abs(off) > 60_000 ? off : 0;  // under a minute is not worth correcting
    if (Math.abs(clockOffset - was) > 60_000) log("system", `the PC clock is off by ${Math.round(off / 1000)} s; bedtime uses the corrected time`);
  } catch {}
}
const bedtime = new Bedtime();
let bedDueSince: number | null = null; // bedtime came while Robo was busy: it says good night when the task is done

function startBedtime(msUntilWake: number) {
  bedDueSince = null;
  bedtime.markSlept(cfg.bedtime, realNow());
  play.onBreak = true;
  play.bedtime = true;
  play.breakUntil = Date.now() + msUntilWake;
  play.startedAt = null;
  cancelPractice();
  hf.sleep();
  broadcast(handsFreeEvent());
  log("system", `bedtime: good night until ${cfg.bedtime.wakeAt} (${localClock(realNow(), cfg.bedtime.timeZone).hm} local time)`);
  broadcast({ type: "speak", text: P().bedNow, id: -1 });
  broadcast(breakEvent());
  pushHealth();
}

/**
 * Runs every 10 s, when a reply ends, and before a new command. At bedtime Robo finishes the task in
 * progress and says good night right after it; a new command after bedtime gets good night instead.
 * A task still running 15 minutes after bedtime is stopped. Returns true when Robo is (now) in bed.
 */
function bedtimeTick(): boolean {
  if (play.onBreak && play.bedtime) return true;
  const ev = bedtime.check(cfg.bedtime, realNow());
  if (!ev) { bedDueSince = null; return false; }
  if (ev.kind === "warn") {
    bedtime.markWarned(cfg.bedtime, realNow());
    if (play.onBreak) return false;
    log("system", `bedtime: warning, ${ev.minutesLeft} min left`);
    broadcast({ type: "speak", text: P().bedWarn.replace("{min}", minutes(ev.minutesLeft, P())), id: -1 });
    return false;
  }
  if (session.isBusy) {
    if (bedDueSince === null) { bedDueSince = Date.now(); log("system", "bedtime: waiting for the current task to finish"); }
    if (Date.now() - bedDueSince < 15 * 60_000) return false;
    void session.interrupt();
  }
  startBedtime(ev.msUntilWake);
  return true;
}
setInterval(bedtimeTick, 10_000);

function startBreak(reason: string) {
  const min = cfg.session.breakMinutes;
  play.onBreak = true;
  play.bedtime = false;
  cancelPractice();
  hf.sleep();
  broadcast(handsFreeEvent());
  stats.breakStarted();
  play.breakUntil = min > 0 ? Date.now() + min * 60_000 : null;
  play.startedAt = null;
  log("system", `break started (${reason}): ${min > 0 ? `${min} min` : "until the parent presses Continue"}`);
  broadcast({ type: "speak", text: min > 0 ? P().breakStart.replace("{min}", minutes(min, P())) : P().sessionOver, id: -1 });
  broadcast(breakEvent());
  pushHealth();
}

function endBreak(reason: string) {
  const wasBedtime = play.bedtime;
  // The parent let the child go on after bedtime: no second good night this night.
  if (wasBedtime && reason !== "time is up") bedtime.allowTonight(cfg.bedtime, realNow());
  play.onBreak = false;
  play.bedtime = false;
  play.breakUntil = null;
  play.startedAt = null;
  log("system", `${wasBedtime ? "bedtime" : "break"} over (${reason})`);
  broadcast(breakEvent());
  // In the morning nobody is there to hear it; after a parent's Continue or a play break, say it.
  if (!(wasBedtime && reason === "time is up")) broadcast({ type: "speak", text: P().breakOver, id: -1 });
  pushHealth();
}

setInterval(() => {
  if (play.onBreak) {
    if (play.breakUntil !== null && Date.now() >= play.breakUntil) endBreak("time is up");
    return;
  }
  if (play.startedAt === null || cfg.session.maxMinutes <= 0) return;
  const minutes = (Date.now() - play.startedAt) / 60_000;
  // Wait for the current reply: a break in the middle of a build would leave the game half done.
  if (minutes >= cfg.session.maxMinutes && !session.isBusy && session.currentState !== "offline") startBreak("play time is up");
}, 5000);

// Hands-free: with no command for sleepAfterMin minutes Robo stops taking phrases as commands.
setInterval(() => {
  if (!cfg.handsFree.enabled || session.isBusy) return;
  if (hf.sleepIfIdle(Number(cfg.handsFree.sleepAfterMin) * 60_000)) {
    log("system", "hands-free: quiet for a while, Robo stopped listening");
    pushHandsFree();
  }
}, 5000);

/** The page showed "listening" for a phrase that led nowhere: put the real state back. */
function settleState() {
  if (!session.isBusy) broadcast({ type: "state", state: session.currentState === "listen" ? "idle" : session.currentState });
}

/**
 * The child said "stop" / "прекрати" / "останови стройку": stop whatever Robo is doing and say so.
 * Pressing the button already interrupts the work, so a stop said with the button finds Robo idle:
 * pressInterruptedAt tells that the press itself stopped a build a moment ago.
 */
let pressInterruptedAt = 0;
async function stopWork(text: string, talking = false) {
  const working = talking || session.isBusy || practiceOpen() || Date.now() - pressInterruptedAt < 60_000;
  pressInterruptedAt = 0;
  cancelPractice();
  log("child", text);
  if (session.isBusy) await session.interrupt();
  else broadcast({ type: "speak.cancel" }); // Robo may still be talking after its work is done: stop that too
  log("system", working ? "stopped by the child" : "the child said stop, nothing was running");
  broadcast({ type: "speak", text: working ? P().stopBuild : P().nothingToStop, id: -1 });
  broadcast({ type: "state", state: "idle" });
  if (hf.awake) hf.touch();
}

/**
 * A phrase from the open microphone. The wake and stop phrases are handled here; anything else
 * reaches Robo only while it is awake, and is dropped without a trace while it is asleep.
 */
async function onHeard(c: Client, raw: string, duringSpeech = false) {
  const text = raw.trim();
  if (!cfg.handsFree.enabled || play.onBreak || !text) { settleState(); return; }
  // "Stop, Robo" ends the conversation (below). A plain "stop" stops the work and keeps listening;
  // it is taken whether Robo is awake or not, as long as there is something to stop or Robo is awake.
  const sleepPhrase = hf.awake && hf.isSleepPhrase(text);
  if (!sleepPhrase && isStopCommand(text) && (session.isBusy || hf.awake || duringSpeech)) { await stopWork(text, duringSpeech); return; }
  // Said while Robo was talking: anything but a stop may be Robo's own voice coming back.
  if (duringSpeech && !sleepPhrase) { settleState(); return; }
  const a = hf.hear(text);
  switch (a.kind) {
    case "echo": {
      // A quiz answer often repeats Robo's question ("два умножить на три шесть") and so looks like echo.
      // It is the child when it ends on a number Robo did not just say: an echo ends on Robo's own numbers.
      const q = mathOn() ? math.quiz : null;
      const n = lastNumber(text);
      if (q && hf.awake && (isDontKnow(text) || (n !== null && !mathSaid.has(n)))) {
        await onCommand(c, { type: "utterance", text, handsFree: true });
        return;
      }
      // "Repeat after me": the child says what Robo just said. Robo's own echo is the whole long question;
      // the child's answer is about as short as the phrase.
      const eq = englishOn() ? english.quiz : null;
      if (eq && hf.awake && text.split(/\s+/).length <= eq.question.phrase.en.split(/\s+/).length + 1 && (isDontKnowEn(text) || matchesPhrase(text, eq.question.phrase))) {
        await onCommand(c, { type: "utterance", text, handsFree: true });
        return;
      }
      log("system", `hands-free: Robo heard itself, dropped: "${text}"`);
      break;
    }
    case "ignore":
      // Only half-matches are logged, so the parent can see why the wake phrase did not work.
      // The rest of what is said in the room is not written anywhere.
      if (a.nearMiss) log("system", `hands-free: not the wake phrase: "${text}"`);
      break;
    case "wake":
      log("system", `hands-free: woke up on "${text}"`);
      pushHandsFree();
      if (session.isBusy) break;
      if (a.rest.split(/\s+/).filter(Boolean).length >= 2) { await onCommand(c, { type: "utterance", text: a.rest, handsFree: true }); return; }
      broadcast({ type: "speak", text: P().handsFreeHello, id: -1 });
      break;
    case "sleep":
      log("system", `hands-free: stopped listening on "${text}"`);
      pushHandsFree();
      cancelPractice();
      if (session.isBusy) await session.interrupt();
      broadcast({ type: "speak", text: P().handsFreeBye, id: -1 });
      break;
    case "command":
      if (!session.isBusy) broadcast({ type: "caption", text: a.text }); // the child sees what Robo understood
      await onCommand(c, { type: "utterance", text: a.text, handsFree: true });
      return;
  }
  settleState();
}

/**
 * The child's phrase while the multiplication quiz is open. An answer is checked here without Claude:
 * right or wrong, then the next question, or after the last right answer the kept task goes to Claude.
 * A phrase with no number is not an answer: a new task replaces the kept one, and the question is repeated.
 */
async function onQuizPhrase(text: string) {
  const q = math.quiz;
  if (!q) return;
  if (hf.awake) hf.touch();
  log("child", text);
  // "Девять, а теперь построй замок": the answer, and a new task instead of the kept one.
  const newTask = !isDontKnow(text) && text.split(/\s+/).filter(Boolean).length >= 2 && hasCommand(text);
  const a = math.answer(text, mathTables(), mathPerTask(), mathBonusAfter());
  if (!a) {
    if (newTask) { math.replaceCommand(text); log("system", "multiplication: the child gave another task, kept instead of the first one"); }
    const miss = math.noAnswer();
    if (miss?.gaveUp) { log("system", "multiplication: no answer three times, starting the task anyway"); startAfterQuiz(mathText("mathGiveUp", null, miss.fact), miss.command, false); return; }
    sayMath(mathText("mathAgain", q.fact));
    broadcast({ type: "state", state: "idle" });
    return;
  }
  log("system", `multiplication: ${a.fact.a}x${a.fact.b}, answered ${a.given < 0 ? "\"don't know\"" : a.given}, ${a.right ? "right" : "wrong"}, ${a.quizRight} of ${mathPerTask()}${a.bonus ? ", bonus" : ""}`);
  if (!a.done) {
    if (newTask) math.replaceCommand(text);
    sayMath(mathText(a.right ? "mathRightNext" : "mathWrongNext", a.next, a.fact));
    broadcast({ type: "state", state: "idle" });
    pushHealth();
    return;
  }
  const task = newTask ? text : a.command;
  log("system", a.gaveUp ? `multiplication: ${MAX_MISSES} misses, starting the task anyway: ${task}` : `multiplication: done, star ${a.stars}; starting the task: ${task}`);
  startAfterQuiz(a.gaveUp ? mathText("mathGiveUp", null, a.fact) : mathText("mathDone", null), task, a.bonus);
}

/** The quiz is over: say the closing line and hand the kept task to Claude. */
function startAfterQuiz(line: string, task: string, bonus: boolean) {
  sayMath(line);
  handOver(task, bonus ? mathBonusNote() : "");
}
function handOver(task: string, note: string) {
  pushHealth();
  if (session.studio === false) {
    broadcast({ type: "speak", text: P().openStudio, id: -1 });
    broadcast({ type: "state", state: "idle" });
    return;
  }
  if (!session.say(task, "child", true, note)) broadcast({ type: "speak", text: P().waitBuilding, id: -1 });
}

/**
 * The child's phrase while the English quiz is open. Checked here without Claude (english.ts matchesPhrase).
 * A long phrase that is not the answer is another task: it replaces the kept one and the question is repeated.
 */
async function onEnglishPhrase(text: string) {
  const q = english.quiz;
  if (!q) return;
  if (hf.awake) hf.touch();
  log("child", text);
  const phraseWords = q.question.phrase.en.split(/\s+/).length;
  const long = text.split(/\s+/).filter(Boolean).length >= Math.max(4, phraseWords + 3);
  if (long && !isDontKnowEn(text) && !matchesPhrase(text, q.question.phrase)) {
    english.replaceCommand(text);
    log("system", "english: the child gave another task, kept instead of the first one");
    const miss = english.noAnswer();
    if (miss?.gaveUp) {
      log("system", `english: no answer ${EN_MAX_MISSES} times, starting the task anyway`);
      sayEnglish(englishLine(P().enGiveUp, null, miss.question.phrase));
      handOver(miss.command, "");
      return;
    }
    sayEnglish(englishLine(`${P().enAgain} ${enQuestion(q.question)}`, q.question));
    broadcast({ type: "state", state: "idle" });
    return;
  }
  const a = english.answer(text, englishPerTask(), englishBonusAfter());
  if (!a) return;
  log("system", `english: "${a.question.phrase.en}" (${a.question.mode}), ${a.right ? "right" : "wrong"}, ${a.quizRight} of ${englishPerTask()}${a.bonus ? ", bonus" : ""}`);
  if (!a.done && a.next) {
    const lead = a.right ? P().enRight : P().enWrong;
    sayEnglish(englishLine(`${lead} ${enQuestion(a.next)}`, a.next, a.question.phrase));
    broadcast({ type: "state", state: "idle" });
    pushHealth();
    return;
  }
  log("system", a.gaveUp ? `english: ${EN_MAX_MISSES} misses, starting the task anyway: ${a.command}` : `english: done, star ${a.stars}; starting the task: ${a.command}`);
  sayEnglish(englishLine(a.gaveUp ? P().enGiveUp : `${P().enRight} ${P().enDone}`, null, a.question.phrase));
  handOver(a.command, a.bonus ? englishBonusNote() : "");
}

// ---------- command handling ----------
async function onCommand(c: Client, cmd: UiCommand) {
  switch (cmd.type) {
    case "ptt.down":
      if (play.onBreak) return;
      if (session.isBusy) { pressInterruptedAt = Date.now(); await session.interrupt(); }
      broadcast({ type: "state", state: "listen" });
      break;
    case "ptt.up":
      if (!session.isBusy) broadcast({ type: "state", state: session.currentState === "listen" ? "idle" : session.currentState });
      break;
    case "utterance": {
      const text = cmd.text.trim();
      if (bedtimeTick()) { log("system", "bedtime, utterance dropped: " + text); return; }
      if (play.onBreak) { log("system", "on a break, utterance dropped: " + text); return; }
      // "Stop" / "прекрати" / "останови стройку": with the button, or a hands-free phrase that got this far.
      if (isStopCommand(text)) { await stopWork(text); return; }
      if (cmd.handsFree) {
        // From the open microphone: nobody pressed anything, so a stray word or a phrase said
        // while Robo is busy is dropped silently instead of answered with "say it again".
        if (session.isBusy) return;
      }
      // The multiplication quiz is open: this phrase is the answer (or another task, kept for after the quiz).
      if (mathOn() && math.expectsAnswer && !session.isBusy) { await onQuizPhrase(text); return; }
      if (englishOn() && english.expectsAnswer && !session.isBusy) { await onEnglishPhrase(text); return; }
      if (cmd.handsFree && text.split(/\s+/).length < 2) { settleState(); return; }
      if (play.startedAt === null) { play.startedAt = Date.now(); pushHealth(); }
      stats.command();
      if (hf.awake) hf.touch();
      if (text.split(/\s+/).length < 2) {
        broadcast({ type: "speak", text: P().notHeard, id: -1 });
        broadcast({ type: "state", state: "idle" });
        return;
      }
      if (session.studio === false) {
        broadcast({ type: "speak", text: P().openStudio, id: -1 });
        broadcast({ type: "state", state: "idle" });
        log("system", "Studio not connected, utterance dropped: " + text);
        return;
      }
      // Multiplication first: Robo keeps the task and asks; the task starts after the quiz (onQuizPhrase).
      // Not when Robo's last reply asked the child something: the phrase answers it, it is the same task
      // made clearer, and a quiz there sent the child round in circles (2026-12-25).
      const practice = nextPractice();
      if (practice && session.lastReplyAsked) log("system", "practice: no quiz, the child answers Robo's question");
      if (practice === "english" && !session.isBusy && !session.lastReplyAsked) {
        const qn = english.start(text);
        if (qn) {
          lastPractice = "english";
          log("child", text);
          log("system", `english: the task waits for ${englishPerTask()} right answers; asked "${qn.phrase.en}" (${qn.mode})`);
          sayEnglish(englishLine(`${P().enFirst} ${enQuestion(qn)}`, qn));
          broadcast({ type: "state", state: "idle" });
          pushHealth();
          break;
        }
      }
      if (practice === "math" && !session.isBusy && !session.lastReplyAsked) {
        const f = math.start(text, mathTables());
        if (f) {
          lastPractice = "math";
          log("child", text);
          log("system", `multiplication: the task waits for ${mathPerTask()} right answers (tables ${mathTables().join(", ")}); asked ${f.a}x${f.b}`);
          sayMath(mathText("mathFirst", f));
          broadcast({ type: "state", state: "idle" });
          pushHealth();
          break;
        }
      }
      // Hands-free: no spoken "let me think": the face shows it, and one more phrase in the room is one more thing to hear back.
      if (!session.say(text, "child", !!cmd.handsFree)) { broadcast({ type: "speak", text: P().waitBuilding, id: -1 }); break; }
      break;
    }
    case "heard":
      await onHeard(c, cmd.text, !!cmd.duringSpeech);
      break;
    case "stop":
      cancelPractice();
      await session.interrupt();
      break;
    case "diag": {
      // Self-check from the page: one summary line plus hints when the chosen providers cannot work.
      const l = lang();
      const neural = cmd.voices.filter((v) => new RegExp(cfg.tts.edge.voiceMatch || ".", "i").test(v));
      health.browser = `speech recognition ${cmd.speechRecognition ? "yes" : "no"}, recorder ${cmd.mediaRecorder ? "yes" : "no"}, streaming audio ${cmd.mse ? "yes" : "no"}, voices for ${l}: ${cmd.voices.length} of ${cmd.voicesTotal}${neural.length ? ` (neural: ${neural.join(", ")})` : ""}`;
      log("system", `browser check: ${health.browser}`);
      pushHealth();
      if (!cmd.speechRecognition && cfg.stt.provider === "webspeech") log("error", "the browser has no speech recognition: open Robo in Microsoft Edge, or put a Deepgram key into config.json and pick Deepgram in the parent panel");
      if (cfg.tts.provider === "edge" && cmd.voices.length === 0) log("error", `no browser voice for ${l}: add the language voice in Windows settings, or put an ElevenLabs key into config.json and pick ElevenLabs in the parent panel`);
      else if (cfg.tts.provider === "edge" && neural.length === 0) log("system", `no neural "Online (Natural)" voice for ${l}; using ${cmd.voices[0]}. Edge neural voices need internet.`);
      if (cfg.stt.provider === "deepgram" && !cmd.mediaRecorder) log("error", "the browser cannot record audio; Deepgram will not work here");
      break;
    }
    case "stt.error": {
      const hint = STT_HINTS[cmd.code] ?? "Unknown recognition error. Try again or switch recognition to Deepgram below.";
      log("error", `browser STT: ${cmd.code}. ${hint}`);
      health.sttError = { code: cmd.code, hint, at: Date.now() };
      if ((cmd.code === "language-not-supported" || cmd.code === "network") && cfg.stt.deepgram.apiKey) {
        cfg = saveConfigPatch({ stt: { provider: "deepgram" } });
        broadcast(configEvent());
        log("system", "speech recognition switched to Deepgram");
      }
      if (cmd.handsFree) settleState(); // the open microphone failed on its own: nothing to answer
      else if (!session.isBusy) {
        broadcast({ type: "speak", text: P().notHeard, id: -1 });
        broadcast({ type: "state", state: "idle" });
      }
      pushHealth();
      break;
    }
    case "tts.error": {
      const hint = ttsHint(cmd.code, cmd.voice);
      log("error", `speech output (${cmd.voice ?? cfg.tts.provider}): ${cmd.code}. ${hint}`);
      health.ttsError = { code: cmd.code, voice: cmd.voice, hint, at: Date.now() };
      pushHealth();
      break;
    }
    case "tts.result":
      health.ttsTest = { ok: cmd.ok, voice: cmd.voice, ms: cmd.ms, error: cmd.error, at: Date.now() };
      if (cmd.ok) health.ttsError = null;
      log("system", `voice test: ${cmd.ok ? "spoke" : "failed"} with ${cmd.voice ?? "?"} in ${cmd.ms} ms${cmd.error ? ` (${cmd.error})` : ""}`);
      pushHealth();
      break;
    case "stt.result":
      // Recognition test from the parent panel: show it, never send it to Claude.
      health.sttTest = { text: cmd.text, at: Date.now() };
      health.sttError = null;
      log("system", `recognition test heard: "${cmd.text}"`);
      pushHealth();
      break;
    case "audio.start": {
      // Plan B: the button recording is recognized on the server. The Deepgram stream opens right away and
      // chunks go out as they are recorded; a copy of the chunks stays for a batch request if the stream breaks.
      c.stt?.stream?.abort();
      const handsFree = !!cmd.handsFree;
      const rate = typeof cmd.rate === "number" && cmd.rate >= 8000 && cmd.rate <= 48000 ? Math.round(cmd.rate) : undefined;
      const stt: NonNullable<Client["stt"]> = { stream: null, chunks: [], mime: cmd.mime, test: !!cmd.test, bytes: 0, startedAt: Date.now(), handsFree, rate };
      if (handsFree) {
        // A phrase from the open microphone is recognized whole at audio.stop (see deepgram.ts for why not as a stream).
      } else if (cfg.stt.deepgram.apiKey) {
        // Raw PCM from the page (audio/l16 with a rate) since 2026-12-26; webm/opus from MediaRecorder as the page's fallback.
        stt.stream = new DeepgramStream(cfg.stt.deepgram, lang(), {
          onCaption: (text) => { if (text) broadcast({ type: "caption", text }); },
          onError: (e) => log("error", `Deepgram stream: ${e.message}; recognizing the whole recording instead`),
        }, undefined, cmd.mime === "audio/l16" ? rate : undefined);
      } else {
        log("error", "Deepgram is selected but config.json has no key");
      }
      c.stt = stt;
      break;
    }
    case "audio.cancel":
      c.stt?.stream?.abort();
      c.stt = undefined;
      settleState();
      break;
    case "audio.stop": {
      const stt = c.stt;
      c.stt = undefined;
      if (!stt) return;
      let text = "";
      try {
        if (stt.stream) text = await stt.stream.finish();
        if (stt.handsFree) {
          if (stt.rate && stt.chunks.length && cfg.stt.deepgram.apiKey) text = await transcribe(cfg.stt.deepgram, pcmToWav(Buffer.concat(stt.chunks), stt.rate), "audio/wav", lang(), P().name);
        } else if (stt.chunks.length && (stt.stream?.failed || (!text && stt.stream?.audioSeconds === 0))) {
          // The stream broke, or Deepgram took the stream but heard 0 seconds of it: try the whole recording once more.
          // If the audio itself is broken this fails with Deepgram's own reason, which goes to Health.
          text = stt.mime === "audio/l16" && stt.rate
            ? await transcribe(cfg.stt.deepgram, pcmToWav(Buffer.concat(stt.chunks), stt.rate), "audio/wav", lang())
            : await transcribe(cfg.stt.deepgram, Buffer.concat(stt.chunks), stt.mime, lang());
        }
      } catch (e) {
        log("error", `Deepgram: ${String(e)}`);
        const msg = String((e as Error).message ?? e);
        // "corrupt or unsupported data" is what Deepgram says to a recording with no sound in it (checked 2026-12-26
        // with an empty file, a header-only webm and a webm without its header): the key is fine, the audio is not.
        const hint = /corrupt or unsupported/i.test(msg)
          ? `Deepgram got a recording it could not read (${stt.bytes} bytes${stt.mime === "audio/l16" && stt.rate ? `, ${(stt.bytes / 2 / stt.rate).toFixed(1)} s of sound` : `, ${stt.mime}`}): the sound from the microphone did not arrive whole. The key is fine. Robo takes the microphone again on the next press; if it repeats, close the Robo window and start it from the desktop shortcut.`
          : /\b40[13]\b/.test(msg) ? `Deepgram refused the key: ${msg.slice(0, 160)}. Check the key in the panel below.`
          : `Deepgram failed: ${msg.slice(0, 160)}. Check the internet connection on the child's PC.`;
        health.sttError = { code: "deepgram", hint, at: Date.now() };
        if (/corrupt or unsupported/i.test(msg)) c.ws.send(JSON.stringify({ type: "mic.renew" }));
        pushHealth();
      }
      // Hands-free phrases are not logged here: most of them are room talk that is not meant for Robo.
      if (stt.handsFree) { await onHeard(c, text, !!cmd.duringSpeech); break; }
      const seconds = ((Date.now() - stt.startedAt) / 1000).toFixed(1);
      const level = typeof cmd.level === "number" ? cmd.level : undefined;
      log("system", `recording: ${seconds}s, ${stt.bytes} bytes${stt.mime === "audio/l16" && stt.rate ? ` (${(stt.bytes / 2 / stt.rate).toFixed(1)} s of sound)` : ` (${stt.mime})`}${level !== undefined ? `, mic peak ${level.toFixed(2)}` : ""}${stt.stream?.audioSeconds != null ? `, Deepgram received ${stt.stream.audioSeconds.toFixed(1)}s` : ""}, text: "${text}"`);
      if (stt.test) {
        health.sttTest = { text, at: Date.now(), bytes: stt.bytes, level, audioSeconds: stt.stream?.audioSeconds ?? null };
        health.sttError = null;
        pushHealth();
      } else if (stt.bytes === 0) {
        // The page recorded nothing at all: the microphone is gone, not Deepgram. The page takes a fresh microphone on the next press.
        log("error", "the button recording came with no audio: the microphone stream on the child's PC is broken");
        health.sttError = { code: "no-audio", hint: STT_HINTS["no-audio"], at: Date.now() };
        pushHealth();
        await onCommand(c, { type: "utterance", text: "" });
      } else {
        await onCommand(c, { type: "utterance", text });
      }
      break;
    }
    // ----- parent -----
    case "parent.auth":
      c.parent = cmd.pin === cfg.parentPin;
      c.ws.send(JSON.stringify({ type: "parent.auth", ok: c.parent }));
      if (c.parent) {
        c.ws.send(JSON.stringify({ type: "parent.log", entries: recent() }));
        c.ws.send(JSON.stringify(configEvent()));
        c.ws.send(JSON.stringify({ type: "parent.update", status: getStatus() }));
        c.ws.send(JSON.stringify({ type: "parent.health", health: healthSnapshot() } satisfies UiEvent));
        if (claudeLogin.running && claudeLogin.state) c.ws.send(JSON.stringify({ type: "parent.claude.login", ...claudeLogin.state } satisfies UiEvent));
      }
      break;
    default:
      if (!c.parent) return;
      await onParentCommand(c, cmd);
  }
}

async function onParentCommand(c: Client, cmd: UiCommand) {
  switch (cmd.type) {
    case "parent.say":
      if (!session.say(cmd.text, "parent")) c.ws.send(JSON.stringify({ type: "error", text: "Robo is busy" }));
      break;
    case "parent.answer":
      pendingAsks.get(cmd.id)?.(cmd.ok, !!cmd.always);
      break;
    case "parent.reset":
      play.startedAt = null;
      if (publishPermission.allowed) { publishPermission.revoke(); log("parent", "new game: publishing asks you again"); pushHealth(); }
      if (play.onBreak) endBreak("new game");
      await session.start(true);
      broadcast({ type: "speak", text: P().newGame, id: -1 });
      break;
    case "parent.prompt.get":
      c.ws.send(JSON.stringify({ type: "parent.prompt", text: loadPrompt() }));
      break;
    case "parent.prompt.set":
      savePrompt(cmd.text);
      log("parent", "prompt updated, applies after \"New game\"");
      c.ws.send(JSON.stringify({ type: "parent.prompt", text: loadPrompt() }));
      break;
    case "parent.config.get":
      c.ws.send(JSON.stringify({ type: "parent.config", config: redact(cfg) }));
      break;
    case "parent.config.set": {
      const before = cfg;
      cfg = saveConfigPatch(stripRedacted(cmd.patch));
      scheduleUpdateChecks();
      broadcast(configEvent());
      if (!cfg.handsFree.enabled) hf.sleep();
      if (!mathOn()) math.cancel();
      if (!englishOn()) english.cancel();
      if (cfg.english?.enabled && lang() !== "ru") log("error", "English phrases are for a Russian-speaking child: set the child's language to Russian, or the practice stays off");
      if (cfg.bedtime.enabled) {
        const bad = [!validTimeZone(cfg.bedtime.timeZone) && `time zone "${cfg.bedtime.timeZone}" is unknown (use a name like Europe/Berlin); the PC's zone is used`, parseHM(cfg.bedtime.at) === null && `bedtime "${cfg.bedtime.at}" is not a time like 20:30`].filter(Boolean);
        for (const b of bad) log("error", `bedtime: ${b}`);
        if (bad.length) c.ws.send(JSON.stringify({ type: "error", text: `Bedtime: ${bad.join("; ")}` }));
      }
      broadcast(handsFreeEvent());
      c.ws.send(JSON.stringify({ type: "parent.config", config: redact(cfg) }));
      log("parent", `config changed: ${Object.keys(cmd.patch).join(", ")}`);
      // Model, language, the playtest rule and the saving rule live in the Claude session (model option, system prompt):
      // restart it with resume so the conversation continues.
      if (before.language !== cfg.language || before.claude.model !== cfg.claude.model || before.policy.playtest !== cfg.policy.playtest || !!before.policy.saveProgress !== !!cfg.policy.saveProgress) {
        if (session.isBusy) log("parent", "model/language change applies after the current reply: press \"New game\" or wait for the next idle restart");
        else { await session.start(); log("parent", `session restarted with model ${cfg.claude.model ?? "default"}, language ${cfg.language}`); }
      }
      pushHealth();
      break;
    }
    case "parent.claude.login.start":
      log("parent", cmd.mode === "token" ? "one-year Claude token requested from the panel" : "Claude sign-in started from the panel");
      void claudeLogin.start(cmd.mode === "token" ? "token" : "login");
      break;
    case "parent.claude.login.code":
      if (!claudeLogin.sendCode(cmd.code)) c.ws.send(JSON.stringify({ type: "parent.claude.login", stage: "failed", message: "No sign-in is running. Press Sign in to Claude first." } satisfies UiEvent));
      break;
    case "parent.claude.login.cancel":
      claudeLogin.cancel();
      break;
    case "parent.claude.token": {
      const token = cmd.token.replace(/\s+/g, "");
      if (token && /^sk-ant-oat\d*-/.test(token) && token.length < 80) { c.ws.send(JSON.stringify({ type: "error", text: "That token looks cut off: a whole one is about 100 characters. Copy all of it." })); break; }
      if (token && !/^sk-ant-oat\d*-/.test(token)) { c.ws.send(JSON.stringify({ type: "error", text: "That does not look like a token from claude setup-token (it starts with sk-ant-oat)." })); break; }
      cfg = saveConfigPatch({ claude: { oauthToken: token } });
      log("parent", token ? `long-lived Claude token saved (${token.length} characters)` : "long-lived Claude token removed, back to the stored sign-in");
      c.ws.send(JSON.stringify({ type: "parent.config", config: redact(cfg) }));
      await checkClaudeAuth();
      session.clearError();
      if (!session.isBusy) await session.start(); // a fresh Claude process picks the token up
      pushHealth();
      break;
    }
    case "parent.fish.voices.add": {
      const have = new Set((cfg.tts.fish.voices ?? []).map((v) => v.id));
      const ids = parseVoiceIds(cmd.text).filter((id) => !have.has(id));
      const found = await Promise.all(ids.map((id) => lookupFishVoice(id, lang(), cfg.tts.fish.apiKey)));
      const added = found.filter((v) => v !== null);
      const failed = ids.filter((_, i) => found[i] === null);
      if (added.length) cfg = saveConfigPatch({ tts: { fish: { voices: [...(cfg.tts.fish.voices ?? []), ...added] } } });
      log("parent", `Fish Audio voices: added ${added.map((v) => v.name).join(", ") || "none"}${failed.length ? `; not found: ${failed.join(", ")}` : ""}`);
      c.ws.send(JSON.stringify({ type: "parent.fish.result", added: added.map((v) => v.name), failed } satisfies UiEvent));
      c.ws.send(JSON.stringify({ type: "parent.config", config: redact(cfg) }));
      pushHealth();
      break;
    }
    case "parent.fish.voices.remove": {
      const left = (cfg.tts.fish.voices ?? []).filter((v) => v.id !== cmd.id);
      // The removed voice stops being the one in use too; otherwise it would stay chosen with no way to see it in the list.
      const patch = { voices: left, ...(cfg.tts.fish.referenceId === cmd.id ? { referenceId: "" } : {}) };
      cfg = saveConfigPatch({ tts: { fish: patch } });
      log("parent", `Fish Audio voices: removed ${cmd.id}`);
      c.ws.send(JSON.stringify({ type: "parent.config", config: redact(cfg) }));
      pushHealth();
      break;
    }
    case "parent.health.get":
      await checkClaudeAuth();
      await refreshStudio();
      break;
    case "parent.test.tts":
      broadcast({ type: "speak", text: P().voiceTest, id: -1, test: true });
      log("parent", "voice test");
      break;
    case "parent.test.stt":
      if (session.isBusy) { c.ws.send(JSON.stringify({ type: "error", text: "Robo is busy, try again in a moment" })); break; }
      broadcast({ type: "stt.test" });
      log("parent", "recognition test started on the child's page");
      break;
    case "parent.break":
      if (cmd.on && !play.onBreak) startBreak("parent");
      else if (!cmd.on && play.onBreak) endBreak("parent");
      break;
    case "parent.publish.revoke":
      publishPermission.revoke();
      log("parent", "publishing permission revoked: Robo asks before the next publish");
      pushHealth();
      break;
    case "parent.publish":
      try { log("parent", `publish: ${await runPublish()}. First time: finish the dialog in Studio (name, Create).`); }
      catch (e) { const msg = String((e as Error).message ?? e); log("error", `publish: ${msg}`); c.ws.send(JSON.stringify({ type: "error", text: `Publish failed: ${msg}` })); }
      break;
    case "parent.log.get":
      c.ws.send(JSON.stringify({ type: "parent.log", entries: recent() }));
      break;
    case "parent.update.check":
      broadcast({ type: "parent.update", status: await checkForUpdate() }, true);
      break;
    case "parent.update.apply":
      await doUpdate(true);
      break;
    default:
      break;
  }
}

// ---------- updates ----------
let updateTimer: NodeJS.Timeout | null = null;

async function doUpdate(force: boolean): Promise<void> {
  const st = getStatus();
  if (st.applying) return;
  if (!force && (session.isBusy || session.currentState === "listen")) { log("system", "update postponed: Robo is busy"); return; }
  // A restart kills "claude auth login", and the code the parent then pastes is from a dead sign-in.
  if (!force && claudeLogin.running) { log("system", "update postponed: a Claude sign-in is in progress"); return; }
  broadcast({ type: "parent.update", status: { ...st, applying: true } }, true);
  const changed = await applyUpdate();
  broadcast({ type: "parent.update", status: getStatus() }, true);
  if (!changed) return;
  broadcast({ type: "speak", text: P().updating, id: -1 });
  broadcast({ type: "state", state: "offline" });
  await session.stop();
  wss.close();
  server.close(() => relaunch());
  setTimeout(relaunch, 3000); // in case close() hangs on live connections
}

function scheduleUpdateChecks() {
  if (updateTimer) clearInterval(updateTimer);
  const min = cfg.update?.checkIntervalMin ?? 0;
  if (min <= 0) return;
  updateTimer = setInterval(async () => {
    const st = await checkForUpdate();
    if (st.available) {
      broadcast({ type: "parent.update", status: st }, true);
      if (cfg.update.auto) await doUpdate(false);
    }
  }, min * 60_000);
}

function redact(c: Config): Config {
  const copy = JSON.parse(JSON.stringify(c)) as Config;
  if (copy.stt.deepgram.apiKey) copy.stt.deepgram.apiKey = "***";
  if (copy.tts.elevenlabs.apiKey) copy.tts.elevenlabs.apiKey = "***";
  if (copy.tts.fish.apiKey) copy.tts.fish.apiKey = "***";
  if (copy.claude.oauthToken) copy.claude.oauthToken = "***";
  copy.parentPin = "***";
  return copy;
}

// ---------- HTTP ----------
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".mp3": "audio/mpeg", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json" };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/api/tts" && req.method === "POST") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      try {
        const { text } = JSON.parse(body) as { text: string };
        const voice = cfg.tts.provider === "fish" ? fishCfg().referenceId : cfg.tts.elevenlabs.voiceId;
        const key = `${cfg.tts.provider}:${voice}:${lang()}:${text}`;
        let audio = ttsCache.get(key);
        if (!audio) {
          audio = await synthesizeServer(text);
          ttsCache.put(key, audio);
        }
        res.writeHead(200, { "content-type": "audio/mpeg", "cache-control": "no-store" });
        res.end(audio);
      } catch (e) {
        log("error", `TTS: ${String(e)}`);
        res.writeHead(500); res.end(String(e));
      }
    });
    return;
  }
  // "/parent/" and "/parent.html" too: a browser or a typed address often adds the slash, and a blank 404 looked like "the panel does not open".
  let file = url.pathname === "/" ? "/index.html" : /^\/parent(\/|\.html)?$/.test(url.pathname) ? "/parent.html" : url.pathname;
  file = path.normalize(file).replace(/^(\.\.[/\\])+/, "");
  const full = path.join(UI_DIR, file);
  if (!full.startsWith(UI_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": MIME[path.extname(full)] ?? "application/octet-stream", "cache-control": "no-store" });
  fs.createReadStream(full).pipe(res);
});

const wss = new WebSocketServer({ server });
wss.on("connection", (ws, req) => {
  const c: Client = { ws, parent: false };
  clients.add(c);
  ws.send(JSON.stringify({ type: "state", state: session.currentState } satisfies UiEvent));
  ws.send(JSON.stringify({ type: "studio", connected: session.studio ?? health.studio?.connected ?? false } satisfies UiEvent));
  ws.send(JSON.stringify(configEvent()));
  ws.send(JSON.stringify(handsFreeEvent()));
  if (play.onBreak) ws.send(JSON.stringify(breakEvent())); // a reloaded page shows the countdown again
  ws.on("message", (raw, isBinary) => {
    if (isBinary) {
      // A chunk of the button recording: to the Deepgram stream and to the fallback copy.
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.concat(raw as Buffer[]);
      if (c.stt && buf.length) { c.stt.chunks.push(buf); c.stt.bytes += buf.length; c.stt.stream?.send(buf); }
      return;
    }
    let cmd: UiCommand;
    try { cmd = JSON.parse(String(raw)) as UiCommand; } catch { return; }
    onCommand(c, cmd).catch((e) => log("error", `command ${cmd.type}: ${String(e)}`));
  });
  ws.on("close", () => { c.stt?.stream?.abort(); clients.delete(c); });
  log("system", `connection ${req.socket.remoteAddress}`);
});

// ---------- start ----------
server.listen(cfg.port, cfg.bindHost, async () => {
  log("system", `Robo is listening on http://localhost:${cfg.port}  (parent: /parent), version ${await currentVersion()}`);
  if (process.platform === "win32" && !process.env.ROBO_FAKE_STUDIO && !fs.existsSync(cfg.roblox.mcpBat)) {
    log("error", `Roblox Studio MCP launcher not found: ${cfg.roblox.mcpBat}. Install or update Roblox Studio, then enable "Studio as MCP server" in Assistant -> Manage MCP Servers.`);
  }
  if (!fs.existsSync(cfg.claude.executable) && !process.env.ROBO_FAKE_STUDIO) {
    log("system", `claude executable not at ${cfg.claude.executable}; the SDK will use its bundled one`);
  }
  await session.start();
  scheduleUpdateChecks();
  void syncClock();
  setInterval(() => void syncClock(), 30 * 60_000);
  // Recheck the sign-in now and then: Health shows the truth, and an old sign-in error clears once Claude is signed in again.
  setInterval(() => { void checkClaudeAuth().then(pushHealth); }, 15 * 60_000);
  void checkClaudeAuth().then(() => { if (health.claude && !health.claude.loggedIn) log("error", `Claude is not signed in (${health.claude.method}). On this PC, in PowerShell: & "$env:USERPROFILE\\.local\\bin\\claude.exe" auth login`); });
  void refreshStudio();
  scheduleStudioProbe();
  await startHotkey(cfg.hotkey, (down) => {
    broadcast({ type: "state", state: down ? "listen" : session.currentState });
    // The recording itself happens in the browser: the page listens for ptt events over WebSocket.
    for (const c of clients) if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify({ type: down ? "ptt.down" : "ptt.up" }));
  });
});

process.on("SIGINT", async () => { await session.stop(); process.exit(0); });
process.on("SIGTERM", async () => { await session.stop(); process.exit(0); });
