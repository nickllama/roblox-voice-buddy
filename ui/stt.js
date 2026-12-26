/**
 * Speech recognition. Two providers:
 *  - webspeech: the browser's Web Speech API (Edge: Azure, Chrome: Google).
 *  - record:    raw 16-bit PCM at 16 kHz in 100 ms frames sent to the server right away (Deepgram streaming).
 *               MediaRecorder (webm/opus) only when the audio thread cannot run.
 *
 * Why PCM (2026-12-26): on the child's PC a 5 s press reached the server as ~3000 bytes of webm, the mic level
 * was fine, Deepgram heard 0.0 s and then refused the file as "corrupt or unsupported data". Raw PCM has no
 * container to break, and its size tells the length: 32000 bytes per second.
 */
export function createStt({ provider, lang, onText, onError, onRecordStart, onRecordChunk, onRecordStop }) {
  if (provider === "webspeech") return webSpeech({ lang, onText, onError });
  return recorder({ onRecordStart, onRecordChunk, onRecordStop, onError });
}


function webSpeech({ lang, onText, onError }) {
  const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Ctor) { onError("unsupported"); return { start() {}, stop() {}, abort() {} }; }
  let rec = null;
  let finalText = "";
  let active = false;
  function make() {
    const r = new Ctor();
    r.lang = lang;
    r.continuous = true;      // we stop it ourselves when the button is released
    r.interimResults = true;
    r.maxAlternatives = 3;
    r.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText += t + " "; else interim += t;
      }
      onText(finalText + interim, false);
    };
    let failed = false;
    r.onerror = (e) => {
      if (e.error === "aborted" || e.error === "no-speech") return;
      // network, not-allowed, language-not-supported: retrying while the button is held only loops the error.
      failed = true;
      active = false;
      onError(e.error);
    };
    r.onend = () => {
      if (active) { try { r.start(); } catch {} return; } // the browser closed the session itself; keep going while the button is held
      if (!failed) onText(finalText.trim(), true);
    };
    return r;
  }
  return {
    start() { finalText = ""; active = true; rec = make(); try { rec.start(); } catch (e) { onError(String(e)); } },
    stop() { active = false; try { rec?.stop(); } catch {} },
    abort() { active = false; try { rec?.abort(); } catch {} },
  };
}

function recorder({ onRecordStart, onRecordChunk, onRecordStop, onError }) {
  let mr = null, stream = null, aborted = false;
  let actx = null, analyser = null, meter = null, peak = 0;

  /**
   * The microphone stream is kept between presses, but it can die under us: a headset unplugged or
   * reconnected, the PC waking from sleep, Windows switching the default microphone. A dead stream
   * records nothing at all and every press reaches Deepgram empty, so it is replaced before each press.
   */
  function alive(s) {
    const t = s?.getAudioTracks()[0];
    return !!t && t.readyState === "live" && t.enabled && !t.muted;
  }
  async function microphone() {
    if (alive(stream)) return stream;
    for (const t of stream?.getTracks() ?? []) t.stop();
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    analyser = null; // the level meter was wired to the old stream
    return stream;
  }
  // A new microphone plugged in or the default one changed: take a fresh stream on the next press.
  navigator.mediaDevices?.addEventListener?.("devicechange", () => { if (!mr || mr.state === "inactive") { for (const t of stream?.getTracks() ?? []) t.stop(); stream = null; } });

  // Peak microphone level during the recording (0..1), so the parent panel can tell a silent mic from a failed service.
  function startMeter() {
    try {
      actx = actx || new AudioContext();
      if (!analyser) { analyser = actx.createAnalyser(); analyser.fftSize = 1024; actx.createMediaStreamSource(stream).connect(analyser); }
      if (actx.state === "suspended") actx.resume().catch(() => {});
      const buf = new Float32Array(analyser.fftSize);
      peak = 0;
      meter = setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        for (let i = 0; i < buf.length; i++) { const a = Math.abs(buf[i]); if (a > peak) peak = a; }
      }, 100);
    } catch {}
  }
  function stopMeter() { if (meter) clearInterval(meter); meter = null; return Math.round(peak * 100) / 100; }

  // ----- PCM path -----
  let pctx = null, pnode = null, psource = null, pstream = null, pcmOn = false, pcmBytes = 0;
  const wake = () => pctx?.resume().catch(() => {});
  window.addEventListener("pointerdown", wake);
  window.addEventListener("keydown", wake);
  /** Starts PCM capture; false when the audio thread cannot run here (then MediaRecorder is used). */
  async function startPcm() {
    if (typeof AudioWorkletNode === "undefined") return false;
    try {
      if (!pctx || pctx.state === "closed") {
        pctx = new AudioContext({ sampleRate: 16000 });
        await pctx.audioWorklet.addModule("/pcm-worklet.js");
        pnode = new AudioWorkletNode(pctx, "pcm-frames");
        pnode.connect(pctx.destination); // outputs silence; the connection keeps it running
        pnode.port.onmessage = (e) => {
          if (!pcmOn || aborted) return;
          const pcm = new Int16Array(e.data.pcm);
          for (let i = 0; i < pcm.length; i++) { const a = Math.abs(pcm[i]) / 0x8000; if (a > peak) peak = a; }
          pcmBytes += pcm.byteLength;
          onRecordChunk(e.data.pcm);
        };
      }
      if (pstream !== stream) { psource?.disconnect(); psource = pctx.createMediaStreamSource(stream); psource.connect(pnode); pstream = stream; }
      if (pctx.state !== "running") await Promise.race([pctx.resume(), new Promise((r) => setTimeout(r, 300))]);
      if (pctx.state !== "running") return false; // a hotkey press without any click in the page yet: no audio thread
      peak = 0;
      pcmBytes = 0;
      pcmOn = true;
      onRecordStart("audio/l16", pctx.sampleRate);
      return true;
    } catch (e) {
      console.warn("PCM capture failed, using MediaRecorder", e);
      return false;
    }
  }
  function stopPcm() {
    pcmOn = false;
    const level = Math.round(peak * 100) / 100;
    // Recorded nothing: the stream is broken, never reuse it.
    if (!pcmBytes) dropStream();
    if (!aborted) onRecordStop(level);
  }
  function dropStream() {
    for (const t of stream?.getTracks() ?? []) t.stop();
    stream = null;
    psource?.disconnect(); psource = null; pstream = null;
  }

  return {
    /** The server could not read the last recording: take a fresh microphone on the next press. */
    renew() { if (!pcmOn && (!mr || mr.state === "inactive")) dropStream(); },
    async start() {
      try {
        await microphone();
        aborted = false;
        if (await startPcm()) return;
        const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
        mr = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 32000 });
        // Chunks go out strictly in order, the last chunk before the stop signal.
        let chain = Promise.resolve();
        let bytes = 0;
        mr.ondataavailable = (e) => {
          if (!e.data.size || aborted) return;
          bytes += e.data.size;
          chain = chain.then(async () => onRecordChunk(await e.data.arrayBuffer()));
        };
        mr.onstop = () => {
          const level = stopMeter();
          if (!bytes) { for (const t of stream?.getTracks() ?? []) t.stop(); stream = null; } // recorded nothing: the stream is broken, never reuse it
          chain.then(() => { if (!aborted) onRecordStop(level); });
        };
        onRecordStart(mime);
        startMeter();
        mr.start(250);
      } catch (e) { onError(String(e)); }
    },
    stop() { if (pcmOn) { stopPcm(); return; } try { mr?.stop(); } catch {} },
    abort() { aborted = true; if (pcmOn) { pcmOn = false; return; } stopMeter(); try { mr?.stop(); } catch {} },
  };
}
