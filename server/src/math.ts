import fs from "node:fs";

/**
 * Multiplication before every task (off by default, a parent toggle).
 *
 * The child gives Robo a task. Instead of starting it, Robo says "First tell me the times table" and asks
 * a fact. Robo keeps the task and asks until the child has given `perTask` right answers (wrong ones in
 * between are fine and do not count). A wrong answer hears the right one and the next question is another
 * fact. After the last right answer Robo starts the task it kept. After MAX_MISSES wrong answers or
 * phrases without an answer Robo gives up and starts the task anyway: on 2026-12-25 the quiz "never ended"
 * (no sound, bad recognition) and the child could not build at all. Each finished quiz is one star; every
 * `bonusAfterRight` right answers in all, Robo also builds a small surprise in the game.
 *
 * The server does all of this itself, without Claude: the lines are fixed phrases and the answer is
 * checked here, so it costs no tokens. Progress (facts, stars) is kept in workspace/math.json; the quiz
 * in progress and the kept task live in memory only, so a restart never starts an old task by surprise.
 *
 * Which fact comes next: a simple Leitner scheme. Every fact has a box 0..4; a right answer moves it
 * up, a wrong one back to 0. A fact in box n is asked again after INTERVALS[n] other questions.
 * The order is random (the parent asked for it twice: in table order the child heard 2x2, 2x3, 2x4),
 * weighted so weak, new and due facts come more often; see pick().
 */

export interface Fact { a: number; b: number }
interface FactState { box: number; due: number; right: number; wrong: number }
interface MathFile {
  facts: Record<string, FactState>;
  /** Questions answered so far; "due" counts in these. */
  asked: number;
  /** One per finished quiz. */
  stars: number;
  /** Right answers in all; the bonus comes every bonusAfterRight of them. */
  right: number;
  /** The last facts asked, newest last, so the next ones are different. */
  recent?: string[];
}

export interface Quiz {
  /** The task the child gave; Robo starts it when the quiz is done. */
  command: string;
  /** Right answers in this quiz so far. */
  right: number;
  /** The question Robo asked and waits for. */
  fact: Fact;
  /** Wrong answers and phrases without an answer in this quiz. */
  misses: number;
}

/** Wrong answers plus phrases without an answer after which the task starts anyway. */
export const MAX_MISSES = 3;

/** Questions to wait before asking a fact again, by its box. Box 4 means learned. */
const INTERVALS = [1, 3, 6, 12, 25];
export const LEARNED_BOX = 3;
/** The second factor: 2..10 (the parent listed 2x2 up to 2x10). */
const SECOND = [2, 3, 4, 5, 6, 7, 8, 9, 10];
/** How many of the last facts are not asked again right away. */
const RECENT = 4;

const key = (f: Fact) => `${f.a}x${f.b}`;

export interface QuizAnswer {
  right: boolean;
  fact: Fact;
  given: number;
  /** Right answers in this quiz, after this one. */
  quizRight: number;
  /** The quiz is done: start `command`. */
  done: boolean;
  /** Done because of too many misses, not right answers: no star. */
  gaveUp: boolean;
  command: string;
  /** The next question when the quiz goes on. */
  next: Fact | null;
  stars: number;
  /** This answer reached a multiple of bonusAfterRight right answers in all. */
  bonus: boolean;
}

export class MathTrainer {
  private s: MathFile = { facts: {}, asked: 0, stars: 0, right: 0 };
  private q: Quiz | null = null;

  constructor(private readonly file: string, private readonly rng: () => number = Math.random) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<MathFile>;
      if (raw && typeof raw.facts === "object" && raw.facts) {
        // Files from the earlier "teach after one command, ask after the next" mode have no "right": count it from the facts.
        const right = typeof raw.right === "number" ? raw.right : Object.values(raw.facts).reduce((n, f) => n + (f.right | 0), 0);
        this.s = { facts: raw.facts, asked: raw.asked! | 0, stars: raw.stars! | 0, right, recent: Array.isArray(raw.recent) ? raw.recent : [] };
      }
    } catch {}
  }

  private save() {
    try { fs.writeFileSync(this.file, JSON.stringify(this.s, null, 2)); } catch {}
  }

  /** A quiz is open: the child's next phrase with a number is the answer. */
  get expectsAnswer(): boolean { return this.q !== null; }
  get quiz(): Readonly<Quiz> | null { return this.q; }
  get stars(): number { return this.s.stars; }

  /** The child gave a task: keep it and return the first question. null when there are no tables. */
  start(command: string, tables: number[]): Fact | null {
    const f = this.pick(tables);
    if (!f) return null;
    this.q = { command, right: 0, fact: f, misses: 0 };
    this.asked(f);
    this.save();
    return f;
  }

  /** The child gave another task instead of an answer: it replaces the kept one, the question stays. */
  replaceCommand(command: string) { if (this.q) this.q.command = command; }

  /** Stop, bedtime, a break: forget the quiz and the task. */
  cancel() { this.q = null; }

  /** A phrase that is not an answer. Returns the kept task when this was one miss too many (the quiz is over). */
  noAnswer(): { gaveUp: boolean; command: string; fact: Fact } | null {
    const q = this.q;
    if (!q) return null;
    q.misses += 1;
    if (q.misses < MAX_MISSES) return { gaveUp: false, command: q.command, fact: q.fact };
    this.q = null;
    return { gaveUp: true, command: q.command, fact: q.fact };
  }

  /**
   * The child's phrase while a quiz is open. null: no number in it, so it is not an answer.
   * "I don't know" counts as a wrong answer: Robo says the right one and asks another fact.
   */
  answer(text: string, tables: number[], perTask: number, bonusAfterRight: number): QuizAnswer | null {
    const q = this.q;
    if (!q) return null;
    const dunno = isDontKnow(text);
    const given = dunno ? -1 : lastNumber(text);
    if (given === null) return null;
    const fact = q.fact;
    const st = this.s.facts[key(fact)] ?? { box: 0, due: 0, right: 0, wrong: 0 };
    const right = given === fact.a * fact.b;
    this.s.asked += 1;
    if (right) { st.box = Math.min(4, st.box + 1); st.right += 1; this.s.right += 1; q.right += 1; }
    else { st.box = 0; st.wrong += 1; q.misses += 1; }
    st.due = this.s.asked + INTERVALS[st.box];
    this.s.facts[key(fact)] = st;
    const bonus = right && bonusAfterRight > 0 && this.s.right % bonusAfterRight === 0;
    const gaveUp = !right && q.misses >= MAX_MISSES;
    const done = gaveUp || q.right >= Math.max(1, perTask);
    let next: Fact | null = null;
    if (done) {
      if (!gaveUp) this.s.stars += 1;
      this.q = null;
    } else {
      next = this.pick(tables, !right) ?? fact;
      q.fact = next;
      this.asked(next);
    }
    this.save();
    return { right, fact, given, quizRight: q.right, done, gaveUp, command: q.command, next, stars: this.s.stars, bonus };
  }

  /**
   * The next fact from the given tables, at random. Weak and new facts are more likely, learned ones
   * rarer, due ones (Leitner) twice as likely; the last few facts are skipped so nothing comes back at
   * once, and another table is more likely than the last one. otherTable: only another table, when there
   * is one (after a wrong answer the parent wants "another multiplier").
   */
  pick(tables: number[], otherTable = false): Fact | null {
    const every = tables.flatMap((a) => SECOND.map((b) => ({ a, b })));
    if (!every.length) return null;
    const recent = new Set((this.s.recent ?? []).slice(-Math.min(RECENT, every.length - 1)));
    const lastTable = Number((this.s.recent ?? []).at(-1)?.split("x")[0]);
    let pool = every.filter((f) => !recent.has(key(f)));
    if (!pool.length) pool = every;
    if (otherTable && pool.some((f) => f.a !== lastTable)) pool = pool.filter((f) => f.a !== lastTable);
    const weight = (f: Fact) => {
      const st = this.s.facts[key(f)];
      let w = !st ? 3 : [4, 3, 2, 1, 0.5][st.box] ?? 0.5;
      if (st && st.box < 4 && st.due <= this.s.asked) w *= 2;
      if (f.a !== lastTable) w *= 1.5;
      return w;
    };
    const ws = pool.map(weight);
    let r = this.rng() * ws.reduce((x, y) => x + y, 0);
    for (let i = 0; i < pool.length; i++) { r -= ws[i]; if (r < 0) return pool[i]; }
    return pool[pool.length - 1];
  }

  /** Remember the fact asked, so the next few questions are other facts. */
  private asked(f: Fact) {
    this.s.recent = [...(this.s.recent ?? []), key(f)].slice(-RECENT);
  }

  private any<T>(list: T[]): T {
    return list[Math.min(list.length - 1, Math.floor(this.rng() * list.length))];
  }

  /** For the parent panel: stars, right answers and, per table, how many facts are learned. */
  progress(tables: number[]): { stars: number; right: number; tables: { table: number; learned: number; total: number }[] } {
    return {
      stars: this.s.stars,
      right: this.s.right,
      tables: tables.map((a) => ({ table: a, learned: SECOND.filter((b) => (this.s.facts[key({ a, b })]?.box ?? 0) >= LEARNED_BOX).length, total: SECOND.length })),
    };
  }
}

/** "2, 3, 4" from the panel into tables 2..10, sorted, without repeats. */
export function parseTables(v: unknown): number[] {
  const list = Array.isArray(v) ? v : String(v ?? "").split(/[\s,;]+/);
  return [...new Set(list.map((x) => Math.round(Number(x))).filter((n) => n >= 2 && n <= 10))].sort((x, y) => x - y);
}

// ---------- numbers said aloud ----------

const WORDS: Record<string, number> = {
  ноль: 0, один: 1, одна: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9,
  десять: 10, одиннадцать: 11, двенадцать: 12, тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16,
  семнадцать: 17, восемнадцать: 18, девятнадцать: 19, двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50,
  шестьдесят: 60, семьдесят: 70, восемьдесят: 80, девяносто: 90, сто: 100,
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100,
};

/**
 * The last number in a phrase, written in digits or said in words (Russian or English, up to 100):
 * "сорок два" is 42, "three times four is twelve" is 12. The last one, because a child often repeats
 * the question before the answer. null when there is none.
 */
export function lastNumber(text: string): number | null {
  const tokens = text.toLowerCase().replace(/ё/g, "е").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const nums: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (/^\d+$/.test(t)) { nums.push(Number(t)); continue; }
    const v = WORDS[t];
    if (v === undefined) continue;
    const unit = WORDS[tokens[i + 1] ?? ""];
    // "сорок два", "forty two": a ten followed by a unit is one number.
    if (v >= 20 && v % 10 === 0 && v < 100 && unit !== undefined && unit >= 1 && unit <= 9) { nums.push(v + unit); i++; continue; }
    nums.push(v);
  }
  return nums.length ? nums[nums.length - 1] : null;
}

/** "Не знаю", "забыл", "I don't know": an answer too, a wrong one. */
export function isDontKnow(text: string): boolean {
  const t = text.toLowerCase().replace(/ё/g, "е");
  return /не\s+знаю|не\s+помню|забыл|без\s+понятия|don'?t\s+know|dunno|no\s+idea|forgot/.test(t) && lastNumber(t) === null;
}

/** Words that may surround a bare answer: "это девять", "будет 12", "ответ: 9". The rest is a command. */
const FILLER = new Set([
  "это", "будет", "равно", "ответ", "наверное", "кажется", "мне", "думаю", "я", "ну", "а", "и", "умножить", "на", "раз", "сколько", "получается", "получится", "х",
  "is", "it", "its", "the", "answer", "equals", "maybe", "i", "think", "um", "uh", "times", "x", "multiplied", "by", "what",
]);

/** True when the phrase holds more than the answer: "девять, а теперь построй замок". */
export function hasCommand(text: string): boolean {
  const rest = text.toLowerCase().replace(/ё/g, "е").split(/[^\p{L}\p{N}]+/u).filter((t) => t && !/^\d+$/.test(t) && WORDS[t] === undefined && !FILLER.has(t));
  return rest.length >= 2;
}
