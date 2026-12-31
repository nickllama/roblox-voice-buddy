import type { FishVoice } from "./speech/tts/fish.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, "..", "..");
const CONFIG_DIR = path.join(ROOT, "config");

export type SttProvider = "webspeech" | "deepgram" | "whisper";
export type TtsProvider = "edge" | "elevenlabs" | "fish" | "piper";

export interface Config {
  port: number;
  bindHost: string;
  parentPin: string;
  hotkey: string;
  /** BCP-47 tag of the child's language, e.g. "en-US" or "ru-RU". Drives STT, TTS, phrases and the prompt. */
  language: string;
  claude: {
    executable: string;
    workspace: string;
    model: string | null;
    maxTurns: number;
    /**
     * Optional long-lived token from `claude setup-token` (valid about a year), passed to Claude as
     * CLAUDE_CODE_OAUTH_TOKEN. It takes precedence over the stored sign-in, which can expire and then asks
     * for a new sign-in. Empty = use the stored sign-in. Kept only in the untracked config.json.
     */
    oauthToken: string;
  };
  roblox: { mcpBat: string; serverName: string };
  policy: {
    askBeforeDelete: boolean;
    askBeforeGenerate: boolean;
    allowUploadImage: boolean;
    /** false: Robo playtests only when the child asks to check the game (saves a minute or more per request). */
    playtest: boolean;
    /** true: Robo may write scripts that save player progress with DataStoreService (off by default, see docs/plan.md). */
    saveProgress: boolean;
  };
  stt: {
    provider: SttProvider;
    deepgram: { apiKey: string; model: string };
  };
  tts: {
    provider: TtsProvider;
    elevenlabs: { apiKey: string; voiceId: string; model: string };
    /**
     * Fish Audio: referenceId is a voice from fish.audio, model s3-pro-free is $0 (s2.1-pro-free in an old config is read as s3-pro-free). voices is the parent's own
     * list, filled from the panel and kept only in config.json (the repository ships none); with an empty
     * referenceId the first listed voice for the child's language is used.
     */
    fish: { apiKey: string; referenceId: string; model: string; voices: FishVoice[] };
    edge: { voiceMatch: string };
  };
  /** maxMinutes of play from the first command, then breakMinutes of rest (0 = rest until the parent presses Continue). maxMinutes 0 = no limit. */
  session: { maxMinutes: number; breakMinutes: number };
  /**
   * Hands-free mode (off by default, see docs/plan.md): the microphone stays open, "Robo, hello" starts a
   * conversation without the button and "Stop, Robo" ends it. sleepAfterMin: minutes without a command before
   * Robo stops listening on its own (0 = never). pauseMs: silence that ends a phrase while Robo is awake.
   */
  handsFree: { enabled: boolean; sleepAfterMin: number; pauseMs: number };
  /**
   * Multiplication before every task (off by default, see server/src/math.ts). tables: the first factors to ask
   * (the second is 2..10); perTask: right answers before Robo starts the task; bonusAfterRight: right answers
   * in all for one surprise in the game (0 = no surprises).
   */
  math: { enabled: boolean; tables: number[]; perTask: number; bonusAfterRight: number };
  /**
   * English phrases before every task (off by default, see server/src/english.ts; for Russian-speaking children).
   * perTask: right answers before Robo starts the task; bonusAfterRight: right answers in all for one surprise.
   * With both practices on, tasks take turns: one waits behind multiplication, the next behind English.
   */
  english: { enabled: boolean; perTask: number; bonusAfterRight: number };
  /**
   * Bedtime by the family's local time (off by default, see server/src/bedtime.ts): a warning at warnAt, good night
   * and no more work at "at", until wakeAt. timeZone: IANA name such as "Europe/Berlin"; empty = the PC's own zone.
   */
  bedtime: { enabled: boolean; warnAt: string; at: string; wakeAt: string; timeZone: string };
  update: { checkIntervalMin: number; auto: boolean };
  /** Robo's Edge window: size in pixels and the screen corner it sticks to (applied by launch.ps1 on every start). */
  window: { width: number; height: number; anchor: "bottom-left" | "bottom-right" | "top-left" | "top-right"; margin: number };
}

/** Expands %VAR% and $VAR in paths from the config. */
export function expandEnv(value: string): string {
  return value
    .replace(/%([^%]+)%/g, (_, name) => process.env[name] ?? `%${name}%`)
    .replace(/\$\{?([A-Z_][A-Z0-9_]*)\}?/gi, (m, name) => process.env[name] ?? m);
}

function deepMerge<T extends Record<string, unknown>>(base: T, over: Partial<T>): T {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    if (v && typeof v === "object" && !Array.isArray(v) && b && typeof b === "object" && !Array.isArray(b)) {
      out[k] = deepMerge(b as Record<string, unknown>, v as Record<string, unknown>);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out as T;
}

export function configPath(): string {
  return path.join(CONFIG_DIR, "config.json");
}

/** Reads a JSON file; tolerates the UTF-8 BOM that Notepad and PowerShell like to add. */
function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")) as T;
}

export function loadConfig(): Config {
  const example = readJson<Config>(path.join(CONFIG_DIR, "config.example.json"));
  const localPath = configPath();
  const local = fs.existsSync(localPath) ? readJson<Partial<Config>>(localPath) : {};
  const cfg = deepMerge(example as unknown as Record<string, unknown>, local as Record<string, unknown>) as unknown as Config;
  cfg.claude.executable = expandEnv(cfg.claude.executable);
  cfg.claude.workspace = expandEnv(cfg.claude.workspace);
  cfg.roblox.mcpBat = expandEnv(cfg.roblox.mcpBat);
  // Outside Windows the %...% variables do not expand: the workspace then lives inside the project.
  if (/%[^%]+%/.test(cfg.claude.workspace)) cfg.claude.workspace = path.join(ROOT, "workspace");
  return cfg;
}

export function saveConfigPatch(patch: Record<string, unknown>): Config {
  const localPath = configPath();
  const local = fs.existsSync(localPath) ? readJson<Record<string, unknown>>(localPath) : {};
  const merged = deepMerge(local, patch);
  fs.writeFileSync(localPath, JSON.stringify(merged, null, 2));
  return loadConfig();
}

/** Prompt: prompt.local.md (the parent's edits) takes precedence over prompt.md from the repository. */
export function promptPath(): string {
  const local = path.join(CONFIG_DIR, "prompt.local.md");
  return fs.existsSync(local) ? local : path.join(CONFIG_DIR, "prompt.md");
}

export function loadPrompt(): string {
  return fs.readFileSync(promptPath(), "utf8");
}

export function savePrompt(text: string): void {
  fs.writeFileSync(path.join(CONFIG_DIR, "prompt.local.md"), text);
}

export function notesPath(cfg: Config): string {
  return path.join(cfg.claude.workspace, "project-notes.md");
}

export function loadNotes(cfg: Config): string {
  const p = notesPath(cfg);
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
}

export function ensureWorkspace(cfg: Config): void {
  fs.mkdirSync(cfg.claude.workspace, { recursive: true });
  const p = notesPath(cfg);
  if (!fs.existsSync(p)) {
    fs.writeFileSync(p, "# What has been built so far\n\n(nothing yet)\n");
  }
}
