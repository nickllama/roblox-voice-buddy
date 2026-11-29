import { test } from "node:test";
import assert from "node:assert/strict";
import { createStreamPlayer } from "../ui/player.js";

// No MediaSource in node: the player takes the whole-segment path, which is enough to check the ordering.
const fakeAudio = () => {
  const a = { src: "", playing: false, onended: null, onerror: null, plays: 0 };
  a.play = () => { a.playing = true; a.plays += 1; return Promise.resolve(); };
  a.pause = () => { a.playing = false; };
  a.removeAttribute = () => {}; a.load = () => {};
  a.finish = () => { a.playing = false; a.onended?.(); };
  return a;
};
const b64 = Buffer.from([1, 2, 3]).toString("base64");

test("player: a reply does not start over another phrase, and starts when it ends", () => {
  const el = fakeAudio();
  let otherBusy = true;
  const p = createStreamPlayer({ audioEl: el, mayStart: () => !otherBusy });
  p.begin(1); p.chunk(1, b64); p.end(1);
  assert.equal(el.plays, 0, "waits for the other phrase");
  otherBusy = false;
  p.resume();
  assert.equal(el.plays, 1);
  el.finish();
  assert.equal(p.busy, false);
});

test("player: whenDone waits for a long reply instead of cutting in after 20 s", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const el = fakeAudio();
  const p = createStreamPlayer({ audioEl: el });
  p.begin(1); p.chunk(1, b64); p.end(1);
  assert.equal(el.plays, 1);
  let said = false;
  p.whenDone(() => { said = true; });
  t.mock.timers.tick(40_000); // still playing: the phrase keeps waiting
  assert.equal(said, false);
  el.finish();
  assert.equal(said, true);
});
