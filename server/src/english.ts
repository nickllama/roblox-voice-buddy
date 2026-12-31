import fs from "node:fs";

/**
 * English phrases before a task (off by default, a parent toggle; added 2026-12-30).
 *
 * Works like the multiplication quiz (math.ts): the child gives Robo a task, Robo keeps it and asks
 * `perTask` English phrases first, then starts the task. The server asks and checks on its own, without
 * Claude, so it costs no tokens. Progress is kept in workspace/english.json.
 *
 * Mixed mode, as the parent chose: a new or weak phrase is "repeat after me" (Robo says it in English and
 * what it means), a phrase the child has repeated right twice becomes "translate" (Robo says the Russian
 * meaning, the child answers in English). A wrong translation sends the phrase back to "repeat".
 * Phrases come in the order of the list below, a few at a time: a new one joins only while fewer than
 * MAX_UNFAMILIAR phrases are still at the "repeat" stage, so the child is never flooded with new words.
 *
 * Checking a seven-year-old's English through speech recognition has to be lenient: Deepgram (language
 * "ru") writes clear English in Latin letters (checked 2026-12-30), Edge's Russian recognition writes it
 * in Cyrillic ("хэллоу"), and the pronunciation is a child's. So both the answer and the phrase are cut
 * down to a consonant skeleton (skeleton()) and compared with a small edit distance (matches()).
 * The meanings are Russian, so the practice is for Russian-speaking children (index.ts checks the language).
 */

export interface Phrase {
  /** The English phrase as Robo says it. */
  en: string;
  /** What it means, in Russian. */
  ru: string;
  /** How a Russian speaker says it, in Cyrillic: Edge's Russian recognition writes English like this. */
  sound: string;
  /** Other answers that count in "translate": "hi" for "привет". */
  alt?: string[];
}

/** Primary-school phrases in the order they are introduced: greetings, colours, numbers, animals, then short sentences. */
export const PHRASES: Phrase[] = [
  { en: "Hello", ru: "привет", sound: "хэллоу", alt: ["hi", "хай"] },
  { en: "Goodbye", ru: "пока", sound: "гудбай", alt: ["bye", "бай"] },
  { en: "Thank you", ru: "спасибо", sound: "сэнк ю", alt: ["thanks", "сэнкс"] },
  { en: "Please", ru: "пожалуйста", sound: "плиз" },
  { en: "Yes", ru: "да", sound: "йес" },
  { en: "No", ru: "нет", sound: "ноу" },
  { en: "Good morning", ru: "доброе утро", sound: "гуд морнинг" },
  { en: "Good night", ru: "спокойной ночи", sound: "гуд найт" },
  { en: "Sorry", ru: "извини", sound: "сорри" },
  { en: "How are you?", ru: "как дела?", sound: "хау ар ю" },
  { en: "I am fine", ru: "у меня всё хорошо", sound: "ай эм файн", alt: ["I'm fine", "fine", "айм файн", "файн"] },
  { en: "What is your name?", ru: "как тебя зовут?", sound: "уот из ёр нейм", alt: ["what's your name", "уотс ёр нейм"] },
  { en: "Nice to meet you", ru: "приятно познакомиться", sound: "найс ту мит ю" },
  { en: "Red", ru: "красный", sound: "рэд" },
  { en: "Blue", ru: "синий", sound: "блу" },
  { en: "Green", ru: "зелёный", sound: "грин" },
  { en: "Yellow", ru: "жёлтый", sound: "йеллоу" },
  { en: "Black", ru: "чёрный", sound: "блэк" },
  { en: "White", ru: "белый", sound: "уайт" },
  { en: "Orange", ru: "оранжевый", sound: "оранж" },
  { en: "Pink", ru: "розовый", sound: "пинк" },
  { en: "One", ru: "один", sound: "уан" },
  { en: "Two", ru: "два", sound: "ту" },
  { en: "Three", ru: "три", sound: "сри", alt: ["фри"] },
  { en: "Four", ru: "четыре", sound: "фо" },
  { en: "Five", ru: "пять", sound: "файв" },
  { en: "Six", ru: "шесть", sound: "сикс" },
  { en: "Seven", ru: "семь", sound: "сэвэн" },
  { en: "Eight", ru: "восемь", sound: "эйт" },
  { en: "Nine", ru: "девять", sound: "найн" },
  { en: "Ten", ru: "десять", sound: "тэн" },
  { en: "Cat", ru: "кошка", sound: "кэт" },
  { en: "Dog", ru: "собака", sound: "дог" },
  { en: "Bird", ru: "птица", sound: "бёрд" },
  { en: "Fish", ru: "рыба", sound: "фиш" },
  { en: "Horse", ru: "лошадь", sound: "хорс" },
  { en: "Cow", ru: "корова", sound: "кау" },
  { en: "Pig", ru: "свинья", sound: "пиг" },
  { en: "Mouse", ru: "мышь", sound: "маус" },
  { en: "Rabbit", ru: "кролик", sound: "рэббит" },
  { en: "Lion", ru: "лев", sound: "лайон" },
  { en: "Frog", ru: "лягушка", sound: "фрог" },
  { en: "Bear", ru: "медведь", sound: "бэа" },
  { en: "Mom", ru: "мама", sound: "мам", alt: ["mum", "mother", "мазер"] },
  { en: "Dad", ru: "папа", sound: "дэд", alt: ["daddy", "father", "фазер"] },
  { en: "Brother", ru: "брат", sound: "бразер" },
  { en: "Sister", ru: "сестра", sound: "систер" },
  { en: "Friend", ru: "друг", sound: "фрэнд" },
  { en: "Boy", ru: "мальчик", sound: "бой" },
  { en: "Girl", ru: "девочка", sound: "гёрл" },
  { en: "House", ru: "дом", sound: "хаус", alt: ["home", "хоум"] },
  { en: "Tree", ru: "дерево", sound: "три" },
  { en: "Sun", ru: "солнце", sound: "сан" },
  { en: "Car", ru: "машина", sound: "кар" },
  { en: "Ball", ru: "мяч", sound: "бол" },
  { en: "Book", ru: "книга", sound: "бук" },
  { en: "Apple", ru: "яблоко", sound: "эпл" },
  { en: "Water", ru: "вода", sound: "уотер" },
  { en: "Door", ru: "дверь", sound: "дор" },
  { en: "Window", ru: "окно", sound: "уиндоу" },
  { en: "Castle", ru: "замок", sound: "касл" },
  { en: "Game", ru: "игра", sound: "гейм" },
  { en: "Head", ru: "голова", sound: "хэд" },
  { en: "Hand", ru: "рука", sound: "хэнд" },
  { en: "Eyes", ru: "глаза", sound: "айз" },
  { en: "Nose", ru: "нос", sound: "ноуз" },
  { en: "Mouth", ru: "рот", sound: "маус" },
  { en: "Big", ru: "большой", sound: "биг" },
  { en: "Small", ru: "маленький", sound: "смол", alt: ["little", "литл"] },
  { en: "Happy", ru: "весёлый", sound: "хэппи" },
  { en: "Sad", ru: "грустный", sound: "сэд" },
  { en: "Hot", ru: "горячий", sound: "хот" },
  { en: "Cold", ru: "холодный", sound: "коулд" },
  { en: "Fast", ru: "быстрый", sound: "фаст" },
  { en: "Good", ru: "хороший", sound: "гуд" },
  { en: "Look!", ru: "смотри!", sound: "лук" },
  { en: "Come here", ru: "иди сюда", sound: "кам хир" },
  { en: "Sit down", ru: "садись", sound: "сит даун" },
  { en: "Stand up", ru: "встань", sound: "стэнд ап" },
  { en: "Let's play", ru: "давай играть", sound: "летс плэй" },
  { en: "I like it", ru: "мне нравится", sound: "ай лайк ит" },
  { en: "I love you", ru: "я тебя люблю", sound: "ай лав ю" },
  { en: "What is this?", ru: "что это?", sound: "уот из зис", alt: ["what's this", "уотс зис"] },
  { en: "It is a cat", ru: "это кошка", sound: "ит из э кэт", alt: ["it's a cat", "итс э кэт"] },
  { en: "I have a ball", ru: "у меня есть мяч", sound: "ай хэв э бол" },
  { en: "I can jump", ru: "я умею прыгать", sound: "ай кэн джамп" },
  { en: "I am hungry", ru: "я хочу есть", sound: "ай эм хангри", alt: ["I'm hungry", "айм хангри"] },
  { en: "Help me, please", ru: "помоги мне, пожалуйста", sound: "хэлп ми плиз" },
  { en: "Open the door", ru: "открой дверь", sound: "оупэн зэ дор" },
  { en: "Where is the dog?", ru: "где собака?", sound: "уэа из зэ дог", alt: ["where's the dog", "уэаз зэ дог"] },
  { en: "Good job", ru: "молодец", sound: "гуд джоб", alt: ["well done", "уэл дан"] },
  { en: "Let's build a house", ru: "давай построим дом", sound: "летс билд э хаус" },
];

interface PhraseState { box: number; due: number; right: number; wrong: number }
interface EnglishFile {
  phrases: Record<string, PhraseState>;
  asked: number;
  stars: number;
  right: number;
  recent?: string[];
}

export type Mode = "repeat" | "translate";
export interface Question { phrase: Phrase; mode: Mode }

export interface EnglishQuiz {
  command: string;
  right: number;
  question: Question;
  misses: number;
}

export interface EnglishAnswer {
  right: boolean;
  question: Question;
  quizRight: number;
  done: boolean;
  gaveUp: boolean;
  command: string;
  next: Question | null;
  stars: number;
  bonus: boolean;
}

export const MAX_MISSES = 3;
/** A phrase in this box or higher is asked as "translate"; below it, "repeat after me". */
export const TRANSLATE_BOX = 2;
/** A phrase in this box or higher counts as learned in the panel. */
export const LEARNED_BOX = 3;
const INTERVALS = [1, 3, 6, 12, 25];
/** New phrases join only while fewer than this many are still at the "repeat" stage. */
const MAX_UNFAMILIAR = 4;
const RECENT = 3;

const keyOf = (p: Phrase) => p.en.toLowerCase();

export class EnglishTrainer {
  private s: EnglishFile = { phrases: {}, asked: 0, stars: 0, right: 0 };
  private q: EnglishQuiz | null = null;

  constructor(private readonly file: string, private readonly rng: () => number = Math.random, private readonly list: Phrase[] = PHRASES) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<EnglishFile>;
      if (raw && typeof raw.phrases === "object" && raw.phrases) {
        this.s = { phrases: raw.phrases, asked: raw.asked! | 0, stars: raw.stars! | 0, right: raw.right! | 0, recent: Array.isArray(raw.recent) ? raw.recent : [] };
      }
    } catch {}
  }

  private save() {
    try { fs.writeFileSync(this.file, JSON.stringify(this.s, null, 2)); } catch {}
  }

  get expectsAnswer(): boolean { return this.q !== null; }
  get quiz(): Readonly<EnglishQuiz> | null { return this.q; }
  get stars(): number { return this.s.stars; }

  /** The child gave a task: keep it and return the first question. */
  start(command: string): Question | null {
    const qn = this.pick();
    if (!qn) return null;
    this.q = { command, right: 0, question: qn, misses: 0 };
    this.asked(qn.phrase);
    this.save();
    return qn;
  }

  replaceCommand(command: string) { if (this.q) this.q.command = command; }
  cancel() { this.q = null; }

  /** A phrase that is not an answer (another task). Returns the kept task when this was one miss too many. */
  noAnswer(): { gaveUp: boolean; command: string; question: Question } | null {
    const q = this.q;
    if (!q) return null;
    q.misses += 1;
    if (q.misses < MAX_MISSES) return { gaveUp: false, command: q.command, question: q.question };
    this.q = null;
    return { gaveUp: true, command: q.command, question: q.question };
  }

  /** The child's phrase while a quiz is open: right when it sounds like the phrase (or an accepted alternative). */
  answer(text: string, perTask: number, bonusAfterRight: number): EnglishAnswer | null {
    const q = this.q;
    if (!q) return null;
    const asked = q.question;
    const { phrase } = asked;
    const k = keyOf(phrase);
    const st = this.s.phrases[k] ?? { box: 0, due: 0, right: 0, wrong: 0 };
    const right = !isDontKnowEn(text) && matchesPhrase(text, phrase);
    this.s.asked += 1;
    if (right) { st.box = Math.min(4, st.box + 1); st.right += 1; this.s.right += 1; q.right += 1; }
    else { st.box = 0; st.wrong += 1; q.misses += 1; }
    st.due = this.s.asked + INTERVALS[st.box];
    this.s.phrases[k] = st;
    const bonus = right && bonusAfterRight > 0 && this.s.right % bonusAfterRight === 0;
    const gaveUp = !right && q.misses >= MAX_MISSES;
    const done = gaveUp || q.right >= Math.max(1, perTask);
    let next: Question | null = null;
    if (done) {
      if (!gaveUp) this.s.stars += 1;
      this.q = null;
    } else {
      next = this.pick() ?? this.question(phrase);
      q.question = next;
      this.asked(next.phrase);
    }
    this.save();
    return { right, question: asked, quizRight: q.right, done, gaveUp, command: q.command, next, stars: this.s.stars, bonus };
  }

  private question(p: Phrase): Question {
    return { phrase: p, mode: modeFor(this.s.phrases[keyOf(p)]?.box ?? 0) };
  }

  /**
   * The next phrase: from those already met plus, while few are unfamiliar, the next new one in list order.
   * Weighted like the times tables: weak and due phrases more often, learned ones rarely, the last few skipped.
   */
  pick(): Question | null {
    const seen = this.list.filter((p) => this.s.phrases[keyOf(p)]);
    const unfamiliar = seen.filter((p) => this.s.phrases[keyOf(p)].box < TRANSLATE_BOX).length;
    const fresh = this.list.find((p) => !this.s.phrases[keyOf(p)]);
    // The very first question, and whenever few phrases are still new to the child, brings in the next one.
    const every = fresh && (unfamiliar < MAX_UNFAMILIAR || seen.length === 0) ? [...seen, fresh] : seen;
    if (!every.length) return null;
    const recent = new Set((this.s.recent ?? []).slice(-Math.min(RECENT, every.length - 1)));
    let pool = every.filter((p) => !recent.has(keyOf(p)));
    if (!pool.length) pool = every;
    const weight = (p: Phrase) => {
      const st = this.s.phrases[keyOf(p)];
      let w = !st ? 3 : [4, 3, 2, 1, 0.5][st.box] ?? 0.5;
      if (st && st.box < 4 && st.due <= this.s.asked) w *= 2;
      return w;
    };
    const ws = pool.map(weight);
    let r = this.rng() * ws.reduce((x, y) => x + y, 0);
    for (let i = 0; i < pool.length; i++) { r -= ws[i]; if (r < 0) return this.question(pool[i]); }
    return this.question(pool[pool.length - 1]);
  }

  private asked(p: Phrase) {
    this.s.recent = [...(this.s.recent ?? []), keyOf(p)].slice(-RECENT);
  }

  /** For the parent panel. */
  progress(): { stars: number; right: number; met: number; learned: number; total: number } {
    const states = this.list.map((p) => this.s.phrases[keyOf(p)]);
    return {
      stars: this.s.stars,
      right: this.s.right,
      met: states.filter(Boolean).length,
      learned: states.filter((st) => (st?.box ?? 0) >= LEARNED_BOX).length,
      total: this.list.length,
    };
  }
}

export function modeFor(box: number): Mode { return box >= TRANSLATE_BOX ? "translate" : "repeat"; }

// ---------- checking a spoken answer ----------

const CYR: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "i", к: "k", л: "l", м: "m", н: "n",
  о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sh", ъ: "", ы: "i", ь: "", э: "e", ю: "u", я: "a",
};

/**
 * A word cut down to how it sounds, so English spelling, a Russian speaker's Cyrillic and a child's
 * pronunciation meet: "thank" and "сэнк" both become "snk", "hello" and "хэллоу" both "hl".
 * Vowels are dropped, sound-alike consonants merged (th/z to s, w to v, c/q to k), doubles collapsed.
 */
export function skeleton(word: string): string {
  let w = word.toLowerCase().replace(/['’]/g, "");
  w = [...w].map((ch) => CYR[ch] ?? ch).join("");
  w = w.replace(/[^a-z]/g, "");
  w = w
    .replace(/^kn/, "n").replace(/^wr/, "r").replace(/^wh/, "v")
    .replace(/igh/g, "ai").replace(/ght/g, "t")
    .replace(/th/g, "s").replace(/ph/g, "f").replace(/ck/g, "k")
    .replace(/c(?=[eiy])/g, "s").replace(/c/g, "k").replace(/q/g, "k").replace(/x/g, "ks")
    .replace(/w/g, "v").replace(/z/g, "s").replace(/j/g, "dzh")
    .replace(/ng$/, "n");
  w = w.replace(/[aeiouy]/g, "");
  return w.replace(/(.)\1+/g, "$1");
}

function lev(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

const words = (t: string) => t.toLowerCase().split(/[^\p{L}'’]+/u).filter(Boolean);

/** One target (an English phrase or its Cyrillic sound) heard in the answer, allowing a few slips. */
function heard(answer: string, target: string): boolean {
  const tw = words(target).map(skeleton).filter(Boolean);
  const aw = words(answer).map(skeleton).filter(Boolean);
  if (!tw.length || !aw.length) return false;
  // A long phrase is another task that happens to hold a similar word ("построй мне кота"), not an answer.
  if (aw.length > tw.length + 3) return false;
  const t = tw.join("");
  // Short targets ("yes", "no", "hi"): one whole word of the answer must sound the same, in a short answer.
  if (t.length <= 2) return aw.length <= 3 && aw.some((w) => w === t);
  // Longer ones: somewhere in the answer, a run of words that sounds close to the target.
  const tol = t.length <= 4 ? 1 : Math.floor(t.length * 0.34);
  for (let i = 0; i < aw.length; i++) {
    let run = "";
    for (let j = i; j < aw.length && run.length <= t.length + tol; j++) {
      run += aw[j];
      if (Math.abs(run.length - t.length) <= tol && lev(run, t) <= tol) return true;
    }
  }
  return false;
}

/** The answer sounds like the phrase, its Cyrillic sound or one of its alternatives. */
export function matchesPhrase(answer: string, p: Phrase): boolean {
  return [p.en, p.sound, ...(p.alt ?? [])].some((t) => heard(answer, t));
}

export function isDontKnowEn(text: string): boolean {
  return /не\s+знаю|не\s+помню|забыл|без\s+понятия|don'?t\s+know|dunno|no\s+idea|forgot/i.test(text.replace(/ё/g, "е"));
}
