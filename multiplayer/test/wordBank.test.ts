import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { sharedServer } from "./helpers/server.js";
import { loadPlayerStats, loadWordList, matchWords, setWordBankSource, type WordBankSource } from "../src/wordBank.js";
import { supabaseWordBankSource } from "../src/supabaseWordBank.js";
import type { ItemStats, PlayerData } from "../src/wordEngine/engine.js";
import type { Word } from "../src/wordEngine/words.js";

/**
 * P49: match word banks from every player's weak bigrams. Fakes stand in for Supabase.
 */

// ---------------------------------------------------------------- fixtures

const COMMON = [
  "the", "and", "for", "you", "that", "with", "have", "this", "from", "they",
  "what", "there", "when", "your", "which", "their", "time", "about", "would", "make",
  "like", "just", "know", "take", "into", "year", "good", "some", "could", "them",
  "other", "than", "then", "look", "only", "come", "over", "think", "also", "most",
];
const CK = ["check", "black", "pick", "rock", "neck", "stick", "clock", "truck", "duck", "track"];
const PL = ["play", "place", "plan", "plant", "apple", "simple", "people", "plus", "plate", "reply"];
const SH = ["show", "shop", "ship", "shut", "shell", "fresh", "wish", "dash", "push", "shape"];

function toWord(text: string, index: number): Word {
  const bigrams = [...text].slice(1).map((c, i) => text[i] + c);
  return {
    rank: index + 1, word: text, length: text.length, letters: [...new Set(text)].sort().join(""),
    letterMask: 0, hand: "both", bigrams,
    alternationCount: 0, rollCount: 0, rowJumpCount: 0, sameFingerCount: 0, repeatCount: 0,
  };
}

const WORDS = [...COMMON, ...CK, ...PL, ...SH].map(toWord);
const IN_LIST = new Set(WORDS.map((w) => w.word));
const hasCk = (word: string) => word.includes("ck");
const hasPl = (word: string) => word.includes("pl");
const hasSh = (word: string) => word.includes("sh");

/** A player with enough samples on every bigram in the list, all typical except the slow ones. */
function playerSlowOn(userId: string, ...slow: string[]): PlayerData {
  const bigramStats: Record<string, ItemStats> = {};
  for (const w of WORDS) {
    for (const b of w.bigrams) {
      bigramStats[b] = { ewmaLatency: slow.includes(b) ? 300 : 100, latencySamples: 50, ewmaErrorRate: 0, errorSamples: 50 };
    }
  }
  return { userId, netWpm: 70, netAccuracy: 0.9, bigramStats, keyStats: {} };
}

/** Stats by token: "a" is slow on ck, "b" on pl, "c" on sh, "new" has none, "fail" can't be read. */
function fakeSource(overrides: Partial<WordBankSource> = {}): WordBankSource {
  return {
    async fetchWords() {
      return WORDS;
    },
    async fetchPlayer(userId, token) {
      if (token === "a") return playerSlowOn(userId, "ck");
      if (token === "b") return playerSlowOn(userId, "pl");
      if (token === "c") return playerSlowOn(userId, "sh");
      if (token === "new") return { userId, netWpm: 0, netAccuracy: 0, bigramStats: {}, keyStats: {} };
      throw new Error("read failed");
    },
    ...overrides,
  };
}

async function useSource(source: WordBankSource | null) {
  setWordBankSource(source);
  await loadWordList();
}

// ---------------------------------------------------------------- word bank

describe("Word bank (P49)", () => {
  after(() => setWordBankSource(null));

  it("fixture: only the ck, pl and sh words contain those bigrams", () => {
    const groups = [[CK, hasCk], [PL, hasPl], [SH, hasSh]] as const;
    for (const [words, has] of groups) {
      assert.deepStrictEqual(WORDS.filter((w) => has(w.word)).map((w) => w.word), [...words]);
    }
  });

  it("targets both players' weak bigrams in one bank", async () => {
    await useSource(fakeSource());
    const bank = matchWords(30, [playerSlowOn("a", "ck"), playerSlowOn("b", "pl")]).words;
    assert.strictEqual(bank.length, 30);
    assert.strictEqual(new Set(bank).size, 30, "no repeats");
    assert.ok(bank.every((w) => IN_LIST.has(w)), "words come from the loaded list");
    assert.ok(bank.filter(hasCk).length >= 8, `ck words: ${bank.filter(hasCk)}`);
    assert.ok(bank.filter(hasPl).length >= 8, `pl words: ${bank.filter(hasPl)}`);
  });

  it("targets only the other player's weak bigrams when one player has no data", async () => {
    await useSource(fakeSource());
    const bank = matchWords(30, [playerSlowOn("a", "ck"), null]).words;
    assert.deepStrictEqual(CK.filter((w) => !bank.includes(w)), [], "every ck word is in the bank");
  });

  it("uses common words from the list when neither player has data", async () => {
    await useSource(fakeSource());
    const bank = matchWords(30, [null, null]).words;
    assert.strictEqual(bank.length, 30);
    assert.ok(bank.every((w) => IN_LIST.has(w)));
  });

  it("uses the placeholder words when the list could not be loaded", async () => {
    await useSource(fakeSource({ fetchWords: async () => { throw new Error("down"); } }));
    const bank = matchWords(100, [playerSlowOn("a", "ck"), null]).words;
    assert.strictEqual(bank.length, 100);
    assert.ok(bank.some((w) => !IN_LIST.has(w)), "placeholder words, not the list");
  });

  it("uses the placeholder words with no source", async () => {
    await useSource(null);
    assert.strictEqual(matchWords(100, [null, null]).words.length, 100);
  });

  it("retries a failed word list when the next player's stats are read", async () => {
    let calls = 0;
    await useSource(fakeSource({
      fetchWords: async () => {
        calls++;
        if (calls === 1) throw new Error("down");
        return WORDS;
      },
    }));
    await loadPlayerStats("user-a", "a");
    await loadWordList();
    assert.strictEqual(calls, 2);
    assert.ok(matchWords(30, [null, null]).words.every((w) => IN_LIST.has(w)), "the list is loaded now");
  });

  it("reports each player's target bigrams, their average and the targeted words", async () => {
    await useSource(fakeSource());
    const { words, debug } = matchWords(30, [playerSlowOn("a", "ck"), playerSlowOn("b", "pl")]);
    assert.strictEqual(debug.source, "engine");
    assert.deepStrictEqual(debug.players.map((p) => p.mode), ["speed", "speed"]);
    assert.deepStrictEqual(debug.players[0].bigrams.map((b) => b.bigram), ["ck"]);
    assert.deepStrictEqual(debug.players[1].bigrams.map((b) => b.bigram), ["pl"]);
    // The average halves each weight: the other player adds 0 for that bigram.
    const averaged = Object.fromEntries(debug.averaged.map((b) => [b.bigram, b.weight]));
    assert.ok(Math.abs(averaged.ck - debug.players[0].bigrams[0].weight / 2) < 0.001);
    assert.ok(Math.abs(averaged.pl - debug.players[1].bigrams[0].weight / 2) < 0.001);
    assert.strictEqual(debug.targeted.length, 18);
    assert.ok(debug.targeted.every((w) => words.includes(w) && (hasCk(w) || hasPl(w))));
  });

  it("averages over every player in a group, and targets each one's weak bigrams", async () => {
    await useSource(fakeSource());
    const players = [playerSlowOn("a", "ck"), playerSlowOn("b", "pl"), playerSlowOn("c", "sh"), null];
    const { words, debug } = matchWords(30, players);
    // Four players: each weight is a quarter of the one player who is slow on it.
    const averaged = Object.fromEntries(debug.averaged.map((b) => [b.bigram, b.weight]));
    for (const [i, bigram] of ["ck", "pl", "sh"].entries()) {
      assert.ok(Math.abs(averaged[bigram] - debug.players[i].bigrams[0].weight / 4) < 0.001, bigram);
    }
    assert.strictEqual(debug.players[3].mode, "no_data");
    assert.strictEqual(debug.targeted.length, 18);
    assert.ok(debug.targeted.every((w) => hasCk(w) || hasPl(w) || hasSh(w)));
    for (const has of [hasCk, hasPl, hasSh]) assert.ok(words.filter(has).length >= 2, `${words}`);
  });

  it("reports why a player adds nothing", async () => {
    await useSource(fakeSource());
    const newPlayer = { userId: "new", netWpm: 0, netAccuracy: 0, bigramStats: {}, keyStats: {} };
    const { debug } = matchWords(30, [null, newPlayer]);
    assert.deepStrictEqual(debug.players, [{ mode: "no_data", bigrams: [] }, { mode: "beginner", bigrams: [] }]);
    assert.deepStrictEqual(debug.averaged, []);
    assert.deepStrictEqual(debug.targeted, []);
  });

  it("reports the placeholder source when the list isn't loaded", async () => {
    await useSource(null);
    const { debug } = matchWords(30, [playerSlowOn("a", "ck"), null]);
    assert.strictEqual(debug.source, "placeholder");
    assert.deepStrictEqual(debug.targeted, []);
    assert.deepStrictEqual(debug.players[0].bigrams.map((b) => b.bigram), ["ck"], "still shows what would be targeted");
  });

  it("reads stats only with a token, and counts a failed read as no data", async () => {
    await useSource(fakeSource());
    assert.strictEqual(await loadPlayerStats("user-a", undefined), null);
    assert.strictEqual(await loadPlayerStats("user-a", ""), null);
    assert.strictEqual(await loadPlayerStats("user-a", "fail"), null);
    assert.strictEqual((await loadPlayerStats("user-a", "a"))?.userId, "user-a");
  });
});

// ---------------------------------------------------------------- Supabase source

type Call = { url: string; init: RequestInit };

function fakeFetch(respond: (url: string) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const { status = 200, body } = respond(url);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const wordRow = (word: string, rank: number) => ({
  rank, word, length: word.length, letters: word, letter_mask: 1, hand: "both", bigrams: ["ab"],
  alternation_count: 1, roll_count: 0, row_jump_count: 0, same_finger_count: 0, repeat_count: 0,
});

describe("Supabase word bank source (P49)", () => {
  it("pages through the words table in rank order with the publishable key", async () => {
    const { calls, fetchFn } = fakeFetch((url) => ({
      body: url.includes("offset=0")
        ? Array.from({ length: 1000 }, (_, i) => wordRow(`w${i}`, i + 1))
        : [wordRow("last", 1001)],
    }));
    const words = await supabaseWordBankSource("https://example.supabase.co/", "pub", fetchFn).fetchWords();

    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0].url, "https://example.supabase.co/rest/v1/words?select=*&order=rank.asc&limit=1000&offset=0");
    assert.ok(calls[1].url.endsWith("offset=1000"));
    assert.deepStrictEqual(calls[0].init.headers, { apikey: "pub" });
    assert.strictEqual(words.length, 1001);
    assert.deepStrictEqual(words[1000], {
      rank: 1001, word: "last", length: 4, letters: "last", letterMask: 1, hand: "both", bigrams: ["ab"],
      alternationCount: 1, rollCount: 0, rowJumpCount: 0, sameFingerCount: 0, repeatCount: 0,
    });
  });

  it("reads a player's stats with the player's own token", async () => {
    const bigrams = { th: { ewmaLatency: 120, latencySamples: 12, ewmaErrorRate: 0.1, errorSamples: 12 } };
    const { calls, fetchFn } = fakeFetch(() => ({
      body: [{ net_wpm: "61.5", net_accuracy: 0.93, bigram_stats: bigrams, key_stats: {} }],
    }));
    const player = await supabaseWordBankSource("https://example.supabase.co", "pub", fetchFn).fetchPlayer("user-a", "token-a");

    assert.strictEqual(calls[0].url, "https://example.supabase.co/rest/v1/rpc/get_player_stats");
    const headers = calls[0].init.headers as Record<string, string>;
    assert.strictEqual(headers.apikey, "pub");
    assert.strictEqual(headers.Authorization, "Bearer token-a");
    assert.deepStrictEqual(JSON.parse(calls[0].init.body as string), { acc_id: "user-a" });
    assert.deepStrictEqual(player, { userId: "user-a", netWpm: 61.5, netAccuracy: 0.93, bigramStats: bigrams, keyStats: {} });
  });

  it("gives a player with no history empty stats", async () => {
    const { fetchFn } = fakeFetch(() => ({ body: [] }));
    const player = await supabaseWordBankSource("https://example.supabase.co", "pub", fetchFn).fetchPlayer("user-a", "t");
    assert.deepStrictEqual(player, { userId: "user-a", netWpm: 0, netAccuracy: 0, bigramStats: {}, keyStats: {} });
  });

  it("throws when Supabase refuses", async () => {
    const { fetchFn } = fakeFetch(() => ({ status: 403, body: { code: "42501" } }));
    await assert.rejects(
      supabaseWordBankSource("https://example.supabase.co", "pub", fetchFn).fetchPlayer("user-a", "t"),
      /get_player_stats failed \(403\)/,
    );
  });
});

// ---------------------------------------------------------------- Quick Match room

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Quick Match word bank (P49)", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;
  // A band nobody else uses, so these players only meet each other.
  const BAND = 49;

  before(async () => {
    process.env.COUNTDOWN_SECONDS = "1";
    process.env.MATCH_DURATION_SECONDS = "2";
    process.env.RESULT_CLOSE_DELAY_MS = "200";
    process.env.WORD_COUNT = "30";
    process.env.QUICK_MATCH_WAIT_SECONDS = "30";
    colyseus = await sharedServer();
  });
  beforeEach(async () => {
    await colyseus.cleanup();
  });
  after(() => setWordBankSource(null));

  afterEach(() => {
    delete process.env.WORD_BANK_DEBUG;
  });

  async function pair(tokenA: string, tokenB: string) {
    const found: any[] = [];
    const sessionIds: string[] = [];
    for (const token of [tokenA, tokenB]) {
      const room = await colyseus.sdk.joinOrCreate("quick_match", { token, band: BAND });
      sessionIds.push(room.sessionId);
      room.onMessage("*", () => {});
      room.onMessage("match_found", (data: any) => found.push(data));
    }
    const start = Date.now();
    while (found.length < 2 && Date.now() - start < 5000) await sleep(20);
    assert.strictEqual(found.length, 2, "both players got match_found");
    return Object.assign(found, { sessionIds });
  }

  it("sends how the bank was built only with WORD_BANK_DEBUG=true", async () => {
    await useSource(fakeSource());
    const [plain] = await pair("a", "b");
    assert.strictEqual(plain.wordBank, undefined);

    await colyseus.cleanup();
    process.env.WORD_BANK_DEBUG = "true";
    const found = await pair("a", "b");
    const [idA, idB] = found.sessionIds;
    const { wordBank } = found[0];
    assert.deepStrictEqual(found[1].wordBank, wordBank, "both players get the same debug data");
    assert.strictEqual(wordBank.source, "engine");
    assert.deepStrictEqual(wordBank.players[idA].bigrams.map((b: any) => b.bigram), ["ck"]);
    assert.deepStrictEqual(wordBank.players[idB].bigrams.map((b: any) => b.bigram), ["pl"]);
    assert.ok(wordBank.targeted.every((w: string) => found[0].words.includes(w)));
  });

  it("gives both players one bank built from both players' weak bigrams", async () => {
    await useSource(fakeSource());
    const [a, b] = await pair("a", "b");
    assert.deepStrictEqual(a.words, b.words, "same word bank");
    assert.strictEqual(a.words.length, 30);
    assert.ok(a.words.every((w: string) => IN_LIST.has(w)), "words come from the word list");
    assert.ok(a.words.filter(hasCk).length >= 8, "player a's weak bigram");
    assert.ok(a.words.filter(hasPl).length >= 8, "player b's weak bigram");
  });

  it("still starts the match when a player's stats can't be read", async () => {
    await useSource(fakeSource());
    const [a, b] = await pair("fail", "new");
    assert.deepStrictEqual(a.words, b.words);
    assert.strictEqual(a.words.length, 30);
    assert.ok(a.words.every((w: string) => IN_LIST.has(w)));
  });
});

// ---------------------------------------------------------------- group rooms

describe("Custom Game and Party word bank (P49)", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;

  before(async () => {
    process.env.COUNTDOWN_SECONDS = "1";
    process.env.MATCH_DURATION_SECONDS = "2";
    process.env.RESULT_CLOSE_DELAY_MS = "200";
    process.env.WORD_COUNT = "30";
    process.env.WORD_BANK_DEBUG = "true";
    process.env.PARTY_MAX_PLAYERS = "3";
    process.env.PARTY_FULL_START_SECONDS = "0.3";
    colyseus = await sharedServer();
  });
  beforeEach(async () => {
    await colyseus.cleanup();
    await useSource(fakeSource());
  });
  after(() => {
    setWordBankSource(null);
    delete process.env.WORD_BANK_DEBUG;
    delete process.env.PARTY_MAX_PLAYERS;
    delete process.env.PARTY_FULL_START_SECONDS;
  });

  /** Collects match_found for every room; resolves once all of them have it. */
  async function matchFound(rooms: { sessionId: string; onMessage: Function }[]) {
    const found: any[] = [];
    for (const room of rooms) {
      room.onMessage("*", () => {});
      room.onMessage("match_found", (data: any) => found.push(data));
    }
    return async () => {
      const start = Date.now();
      while (found.length < rooms.length && Date.now() - start < 5000) await sleep(20);
      assert.strictEqual(found.length, rooms.length, "everyone got match_found");
      return found;
    };
  }

  function assertGroupBank(found: any[], ids: string[]) {
    for (const f of found) assert.deepStrictEqual(f.words, found[0].words, "same word bank");
    const { words, wordBank } = found[0];
    assert.strictEqual(words.length, 30);
    assert.ok(words.every((w: string) => IN_LIST.has(w)), "words come from the word list");
    for (const has of [hasCk, hasPl, hasSh]) assert.ok(words.filter(has).length >= 2, `${words}`);
    assert.deepStrictEqual(
      ids.map((id) => wordBank.players[id].bigrams.map((b: any) => b.bigram)),
      [["ck"], ["pl"], ["sh"]],
    );
  }

  it("Custom Game: one bank from every player's weak bigrams", async () => {
    const host = await colyseus.sdk.create("custom_game", { token: "a", maxPlayers: 3 });
    const b = await colyseus.sdk.joinById(host.roomId, { token: "b" });
    const c = await colyseus.sdk.joinById(host.roomId, { token: "c" });
    const wait = await matchFound([host, b, c]);
    host.send("start");
    assertGroupBank(await wait(), [host.sessionId, b.sessionId, c.sessionId]);
  });

  it("Party: one bank from every player's weak bigrams", async () => {
    const rooms = [];
    for (const token of ["a", "b", "c"]) rooms.push(await colyseus.sdk.joinOrCreate("party", { token }));
    assert.ok(rooms.every((r) => r.roomId === rooms[0].roomId), "all in one party");
    const wait = await matchFound(rooms);
    assertGroupBank(await wait(), rooms.map((r) => r.sessionId));
  });
});
