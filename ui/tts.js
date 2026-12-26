/**
 * Speech output. Providers:
 *  - edge:       speechSynthesis with an Edge "Online (Natural)" neural voice.
 *  - elevenlabs, fish: the server returns MP3 via POST /api/tts, played in <audio>.
 * A queue of sentences, interrupted with cancel(). Streamed ElevenLabs audio is handled by player.js.
 * Every utterance reports a result ({ ok, voice, ms, error }) so the parent panel can see why Robo is silent.
 * When a browser voice fails, it is skipped and the next voice of the same language is tried.
 */
export function createTts({ provider, voiceMatch, lang, audioEl, onStart, onEnd, onResult }) {
  const queue = [];
  let playing = false;
  let playingSince = 0;
  let voice = null;
  const badVoices = new Set();

  function pickVoice() {
    const voices = speechSynthesis.getVoices().filter((v) => v && v.name && v.lang && !badVoices.has(v.name));
    const prefix = lang.slice(0, 2).toLowerCase();
    // Voices of the child's language first; among them the one matching voiceMatch (Edge neural voices by default).
    // Once a voice has failed, the ones built into Windows come first: they need no internet.
    const ours = voices.filter((v) => v.lang.toLowerCase().startsWith(prefix));
    const re = new RegExp(voiceMatch || ".", "i");
    voice = (badVoices.size ? ours.find((v) => v.localService) : null) || ours.find((v) => re.test(v.name)) || ours[0] || null;
    return voice;
  }

  /**
   * Says the text with a browser voice, and when one fails tries the next of the same language (local ones
   * first), then the system default. On 2026-12-26 Fish answered 500 and the one browser voice tried failed
   * too ("synthesis-failed", an online voice), so the quiz question only showed as text.
   */
  async function sayBrowser(text) {
    const errors = [];
    for (let i = 0; i < 6; i++) {
      if (!voice && i > 0) break;
      const r = await playBrowser(text);
      if (r.ok) return { ...r, error: errors.length ? `${errors.join("; ")}; said with ${r.voice}` : null };
      errors.push(`${r.voice}: ${r.error}`);
      if (!voice) break; // the system default failed: nothing left
      badVoices.add(voice.name);
      if (!pickVoice()) {
        voice = null; // last try: no voice set, the browser picks one for the language
        const d = await playBrowser(text);
        if (d.ok) return { ...d, error: `${errors.join("; ")}; said with the system voice` };
        errors.push(`system voice: ${d.error}`);
        break;
      }
    }
    return { ok: false, voice: voice?.name ?? "(system)", ms: 0, error: errors.join("; ") };
  }
  /** After two server-voice failures in a row the browser voice speaks straight away for 3 minutes, instead of every phrase waiting for the server first. */
  let serverFails = 0, serverSkipUntil = 0;
  if ("speechSynthesis" in window) {
    pickVoice();
    speechSynthesis.addEventListener("voiceschanged", pickVoice);
  }

  async function next() {
    if (playing) return;
    const item = queue.shift();
    if (!item) { onEnd?.(); return; }
    playing = true;
    playingSince = performance.now();
    onStart?.(item);
    let result;
    try {
      if (provider !== "edge" && performance.now() >= serverSkipUntil) {
        result = await playServer(item.text);
        if (result.ok) serverFails = 0;
        else if (++serverFails >= 2) serverSkipUntil = performance.now() + 3 * 60_000;
        // Fish/ElevenLabs failed (out of credits, offline, slow): say it with the browser voice instead of
        // staying silent. On 2026-12-25 Robo went quiet and the quiz questions could not be heard at all.
        if (!result.ok && "speechSynthesis" in window) {
          const fb = await sayBrowser(item.text);
          result = { ...result, ok: false, error: `${result.error}; ${fb.ok ? `said with the browser voice ${fb.voice}${fb.error ? ` (${fb.error})` : ""}` : `browser voice failed too: ${fb.error}`}` };
          result.spoken = fb.ok;
        }
      } else if (provider !== "edge") {
        const fb = await sayBrowser(item.text);
        result = { ok: false, spoken: fb.ok, voice: fb.voice, ms: fb.ms, error: `${provider} skipped for a few minutes after failing twice; ${fb.ok ? `said with the browser voice ${fb.voice}` : `browser voice failed too: ${fb.error}`}` };
      } else {
        result = await sayBrowser(item.text);
      }
    } catch (e) {
      console.warn("tts", e);
      result = { ok: false, voice: provider, ms: 0, error: String(e) };
    }
    playing = false;
    onResult?.(result, item);
    item.done?.(result);
    next();
  }

  function playBrowser(text) {
    return new Promise((resolve) => {
      if (!("speechSynthesis" in window)) return resolve({ ok: false, voice: null, ms: 0, error: "unsupported" });
      const u = new SpeechSynthesisUtterance(text);
      if (voice) u.voice = voice;
      u.lang = lang;
      u.rate = 0.95;
      u.pitch = 1.05;
      const t0 = performance.now();
      let started = false, finished = false;
      const finish = (ok, error) => {
        if (finished) return;
        finished = true;
        resolve({ ok, voice: voice?.name ?? "(system)", ms: Math.round(performance.now() - t0), error: error ?? null });
      };
      u.onstart = () => { started = true; };
      u.onend = () => finish(started, started ? null : "ended-without-start");
      u.onerror = (e) => finish(false, e.error || "error");
      // guard against a hung engine: no start within 6 s, or no end at all
      setTimeout(() => { if (!started) { try { speechSynthesis.cancel(); } catch {} finish(false, "no-start"); } }, 6000);
      setTimeout(() => finish(started, started ? null : "no-start"), Math.min(30000, 8000 + text.length * 90));
      speechSynthesis.speak(u);
    });
  }

  /**
   * The server's voice. Never waits forever: a request that hangs or audio that never ends would keep the queue
   * busy, and the streamed reply waits for this queue (player.js mayStart), so Robo would go silent for good.
   */
  async function playServer(text) {
    const t0 = performance.now();
    let res;
    try {
      res = await fetch("/api/tts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(15000) });
    } catch (e) {
      return { ok: false, voice: provider, ms: Math.round(performance.now() - t0), error: e?.name === "TimeoutError" ? "server-timeout" : String(e) };
    }
    if (!res.ok) {
      const why = (await res.text().catch(() => "")).replace(/^Error:\s*/, "").slice(0, 160);
      return { ok: false, voice: provider, ms: Math.round(performance.now() - t0), error: `tts ${res.status}${why ? ` (${why})` : ""}` };
    }
    const url = URL.createObjectURL(await res.blob());
    let error = null;
    await new Promise((resolve) => {
      let cap = setTimeout(() => { error = "audio-stuck"; resolve(); }, 30000);
      audioEl.onloadedmetadata = () => {
        if (!isFinite(audioEl.duration)) return;
        clearTimeout(cap);
        cap = setTimeout(() => { error = "audio-stuck"; resolve(); }, audioEl.duration * 1000 + 5000);
      };
      audioEl.src = url;
      audioEl.onended = () => { clearTimeout(cap); resolve(); };
      audioEl.onerror = () => { clearTimeout(cap); error = "audio-error"; resolve(); };
      audioEl.play().catch((e) => { clearTimeout(cap); error = e?.name || "play-failed"; resolve(); });
    });
    if (error === "audio-stuck") { try { audioEl.pause(); } catch {} }
    URL.revokeObjectURL(url);
    return { ok: !error, voice: provider, ms: Math.round(performance.now() - t0), error };
  }

  let lastItem = null;
  return {
    speak(text, done) { lastItem = { text, done }; queue.push(lastItem); next(); },
    /** The most recently queued item; app.js marks it when the phrase is a "Test voice" from the panel. */
    get lastItem() { return lastItem; },
    cancel() {
      queue.length = 0;
      try { speechSynthesis.cancel(); } catch {}
      try { audioEl.pause(); audioEl.src = ""; } catch {}
      playing = false;
    },
    get voiceName() { return voice?.name ?? "(system)"; },
    get busy() { return playing || queue.length > 0; },
    /** Milliseconds the current phrase has been playing (0 when idle). */
    get busyMs() { return playing ? performance.now() - playingSince : 0; },
  };
}
