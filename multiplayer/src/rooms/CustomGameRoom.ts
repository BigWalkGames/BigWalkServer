import { Client, ServerError } from "colyseus";
import { MatchRoom, type Timer } from "./MatchRoom.js";
import { generateUniqueCode, rememberClosedCode } from "./roomCodes.js";

/**
 * Custom Game: a private room friends join with a room code (P26-P29).
 *
 * The creator makes the room (`client.create("custom_game")`) and reads the code from
 * `room.roomId`. Friends join with it (`client.joinById(code)`). The room is private,
 * so it never shows up in a list and Quick Match never puts anyone in it.
 *
 * Players: the room is for 2 players unless the host raises the limit (up to
 * `CUSTOM_MAX_PLAYERS`, default 8), either at creation (`create("custom_game", { maxPlayers })`)
 * or in the lobby (`set_max`). The room is locked while it is full.
 *
 * Starting: the match starts when everybody in the room (at least 2) is ready, or when the
 * HOST sends `start`, whoever is ready, as long as at least 2 players are in. The host is
 * the player who made the room. If the host leaves a group lobby, the next player is host.
 *
 * With the limit at 2 the room works exactly as it always did: if either player leaves the
 * lobby, the room closes and the other player is told (`opponent_left`).
 *
 * Messages the SERVER sends (on top of the race messages in MatchRoom):
 *   lobby         { kind: "custom", code, host, maxPlayers, players: [{ id, ready, name, picture, color, pattern, accent }] }
 *                 whenever someone joins, leaves, changes ready or the limit changes. Also sent
 *                 after the results, with nobody ready, for a rematch
 *   room_closed   { reason }                           "idle": nobody started a match in time
 *   opponent_left {}                                   1v1 only: the other player left
 *
 * Messages the CLIENT sends:
 *   ready         { ready: boolean }                   defaults to true; false un-readies
 *   start         {}                                   host only: start now (needs 2 or more players); only for the first match, a rematch starts when everyone is ready
 *   set_max       { maxPlayers }                       host only, in the lobby: change the player limit
 */
export class CustomGameRoom extends MatchRoom {
  protected readonly mode = "custom" as const;
  private readyIds = new Set<string>();
  private idleTimer?: Timer;
  /** How many players the host allows (2 up to the cap). The room itself has seats for the cap. */
  private limit = 2;
  private hostId?: string;
  /** Matches finished in this room. After the first, a match starts only when everyone is ready. */
  private gamesPlayed = 0;

  messages = {
    progress: (client: Client, message: any) => this.handleProgress(client, message),
    emote: (client: Client, message: any) => this.handleEmote(client, message),
    chat: (client: Client, message: any) => this.handleChat(client, message),
    color: (client: Client, message: any) => this.handleColor(client, message),
    ready: (client: Client, message: any) => this.handleReady(client, message),
    start: (client: Client) => this.handleStart(client),
    set_max: (client: Client, message: any) => this.handleSetMax(client, message),
  };

  /** Custom Game rooms show a different highlight color for each player. */
  protected usesColors() {
    return true;
  }

  protected isGroup() {
    return this.limit > 2;
  }

  async onCreate(options: any) {
    this.readSettings();
    this.maxClients = this.config.customMaxPlayers; // seats; `limit` is what the host allows
    this.limit = this.clampLimit(options?.maxPlayers, 2);
    const code = await generateUniqueCode();
    this.roomId = code;     // the room id IS the code
    this.roomCode = code;
    await this.setPrivate(true);
    console.log("custom game room", code, "created for", this.limit, "players");

    this.startIdleTimer();
  }

  /** A whole number from 2 up to the cap; `fallback` when it is anything else. */
  private clampLimit(value: unknown, fallback: number) {
    const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : NaN;
    if (!Number.isFinite(n)) return fallback;
    return Math.min(this.config.customMaxPlayers, Math.max(2, n));
  }

  /** A lobby nobody starts a match in does not stay open forever. */
  private startIdleTimer() {
    this.idleTimer?.clear();
    this.idleTimer = this.clock.setTimeout(() => {
      if (this.phase !== "waiting") return;
      this.phase = "finished";
      this.broadcast("room_closed", { reason: "idle" });
      this.clock.setTimeout(() => this.disconnect(), this.config.closeDelayMs);
    }, this.config.customIdleSeconds * 1000);
  }

  /** The room is locked while it holds as many players as the host allows. */
  private applyLock() {
    if (this.phase !== "waiting") return;
    if (this.clients.length >= this.limit) this.lock();
    else this.unlock();
  }

  /**
   * Rematch: after the results the room stays open and goes back to its lobby with
   * nobody ready. When everyone presses Ready again (or the host starts it), a new match
   * starts with new words. In a 1v1 room, if one of them leaves, the room closes as usual.
   */
  protected onMatchFinished() {
    this.gamesPlayed += 1;
    this.readyIds.clear();
    this.phase = "waiting";
    this.applyLock();
    this.broadcastLobby();
    this.startIdleTimer();
  }

  async onAuth(client: Client, options: any) {
    // The seats are the cap, so the host's limit is checked here.
    if (this.clients.length >= this.limit) throw new ServerError(4003, "room is full");
    return super.onAuth(client, options);
  }

  protected onPlayerJoin(client: Client, options: any) {
    // Two players can pass the check in onAuth at the same moment; the later one is sent away.
    if (this.clients.length > this.limit) {
      client.leave(4003);
      return;
    }
    this.hostId ??= client.sessionId;
    console.log(client.sessionId, "joined room", this.roomCode, `(${this.clients.length}/${this.limit})`);
    this.applyLock();
    this.broadcastLobby();
  }

  /**
   * P29: with a limit of 2, if someone leaves the lobby the room closes and the other
   * player is told. In a group the lobby carries on and the host passes to the next player.
   */
  protected onLeaveBeforeMatch(client: Client) {
    this.readyIds.delete(client.sessionId);
    if (this.clients.length === 0) return; // empty rooms close by themselves
    if (this.isGroup()) {
      if (client.sessionId === this.hostId) this.hostId = this.clients[0].sessionId;
      this.applyLock();
      this.broadcastLobby();
      this.maybeStartWhenAllReady();
      return;
    }
    this.phase = "finished";
    this.idleTimer?.clear();
    this.broadcast("opponent_left", {});
    this.clock.setTimeout(() => this.disconnect(), this.config.closeDelayMs);
  }

  onLeave(client: Client, code?: number) {
    super.onLeave(client, code);
    // After a match the host may have left: the next player takes over.
    if (client.sessionId === this.hostId && this.clients.length > 0 && this.phase !== "waiting") {
      this.hostId = this.clients[0].sessionId;
    }
  }

  onDispose() {
    super.onDispose();
    if (this.roomCode) rememberClosedCode(this.roomCode); // so the code now reads "expired"
  }

  // ------------------------------------------------------------------ lobby

  /** P28: when everyone in the room (2 or more) is ready, the match starts. */
  private handleReady(client: Client, message: any) {
    if (this.phase !== "waiting") return;
    const ready = typeof message?.ready === "boolean" ? message.ready : true;
    if (ready) this.readyIds.add(client.sessionId);
    else this.readyIds.delete(client.sessionId);
    this.broadcastLobby();
    this.maybeStartWhenAllReady();
  }

  private maybeStartWhenAllReady() {
    if (this.phase !== "waiting") return;
    if (this.clients.length >= 2 && this.clients.every((c) => this.readyIds.has(c.sessionId))) {
      this.idleTimer?.clear();
      this.startMatch();
    }
  }

  /**
   * The host starts the first match without waiting for everyone to press Ready. A rematch needs
   * everyone to ready up again, so the host can't start it early.
   */
  private handleStart(client: Client) {
    if (this.phase !== "waiting") return;
    if (this.gamesPlayed > 0) return;
    if (client.sessionId !== this.hostId) return;
    if (this.clients.length < 2) return;
    this.idleTimer?.clear();
    this.startMatch();
  }

  /** The host changes how many players the room takes. It can't go below who is already in. */
  private handleSetMax(client: Client, message: any) {
    if (this.phase !== "waiting") return;
    if (client.sessionId !== this.hostId) return;
    const next = this.clampLimit(message?.maxPlayers, this.limit);
    if (next < this.clients.length) return;
    this.limit = next;
    this.applyLock();
    this.broadcastLobby();
  }

  protected onLobbyChanged() {
    this.broadcastLobby();
  }

  private broadcastLobby() {
    const profiles = this.profilesById();
    this.broadcast("lobby", {
      kind: "custom",
      code: this.roomCode,
      host: this.hostId ?? null,
      maxPlayers: this.limit,
      rematch: this.gamesPlayed > 0,
      players: this.clients.map((c) => ({
        id: c.sessionId,
        ready: this.readyIds.has(c.sessionId),
        name: profiles[c.sessionId]?.name ?? "Guest",
        picture: profiles[c.sessionId]?.picture ?? null,
        color: profiles[c.sessionId]?.color ?? null,
        pattern: profiles[c.sessionId]?.pattern ?? null,
        accent: profiles[c.sessionId]?.accent ?? null,
      })),
    });
  }
}
