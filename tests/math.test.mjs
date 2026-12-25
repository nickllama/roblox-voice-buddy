import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MathTrainer, lastNumber, hasCommand, isDontKnow, parseTables } from "../server/src/math.ts";

const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "robo-math-")), "math.json");

test("math: numbers said aloud, in digits or words, Russian and English", () => {
  assert.equal(lastNumber("12"), 12);
  assert.equal(lastNumber("девять"), 9);
  assert.equal(lastNumber("Это будет сорок два."), 42);
  assert.equal(lastNumber("три умножить на три девять"), 9);
  assert.equal(lastNumber("forty-two"), 42);
  assert.equal(lastNumber("twenty"), 20);
  assert.equal(lastNumber("построй дом"), null);
});

test("math: an answer with a command in it also goes to Claude, a bare answer does not", () => {
  assert.equal(hasCommand("девять"), false);
  assert.equal(hasCommand("это будет 12"), false);
  assert.equal(hasCommand("три умножить на три девять"), false);
  assert.equal(hasCommand("девять, а теперь построй большой замок"), true);
});

test("math: tables from the panel", () => {
  assert.deepEqual(parseTables("5, 2,2; 11 x 3"), [2, 3, 5]);
  assert.deepEqual(parseTables([4, "7"]), [4, 7]);
});

const right = (f) => String(f.a * f.b);

test("math: \"I don't know\" is a wrong answer, a phrase without a number is not an answer", () => {
  assert.equal(isDontKnow("не знаю"), true);
  assert.equal(isDontKnow("я забыл"), true);
  assert.equal(isDontKnow("не знаю, шесть"), false);
  const m = new MathTrainer(file(), () => 0);
  m.start("построй дом", [2]);
  assert.equal(m.answer("построй замок", [2], 3, 10), null);
  const a = m.answer("не знаю", [2], 3, 10);
  assert.equal(a.right, false);
  assert.equal(a.done, false);
});

test("math: a task waits for three right answers, wrong ones in between do not count", () => {
  const m = new MathTrainer(file(), () => 0);
  const tables = [2, 3, 4];
  let f = m.start("построй большой замок", tables);
  assert.ok(f);
  assert.equal(m.expectsAnswer, true);
  // right, wrong, right, wrong, right: done on the fifth answer
  const plan = [true, false, true, false, true];
  let last;
  for (const ok of plan) {
    last = m.answer(ok ? right(f) : "1", tables, 3, 10);
    assert.equal(last.right, ok);
    if (!last.done) {
      assert.ok(last.next);
      assert.notEqual(`${last.next.a}x${last.next.b}`, `${f.a}x${f.b}`, "the next question is another fact");
      if (!ok) assert.notEqual(last.next.a, f.a, "after a wrong answer: another multiplier");
      f = last.next;
    }
  }
  assert.equal(last.done, true);
  assert.equal(last.command, "построй большой замок");
  assert.equal(last.quizRight, 3);
  assert.equal(last.stars, 1);
  assert.equal(m.expectsAnswer, false);
});

test("math: another task said during the quiz replaces the kept one; cancel forgets it", () => {
  const m = new MathTrainer(file(), () => 0);
  m.start("построй дом", [2]);
  m.replaceCommand("построй ракету");
  assert.equal(m.quiz.command, "построй ракету");
  m.cancel();
  assert.equal(m.expectsAnswer, false);
  assert.equal(m.answer("4", [2], 3, 10), null);
});

test("math: the bonus comes every N right answers in all, a star every finished quiz, and progress survives a restart", () => {
  const f0 = file();
  const m = new MathTrainer(f0, () => 0);
  const bonuses = [];
  for (let quiz = 0; quiz < 2; quiz++) {
    let f = m.start("построй дом", [2, 3]);
    for (let i = 0; i < 3; i++) {
      const a = m.answer(right(f), [2, 3], 3, 4);
      bonuses.push(a.bonus);
      f = a.next;
    }
  }
  assert.deepEqual(bonuses, [false, false, false, true, false, false]);
  const again = new MathTrainer(f0);
  const p = again.progress([2, 3]);
  assert.equal(p.stars, 2);
  assert.equal(p.right, 6);
  assert.equal(p.tables[0].total, 9); // x2..x10
  assert.equal(again.expectsAnswer, false); // the quiz and the task are not kept over a restart
});

test("math: facts are mixed across the tables and come from 2..10", () => {
  let seed = 7;
  const rng = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const m = new MathTrainer(file(), rng);
  const tables = [2, 3, 4];
  const seen = new Set();
  let prev = "";
  for (let quiz = 0; quiz < 10; quiz++) {
    let f = m.start("x y", tables);
    for (;;) {
      const k = `${f.a}x${f.b}`;
      assert.notEqual(k, prev);
      assert.ok(tables.includes(f.a) && f.b >= 2 && f.b <= 10);
      prev = k;
      seen.add(f.a);
      const a = m.answer(right(f), tables, 3, 10);
      if (a.done) break;
      f = a.next;
    }
  }
  assert.equal(seen.size, 3);
});

test("math: a file from the earlier mode still loads, its right answers counted from the facts", () => {
  const f0 = file();
  fs.writeFileSync(f0, JSON.stringify({ facts: { "2x3": { box: 1, due: 4, right: 2, wrong: 1 } }, asked: 3, stars: 2, pending: { a: 2, b: 4, phase: "asked", skipped: 0 } }));
  const m = new MathTrainer(f0);
  assert.equal(m.stars, 2);
  assert.equal(m.progress([2]).right, 2);
  assert.equal(m.expectsAnswer, false);
});

test("math: questions come in random order, not 2x2, 2x3, 2x4, and none repeats within four questions", () => {
  let seed = 11;
  const rng = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const m = new MathTrainer(file(), rng);
  const tables = [2, 3, 4];
  const asked = [];
  let f = m.start("x y", tables);
  for (let i = 0; i < 60; i++) {
    asked.push(f);
    const a = m.answer(i % 4 === 0 ? "1" : right(f), tables, 1000, 0); // a long quiz with some wrong answers
    f = a.done ? m.start("x y", tables) : a.next; // three misses end a quiz: start the next one
  }
  const keys = asked.map((x) => `${x.a}x${x.b}`);
  for (let i = 1; i < keys.length; i++) assert.ok(!keys.slice(Math.max(0, i - 4), i).includes(keys[i]), `repeat at ${i}: ${keys.slice(0, i + 1).join(" ")}`);
  const inOrder = asked.slice(1).filter((x, i) => x.a === asked[i].a && x.b === asked[i].b + 1).length;
  assert.ok(inOrder <= 4, `in table order ${inOrder} times: ${keys.join(" ")}`);
});

test("math: a multiplication question in Claude's own reply is noticed", async () => {
  const { claudeAskedMaths } = await import("../server/src/agent/session.ts");
  assert.equal(claudeAskedMaths("Построил замок! А сколько будет шесть умножить на восемь?"), true);
  assert.equal(claudeAskedMaths("What is 6 x 8?"), true);
  assert.equal(claudeAskedMaths("Готово! Замок стоит у спавна. Что строим дальше?"), false);
  assert.equal(claudeAskedMaths("Я умножил башни: теперь их шесть."), false);
});

test("math: after three misses the quiz gives up and the task starts anyway, without a star", () => {
  const m = new MathTrainer(file(), () => 0);
  m.start("построй дом", [2, 3]);
  assert.equal(m.answer("1", [2, 3], 1, 10).done, false);
  assert.equal(m.noAnswer().gaveUp, false); // "a что?" said instead of an answer
  const a = m.answer("не знаю", [2, 3], 1, 10);
  assert.equal(a.done, true);
  assert.equal(a.gaveUp, true);
  assert.equal(a.command, "построй дом");
  assert.equal(a.stars, 0);
  assert.equal(m.expectsAnswer, false);
  m.start("построй ракету", [2, 3]);
  m.noAnswer(); m.noAnswer();
  const g = m.noAnswer();
  assert.equal(g.gaveUp, true);
  assert.equal(g.command, "построй ракету");
  assert.equal(m.expectsAnswer, false);
});

test("math: one right answer is enough when perTask is 1", () => {
  const m = new MathTrainer(file(), () => 0);
  const f = m.start("построй дом", [2]);
  const a = m.answer(right(f), [2], 1, 10);
  assert.equal(a.done, true);
  assert.equal(a.gaveUp, false);
  assert.equal(a.stars, 1);
});
