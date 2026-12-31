import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EnglishTrainer, PHRASES, matchesPhrase, skeleton, TRANSLATE_BOX } from "../server/src/english.ts";

const P = (en) => PHRASES.find((p) => p.en === en);
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "robo-en-")), "english.json");

test("english: every phrase is heard back as itself, from English letters and from its Cyrillic sound", () => {
  for (const p of PHRASES) {
    assert.ok(matchesPhrase(p.en, p), `${p.en} by spelling`);
    assert.ok(matchesPhrase(p.sound, p), `${p.en} by sound "${p.sound}"`);
    assert.ok(skeleton(p.en.split(" ")[0]) !== "" || p.en.length > 1, `${p.en} has a skeleton`);
  }
});

test("english: lenient on accent and recognition, strict on other words", () => {
  const yes = [["Hello", "хелло"], ["Hello", "hi"], ["Thank you", "сенкью"], ["Thank you", "фэнк ю"], ["Three", "сри"], ["What is your name?", "вот из ё нейм"],
    ["Good morning", "гуд монинг"], ["Let's build a house", "lets build a house"], ["I am fine", "I'm fine"], ["Goodbye", "bye"], ["Yes", "ес"], ["Cat", "Cat."]];
  const no = [["Hello", "привет"], ["Thank you", "спасибо"], ["Yes", "no"], ["Two", "три"], ["Red", "blue"], ["Green", "три"], ["Good night", "good morning"],
    ["Six", "seven"], ["Nine", "five"], ["Goodbye", "пока"], ["Hello", "Робо, построй большой замок с башнями"]];
  for (const [en, a] of yes) assert.ok(matchesPhrase(a, P(en)), `${en} <- ${a}`);
  for (const [en, a] of no) assert.ok(!matchesPhrase(a, P(en)), `${en} x ${a}`);
});

test("english: a new phrase is repeat-after-me, after two right repeats it is asked as a translation, a wrong one sends it back", () => {
  const list = [PHRASES[0]]; // one phrase: every question is the same one
  const t = new EnglishTrainer(tmp(), () => 0, list);
  assert.equal(t.start("build a tower").mode, "repeat");
  let a = t.answer("hello", 10, 0);
  assert.equal(a.right, true);
  assert.equal(a.next.mode, "repeat");
  a = t.answer("хэллоу", 10, 0);
  assert.equal(a.next.mode, "translate", `box ${TRANSLATE_BOX} means translate`);
  a = t.answer("привет", 10, 0);
  assert.equal(a.right, false);
  assert.equal(a.question.mode, "translate");
  assert.equal(a.next.mode, "repeat");
});

test("english: the task starts after perTask right answers, with a star kept on disk", () => {
  const file = tmp();
  const t = new EnglishTrainer(file, () => 0);
  const q1 = t.start("построй замок");
  assert.equal(q1.phrase.en, "Hello", "phrases start at the top of the list");
  const a1 = t.answer(q1.phrase.en, 2, 0);
  assert.equal(a1.done, false);
  const a2 = t.answer(a1.next.phrase.en, 2, 0);
  assert.equal(a2.done, true);
  assert.equal(a2.command, "построй замок");
  assert.equal(new EnglishTrainer(file).stars, 1);
});

test("english: three misses start the task anyway, without a star", () => {
  const t = new EnglishTrainer(tmp(), () => 0);
  t.start("build");
  t.answer("не знаю", 2, 0);
  t.answer("банан", 2, 0);
  const a = t.answer("что", 2, 0);
  assert.equal(a.done, true);
  assert.equal(a.gaveUp, true);
  assert.equal(t.stars, 0);
});

test("english: new phrases join a few at a time, in list order", () => {
  const t = new EnglishTrainer(tmp(), () => 0.999);
  const seen = new Set();
  t.start("x");
  for (let i = 0; i < 12; i++) {
    const q = t.quiz.question;
    seen.add(q.phrase.en);
    t.answer("банан", 100, 0); // always wrong: nothing gets familiar
    if (!t.expectsAnswer) t.start("x");
  }
  assert.ok(seen.size <= 4, `at most 4 unfamiliar phrases at once, got ${[...seen].join(", ")}`);
  assert.deepEqual([...seen].sort(), PHRASES.slice(0, seen.size).map((p) => p.en).sort());
});
