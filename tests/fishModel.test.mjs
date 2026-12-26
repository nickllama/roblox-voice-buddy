import { test } from "node:test";
import assert from "node:assert/strict";
import { fishModel, request } from "../server/src/speech/tts/fish.ts";

test("fish: the deprecated free model becomes s3-pro-free, others are kept", () => {
  assert.equal(fishModel("s2.1-pro-free"), "s3-pro-free");
  assert.equal(fishModel(""), "s3-pro-free");
  assert.equal(fishModel(undefined), "s3-pro-free");
  assert.equal(fishModel("s3-pro"), "s3-pro");
  assert.equal(fishModel("s2.1-pro"), "s2.1-pro");
});

test("fish: free models get no custom speed or volume (Fish answers 400 to them)", () => {
  const cfg = (model) => ({ apiKey: "k", referenceId: "v", model });
  assert.deepEqual(request(cfg("s2.1-pro-free"), "ru", "hi").prosody, { normalize_loudness: true });
  assert.deepEqual(request(cfg("s3-pro-free"), "ru", "hi").prosody, { normalize_loudness: true });
  assert.equal(request(cfg("s3-pro"), "ru", "hi").prosody.speed, 0.95);
});
