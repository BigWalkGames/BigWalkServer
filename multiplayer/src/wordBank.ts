import { buildSharedWordBank, getFeedback, type PlayerData } from "./wordEngine/engine.js";
import type { Word } from "./wordEngine/words.js";
import { pickWords } from "./rooms/words.js";

/**
 * P49: Quick Match word banks built from both players' weak bigrams, so a race challenges
 * both players evenly. The word engine (`wordEngine/`, copied from the web repo) does the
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

/**
 * The words for one match, the same for every player: the averaged bank when the word list
 * is loaded, otherwise random words from the placeholder list. `players` holds each player's
 * stats, or null when unknown.
 */
export function matchWords(count: number, players: (PlayerData | null)[]): string[] {
  if (!wordList) return pickWords(count);
  try {
    const bank = buildSharedWordBank(wordList, count, players);
    logBank(bank.targeted, count, players);
    return bank.words.map((w) => w.word);
  } catch (error) {
    console.error("word engine failed; this match uses random words", error);
    return pickWords(count);
  }
}

/**
 * One log line per match, for testing P49: each player's weakest bigrams (what the engine
 * reports for them) and the targeted words the bank picked. "none" = no data for that player.
 */
function logBank(targeted: Word[], count: number, players: (PlayerData | null)[]) {
  const weakest = players.map((p) => {
    const bigrams = p ? getFeedback(p).weakestBigrams.map((b) => b.bigram) : [];
    return bigrams.length > 0 ? bigrams.join(" ") : "none";
  });
  console.log(
    `word bank: ${targeted.length}/${count} targeted; weakest bigrams per player: [${weakest.join("] [")}];`,
    `targeted words: ${targeted.map((w) => w.word).join(" ") || "-"}`,
  );
}
