import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { requestPublish, ALLOW_GAME_LABEL } from "../server/src/agent/roboTools.ts";
import { PublishPermission } from "../server/src/publishPermission.ts";

function actions(publishImpl, allowed = false) {
  const spoken = [];
  const a = {
    spoken,
    allowed,
    publish: publishImpl,
    notice: (t) => spoken.push(t),
    askParentPhrase: () => "ask a grown-up",
    publishAllowed: () => a.allowed,
    allowPublishing: () => { a.allowed = true; },
  };
  return a;
}

test("request_publish: the parent's yes runs the publish", async () => {
  let asked = "";
  let published = 0;
  const gate = { ask: async (q) => { asked = q; return true; } };
  const a = actions(async () => { published += 1; return "sent"; });
  const out = await requestPublish("a lava parkour with three checkpoints", gate, a);
  assert.match(asked, /lava parkour/);
  assert.equal(published, 1);
  assert.match(out, /approved/);
  assert.deepEqual(a.spoken, ["ask a grown-up"]);
});

test("request_publish: no answer or a no never publishes", async () => {
  let published = 0;
  const gate = { ask: async () => false };
  const a = actions(async () => { published += 1; return "sent"; });
  const out = await requestPublish("", gate, a);
  assert.equal(published, 0);
  assert.match(out, /Not published/);
});

test("request_publish: a failed publish is reported, not thrown", async () => {
  const gate = { ask: async () => true };
  const a = actions(async () => { throw new Error("Studio window not found"); });
  const out = await requestPublish("x", gate, a);
  assert.match(out, /by hand/);
});

test("request_publish: the publish question offers \"Allow this game\"", async () => {
  let label;
  const gate = { ask: async (_q, _t, l) => { label = l; return true; } };
  const a = actions(async () => "sent");
  await requestPublish("x", gate, a);
  assert.equal(label, ALLOW_GAME_LABEL);
  assert.equal(a.allowed, false, "a plain Allow is for this one publish only");
});

test("request_publish: \"Allow this game\" publishes now and later updates go without asking", async () => {
  let asks = 0;
  let published = 0;
  const gate = { ask: async () => { asks += 1; return "always"; } };
  const a = actions(async () => { published += 1; return "sent"; });
  await requestPublish("first", gate, a);
  assert.equal(a.allowed, true);
  const out = await requestPublish("second", gate, a);
  assert.equal(asks, 1);
  assert.equal(published, 2);
  assert.match(out, /allowed this game earlier/);
  assert.deepEqual(a.spoken, ["ask a grown-up"], "no grown-up phrase once the game is allowed");
});

test("PublishPermission: kept across restarts, cleared by revoke", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "robo-pub-"));
  const file = path.join(dir, "publish.json");
  const p = new PublishPermission(file);
  assert.equal(p.allowed, false);
  p.allow(123);
  assert.equal(new PublishPermission(file).allowedAt, 123);
  p.revoke();
  assert.equal(new PublishPermission(file).allowed, false);
  assert.equal(fs.existsSync(file), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
