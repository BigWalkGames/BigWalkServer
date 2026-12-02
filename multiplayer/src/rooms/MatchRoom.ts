import { randomUUID } from "node:crypto";
import { Room, Client } from "colyseus";
import { pickWords } from "./words.js";
import { loadPlayerStats, matchWords } from "../wordBank.js";
import type { PlayerData } from "../wordEngine/engine.js";
import { saveResult, type PlayerResult } from "../results.js";
import { authenticate, type AuthUser } from "../auth.js";
import { cleanChatText } from "../chat/censor.js";
import { cleanAccent, cleanColor, cleanPattern, PLAYER_COLOR_IDS, profileFor, type PlayerProfile, type ProfileClaim } from "../playerProfiles.js";

/**
 * The race itself, shared by Quick Match, Custom Game and Party rooms.
 *
 *   waiting --> countdown --> racing --> finished
 *
 * A subclass decides WHEN a match starts (Quick Match: as soon as two players are in;
 * Custom Game: when everyone is ready, or the host starts it; Party: after a short
 * wait for more players) by calling `startMatch()`. Quick Match is always 1v1. Custom
 * Game and Party rooms can hold more players (see DOCUMENT_GROUP_LOBBY.md).
 *
 * Messages the SERVER sends once a match starts (the web client listens for these):
 *   match_found        { players, profiles, words, countdownSeconds, durationSeconds, wordBank? }
 *                      `wordBank` only with WORD_BANK_DEBUG=true (Quick Match): how the words were picked
 *                      `profiles[sessionId] = { name, picture, color, pattern, accent }` for every player
 *   countdown          { seconds }              3, 2, 1
 *   go                 { durationSeconds }      start typing now
 *   opponent_progress  { from, typed, correct, wordResults? }  everyone EXCEPT `from` gets this
 *   match_result       { winner, results, ranking, durationSeconds }
 *                      winner = sessionId, or null for a draw; ranking = sessionIds, best first
 *   opponent_left      {}                       1v1: the opponent left. Group: everyone else left
 *   player_left        { id }                   group only: one player left, the race goes on
 *   emote / chat       { id | text, from }      everyone gets it, the sender too
 *
 * Messages the CLIENT sends:
 *   progress           { typed, correct }       cumulative counts since "go"
 *   emote              { id }                   id is one of EMOTE_IDS (the preset emote list)
 */

/**
 * The emotes a player can send: a fixed list of ids, never free text. The client shows
 * the words for each id and lets every player choose which four go on the arrow keys.
 * Anything not in this list is ignored. Keep it in step with the client's emote list.
 */
export const EMOTE_IDS = [
  "gg",
  "nice",
  "wow",
  "oops",
  "gl",
  "hf",
  "ez",
  "close",
  "fast",
  "lol",
  "sorry",
  "thanks",
  "again",
  "ouch",
  "focus",
  "hurry",
] as const;
export type EmoteId = (typeof EMOTE_IDS)[number];

const isEmoteId = (value: unknown): value is EmoteId =>
  typeof value === "string" && (EMOTE_IDS as readonly string[]).includes(value);

export type Phase = "waiting" | "countdown" | "racing" | "finished";
export type Timer = ReturnType<Room["clock"]["setTimeout"]>;

interface PlayerStats {
  typed: number;   // total keystrokes so far
  correct: number; // correct characters so far
  errors: number;  // letters wrong on the board right now (can go down when the player backspaces)
}

interface ProgressMessage {
  typed: number;
  correct: number;
  /** Optional. One letter per completed word, in order: "g" no mistakes, "r" had a mistake. */
  wordResults?: string;
  /** Optional (older clients do not send it, which counts as 0). Letters currently wrong. */
  errors?: number;
}

/** Read settings from the environment when a room is created (never from clients). */
export function readConfig() {
  const num = (name: string, fallback: number) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    waitSeconds: num("QUICK_MATCH_WAIT_SECONDS", 30),
    countdownSeconds: Math.floor(num("COUNTDOWN_SECONDS", 3)),
    durationSeconds: num("MATCH_DURATION_SECONDS", 30),
    wordCount: Math.floor(num("WORD_COUNT", 100)),
    // P49 testing: send how the word bank was built (every player's target bigrams) with
    // match_found, for the client's debug overlay. Off on the live server: it shows each player
    // the other's weak bigrams.
    wordBankDebug: process.env.WORD_BANK_DEBUG === "true",
    // Fastest plausible typing speed. 25 chars/second is about 300 WPM.
    maxCharsPerSecond: num("MAX_CHARS_PER_SECOND", 18),
    // Delay before the room closes after results, so both clients receive them.
    closeDelayMs: num("RESULT_CLOSE_DELAY_MS", 1000),
    // Custom Game: how long a lobby can sit without starting a match before it closes.
    customIdleSeconds: num("CUSTOM_ROOM_IDLE_SECONDS", 600),
    // Quick Match: how long the room stays open after the results so the players can
    // keep chatting (emotes). It closes sooner if one of them leaves.
    postGameChatSeconds: num("POST_GAME_CHAT_SECONDS", 120),
    // Emotes: the least time between two emotes from the same player.
    emoteCooldownMs: num("EMOTE_COOLDOWN_MS", 500),
    // Typed chat: the least time between two messages from the same player, and the
    // longest message (longer ones are cut).
    chatCooldownMs: num("CHAT_COOLDOWN_MS", 1000),
    chatMaxLength: Math.floor(num("CHAT_MAX_LENGTH", 80)),
    // Custom Game: the most players a host can allow (the host picks 2 up to this).
    customMaxPlayers: Math.min(16, Math.max(2, Math.floor(num("CUSTOM_MAX_PLAYERS", 8)))),
    // Party (public group lobby): size, how few can start, how long it waits for more.
    partyMaxPlayers: Math.min(16, Math.max(2, Math.floor(num("PARTY_MAX_PLAYERS", 8)))),
    partyMinPlayers: Math.max(2, Math.floor(num("PARTY_MIN_PLAYERS", 2))),
    partyFillSeconds: num("PARTY_FILL_SECONDS", 20),
    partyFullStartSeconds: num("PARTY_FULL_START_SECONDS", 3),
    partyWaitSeconds: num("PARTY_WAIT_SECONDS", 60),
  };
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * What onAuth returns: the verified user plus what other players see of them, and (rooms that
 * use the word engine only) their word engine stats, null when there are none (see wordBank.ts).
 */
export type RoomAuth = AuthUser & { profile: ProfileClaim; wordStats: PlayerData | null };

/** What the room keeps for each player: what others see, plus facts only the server needs. */
type Seat = PlayerProfile & { member: boolean; wantedColor: string | null };

export abstract class MatchRoom extends Room {
  maxClients = 2; // 1v1. Custom Game and Party rooms raise it.

  // Spam guard: a client that sends more than this per second is disconnected.
  maxMessagesPerSecond = 30;

  protected config = readConfig();
  protected phase: Phase = "waiting";
  /** True from the results until the next match starts: emotes are still accepted. */
  protected chatOpen = false;
  protected players = new Map<string, PlayerStats>();
  /** Supabase user id per session id, taken when the match starts. */
  protected accounts: Record<string, string> = {};
  protected matchId = "";
  protected totalChars = 0;
  protected wordTotal = 0;
  protected startedAt = 0;
  /** Players who reported an impossible typing speed this match: no score, always last. */
  private forfeited = new Set<string>();
  protected countdownTimer?: Timer;
  protected raceTimer?: Timer;
  /** When each player last sent an emote (ms), for the rate limit. */
  protected lastEmoteAt = new Map<string, number>();
  /** When each player last sent a typed message (ms), for the rate limit. */
  protected lastChatAt = new Map<string, number>();
  /** Name and picture per session id. Names are made unique inside the room ("Guest", "Guest 2"). */
  protected profiles = new Map<string, Seat>();

  /** How the match was made, reported with the result. */
  protected abstract readonly mode: "quick_match" | "custom" | "party";

  /**
   * A group room has more than two seats. When a player leaves a group during a race the
   * others carry on, and the room stays open for chat. A 1v1 room ends instead.
   */
  protected isGroup(): boolean {
    return false;
  }

  /** The room code for custom games, reported with the result. */
  protected roomCode?: string;

  messages = {
    progress: (client: Client, message: ProgressMessage) => {
      this.handleProgress(client, message);
    },
    emote: (client: Client, message: { id?: unknown }) => {
      this.handleEmote(client, message);
    },
    chat: (client: Client, message: { text?: unknown }) => {
      this.handleChat(client, message);
    },
    color: (client: Client, message: { color?: unknown }) => {
      this.handleColor(client, message);
    },
  };

  /**
   * A player picks another highlight color while still in the lobby. Only ids from the
   * fixed list are accepted, and once the race has started the colors stay as they were.
   */
  protected handleColor(client: Client, message: { color?: unknown; pattern?: unknown; accent?: unknown }) {
    if (this.phase !== "waiting" || !this.usesColors()) return;
    const seat = this.profiles.get(client.sessionId);
    if (!seat) return;
    const color = cleanColor(message?.color);
    // A guest can't take a color somebody else has. A member can: a guest who had it gets another.
    const heldByOther = [...this.profiles].some(([id, s]) => id !== client.sessionId && s.color === color);
    if (color && (seat.member || !heldByOther)) seat.wantedColor = color;
    // Only members can have a pattern; a guest's is ignored.
    if (seat.member && message && "pattern" in message) seat.pattern = cleanPattern(message.pattern);
    if (seat.member && message && "accent" in message) seat.accent = cleanAccent(message.accent);
    this.resolveColors();
    this.onLobbyChanged();
  }

  /** Only rooms that show colors (Custom Game) give players one; the others leave it null. */
  protected usesColors() {
    return false;
  }

  /**
   * Works out each player's color, and keeps it: once a player has one it stays theirs for as long
   * as they are in the room, whoever joins or readies (it is locked to them, not re-dealt). It only
   * changes when the player picks another, or when a member who asked for that exact color
   * arrives (members have priority, so a guest holding it is moved to a free one). Two members may
   * have the same color (their patterns usually tell them apart, and the winner is shown at the top
   * anyway). A room has at most 8 players and there are 8 colors.
   */
  private resolveColors() {
    const seats = [...this.profiles.values()];
    const used = new Set<string>();
    const free = () => PLAYER_COLOR_IDS.find((id) => !used.has(id)) ?? PLAYER_COLOR_IDS[0];
    // Members who asked for a color get it first.
    for (const seat of seats.filter((s) => s.member && s.wantedColor)) {
      seat.color = seat.wantedColor!;
      used.add(seat.color);
    }
    // Everyone else keeps what they have (or what they asked for) unless it is taken, in the order they joined.
    for (const seat of seats.filter((s) => !(s.member && s.wantedColor))) {
      const keep = seat.wantedColor ?? seat.color;
      seat.color = keep && !used.has(keep) ? keep : free();
      used.add(seat.color);
    }
  }

  /** Lobby rooms send the lobby again when a player's profile changes. */
  protected onLobbyChanged() {}

  /**
   * Tell a player what this server can do. A client only shows the typing box when it
   * gets this, so a newer client never sends `chat` to an older server (an older server
   * disconnects a client that sends a message it does not know). `onJoin` calls it for every player.
   */
  protected announceFeatures(client: Client) {
    client.send("features", { chat: true, color: this.usesColors() });
  }

  /**
   * Checks the player's Supabase token when REQUIRE_AUTH is on (see src/auth.ts).
   * With it off (local development and tests) everyone may join.
   */
  async onAuth(client: Client, options: any): Promise<RoomAuth> {
    const user = await authenticate(options?.token);
    // Read now, while the token is at hand, so the stats are ready the moment the match starts.
    const wordStats = this.usesWordEngine() ? await loadPlayerStats(user.id, options?.token) : null;
    return { ...user, profile: profileFor(user, options), wordStats };
  }

  /**
   * P49: rooms that build the word bank from the players' weak bigrams (Quick Match). The others
   * use random words from the placeholder list.
   */
  protected usesWordEngine() {
    return false;
  }

  /**
   * Subclasses implement `onPlayerJoin`. This runs first: it gives the player a name that
   * nobody else in the room has and tells them what the server can do.
   */
  onJoin(client: Client, options: any) {
    this.registerProfile(client);
    this.announceFeatures(client);
    this.onPlayerJoin(client, options);
  }

  protected abstract onPlayerJoin(client: Client, options: any): void;

  private registerProfile(client: Client) {
    const given: ProfileClaim = (client.auth as RoomAuth | undefined)?.profile ?? { name: "Guest", picture: null, color: null, pattern: null, accent: null, member: false };
    const taken = new Set([...this.profiles.values()].map((p) => p.name));
    let name = given.name;
    for (let n = 2; taken.has(name); n++) name = `${given.name} ${n}`;
    const colors = this.usesColors();
    this.profiles.set(client.sessionId, {
      name,
      picture: given.picture,
      color: null,
      pattern: colors ? given.pattern : null,
      accent: colors ? given.accent : null,
      member: given.member,
      wantedColor: colors ? given.color : null,
    });
    if (colors) this.resolveColors();
  }

  /** Name and picture of everyone in the room, by session id. */
  protected profilesById(ids: string[] = this.clients.map((c) => c.sessionId)): Record<string, PlayerProfile> {
    const out: Record<string, PlayerProfile> = {};
    for (const id of ids) {
      const seat = this.profiles.get(id);
      if (seat) out[id] = { name: seat.name, picture: seat.picture, color: seat.color, pattern: seat.pattern, accent: seat.accent };
    }
    return out;
  }

  /** Subclasses call this first thing in their own onCreate. */
  protected readSettings() {
    this.config = readConfig();
  }

  /** Called when someone leaves before the match has started. Default: nothing. */
  protected onLeaveBeforeMatch(client: Client) {}

  // P17: leaving mid-match ends the match for the remaining player.
  onLeave(client: Client, code?: number) {
    console.log(client.sessionId, "left!", code);
    // In a group, two or more players left means the room carries on without this one.
    const carryOn = this.isGroup() && this.clients.length >= 2;
    if (this.phase === "countdown" || this.phase === "racing") {
      if (carryOn) {
        this.players.delete(client.sessionId); // no result for someone who left
        this.broadcast("player_left", { id: client.sessionId });
      } else {
        this.phase = "finished";
        this.countdownTimer?.clear();
        this.raceTimer?.clear();
        this.broadcast("opponent_left", {});
        this.clock.setTimeout(() => this.disconnect(), this.config.closeDelayMs);
      }
    } else if (this.phase === "waiting") {
      this.onLeaveBeforeMatch(client);
    } else if (this.phase === "finished" && this.chatOpen && !carryOn) {
      // Someone left the results screen: the chat is over, so close the room soon.
      this.chatOpen = false;
      this.clock.setTimeout(() => this.disconnect(), this.config.closeDelayMs);
    }
    this.profiles.delete(client.sessionId);
  }

  onDispose() {
    console.log(this.mode, "room", this.roomId, "disposing...");
  }

  // ---------------------------------------------------------------- match flow

  /** P19: both players get the same words and the same countdown. */
  protected startMatch() {
    this.lock(); // nobody else can join this match
    this.chatOpen = false;
    this.phase = "countdown";

    const { countdownSeconds, durationSeconds, wordCount, wordBankDebug } = this.config;
    const ids = this.clients.map((c) => c.sessionId);
    let words: string[];
    let wordBank: object | undefined;
    if (this.usesWordEngine()) {
      const bank = matchWords(wordCount, this.clients.map((c) => (c.auth as RoomAuth | undefined)?.wordStats ?? null));
      words = bank.words;
      if (wordBankDebug) {
        const { players, ...rest } = bank.debug;
        wordBank = { ...rest, players: Object.fromEntries(ids.map((id, i) => [id, players[i]])) };
      }
    } else {
      words = pickWords(wordCount);
    }
    this.totalChars = words.join(" ").length;
    this.wordTotal = words.length;

    for (const id of ids) {
      this.players.set(id, { typed: 0, correct: 0, errors: 0 });
    }
    this.lastEmoteAt.clear();
    this.matchId = randomUUID();
    this.accounts = Object.fromEntries(
      this.clients.map((c) => [c.sessionId, (c.auth as AuthUser).id])
    );

    this.broadcast("match_found", {
      players: ids,
      profiles: this.profilesById(ids),
      words,
      countdownSeconds,
      durationSeconds,
      ...(wordBank ? { wordBank } : {}),
    });

    let remaining = countdownSeconds;
    this.broadcast("countdown", { seconds: remaining });
    this.countdownTimer = this.clock.setInterval(() => {
      remaining -= 1;
      if (remaining > 0) {
        this.broadcast("countdown", { seconds: remaining });
        return;
      }
      this.countdownTimer?.clear();
      this.beginRace();
    }, 1000);
  }

  private beginRace() {
    this.phase = "racing";
    this.startedAt = Date.now();
    this.forfeited.clear();
    this.broadcast("go", { durationSeconds: this.config.durationSeconds });
    this.raceTimer = this.clock.setTimeout(
      () => this.finishMatch(),
      this.config.durationSeconds * 1000
    );
  }

  /**
   * P43: a player sent an emote. Only ids from EMOTE_IDS are accepted, and a player can
   * send one every `emoteCooldownMs`. Emotes are open in the lobby once both players are
   * there (before the first race), during the countdown and the race, and after the
   * results (`chatOpen`). Anything else is ignored, never an error. Both players (the
   * sender too) receive `emote { id, from }`.
   */
  protected handleEmote(client: Client, message: { id?: unknown }) {
    if (this.phase === "waiting" && this.clients.length < 2) return; // nobody to chat with
    if (this.phase === "finished" && !this.chatOpen) return;
    // In the lobby nobody is in `players` yet (it is filled when the match starts), so
    // check the room's own clients instead.
    if (!this.clients.some((c) => c.sessionId === client.sessionId)) return;
    if (!isEmoteId(message?.id)) return;

    const now = Date.now();
    const last = this.lastEmoteAt.get(client.sessionId) ?? 0;
    if (now - last < this.config.emoteCooldownMs) return; // too fast
    this.lastEmoteAt.set(client.sessionId, now);

    this.broadcast("emote", { id: message.id, from: client.sessionId });
  }

  /**
   * Typed chat: a player sent `chat { text }`. It is open in the lobby once both players
   * are there and after the results (not while racing, when the keys are typing the
   * words, and not during the countdown). The text is cleaned and censored here (see
   * src/chat/censor.ts); both players, the sender too, receive `chat { text, from }`
   * with the cleaned text, never the original. A player can send one message every
   * `chatCooldownMs`, and a message is cut to `chatMaxLength`. Anything else is ignored.
   */
  protected handleChat(client: Client, message: { text?: unknown }) {
    const lobbyOpen = this.phase === "waiting" && this.clients.length >= 2;
    const resultsOpen = this.phase === "finished" && this.chatOpen;
    if (!lobbyOpen && !resultsOpen) return;
    if (!this.clients.some((c) => c.sessionId === client.sessionId)) return;

    const text = cleanChatText(message?.text, this.config.chatMaxLength);
    if (text === null) return;

    const now = Date.now();
    const last = this.lastChatAt.get(client.sessionId) ?? 0;
    if (now - last < this.config.chatCooldownMs) return; // too fast
    this.lastChatAt.set(client.sessionId, now);

    this.broadcast("chat", { text, from: client.sessionId });
  }

  /** The server counts the time, so a client can't stretch or shrink the race. */
  protected handleProgress(client: Client, message: ProgressMessage) {
    if (this.phase !== "racing") return;

    const stats = this.players.get(client.sessionId);
    if (!stats) return;
    if (this.forfeited.has(client.sessionId)) return; // already out of this match

    const typed = message?.typed;
    const correct = message?.correct;
    const errors = message?.errors ?? 0; // missing = older client

    // Basic server-side checks. Anything that fails is ignored, never trusted.
    if (!isCount(typed) || !isCount(correct)) return;
    if (correct > typed) return;                                   // can't be more correct than typed
    if (typed < stats.typed || correct < stats.correct) return;    // counts only go up
    if (correct > this.totalChars) return;                         // can't pass the end of the text
    // errors is checked on its own: unlike typed and correct it can go down (backspace fixes a mistake).
    if (!isCount(errors) || errors > typed || errors > this.totalChars) return;

    const elapsedSeconds = (Date.now() - this.startedAt) / 1000;
    const maxPlausible = Math.floor(elapsedSeconds * this.config.maxCharsPerSecond) + 10;
    if (typed > maxPlausible) {
      // Faster than a human can type. Ignoring it would leave the others waiting while this player
      // looks finished on their own screen. Either way the cheater is told why (`kicked`). A 1v1 ends now and the
      // other player wins. In a group the cheater is disconnected, and onLeave does the rest (the others see
      // them leave and carry on, or the match ends if only one player is left).
      this.forfeited.add(client.sessionId);
      client.send("kicked", { reason: "impossible_speed" });
      if (this.isGroup()) client.leave();
      else this.finishMatch(true); // the other player wins; the cheater gets no results screen
      return;
    }

    // wordResults is only for the opponent's progress bar. It is checked, never trusted.
    const wordResults = message.wordResults;
    if (wordResults !== undefined) {
      if (typeof wordResults !== "string" || !/^[gr]*$/.test(wordResults)) return;
      if (wordResults.length > this.wordTotal || wordResults.length > typed) return;
    }

    stats.typed = typed;
    stats.correct = correct;
    stats.errors = errors;

    // Send the checked values to the other players, not the raw message. `from` says whose
    // they are (a 1v1 client can ignore it, a group client needs it).
    const from = client.sessionId;
    this.broadcast(
      "opponent_progress",
      wordResults === undefined ? { from, typed, correct } : { from, typed, correct, wordResults },
      { except: client }
    );

    // Finishing the last word ends the race right away. A player has finished when every
    // character is right, or when the client says every word is done and has typed at least
    // as many keys as the text has characters. The winner is still decided by finishMatch.
    const typedAllWords =
      wordResults !== undefined && wordResults.length === this.wordTotal && typed >= this.totalChars;
    if (correct >= this.totalChars || typedAllWords) this.finishMatch(true);
  }

  /**
   * P21: results are computed here, so both players get the same answer.
   * `early` is true when a player finished the whole text before the time was up. Speeds are
   * then worked out over the time the race really took.
   */
  private finishMatch(early = false) {
    if (this.phase !== "racing") return;
    this.phase = "finished";
    this.raceTimer?.clear();

    const { durationSeconds } = this.config;
    const elapsed = (Date.now() - this.startedAt) / 1000;
    const seconds = early ? Math.min(durationSeconds, Math.max(1, elapsed)) : durationSeconds;
    const minutes = seconds / 60;
    const results: Record<string, PlayerResult> = {};
    for (const [id, stats] of this.players) {
      // Net WPM: gross speed (every keystroke counts, 5 per word) minus the errors left
      // uncorrected, per minute. Never below 0.
      const gross = stats.typed / 5 / minutes;
      results[id] = {
        wpm: Math.max(0, Math.round(gross - stats.errors / minutes)),
        accuracy: stats.typed > 0 ? Math.round((stats.correct / stats.typed) * 100) : 0,
        correct: stats.correct,
        typed: stats.typed,
        errors: stats.errors,
      };
    }

    // A player who sent impossible speeds forfeits: no score, always last.
    for (const id of this.forfeited) {
      if (results[id]) results[id] = { ...results[id], wpm: 0, accuracy: 0 };
    }

    // Ranking: highest Net WPM first (the same number the players see). Same WPM: better
    // accuracy. The winner is the first one, unless the top two are tied on both: a draw (null).
    const ranking = [...this.players.keys()].sort(
      (a, b) =>
        Number(this.forfeited.has(a)) - Number(this.forfeited.has(b)) ||
        results[b].wpm - results[a].wpm ||
        results[b].accuracy - results[a].accuracy
    );
    let winner: string | null = null;
    if (ranking.length >= 2) {
      const [first, second] = [results[ranking[0]], results[ranking[1]]];
      const tied = !this.forfeited.has(ranking[1]) && first.wpm === second.wpm && first.accuracy === second.accuracy;
      winner = tied || this.forfeited.has(ranking[0]) ? null : ranking[0];
    }

    const reported = Math.round(seconds * 10) / 10;
    // A player who was kicked for cheating already has their own screen: no results for them.
    const kicked = this.clients.filter((c) => this.forfeited.has(c.sessionId));
    this.broadcast("match_result", { winner, results, ranking, durationSeconds: reported }, { except: kicked });
    void saveResult({
      matchId: this.matchId,
      mode: this.mode,
      roomCode: this.roomCode,
      winner,
      results,
      accounts: this.accounts,
      durationSeconds: reported,
      finishedAt: new Date().toISOString(),
    });
    this.chatOpen = true;
    this.onMatchFinished();
  }

  /**
   * What happens to the room once the results are out. Quick Match: it stays open for
   * `postGameChatSeconds` so the players can keep sending emotes, then closes.
   */
  protected onMatchFinished() {
    this.clock.setTimeout(() => this.disconnect(), this.config.postGameChatSeconds * 1000);
  }
}
