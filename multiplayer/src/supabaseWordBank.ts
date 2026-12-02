import type { PlayerData } from "./wordEngine/engine.js";
import type { Word } from "./wordEngine/words.js";
import type { WordBankSource } from "./wordBank.js";

/**
 * Reads the word engine's data from Supabase (P49).
 *
 *  - Word list: the `words` table, which anyone may read, with the publishable key. Supabase
 *    returns at most 1,000 rows per request and the table has about 9,000, so it pages.
 *  - Player stats: the `get_player_stats` database function, called with the player's own
 *    sign-in token. The function only answers for the signed-in player, so the server can
 *    read nobody's stats but the players in the room, and needs no secret key for it.
 *
 * Same data and mapping as the web client (src/features/typing/wordbank/supabaseWordBank.ts
 * and src/features/typing/player/playerStore.ts in BigWalkProject).
 */

const PAGE_SIZE = 1000;
const WORDS_TIMEOUT_MS = 10_000;
/** A player's join waits for this read, so keep it short. Slower counts as no data. */
const STATS_TIMEOUT_MS = 2_000;

/** One row of public.words (db/words/schema.sql in the web repo). */
interface WordRow {
  rank: number;
  word: string;
  length: number;
  letters: string;
  letter_mask: number;
  hand: Word["hand"];
  bigrams: string[];
  alternation_count: number;
  roll_count: number;
  row_jump_count: number;
  same_finger_count: number;
  repeat_count: number;
}

interface PlayerRow {
  net_wpm: number | string | null;
  net_accuracy: number | string | null;
  bigram_stats: PlayerData["bigramStats"] | null;
  key_stats: PlayerData["keyStats"] | null;
}

export function supabaseWordBankSource(url: string, publishableKey: string, fetchFn: typeof fetch = fetch): WordBankSource {
  const rest = `${url.replace(/\/+$/, "")}/rest/v1`;

  async function check(response: Response, what: string) {
    if (!response.ok) throw new Error(`${what} failed (${response.status}): ${await response.text()}`);
  }

  return {
    async fetchWords() {
      const rows: WordRow[] = [];
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const response = await fetchFn(`${rest}/words?select=*&order=rank.asc&limit=${PAGE_SIZE}&offset=${offset}`, {
          headers: { apikey: publishableKey },
          signal: AbortSignal.timeout(WORDS_TIMEOUT_MS),
        });
        await check(response, "reading the words table");
        const page = (await response.json()) as WordRow[];
        rows.push(...page);
        if (page.length < PAGE_SIZE) break;
      }
      return rows.map((r): Word => ({
        rank: r.rank,
        word: r.word,
        length: r.length,
        letters: r.letters,
        letterMask: r.letter_mask,
        hand: r.hand,
        bigrams: r.bigrams,
        alternationCount: r.alternation_count,
        rollCount: r.roll_count,
        rowJumpCount: r.row_jump_count,
        sameFingerCount: r.same_finger_count,
        repeatCount: r.repeat_count,
      }));
    },

    async fetchPlayer(userId, token) {
      const response = await fetchFn(`${rest}/rpc/get_player_stats`, {
        method: "POST",
        headers: {
          apikey: publishableKey,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ acc_id: userId }),
        signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
      });
      await check(response, "get_player_stats");
      const row = ((await response.json()) as PlayerRow[])[0];
      // No row: the player has no match history yet.
      if (!row) return { userId, netWpm: 0, netAccuracy: 0, bigramStats: {}, keyStats: {} };
      return {
        userId,
        netWpm: Number(row.net_wpm ?? 0),
        netAccuracy: Number(row.net_accuracy ?? 0),
        bigramStats: row.bigram_stats ?? {},
        keyStats: row.key_stats ?? {},
      };
    },
  };
}
