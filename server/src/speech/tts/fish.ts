import { decode, encode } from "@msgpack/msgpack";
import WebSocket from "ws";
import type { TtsStreamer, TtsStreamHandlers } from "./elevenlabsStream.js";

/**
 * Fish Audio: s3-pro-free is the $0 model (fair use). It replaced s2.1-pro-free, which Fish deprecated:
 * still served, but on 2026-12-26 Robo's requests to it came back as errors. See fishModel().
 */
export interface FishConfig { apiKey: string; referenceId: string; model: string }

/** A voice offered in the parent panel. lang is the two-letter language the voice was made for. */
export interface FishVoice { id: string; name: string; lang: string }

/**
 * The voice Robo speaks with: the one the parent chose, otherwise the first preset for the child's language.
 * Empty only when there is neither; Fish Audio then has no reference voice and the timbre can differ between replies.
 */
export function resolveFishVoice(cfg: { referenceId?: string; voices?: FishVoice[] }, lang: string): string {
  const chosen = (cfg.referenceId ?? "").trim();
  if (chosen) return chosen;
  const prefix = lang.slice(0, 2).toLowerCase();
  return (cfg.voices ?? []).find((v) => v.lang.toLowerCase() === prefix)?.id ?? "";
}

const API = "https://api.fish.audio";

/** Voice IDs (32 hex characters) found in whatever the parent pasted: bare IDs, a list, or links to voice pages. */
export function parseVoiceIds(text: string): string[] {
  return [...new Set((text.match(/[0-9a-f]{32}/gi) ?? []).map((id) => id.toLowerCase()))];
}

/**
 * Asks Fish Audio for a voice's title and language so the parent does not type them.
 * Returns null when the voice does not exist or the service cannot be reached.
 */
export async function lookupFishVoice(id: string, fallbackLang: string, apiKey = "", fetchImpl: typeof fetch = fetch): Promise<FishVoice | null> {
  try {
    const res = await fetchImpl(`${API}/model/${id}`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const m = (await res.json()) as { title?: unknown; languages?: unknown };
    const name = typeof m.title === "string" && m.title.trim() ? m.title.trim() : `Voice ${id.slice(0, 6)}`;
    const first = Array.isArray(m.languages) ? m.languages[0] : null;
    const lang = typeof first === "string" && first ? first.slice(0, 2).toLowerCase() : fallbackLang.slice(0, 2).toLowerCase();
    return { id, name, lang };
  } catch {
    return null;
  }
}

/** The deprecated free model in a saved config becomes its replacement; anything else is kept. */
export function fishModel(model: string | undefined): string {
  const m = (model ?? "").trim();
  return !m || m === "s2.1-pro-free" ? "s3-pro-free" : m;
}
/** Fish's free models refuse custom speed or volume (400), so they get only loudness normalization. */
export const isFreeModel = (model: string) => /-free$/.test(model);

/** Shared request body for both the HTTP and the WebSocket API. */
export function request(cfg: FishConfig, lang: string, text: string) {
  const free = isFreeModel(fishModel(cfg.model));
  return {
    text,
    reference_id: cfg.referenceId || null,
    format: "mp3",
    mp3_bitrate: 64,
    latency: "balanced",
    chunk_length: 100,          // minimum allowed: first audio sooner, a child cares about speed
    prosody: free ? { normalize_loudness: true } : { speed: 0.95, volume: 0, normalize_loudness: true },
    language: lang || null,    // text normalization only, does not change the voice
    normalize: true,
  };
}

/** Batch TTS over HTTP: used for cached system phrases and as the fallback when streaming fails. */
export async function synthesizeFish(cfg: FishConfig, text: string, lang = "en"): Promise<Buffer> {
  const res = await fetch(`${API}/v1/tts`, {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.apiKey}`, model: fishModel(cfg.model), "content-type": "application/json" },
    body: JSON.stringify(request(cfg, lang, text)),
  });
  if (!res.ok) throw new Error(`Fish Audio ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return Buffer.from(await res.arrayBuffer());
}

type FishEvent = { event?: string; audio?: Uint8Array | Buffer; reason?: string; message?: string };

/**
 * Streaming Fish Audio TTS over WebSocket (tts/live). Frames are MessagePack.
 * Protocol: {event:"start", request} first; then {event:"text", text}; {event:"flush"} forces synthesis
 * of what is buffered; {event:"stop"} ends the stream. Server: {event:"audio", audio: bytes},
 * {event:"finish", reason:"stop"|"error"}; unknown events are ignored.
 */
export class FishStream implements TtsStreamer {
  private ws: WebSocket;
  private open = false;
  private pending: Uint8Array[] = [];
  private done = false;
  used = false;

  constructor(cfg: FishConfig, lang: string, private h: TtsStreamHandlers, endpoint = "wss://api.fish.audio") {
    this.ws = new WebSocket(`${endpoint}/v1/tts/live`, {
      headers: { Authorization: `Bearer ${cfg.apiKey}`, model: fishModel(cfg.model) },
    });
    this.ws.on("open", () => {
      this.ws.send(encode({ event: "start", request: request(cfg, lang, "") }));
      this.open = true;
      for (const m of this.pending.splice(0)) this.ws.send(m);
    });
    this.ws.on("message", (raw) => {
      let ev: FishEvent;
      try { ev = decode(Buffer.isBuffer(raw) ? raw : Buffer.concat(raw as Buffer[])) as FishEvent; } catch { return; }
      if (ev.event === "audio" && ev.audio) this.h.onAudio(Buffer.from(ev.audio));
      else if (ev.event === "finish") {
        if (ev.reason === "error") this.fail(new Error(`Fish Audio synthesis failed${ev.message ? `: ${ev.message}` : ""}`));
        else this.finish();
      }
    });
    this.ws.on("error", (e) => this.fail(e instanceof Error ? e : new Error(String(e))));
    this.ws.on("close", (code, reason) => {
      if (this.done) return;
      if (code === 1000 || !this.used) this.finish();
      else this.fail(new Error(`Fish Audio closed the connection ${code} ${String(reason)}`.trim()));
    });
  }

  private send(obj: unknown) {
    if (this.done) return;
    const m = encode(obj);
    if (this.open) this.ws.send(m); else this.pending.push(m);
  }

  push(text: string) {
    if (!text) return;
    this.used = true;
    this.send({ event: "text", text });
  }

  flush() { if (this.used) this.send({ event: "flush" }); }

  end() { this.send({ event: "stop" }); }

  abort() {
    this.done = true;
    try { this.ws.terminate(); } catch {}
  }

  private finish() {
    if (this.done) return;
    this.done = true;
    try { this.ws.close(1000); } catch {}
    this.h.onEnd();
  }

  private fail(e: Error) {
    if (this.done) return;
    this.done = true;
    try { this.ws.terminate(); } catch {}
    this.h.onError(e);
  }
}
