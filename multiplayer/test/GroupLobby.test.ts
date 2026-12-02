import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { sharedServer } from "./helpers/server.js";
import { setResultSink, consoleResultSink, type MatchSummary } from "../src/results.js";
import { forgetClosedCodesForTests, resetLookupLimitForTests, codeStatus } from "../src/rooms/roomCodes.js";

/**
 * Groups of more than two players: Custom Game with a player limit and a host who can
 * start the match, and the public Party room. Run with:  npm test
 */

const EVENTS = [
  "lobby", "match_found", "countdown", "go", "opponent_progress", "match_result", "opponent_left",
  "player_left", "no_opponent", "room_closed", "emote", "chat", "features", "kicked",
];

type Logged = { type: string; data: any };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (log: Logged[], type: string) => log.filter((e) => e.type === type).length;
const last = (log: Logged[], type: string) => log.filter((e) => e.type === type).at(-1)?.data;

function listen(room: any) {
  const log: Logged[] = [];
  for (const type of EVENTS) room.onMessage(type, (data: any) => log.push({ type, data }));
  return log;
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

/** Waits until the latest `lobby` message satisfies `check`. */
async function lobbyWhere(log: Logged[], check: (lobby: any) => boolean, ms = 4000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const lobby = last(log, "lobby");
    if (lobby && check(lobby)) return lobby;
    await sleep(20);
  }
  throw new Error(`timed out waiting for a lobby that matches; last was ${JSON.stringify(last(log, "lobby"))}`);
}

describe("Group lobby", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;
  const saved: MatchSummary[] = [];

  before(async () => {
    colyseus = await sharedServer();
    setResultSink({ async save(summary) { saved.push(summary); } });
  });
  after(() => setResultSink(consoleResultSink));
  beforeEach(async () => {
    process.env.COUNTDOWN_SECONDS = "1";
    process.env.MATCH_DURATION_SECONDS = "2";
    process.env.RESULT_CLOSE_DELAY_MS = "200";
    process.env.WORD_COUNT = "20";
    process.env.MAX_CHARS_PER_SECOND = "100000";
    process.env.CUSTOM_ROOM_IDLE_SECONDS = "600";
    process.env.PARTY_FILL_SECONDS = "1";
    process.env.PARTY_FULL_START_SECONDS = "0.3";
    process.env.PARTY_WAIT_SECONDS = "60";
    delete process.env.PARTY_MAX_PLAYERS;
    saved.length = 0;
    forgetClosedCodesForTests();
    resetLookupLimitForTests();
    await colyseus.cleanup();
  });

  // ------------------------------------------------------------ helpers
  async function createRoom(options: Record<string, unknown> = {}) {
    const room = await colyseus.sdk.create("custom_game", options);
    return { room, log: listen(room), code: room.roomId };
  }
  async function joinRoom(code: string, options: Record<string, unknown> = {}) {
    const room = await colyseus.sdk.joinById(code, options);
    return { room, log: listen(room) };
  }
  async function joinParty(options: Record<string, unknown> = {}) {
    const room = await colyseus.sdk.joinOrCreate("party", options);
    return { room, log: listen(room) };
  }
  /** A Custom Game with `n` players in it (the first is the host). */
  async function roomOf(n: number, names: string[] = []) {
    const host = await createRoom({ maxPlayers: n, name: names[0] });
    const others = [];
    for (let i = 1; i < n; i++) others.push(await joinRoom(host.code, { name: names[i] }));
    return { host, others, all: [host, ...others] };
  }

  // ------------------------------------------------------------ Custom Game: limit and host
  describe("Custom Game with more than two players", () => {
    it("holds as many players as the host allows, and refuses one more", async () => {
      const { host, all } = await roomOf(4);
      await lobbyWhere(host.log, (l) => l.players.length === 4);
      assert.strictEqual(await codeStatus(host.code), "full");
      await assert.rejects(colyseus.sdk.joinById(host.code));
      assert.strictEqual(all.length, 4);
    });

    it("still takes only two players when the host does not ask for more", async () => {
      const host = await createRoom();
      await joinRoom(host.code);
      await assert.rejects(colyseus.sdk.joinById(host.code));
      const lobby = await lobbyWhere(host.log, (l) => l.players.length === 2);
      assert.strictEqual(lobby.maxPlayers, 2);
    });

    it("ignores a nonsense or too large limit", async () => {
      process.env.CUSTOM_MAX_PLAYERS = "5";
      try {
        const big = await createRoom({ maxPlayers: 99 });
        assert.strictEqual((await lobbyWhere(big.log, (l) => l.maxPlayers > 0)).maxPlayers, 5);
        const odd = await createRoom({ maxPlayers: "lots" });
        assert.strictEqual((await lobbyWhere(odd.log, (l) => l.maxPlayers > 0)).maxPlayers, 2);
        const tiny = await createRoom({ maxPlayers: 1 });
        assert.strictEqual((await lobbyWhere(tiny.log, (l) => l.maxPlayers > 0)).maxPlayers, 2);
      } finally {
        delete process.env.CUSTOM_MAX_PLAYERS;
      }
    });

    it("tells everyone who the host is, and each player's name and picture", async () => {
      const host = await createRoom({ maxPlayers: 3, name: "Hosty", picture: "bear" });
      const b = await joinRoom(host.code, { name: "Bea_2", picture: "frog" });
      const lobby = await lobbyWhere(b.log, (l) => l.players.length === 2);
      assert.strictEqual(lobby.kind, "custom");
      assert.strictEqual(lobby.host, host.room.sessionId);
      assert.deepStrictEqual(
        lobby.players.map((p: any) => [p.id, p.name, p.picture, p.ready]),
        [[host.room.sessionId, "Hosty", "bear", false], [b.room.sessionId, "Bea_2", "frog", false]]
      );
    });

    it("gives players with the same name a number so nobody is confused", async () => {
      const { host } = await roomOf(3);
      const lobby = await lobbyWhere(host.log, (l) => l.players.length === 3);
      assert.deepStrictEqual(lobby.players.map((p: any) => p.name), ["Guest", "Guest 2", "Guest 3"]);
    });

    it("does not show a name or picture that is not allowed", async () => {
      const host = await createRoom({ maxPlayers: 2, name: "fuck", picture: "<img src=x>" });
      const lobby = await lobbyWhere(host.log, (l) => l.players.length === 1);
      assert.deepStrictEqual([lobby.players[0].name, lobby.players[0].picture], ["Guest", null]);
    });

    it("gives every player a different highlight color, even when they ask for the same one", async () => {
      const host = await createRoom({ maxPlayers: 4, color: "purple" });
      const b = await joinRoom(host.code, { color: "purple" });
      const c = await joinRoom(host.code, {});
      const d = await joinRoom(host.code, { color: "not-a-color" });
      const lobby = await lobbyWhere(d.log, (l) => l.players.length === 4);
      const colors = lobby.players.map((p: any) => p.color);
      assert.strictEqual(colors[0], "purple", "the first player keeps the color they asked for");
      assert.strictEqual(new Set(colors).size, 4, `two players share a color: ${colors}`);
      assert.ok(colors.every((color: unknown) => typeof color === "string"));
    });

    it("keeps each player's color locked while others join, ready up or leave", async () => {
      const host = await createRoom({ maxPlayers: 5 }); // nobody asked for a color
      const b = await joinRoom(host.code, {});
      let lobby = await lobbyWhere(b.log, (l) => l.players.length === 2);
      const [hostColor, bColor] = lobby.players.map((p: any) => p.color);
      const c = await joinRoom(host.code, { member: true }); // a member with no color in mind
      const d = await joinRoom(host.code, { color: hostColor }); // a guest asking for a color that is taken
      lobby = await lobbyWhere(d.log, (l) => l.players.length === 4);
      assert.deepStrictEqual(lobby.players.slice(0, 2).map((p: any) => p.color), [hostColor, bColor], "nobody who was here lost their color");
      assert.strictEqual(new Set(lobby.players.map((p: any) => p.color)).size, 4);
      host.room.send("ready", { ready: true });
      b.room.send("ready", { ready: true });
      await b.room.leave();
      lobby = await lobbyWhere(host.log, (l) => l.players.length === 3);
      assert.strictEqual(lobby.players[0].color, hostColor, "readying and leaving did not change anybody's color");
      assert.ok(c && d);
    });

    it("lets a player change their color in the lobby, but a guest can't take one somebody else has", async () => {
      const host = await createRoom({ maxPlayers: 3, color: "purple" });
      const b = await joinRoom(host.code, { color: "blue" });
      await lobbyWhere(b.log, (l) => l.players.length === 2);
      b.room.send("color", { color: "teal" });
      let lobby = await lobbyWhere(host.log, (l) => l.players.some((p: any) => p.color === "teal"));
      assert.deepStrictEqual(lobby.players.map((p: any) => p.color), ["purple", "teal"]);
      b.room.send("color", { color: "purple" }); // the host has it: refused
      b.room.send("color", { color: "<script>" });
      host.room.send("color", { color: "red" });
      lobby = await lobbyWhere(b.log, (l) => l.players.some((p: any) => p.color === "red"));
      assert.deepStrictEqual(lobby.players.map((p: any) => p.color), ["red", "teal"], "b kept teal");
    });

    it("gives members their color first, and only members get a pattern", async () => {
      const guest = await createRoom({ maxPlayers: 4, color: "purple" });
      const member = await joinRoom(guest.code, { color: "purple", pattern: "dots", accent: "black", member: true });
      const member2 = await joinRoom(guest.code, { color: "purple", pattern: "stripes", accent: "white", member: true });
      const sneaky = await joinRoom(guest.code, { color: "blue", pattern: "checks", accent: "red" });
      const lobby = await lobbyWhere(sneaky.log, (l) => l.players.length === 4);
      const [g, m, m2, s] = lobby.players;
      assert.strictEqual(m.color, "purple", "the member gets the color the guest asked for first");
      assert.strictEqual(m2.color, "purple", "two members may have the same color");
      assert.notStrictEqual(g.color, "purple", "the guest moved to another color");
      assert.deepStrictEqual([m.pattern, m.accent, m2.pattern, m2.accent], ["dots", "black", "stripes", "white"]);
      assert.deepStrictEqual([g.pattern, s.pattern, s.accent], [null, null, null], "guests have no pattern");
      assert.notStrictEqual(g.color, s.color);
      // A member can change their look in the lobby, and the others see it; a guest's attempt is ignored.
      member.room.send("color", { pattern: "diagonal", accent: "teal" });
      sneaky.room.send("color", { pattern: "dots" });
      const changed = await lobbyWhere(guest.log, (l) => l.players[1].pattern === "diagonal");
      assert.deepStrictEqual([changed.players[1].accent, changed.players[3].pattern], ["teal", null]);
    });

    it("gives every player in a Party their own color, and lets them change it in the lobby", async () => {
      const a = await joinParty({ color: "purple" });
      const b = await joinParty({ color: "purple" });
      const lobby = await lobbyWhere(a.log, (l) => l.players.length === 2);
      const [first, second] = lobby.players;
      assert.strictEqual(first.color, "purple");
      assert.ok(second.color && second.color !== "purple", "the second guest gets another color");
      assert.deepStrictEqual((await waitFor(a.log, "features")), { chat: true, color: true });

      b.room.send("color", { color: "teal" });
      const changed = await lobbyWhere(a.log, (l) => l.players[1].color === "teal");
      assert.strictEqual(changed.players[1].color, "teal");
    });

    it("keeps the colors fixed once the race has started", async () => {
      const { host, others } = await roomOf(2);
      await lobbyWhere(host.log, (l) => l.players.length === 2);
      host.room.send("start");
      for (const p of [host, ...others]) await waitFor(p.log, "match_found");
      const before = last(host.log, "lobby").players.find((p: any) => p.id === host.room.sessionId).color;
      host.room.send("color", { color: "pink" });
      await sleep(200);
      const found = await waitFor(host.log, "match_found");
      assert.strictEqual(found.profiles[host.room.sessionId].color, before);
    });

    it("lets the host start the match without everyone being ready", async () => {
      const { host, others } = await roomOf(3);
      await lobbyWhere(host.log, (l) => l.players.length === 3);
      host.room.send("start");
      for (const p of [host, ...others]) await waitFor(p.log, "match_found");
      const found = await waitFor(others[1].log, "match_found");
      assert.strictEqual(found.players.length, 3);
      assert.deepStrictEqual(Object.keys(found.profiles).sort(), [...found.players].sort());
    });

    it("ignores start from anyone but the host, and from a host who is alone", async () => {
      const alone = await createRoom({ maxPlayers: 3 });
      alone.room.send("start");
      await sleep(300);
      assert.strictEqual(count(alone.log, "match_found"), 0, "a host alone cannot start");

      const { host, others } = await roomOf(3);
      await lobbyWhere(host.log, (l) => l.players.length === 3);
      others[0].room.send("start");
      await sleep(300);
      assert.strictEqual(count(host.log, "match_found"), 0, "a guest cannot start");
    });

    it("starts by itself when everyone in the room is ready", async () => {
      const { host, others } = await roomOf(3);
      await lobbyWhere(host.log, (l) => l.players.length === 3);
      host.room.send("ready"); others[0].room.send("ready");
      await sleep(250);
      assert.strictEqual(count(host.log, "match_found"), 0, "one player is still not ready");
      others[1].room.send("ready");
      await waitFor(host.log, "match_found");
    });

    it("lets the host change the limit in the lobby, but not below who is in", async () => {
      const host = await createRoom();
      const b = await joinRoom(host.code);
      await assert.rejects(colyseus.sdk.joinById(host.code));       // full at 2
      host.room.send("set_max", { maxPlayers: 3 });
      await lobbyWhere(host.log, (l) => l.maxPlayers === 3);
      assert.strictEqual(await codeStatus(host.code), "open");
      const c = await joinRoom(host.code);
      await lobbyWhere(c.log, (l) => l.players.length === 3);

      b.room.send("set_max", { maxPlayers: 8 });                    // not the host
      host.room.send("set_max", { maxPlayers: 2 });                 // below the 3 who are in
      await sleep(250);
      assert.strictEqual(last(host.log, "lobby").maxPlayers, 3);
    });

    it("keeps the lobby open when a player leaves, and passes the host to the next player", async () => {
      const { host, others } = await roomOf(3);
      await lobbyWhere(host.log, (l) => l.players.length === 3);
      await host.room.leave();
      const lobby = await lobbyWhere(others[0].log, (l) => l.players.length === 2);
      assert.strictEqual(lobby.host, others[0].room.sessionId);
      assert.strictEqual(count(others[0].log, "opponent_left"), 0);
      assert.strictEqual(await codeStatus(others[0].room.roomId), "open", "a seat is free again");
      others[0].room.send("start");
      await waitFor(others[1].log, "match_found");
    });

    it("closes a two-player room when someone leaves, as before", async () => {
      const host = await createRoom();
      const b = await joinRoom(host.code);
      await lobbyWhere(host.log, (l) => l.players.length === 2);
      await b.room.leave();
      await waitFor(host.log, "opponent_left");
    });
  });

  // ------------------------------------------------------------ the race itself
  describe("a race with three players", () => {
    async function startRace() {
      const { host, others } = await roomOf(3);
      await lobbyWhere(host.log, (l) => l.players.length === 3);
      host.room.send("start");
      const all = [host, ...others];
      for (const p of all) await waitFor(p.log, "go");
      return { host, others, all };
    }

    it("sends each player's progress to everyone else, with who it is from", async () => {
      const { host, others } = await startRace();
      host.room.send("progress", { typed: 8, correct: 7 });
      const seenByB = await waitFor(others[0].log, "opponent_progress");
      const seenByC = await waitFor(others[1].log, "opponent_progress");
      assert.deepStrictEqual(seenByB, { from: host.room.sessionId, typed: 8, correct: 7 });
      assert.deepStrictEqual(seenByC, { from: host.room.sessionId, typed: 8, correct: 7 });
      await sleep(200);
      assert.strictEqual(count(host.log, "opponent_progress"), 0, "not sent back to the sender");
    });

    it("ranks everyone, names the winner and sends the same result to all", async () => {
      const { host, others, all } = await startRace();
      host.room.send("progress", { typed: 20, correct: 20 });        // fastest
      others[0].room.send("progress", { typed: 10, correct: 10 });
      others[1].room.send("progress", { typed: 15, correct: 12 });
      const results = await Promise.all(all.map((p) => waitFor(p.log, "match_result")));
      for (const r of results) assert.deepStrictEqual(r, results[0]);
      assert.deepStrictEqual(results[0].ranking, [host.room.sessionId, others[1].room.sessionId, others[0].room.sessionId]);
      assert.strictEqual(results[0].winner, host.room.sessionId);
      assert.strictEqual(Object.keys(results[0].results).length, 3);
    });

    it("calls it a draw only when the top two are tied on speed and accuracy", async () => {
      const { host, others, all } = await startRace();
      host.room.send("progress", { typed: 10, correct: 10 });
      others[0].room.send("progress", { typed: 10, correct: 10 });
      others[1].room.send("progress", { typed: 4, correct: 4 });
      const result = await waitFor(all[2].log, "match_result");
      assert.strictEqual(result.winner, null);
      assert.strictEqual(result.ranking.length, 3);
      assert.strictEqual(result.ranking[2], others[1].room.sessionId, "the slowest is still last");
    });

    it("hands the result to the result sink with all three players", async () => {
      const { host, others, all } = await startRace();
      host.room.send("progress", { typed: 10, correct: 10 });
      await Promise.all(all.map((p) => waitFor(p.log, "match_result")));
      await sleep(100);
      assert.strictEqual(saved.length, 1);
      assert.strictEqual(saved[0].mode, "custom");
      assert.strictEqual(Object.keys(saved[0].results).length, 3);
      assert.ok(others.length === 2);
    });

    it("carries on when a player leaves mid-race, and leaves them out of the result", async () => {
      const { host, others, all } = await startRace();
      await others[1].room.leave();
      const gone = await waitFor(host.log, "player_left");
      assert.strictEqual(gone.id, others[1].room.sessionId);
      assert.strictEqual(count(host.log, "opponent_left"), 0, "the race goes on");
      host.room.send("progress", { typed: 10, correct: 10 });
      const result = await waitFor(others[0].log, "match_result");
      assert.deepStrictEqual(Object.keys(result.results).sort(), [host.room.sessionId, others[0].room.sessionId].sort());
      assert.ok(!result.ranking.includes(others[1].room.sessionId));
      assert.ok(all.length === 3);
    });

    it("kicks a player who reports an impossible speed: they are told why, the others see them leave and the race goes on", async () => {
      const old = process.env.MAX_CHARS_PER_SECOND;
      process.env.MAX_CHARS_PER_SECOND = "0"; // at most 10 characters in the first instant
      try {
        const { host, others, all } = await startRace();
        others[1].room.send("progress", { typed: 40, correct: 40 }); // inside the text, but impossibly fast
        const kicked = await waitFor(others[1].log, "kicked");
        assert.strictEqual(kicked.reason, "impossible_speed");
        const gone = await waitFor(host.log, "player_left");
        assert.strictEqual(gone.id, others[1].room.sessionId);
        assert.strictEqual(count(host.log, "opponent_left"), 0, "the others are not told the match is over");
        assert.strictEqual(count(host.log, "match_result"), 0, "the race goes on without them");
        host.room.send("progress", { typed: 10, correct: 10 });
        const result = await waitFor(others[0].log, "match_result");
        assert.strictEqual(result.winner, host.room.sessionId);
        assert.ok(!result.ranking.includes(others[1].room.sessionId), "no result for the cheater");
        assert.strictEqual(count(others[1].log, "match_result"), 0, "and they are not sent one");
        assert.ok(all.length === 3);
      } finally {
        if (old === undefined) delete process.env.MAX_CHARS_PER_SECOND; else process.env.MAX_CHARS_PER_SECOND = old;
      }
    });

    it("ends the match for the last player when the cheater was the only other player left", async () => {
      const old = process.env.MAX_CHARS_PER_SECOND;
      process.env.MAX_CHARS_PER_SECOND = "0";
      try {
        const { host, others } = await startRace();
        await others[1].room.leave();
        await waitFor(host.log, "player_left");
        others[0].room.send("progress", { typed: 40, correct: 40 });
        await waitFor(others[0].log, "kicked");
        await waitFor(host.log, "opponent_left");
      } finally {
        if (old === undefined) delete process.env.MAX_CHARS_PER_SECOND; else process.env.MAX_CHARS_PER_SECOND = old;
      }
    });

    it("lets the host start the first match early, but a rematch only starts when everyone is ready", async () => {
      const { host, others, all } = await startRace();
      assert.strictEqual(last(host.log, "lobby").rematch, false, "the first match can be started by the host");
      host.room.send("progress", { typed: 10, correct: 10 });
      await Promise.all(all.map((p) => waitFor(p.log, "match_result")));
      const lobby = await lobbyWhere(host.log, (l) => l.players.length === 3 && l.players.every((p: any) => !p.ready));
      assert.strictEqual(lobby.rematch, true);
      host.room.send("start"); // not allowed any more
      host.room.send("ready", { ready: true });
      others[0].room.send("ready", { ready: true });
      await sleep(400);
      assert.strictEqual(count(host.log, "match_found"), 1, "the host cannot start it with two of three ready");
      others[1].room.send("ready", { ready: true });
      await waitFor(host.log, "match_found", 4000, 2);
    });

    it("ends the race when everyone else has left", async () => {
      const { host, others } = await startRace();
      await others[0].room.leave();
      await others[1].room.leave();
      await waitFor(host.log, "opponent_left");
      await sleep(300);
      assert.strictEqual(count(host.log, "match_result"), 0, "no result without an opponent");
    });

    it("keeps the chat open after the results until the room is empty, and goes back to the lobby", async () => {
      const { host, others, all } = await startRace();
      host.room.send("progress", { typed: 10, correct: 10 });
      await Promise.all(all.map((p) => waitFor(p.log, "match_result")));
      await others[1].room.leave();
      others[0].room.send("chat", { text: "good game" });
      const heard = await waitFor(host.log, "chat");
      assert.strictEqual(heard.text, "good game");
      assert.strictEqual(heard.from, others[0].room.sessionId);
      // The custom room goes back to its lobby for a rematch, with the players who are left.
      const lobby = await lobbyWhere(host.log, (l) => l.players.length === 2 && l.players.every((p: any) => !p.ready));
      assert.strictEqual(lobby.host, host.room.sessionId);
    });
  });

  // ------------------------------------------------------------ chat with several players
  describe("chat and emotes in a group", () => {
    it("reaches every player in the lobby, with the censoring, and says who sent it", async () => {
      const { host, others } = await roomOf(3, ["Hosty", "Bea_2", "Cy_3"]);
      await lobbyWhere(host.log, (l) => l.players.length === 3);
      others[1].room.send("chat", { text: "this is shit, call 555 123 4567" });
      const heard = await Promise.all([host, ...others].map((p) => waitFor(p.log, "chat")));
      for (const m of heard) {
        assert.strictEqual(m.from, others[1].room.sessionId);
        assert.ok(!/shit|555|4567/.test(m.text), m.text);
      }
      others[0].room.send("emote", { id: "gg" });
      const emote = await waitFor(host.log, "emote");
      assert.deepStrictEqual(emote, { id: "gg", from: others[0].room.sessionId });
    });
  });

  // ------------------------------------------------------------ Party
  describe("Party", () => {
    it("puts players in the same open room, and starts after the wait with whoever is there", async () => {
      const a = await joinParty({ name: "Ann_1", picture: "wolf" });
      const b = await joinParty({ name: "Bob_2" });
      assert.strictEqual(a.room.roomId, b.room.roomId);
      const lobby = await lobbyWhere(a.log, (l) => l.players.length === 2);
      assert.strictEqual(lobby.kind, "party");
      assert.strictEqual(lobby.code, null);
      assert.strictEqual(lobby.host, null);
      assert.ok(lobby.startsInSeconds >= 0 && lobby.startsInSeconds <= 1, `startsInSeconds ${lobby.startsInSeconds}`);
      assert.deepStrictEqual(lobby.players.map((p: any) => [p.name, p.picture]), [["Ann_1", "wolf"], ["Bob_2", null]]);

      const found = await waitFor(a.log, "match_found");
      assert.strictEqual(found.players.length, 2);
      assert.strictEqual(found.profiles[a.room.sessionId].name, "Ann_1");
    });

    it("waits without a start while only one player is in", async () => {
      const a = await joinParty();
      const lobby = await lobbyWhere(a.log, (l) => l.players.length === 1);
      assert.strictEqual(lobby.startsInSeconds, null);
      await sleep(1300);
      assert.strictEqual(count(a.log, "match_found"), 0);
    });

    it("tells a player who waits alone that nobody came, then closes", async () => {
      process.env.PARTY_WAIT_SECONDS = "1";
      const a = await joinParty();
      const result = await waitFor(a.log, "no_opponent");
      assert.strictEqual(result.waitedSeconds, 1);
    });

    it("starts quickly when the room fills up", async () => {
      process.env.PARTY_MAX_PLAYERS = "3";
      process.env.PARTY_FILL_SECONDS = "30";
      const a = await joinParty();
      const b = await joinParty();
      const started = Date.now();
      const c = await joinParty();
      assert.ok(a.room.roomId === b.room.roomId && b.room.roomId === c.room.roomId);
      await waitFor(c.log, "match_found", 3000);
      assert.ok(Date.now() - started < 3000, "did not wait the full 30 seconds");
    });

    it("sends a late joiner to a new room once the race has started", async () => {
      const a = await joinParty();
      await joinParty();
      await waitFor(a.log, "match_found");
      const late = await joinParty();
      assert.notStrictEqual(late.room.roomId, a.room.roomId);
    });

    it("stops the countdown to the start when too few players are left", async () => {
      process.env.PARTY_FILL_SECONDS = "1";
      const a = await joinParty();
      const b = await joinParty();
      await lobbyWhere(a.log, (l) => l.players.length === 2);
      await b.room.leave();
      const lobby = await lobbyWhere(a.log, (l) => l.players.length === 1);
      assert.strictEqual(lobby.startsInSeconds, null);
      await sleep(1300);
      assert.strictEqual(count(a.log, "match_found"), 0);
    });

    it("runs a full race, ranks the players, and does not offer a rematch lobby", async () => {
      const a = await joinParty();
      const b = await joinParty();
      await waitFor(a.log, "go");
      a.room.send("progress", { typed: 12, correct: 12 });
      b.room.send("progress", { typed: 5, correct: 5 });
      const result = await waitFor(b.log, "match_result");
      assert.deepStrictEqual(result.ranking, [a.room.sessionId, b.room.sessionId]);
      assert.strictEqual(saved[0].mode, "party");
      const lobbiesAfter = count(a.log, "lobby");
      await sleep(300);
      assert.strictEqual(count(a.log, "lobby"), lobbiesAfter, "no lobby after the results");
    });
  });
});
