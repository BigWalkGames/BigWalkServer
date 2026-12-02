import { buildSharedWordBank, computeBaselines, pickMode, targetWeight, type Mode, type PlayerData } from "./wordEngine/engine.js";
import type { Word } from "./wordEngine/words.js";
import { pickWords } from "./rooms/words.js";

/**
 * P49: match word banks built from every player's weak bigrams, so a race challenges
 * everyone evenly. Used by Quick Match (1v1), Custom Game and Party (2 to 8 players). The word engine (`wordEngine/`, copied from the web repo) does the
 * picking; this file feeds it.
 *
 *  - The word list is loaded once, when a source is set, and kept in memory.
 *  - Each player's stats are read when they join, with their own sign-in token, so the server
 *    reads exactly what the player could read themselves (members and guests alike).
 *  - Anything missing (no source, no token, a failed or slow read) counts as "no data": that
 *    player adds nothing to the averaged bank. Without the word list, the match uses the
 *    placeholder list in rooms/words.ts. A match never fails to start because of this.
 *
 * With no source set (local development and tests, unless a test sets one) every match uses
 * the placeholder list, as before. `app.config.ts` sets the Supabase source.
 */

export interface WordBankSource {
  /** Every word, sorted by rank (most common first). */
  fetchWords(): Promise<Word[]>;
  /** The player's stats, read with their own sign-in token. */
  fetchPlayer(userId: string, token: string): Promise<PlayerData>;
}

let source: WordBankSource | null = null;
let wordList: Word[] | null = null;
let loading: Promise<void> | null = null;

/** Sets where words and stats come from (null: placeholder words only), and starts loading the list. */
export function setWordBankSource(next: WordBankSource | null) {
  source = next;
  wordList = null;
  loading = null;
  void loadWordList();
}

/** Loads the word list once. A failure is logged, and the next player who joins retries it. */
export function loadWordList(): Promise<void> {
  const from = source;
  if (!from || wordList) return Promise.resolve();
  loading ??= from
    .fetchWords()
    .then((words) => {
      if (words.length === 0) throw new Error("the words table is empty");
      if (source === from) wordList = words;
    })
    .catch((error) => console.error("could not load the word list; matches use random words", error))
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** A player's stats for the word bank, or null when there are none to read. Never throws. */
export async function loadPlayerStats(userId: string, token: unknown): Promise<PlayerData | null> {
  if (!source || typeof token !== "string" || token.length === 0) return null;
  void loadWordList(); // retry if the list failed to load earlier
  try {
    return await source.fetchPlayer(userId, token);
  } catch (error) {
    console.warn("could not read word engine stats for", userId, error instanceof Error ? error.message : error);
    return null;
  }
}

/** A bigram and how strongly it pulls words into the bank (the engine's target weight). */
export interface BigramTarget {
  bigram: string;
  weight: number;
}

/** What the engine targeted for one player. "no_data": no stats were read (no token, or a failed read). */
export interface PlayerTargets {
  mode: Mode | "no_data";
  bigrams: BigramTarget[];
}

/**
 * How a match's bank was built, for testing P49. Players are in the same order as the
 * `players` argument of matchWords. "placeholder": the word list wasn't loaded, nothing was targeted.
 */
export interface WordBankDebug {
  source: "engine" | "placeholder";
  players: PlayerTargets[];
  /** The players' mean target weight per bigram: what the bank was actually built from. */
  averaged: BigramTarget[];
  /** The words picked by the averaged weights (the rest are common words). */
  targeted: string[];
}

export interface MatchBank {
  words: string[];
  debug: WordBankDebug;
}

/** Bigrams per list in the debug data, strongest first. */
const DEBUG_BIGRAMS = 15;

/**
 * The words for one match, the same for every player: the averaged bank when the word list
 * is loaded, otherwise random words from the placeholder list. `players` holds each player's
 * stats, or null when unknown.
 */
export function matchWords(count: number, players: (PlayerData | null)[]): MatchBank {
  const targets = players.map(playerTargets);
  const averaged = averageTargets(targets, players.length);
  const placeholder = (): MatchBank => ({
    words: pickWords(count),
    debug: { source: "placeholder", players: targets.map(top), averaged: averaged.slice(0, DEBUG_BIGRAMS), targeted: [] },
  });
  if (!wordList) return placeholder();
  try {
    const bank = buildSharedWordBank(wordList, count, players);
    const debug: WordBankDebug = {
      source: "engine",
      players: targets.map(top),
      averaged: averaged.slice(0, DEBUG_BIGRAMS),
      targeted: bank.targeted.map((w) => w.word),
    };
    logBank(debug, count);
    return { words: bank.words.map((w) => w.word), debug };
  } catch (error) {
    console.error("word engine failed; this match uses random words", error);
    return placeholder();
  }
}

/**
 * Every bigram the engine would target for this player, strongest first. Mirrors the rule in
 * buildSharedWordBank: only a player in speed mode adds weight.
 */
function playerTargets(player: PlayerData | null): PlayerTargets {
  if (!player) return { mode: "no_data", bigrams: [] };
  const baselines = computeBaselines(player);
  const mode = pickMode(player, baselines);
  if (mode !== "speed" || !baselines) return { mode, bigrams: [] };
  const bigrams = Object.keys(player.bigramStats)
    .map((bigram) => ({ bigram, weight: targetWeight(bigram, player, baselines) }))
    .filter((t) => t.weight > 0)
    .sort((a, b) => b.weight - a.weight);
  return { mode, bigrams };
}

function averageTargets(targets: PlayerTargets[], playerCount: number): BigramTarget[] {
  const sums = new Map<string, number>();
  for (const t of targets) {
    for (const { bigram, weight } of t.bigrams) sums.set(bigram, (sums.get(bigram) ?? 0) + weight);
  }
  return [...sums]
    .map(([bigram, sum]) => ({ bigram, weight: sum / playerCount }))
    .sort((a, b) => b.weight - a.weight);
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** The strongest DEBUG_BIGRAMS, with weights rounded, so the message stays small. */
function top(t: PlayerTargets): PlayerTargets {
  return { mode: t.mode, bigrams: t.bigrams.slice(0, DEBUG_BIGRAMS).map((b) => ({ ...b, weight: round(b.weight) })) };
}

/** One log line per match, for testing P49: each player's target bigrams and the targeted words. */
function logBank(debug: WordBankDebug, count: number) {
  const players = debug.players.map((p) => (p.bigrams.length > 0 ? p.bigrams.map((b) => b.bigram).join(" ") : p.mode));
  console.log(
    `word bank: ${debug.targeted.length}/${count} targeted; target bigrams per player: [${players.join("] [")}];`,
    `targeted words: ${debug.targeted.join(" ") || "-"}`,
  );
}
