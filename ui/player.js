/**
 * Player for streamed speech: the server sends MP3 in chunks (audio.begin / audio.chunk / audio.end),
 * we play them through MediaSource without waiting for the end. Segments (one per text block of a reply)
 * play in order. If MediaSource cannot do audio/mpeg, a segment is played whole once it has ended.
 *
 * mayStart: a new segment waits while it returns false, so a reply never starts over a phrase that the
 * other <audio> element (tts.js) is still saying, e.g. "Right, a star!" before the reply to the command
 * in the same breath. Call resume() when that phrase ends.
 */
export function createStreamPlayer({ audioEl, onStart, onEnd, mayStart }) {
  const mse = typeof MediaSource !== "undefined" && MediaSource.isTypeSupported("audio/mpeg");
  const segments = []; // { id, chunks: Uint8Array[], ended }
  let current = null;  // { seg, ms, sb, url }
  const idleWaiters = [];
  let lastActivity = 0; // when a chunk last arrived or a segment last ended (performance.now())
  let retry = null; // a timer that tries again while mayStart says wait

  const find = (id) => segments.find((s) => s.id === id);
  const decode = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

  function begin(id) { segments.push({ id, chunks: [], ended: false }); }
  function chunk(id, b64) { const s = find(id); if (!s) return; lastActivity = performance.now(); s.chunks.push(decode(b64)); pump(); }
  function end(id) { const s = find(id); if (!s) return; lastActivity = performance.now(); s.ended = true; pump(); }

  function pump() {
    if (current) { feed(); return; }
    while (segments.length && segments[0].ended && segments[0].chunks.length === 0) segments.shift();
    if (!segments.length) { fireIdle(); return; }
    const seg = segments[0];
    if (!seg.chunks.length) return;           // waiting for the first chunk
    if (mayStart && !mayStart()) {            // another phrase is playing; resume() starts this one
      if (!retry) retry = setTimeout(() => { retry = null; pump(); }, 1000); // and so does a check every second, in case it never ends
      return;
    }
    if (mse) startMse(seg); else if (seg.ended) startBlob(seg);
  }

  function startMse(seg) {
    const ms = new MediaSource();
    current = { seg, ms, sb: null, url: URL.createObjectURL(ms) };
    ms.addEventListener("sourceopen", () => {
      if (current?.ms !== ms) return;
      try {
        current.sb = ms.addSourceBuffer("audio/mpeg");
        current.sb.addEventListener("updateend", feed);
        feed();
      } catch (e) { console.warn("player", e); finishSegment(); }
    }, { once: true });
    audioEl.onended = finishSegment;
    audioEl.onerror = finishSegment;
    audioEl.src = current.url;
    audioEl.play().catch(() => {});
    onStart?.(seg);
  }

  function feed() {
    const c = current;
    if (!c || !c.sb || c.sb.updating) return;
    if (c.seg.chunks.length) { try { c.sb.appendBuffer(c.seg.chunks.shift()); } catch (e) { console.warn("player", e); finishSegment(); } return; }
    if (c.seg.ended && c.ms.readyState === "open") { try { c.ms.endOfStream(); } catch {} }
  }

  function startBlob(seg) {
    current = { seg, ms: null, sb: null, url: URL.createObjectURL(new Blob(seg.chunks, { type: "audio/mpeg" })) };
    seg.chunks = [];
    audioEl.onended = finishSegment;
    audioEl.onerror = finishSegment;
    audioEl.src = current.url;
    audioEl.play().catch(finishSegment);
    onStart?.(seg);
  }

  function finishSegment() {
    const c = current;
    if (!c) return;
    current = null;
    lastActivity = performance.now();
    try { URL.revokeObjectURL(c.url); } catch {}
    const i = segments.indexOf(c.seg);
    if (i >= 0) segments.splice(i, 1);
    pump();
  }

  function fireIdle() {
    for (const w of idleWaiters.splice(0)) { try { w(); } catch {} }
    onEnd?.();
  }

  return {
    begin, chunk, end,
    /** Audio is playing or chunks are queued. */
    get busy() { return current !== null || segments.some((s) => s.chunks.length > 0); },
    /** Calls cb when the queue is empty (immediately if it already is). */
    whenIdle(cb) { if (this.busy) idleWaiters.push(cb); else cb(); },
    /** A segment has begun but not ended: more of the reply is still coming, even if nothing is playing yet. */
    get open() { return segments.some((s) => !s.ended); },
    /** The other phrase ended: start the segment that was waiting for it. */
    resume() { pump(); },
    /**
     * Calls cb once the reply has finished playing: nothing plays, nothing queued, no segment still coming.
     * A segment the server never ends must not keep a phrase waiting forever, so cb also runs when nothing
     * has played or arrived for stallMs. Not a fixed cap from the start: a long reply played for more than
     * 20 s and the multiplication line came in over it, two voices at once.
     */
    whenDone(cb, stallMs = 15000) {
      if (!this.busy && !this.open) { cb(); return; }
      let done = false;
      const once = () => { if (!done) { done = true; clearInterval(t); cb(); } };
      lastActivity = Math.max(lastActivity, performance.now());
      const t = setInterval(() => {
        if (!this.busy && !this.open) once();
        else if (!current && performance.now() - lastActivity > stallMs) once();
      }, 1000);
      idleWaiters.push(once);
    },
    cancel() {
      if (retry) { clearTimeout(retry); retry = null; }
      segments.length = 0;
      idleWaiters.length = 0;
      const c = current;
      current = null;
      try { audioEl.pause(); audioEl.removeAttribute("src"); audioEl.load(); } catch {}
      if (c) { try { URL.revokeObjectURL(c.url); } catch {} }
    },
  };
}
