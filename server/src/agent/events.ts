import type { DayStats } from "../stats.js";
import { phrases } from "../i18n.js";

/** Events the server sends to the page. */
/** "break": the play time is used up; the page shows a countdown and the button is off. */
export type RoboState = "idle" | "listen" | "think" | "build" | "speak" | "offline" | "break";

export type UiEvent =
  | { type: "state"; state: RoboState }
  | { type: "caption"; text: string }
  /** The recording came with no readable sound: the page drops its microphone stream and opens a fresh one on the next press. */
  | { type: "mic.renew" }
  /** voiced: the audio for this sentence arrives separately as audio.* events; the page only shows the caption. */
  /** parts: the same text split by language (English quiz phrases), for browser voices; a server voice says text whole. */
  | { type: "speak"; text: string; id: number; voiced?: boolean; test?: boolean; parts?: { text: string; lang?: string }[] }
  | { type: "speak.cancel" }
  | { type: "audio.begin"; id: number }
  | { type: "audio.chunk"; id: number; dataBase64: string }
  | { type: "audio.end"; id: number }
  | { type: "tool"; name: string }
  | { type: "notice"; text: string }
  /** A break starts (until: epoch ms, null = until the parent presses Continue) or ends (until undefined, on: false). */
  /** reason "bedtime": good night until the morning; the page shows "see you tomorrow" instead of a countdown. */
  | { type: "break"; on: boolean; until: number | null; reason?: "play" | "bedtime" }
  | { type: "studio"; connected: boolean }
  | { type: "error"; text: string }
  | { type: "config"; stt: string; tts: string; hotkey: string; language: string; ttsVoiceMatch: string }
  /** The parent pressed "Test recognition": the child's page listens for a few seconds and reports back. */
  | { type: "stt.test" }
  /** Hands-free mode: on = the page keeps the microphone open; awake = phrases go to Robo; pauseMs ends a phrase. */
  | { type: "handsfree"; on: boolean; awake: boolean; pauseMs: number }
  | { type: "parent.ask"; id: number; question: string; always?: string }
  | { type: "parent.update"; status: unknown }
  | { type: "parent.health"; health: Health }
  | { type: "parent.log"; entries: unknown[] }
  /** Claude sign-in from the panel: the link to open, then whether it worked. */
  | { type: "parent.claude.login"; stage: "starting" | "link" | "checking" | "done" | "failed" | "cancelled"; url?: string; message?: string; mode?: "login" | "token" }
  /** Answer to parent.fish.voices.add: names that were added, IDs that were not found at Fish Audio. */
  | { type: "parent.fish.result"; added: string[]; failed: string[] };

/** What the parent panel shows as "Health": each item is plain data, the panel renders the words. */
export interface Health {
  /** The parent's standing yes to publishing the current game ("Allow this game"); null = Robo asks each time. */
  publishAllowed: { at: number } | null;
  /** Play timer: started at the first command of the sitting; break end (null = waits for the parent) while on a break. */
  play: { startedAt: number | null; breakUntil: number | null; onBreak: boolean; maxMinutes: number; breakMinutes: number };
  claude: { loggedIn: boolean; method: string } | null;
  /** The last request failed before Claude could answer (signed out, usage limit, unknown model); null after a good one. */
  claudeError: { kind: "login" | "limit" | "other"; text: string; at: number } | null;
  /** mcp.bat present; null outside Windows. */
  studioLauncher: boolean | null;
  /** Direct probe of the launcher (list_roblox_studios), refreshed at start and periodically. */
  studio: { connected: boolean; detail: string; at: number } | null;
  /** From the SDK init message; null until the first request. */
  studioSession: boolean | null;
  /** Summary of the last browser self-check. */
  browser: string | null;
  sttError: { code: string; hint: string; at: number } | null;
  /** bytes/level/audioSeconds are filled for server-side recognition (Deepgram); they tell a silent mic from a failed service. */
  sttTest: { text: string; at: number; bytes?: number; level?: number; audioSeconds?: number | null } | null;
  sttProvider: string;
  ttsProvider: string;
  /** false: Fish Audio is selected without a voice ID, so nothing pins the voice between replies. */
  ttsVoicePinned: boolean;
  ttsError: { code: string; voice: string | null; hint: string; at: number } | null;
  ttsTest: { ok: boolean; voice: string | null; ms: number; error: string | null; at: number } | null;
  /** Model reported by the SDK init message, and the one configured (null = Claude Code default). */
  model: string | null;
  configuredModel: string | null;
  usage: UsageTotals;
  rateLimit: { status: string; type: string | null; utilization: number | null; resetsAt: number | null; at: number } | null;
  /** Bedtime: null when off; the family's local time now, the times, and how far the PC clock was off. */
  bedtime: { local: string; timeZone: string; warnAt: string; at: string; wakeAt: string; clockOffsetSec: number; tonight: "warned" | "sleeping" | "allowed" | null } | null;
  /** Multiplication before tasks: null when off; stars (finished quizzes), right answers and, per table, facts learned out of total. */
  math: { stars: number; right: number; tables: { table: number; learned: number; total: number }[] } | null;
  /** English phrases before tasks: null when off; stars, right answers, phrases met and learned out of the list. */
  english: { stars: number; right: number; met: number; learned: number; total: number } | null;
  /** Hands-free mode: turned on in the panel, and whether Robo currently takes phrases as commands. */
  handsFree: { on: boolean; awake: boolean };
  /** Per-day counters (newest first) from workspace/stats.json: play time, commands, tokens. */
  days: DayStats[];
}

/** Token usage reported by the SDK result messages, summed since the server started. Cost is the list-price estimate the SDK reports. */
export interface UsageTotals {
  requests: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  last: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number; durationMs: number; turns: number; contextWindow: number | null; at: number } | null;
}

/** Commands the page sends to the server. */
export type UiCommand =
  | { type: "ptt.down" }
  | { type: "ptt.up" }
  /** handsFree: the phrase came from the open microphone, so a phrase Robo cannot use is dropped without a spoken reply. */
  | { type: "utterance"; text: string; handsFree?: boolean }
  /** Hands-free mode with browser recognition: a phrase the open microphone heard. The server decides whether it is for Robo. */
  /** duringSpeech: Robo was talking while this was said, so only a stop phrase is taken from it (the rest may be Robo's own voice). */
  | { type: "heard"; text: string; duringSpeech?: boolean }
  | { type: "stop" }
  | { type: "speak.done"; id: number }
  /** handsFree: the open microphone failed, nobody pressed anything; logged, never answered aloud. */
  | { type: "stt.error"; code: string; handsFree?: boolean }
  /**
   * The recording goes as binary WebSocket frames between audio.start and audio.stop.
   * handsFree: a phrase cut out of the open microphone by the page, recognized whole at audio.stop;
   * rate: its frames are raw 16-bit mono PCM at this sample rate.
   */
  | { type: "audio.start"; mime: string; test?: boolean; handsFree?: boolean; rate?: number }
  /** level: peak microphone amplitude 0..1 measured by the page during the recording. */
  | { type: "audio.stop"; level?: number; duringSpeech?: boolean }
  /** The page dropped the recording it started (a click or a cough, not speech). */
  | { type: "audio.cancel" }
  /** Result of a recognition test started from the parent panel; never goes to Claude. */
  | { type: "stt.result"; text: string }
  /** A browser or server utterance failed to play. */
  | { type: "tts.error"; code: string; voice: string | null }
  /** Result of "Test voice" from the parent panel. */
  | { type: "tts.result"; ok: boolean; voice: string | null; ms: number; error: string | null }
  /** Browser self-check sent once per page load: what the page can do for the configured language. */
  | { type: "diag"; speechRecognition: boolean; mediaRecorder: boolean; mse: boolean; voices: string[]; voicesTotal: number }
  | { type: "parent.auth"; pin: string }
  | { type: "parent.say"; text: string }
  | { type: "parent.answer"; id: number; ok: boolean; always?: boolean }
  | { type: "parent.reset" }
  | { type: "parent.prompt.get" }
  | { type: "parent.prompt.set"; text: string }
  | { type: "parent.config.get" }
  | { type: "parent.config.set"; patch: Record<string, unknown> }
  | { type: "parent.log.get" }
  | { type: "parent.update.check" }
  | { type: "parent.update.apply" }
  | { type: "parent.health.get" }
  | { type: "parent.test.tts" }
  | { type: "parent.test.stt" }
  /** Sends Alt+P to the Studio window (scripts/publish.ps1). A parent's action, never Claude's. */
  | { type: "parent.publish" }
  /** Takes back the standing "Allow this game": Robo asks before the next publish again. */
  | { type: "parent.publish.revoke" }
  /** Start a break now, or end the current one and let the child continue. */
  | { type: "parent.break"; on: boolean }
  /** The parent's own list of Fish Audio voices (kept in config.json): text holds IDs or links to voice pages. */
  | { type: "parent.fish.voices.add"; text: string }
  | { type: "parent.fish.voices.remove"; id: string }
  /** Claude sign-in from the panel instead of PowerShell: start it, send the code from claude.ai, or give up. */
  | { type: "parent.claude.login.start"; mode?: "login" | "token" }
  | { type: "parent.claude.login.code"; code: string }
  | { type: "parent.claude.login.cancel" }
  /** A long-lived token from `claude setup-token`; empty removes it. */
  | { type: "parent.claude.token"; token: string };

/** Cuts a text stream into sentences for speech. */
export class SentenceSplitter {
  private buf = "";
  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    // Sentence boundary: . ! ? … and a newline, followed by whitespace or the end.
    const re = /([^.!?…\n]*[.!?…]+["»)]?)(\s+|$)|([^\n]+)\n/g;
    let m: RegExpExecArray | null;
    let last = 0;
    while ((m = re.exec(this.buf)) !== null) {
      const s = (m[1] ?? m[3] ?? "").trim();
      if (m.index + m[0].length === this.buf.length && !/[.!?…\n]\s*$/.test(this.buf) && m[3] === undefined) break;
      if (s) out.push(s);
      last = m.index + m[0].length;
    }
    this.buf = this.buf.slice(last);
    return out;
  }
  flush(): string[] {
    const s = this.buf.trim();
    this.buf = "";
    return s ? [s] : [];
  }
}

/** Removes everything that must not be read aloud to a child. Replacement words depend on the language. */
export function cleanForSpeech(text: string, language = "en"): string {
  const p = phrases(language);
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/^#+\s*/gm, "")
    .replace(/\*\*|__|\*|_/g, "")
    .replace(/^\s*[-*]\s+/gm, "")
    .replace(/\[(.*?)\]\(.*?\)/g, "$1")
    .replace(/\bgame\.[A-Za-z0-9_.]+/g, p.objectWord)
    .replace(/\bmcp__[A-Za-z0-9_]+/g, p.toolWord)
    .replace(/\s{2,}/g, " ")
    .trim();
}
