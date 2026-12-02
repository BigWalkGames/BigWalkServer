import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { sharedServer } from "./helpers/server.js";
import { EMOTE_IDS } from "../src/rooms/MatchRoom.js";

/**
 * Quick Match tests. They use the same joinOrCreate call the real client uses,
 * so they exercise pairing, not just the room class.
 *
 * Run with:  npm test
 */

const EVENTS = [
  "match_found",
  "countdown",
  "go",
  "opponent_progress",
  "match_result",
  "opponent_left",
  "no_opponent",
  "emote",
  "chat",
  "features",
  "kicked",
];

type Logged = { type: string; data: any };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Joins Quick Match and records every event the server sends. */
async function joinQuickMatch(colyseus: ColyseusTestServer<any>, options?: Record<string, unknown>) {
  const room = await colyseus.sdk.joinOrCreate("quick_match", options);
  const log: Logged[] = [];
  for (const type of EVENTS) {
    room.onMessage(type, (data: any) => log.push({ type, data }));
  }
  return { room, log };
}

async function waitFor(log: Logged[], type: string, ms = 8000, nth = 1) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const found = log.filter((entry) => entry.type === type);
    if (found.length >= nth) return found[nth - 1].data;
    await sleep(20);
  }
  throw new Error(`timed out waiting for "${type}"`);
}

const count = (log: Logged[], type: string) => log.filter((e) => e.type === type).length;

describe("Quick Match", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;

  before(async () => {
    // Short timings so the tests run fast. The room reads these when it is created.
    process.env.COUNTDOWN_SECONDS = "1";
    process.env.MATCH_DURATION_SECONDS = "2";
    process.env.RESULT_CLOSE_DELAY_MS = "200";
    process.env.WORD_COUNT = "20";
    process.env.QUICK_MATCH_WAIT_SECONDS = "30";
    colyseus = await sharedServer();
  });
  beforeEach(async () => {
    process.env.QUICK_MATCH_WAIT_SECONDS = "30";
    await colyseus.cleanup();
  });

  it("pairs two players, gives them the same words, and starts them together", async () => {
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);

    const foundA = await waitFor(a.log, "match_found");
    const foundB = await waitFor(b.log, "match_found");

    assert.strictEqual(a.room.roomId, b.room.roomId, "both players are in the same room");
    assert.deepStrictEqual(foundA.words, foundB.words, "same word bank");
    assert.strictEqual(foundA.words.length, 20);
    assert.deepStrictEqual([...foundA.players].sort(), [a.room.sessionId, b.room.sessionId].sort());
    assert.strictEqual(foundA.durationSeconds, 2);

    await waitFor(a.log, "go");
    await waitFor(b.log, "go");
    assert.strictEqual(count(a.log, "countdown"), 1);
    assert.strictEqual(count(b.log, "countdown"), 1);
  });

  it("relays checked progress to the opponent only, then sends identical results", async () => {
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "go");
    await waitFor(b.log, "go");

    a.room.send("progress", { typed: 8, correct: 7 });
    b.room.send("progress", { typed: 5, correct: 5 });

    const seenByB = await waitFor(b.log, "opponent_progress");
    assert.deepStrictEqual(seenByB, { from: a.room.sessionId, typed: 8, correct: 7 });
    const seenByA = await waitFor(a.log, "opponent_progress");
    assert.deepStrictEqual(seenByA, { from: b.room.sessionId, typed: 5, correct: 5 });
    assert.strictEqual(count(a.log, "opponent_progress"), 1, "a never gets its own progress back");

    const resultA = await waitFor(a.log, "match_result");
    const resultB = await waitFor(b.log, "match_result");
    assert.deepStrictEqual(resultA, resultB, "both players get the same result");

    assert.strictEqual(resultA.winner, a.room.sessionId);
    // 2-second race, Net WPM = (typed / 5 - errors) / (2 / 60). These clients send no "errors"
    // (like an older client), which counts as 0.
    assert.deepStrictEqual(resultA.results[a.room.sessionId], { wpm: 48, accuracy: 88, correct: 7, typed: 8, errors: 0 });
    assert.deepStrictEqual(resultA.results[b.room.sessionId], { wpm: 30, accuracy: 100, correct: 5, typed: 5, errors: 0 });
  });

  it("uses Net WPM: the latest uncorrected errors are subtracted, and errors can go down", async () => {
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "go");
    await waitFor(b.log, "go");

    a.room.send("progress", { typed: 8, correct: 7, errors: 5 });
    await sleep(150);
    a.room.send("progress", { typed: 8, correct: 7, errors: 2 }); // fixed three with backspace
    b.room.send("progress", { typed: 5, correct: 5, errors: 0 });

    const result = await waitFor(a.log, "match_result");
    // gross = 8 / 5 / (2 / 60) = 48; errors cost 1 / (2 / 60) = 30 WPM each. 2 errors: 48 - 60 -> never below 0.
    assert.strictEqual(result.results[a.room.sessionId].errors, 2, "the latest value is used, not the first");
    assert.strictEqual(result.results[a.room.sessionId].wpm, 0);
    assert.strictEqual(result.results[b.room.sessionId].wpm, 30);
    // The winner follows the Net WPM shown, even though a has more correct letters (7 against 5).
    assert.strictEqual(result.winner, b.room.sessionId);
  });

  it("breaks a Net WPM tie with accuracy, and calls it a draw when that is level too", async () => {
    // Same typed count and errors, so the same Net WPM: 6 typed, 0 errors -> 36 WPM for both.
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "go");
    await waitFor(b.log, "go");
    a.room.send("progress", { typed: 6, correct: 6, errors: 0 });
    b.room.send("progress", { typed: 6, correct: 5, errors: 0 });
    const result = await waitFor(a.log, "match_result");
    assert.strictEqual(result.results[a.room.sessionId].wpm, result.results[b.room.sessionId].wpm);
    assert.strictEqual(result.winner, a.room.sessionId, "better accuracy wins the tie");
  });

  it("subtracts one error exactly (worked example)", async () => {
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "go");
    await waitFor(b.log, "go");

    a.room.send("progress", { typed: 8, correct: 7, errors: 1 });
    const result = await waitFor(a.log, "match_result");
    assert.strictEqual(result.results[a.room.sessionId].wpm, 18); // 48 - 30
  });

  it("ignores an invalid errors value, and still accepts a client that sends none", async () => {
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "go");
    await waitFor(b.log, "go");

    a.room.send("progress", { typed: 6, correct: 6, errors: -1 });    // negative
    a.room.send("progress", { typed: 6, correct: 6, errors: 7 });     // more errors than typed
    a.room.send("progress", { typed: 6, correct: 6, errors: 1.5 });   // not a whole number
    a.room.send("progress", { typed: 6, correct: 6, errors: "2" });   // wrong type
    a.room.send("progress", { typed: 6, correct: 6, errors: 100000 }); // past the end of the text
    a.room.send("progress", { typed: 6, correct: 6 });                // no errors field: accepted as 0

    await waitFor(b.log, "opponent_progress");
    await sleep(300);
    const progress = b.log.filter((e) => e.type === "opponent_progress").map((e) => e.data);
    assert.deepStrictEqual(progress, [{ from: a.room.sessionId, typed: 6, correct: 6 }]);
  });

  it("calls it a draw when both players finish level", async () => {
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "go");
    await waitFor(b.log, "go");

    a.room.send("progress", { typed: 4, correct: 4 });
    b.room.send("progress", { typed: 4, correct: 4 });

    const result = await waitFor(a.log, "match_result");
    assert.strictEqual(result.winner, null);
  });

  it("ignores progress that is impossible or malformed", async () => {
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "go");
    await waitFor(b.log, "go");

    a.room.send("progress", { typed: 5000, correct: 5000 });   // faster than a human, and past the end of the text
    a.room.send("progress", { typed: 3, correct: 9 });         // more correct than typed
    a.room.send("progress", { typed: -1, correct: -1 });       // negative
    a.room.send("progress", { typed: 1.5, correct: 1 });       // not a whole number
    a.room.send("progress", { typed: "9", correct: "9" });     // wrong type
    a.room.send("progress", "hello");                          // not an object
    a.room.send("progress", { typed: 6, correct: 6 });         // the only valid one
    a.room.send("progress", { typed: 2, correct: 2 });         // counts can't go backwards

    await waitFor(b.log, "opponent_progress");
    await sleep(300);
    const progress = b.log.filter((e) => e.type === "opponent_progress").map((e) => e.data);
    assert.deepStrictEqual(progress, [{ from: a.room.sessionId, typed: 6, correct: 6 }]);
  });

  it("ends a 1v1 right away when a player reports a speed no human can type, and that player forfeits", async () => {
    const old = process.env.MAX_CHARS_PER_SECOND;
    process.env.MAX_CHARS_PER_SECOND = "0"; // at most 10 characters in the first instant
    try {
      const a = await joinQuickMatch(colyseus);
      const b = await joinQuickMatch(colyseus);
      await waitFor(a.log, "go");
      await waitFor(b.log, "go");

      a.room.send("progress", { typed: 40, correct: 40 }); // inside the text, but impossibly fast
      const result = await waitFor(b.log, "match_result");
      assert.strictEqual(result.winner, b.room.sessionId);
      assert.deepStrictEqual(result.ranking, [b.room.sessionId, a.room.sessionId]);
      assert.strictEqual(result.results[a.room.sessionId].wpm, 0);
      const kicked = await waitFor(a.log, "kicked");
      assert.strictEqual(kicked.reason, "impossible_speed", "the cheater is told why");
      await sleep(200);
      assert.strictEqual(count(a.log, "match_result"), 0, "and gets no results screen");
    } finally {
      if (old === undefined) delete process.env.MAX_CHARS_PER_SECOND; else process.env.MAX_CHARS_PER_SECOND = old;
    }
  });

  it("relays wordResults to the opponent and ignores invalid ones", async () => {
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "go");
    await waitFor(b.log, "go");

    a.room.send("progress", { typed: 6, correct: 5, wordResults: "gx" });   // bad letter
    a.room.send("progress", { typed: 6, correct: 5, wordResults: 5 });      // wrong type
    a.room.send("progress", { typed: 6, correct: 5, wordResults: "g".repeat(7) }); // more words than typed letters
    a.room.send("progress", { typed: 6, correct: 5, wordResults: "gr" });   // the only valid one

    await waitFor(b.log, "opponent_progress");
    await sleep(300);
    const progress = b.log.filter((e) => e.type === "opponent_progress").map((e) => e.data);
    assert.deepStrictEqual(progress, [{ from: a.room.sessionId, typed: 6, correct: 5, wordResults: "gr" }]);
  });

  it("relays emotes to both players, and ignores ids that are not in the list, bad messages and spam (P43)", async () => {
    process.env.EMOTE_COOLDOWN_MS = "300";
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "go");
    await waitFor(b.log, "go");

    // Sent during the race: the sender AND the opponent both get it, with who sent it.
    a.room.send("emote", { id: "gg" });
    assert.deepStrictEqual(await waitFor(a.log, "emote"), { id: "gg", from: a.room.sessionId });
    assert.deepStrictEqual(await waitFor(b.log, "emote"), { id: "gg", from: a.room.sessionId });

        // Not one of the preset ids (the old arrow-key ids are not valid any more either), or not even an object: ignored.
    for (const bad of [{ id: "dance" }, { id: "up" }, { id: "GG" }, { id: "gg " }, { id: 1 }, { id: null }, { id: ["gg"] }, {}, "gg", null, 5]) {
      b.room.send("emote", bad as any);
    }
    // Faster than the cooldown: ignored.
    a.room.send("emote", { id: "oops" });
    await sleep(150);
    assert.strictEqual(count(a.log, "emote"), 1, "a second emote inside the cooldown is dropped");
    assert.strictEqual(count(b.log, "emote"), 1, "bad emotes were not relayed");

    // After the cooldown the same player can send again, and each player has their own limit.
    await sleep(250);
    a.room.send("emote", { id: "nice" });
    b.room.send("emote", { id: "wow" });
    await waitFor(a.log, "emote", 8000, 3);
    await waitFor(b.log, "emote", 8000, 3);
    assert.deepStrictEqual(
      b.log.filter((e) => e.type === "emote").map((e) => e.data.id).sort(),
      ["gg", "nice", "wow"]
    );
    delete process.env.EMOTE_COOLDOWN_MS;
  });

  it("accepts every emote in the preset list (P43)", async () => {
    process.env.EMOTE_COOLDOWN_MS = "0.001";
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "go");
    await waitFor(b.log, "go");
    for (const id of EMOTE_IDS) {
      a.room.send("emote", { id });
      await sleep(15);
    }
    await waitFor(b.log, "emote", 8000, EMOTE_IDS.length);
    assert.deepStrictEqual(
      b.log.filter((e) => e.type === "emote").map((e) => e.data.id),
      [...EMOTE_IDS]
    );
    delete process.env.EMOTE_COOLDOWN_MS;
  });

  it("relays emotes during the countdown, the race and after the results so players can chat (P43)", async () => {
    process.env.EMOTE_COOLDOWN_MS = "0.001";
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "countdown");
    a.room.send("emote", { id: "gl" }); // still in the countdown
    assert.deepStrictEqual(await waitFor(b.log, "emote"), { id: "gl", from: a.room.sessionId });
    assert.deepStrictEqual(await waitFor(a.log, "emote"), { id: "gl", from: a.room.sessionId });
    await waitFor(a.log, "go");

    await waitFor(a.log, "match_result");
    await sleep(400); // longer than RESULT_CLOSE_DELAY_MS: the room is still open for chat
    a.room.send("emote", { id: "gg" });
    assert.deepStrictEqual(await waitFor(b.log, "emote", 8000, 2), { id: "gg", from: a.room.sessionId });
    delete process.env.EMOTE_COOLDOWN_MS;
  });

  it("tells a player the server can do typed chat, and relays typed chat only after the results (P43)", async () => {
    const a = await joinQuickMatch(colyseus);
    assert.deepStrictEqual(await waitFor(a.log, "features"), { chat: true, color: true });
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "countdown");
    a.room.send("chat", { text: "hi" }); // countdown
    await waitFor(a.log, "go");
    a.room.send("chat", { text: "hi" }); // racing: the keys are typing the words
    await sleep(100);
    assert.strictEqual(count(b.log, "chat"), 0, "no typed chat before the results");

    await waitFor(a.log, "match_result");
    await sleep(400);
    a.room.send("chat", { text: "good game you fuck" });
    assert.deepStrictEqual(await waitFor(b.log, "chat"), { text: "good game you ****", from: a.room.sessionId });
    assert.deepStrictEqual(await waitFor(a.log, "chat"), { text: "good game you ****", from: a.room.sessionId });
  });

  it("closes the post-game chat soon after one player leaves the results screen (P43)", async () => {
    process.env.EMOTE_COOLDOWN_MS = "0.001";
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "match_result");
    await waitFor(b.log, "match_result");
    await a.room.leave();
    await sleep(600); // RESULT_CLOSE_DELAY_MS is 200
    b.room.send("emote", { id: "gg" });
    await sleep(100);
    assert.strictEqual(count(b.log, "emote"), 0, "nobody is left to chat with");
    delete process.env.EMOTE_COOLDOWN_MS;
  });

  it("tells a lone player when nobody joined, then closes the room", async () => {
    process.env.QUICK_MATCH_WAIT_SECONDS = "1";
    const a = await joinQuickMatch(colyseus);

    const data = await waitFor(a.log, "no_opponent", 4000);
    assert.strictEqual(data.waitedSeconds, 1);
    assert.strictEqual(count(a.log, "match_found"), 0);
  });

  it("ends the match for the other player when someone leaves mid-race", async () => {
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "go");
    await waitFor(b.log, "go");

    await b.room.leave();

    await waitFor(a.log, "opponent_left", 4000);
    assert.strictEqual(count(a.log, "match_result"), 0, "no result for a match that was abandoned");
  });

  it("ends the match when someone leaves during the countdown", async () => {
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "match_found");

    await b.room.leave();

    await waitFor(a.log, "opponent_left", 4000);
    await sleep(1500);
    assert.strictEqual(count(a.log, "go"), 0, "the race never starts");
  });

  it("treats a dropped connection like a leave", async () => {
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    await waitFor(a.log, "go");
    await waitFor(b.log, "go");

    // Close the socket without sending a "leave" message (like losing wifi).
    const ws = (b.room.connection as any).transport.ws;
    if (typeof ws.terminate === "function") ws.terminate();
    else ws.close(3999); // browsers only allow 1000 or 3000-4999

    await waitFor(a.log, "opponent_left", 6000);
  });

  it("puts a third player in a new room instead of the full one", async () => {
    const a = await joinQuickMatch(colyseus);
    const b = await joinQuickMatch(colyseus);
    const c = await joinQuickMatch(colyseus);

    assert.strictEqual(a.room.roomId, b.room.roomId);
    assert.notStrictEqual(c.room.roomId, a.room.roomId);
    await sleep(300);
    assert.strictEqual(count(c.log, "match_found"), 0, "c is still waiting for an opponent");
  });

  // Skill-based matchmaking: the client sends its skill `band`; only the same band shares a room.
  it("pairs players who ask for the same skill band, and keeps different bands apart", async () => {
    const a = await joinQuickMatch(colyseus, { band: 2 });
    const far = await joinQuickMatch(colyseus, { band: 5 });
    const b = await joinQuickMatch(colyseus, { band: 2 });

    assert.strictEqual(a.room.roomId, b.room.roomId, "same band: same room");
    assert.notStrictEqual(far.room.roomId, a.room.roomId, "other band: its own room");
    await waitFor(a.log, "match_found");
    await sleep(300);
    assert.strictEqual(count(far.log, "match_found"), 0, "the other band keeps waiting");
  });

  it("lets a player step into a waiting room of a nearby band (what widening the search does)", async () => {
    const waiting = await joinQuickMatch(colyseus, { band: 3 });
    const visitor = await colyseus.sdk.join("quick_match", { band: 3 });
    const log: Logged[] = [];
    visitor.onMessage("match_found", (data: any) => log.push({ type: "match_found", data }));

    await waitFor(waiting.log, "match_found");
    await waitFor(log, "match_found");
    assert.strictEqual(visitor.roomId, waiting.room.roomId);
  });

  it("does not put a player in a room when no room of that band is waiting (join, not create)", async () => {
    await joinQuickMatch(colyseus, { band: 1 });
    await assert.rejects(() => colyseus.sdk.join("quick_match", { band: 6 }));
  });
});
