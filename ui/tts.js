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
    const ours = voices.filter((v) => v.lang.toLowerCase().startsWith(prefix));
    const re = new RegExp(voiceMatch || ".", "i");
    voice = ours.find((v) => re.test(v.name)) || ours[0] || null;
    return voice;
  }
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
      if (provider !== "edge") {
        result = await playServer(item.text);
        // Fish/ElevenLabs failed (out of credits, offline, slow): say it with the browser voice instead of
        // staying silent. On 2026-12-25 Robo went quiet and the quiz questions could not be heard at all.
        if (!result.ok && "speechSynthesis" in window && (voice || pickVoice())) {
          const fb = await playBrowser(item.text);
          result = { ...result, error: `${result.error}; ${fb.ok ? `said with the browser voice ${voice?.name ?? ""}` : `browser voice failed too: ${fb.error}`}` };
        }
      } else {
        result = await playBrowser(item.text);
        if (!result.ok && voice) {
          // This voice is broken (neural voices need internet): skip it and try another one of the same language.
          badVoices.add(voice.name);
          const failed = voice.name;
          if (pickVoice()) {
            const retry = await playBrowser(item.text);
            result = { ...retry, error: retry.ok ? `${failed}: ${result.error}; switched to ${voice.name}` : `${failed}: ${result.error}; ${voice.name}: ${retry.error}` };
          }
        }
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
    if (!res.ok) return { ok: false, voice: provider, ms: Math.round(performance.now() - t0), error: "tts " + res.status };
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
