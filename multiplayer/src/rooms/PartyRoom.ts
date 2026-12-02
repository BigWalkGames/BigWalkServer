import { Client } from "colyseus";
import { MatchRoom, type Timer } from "./MatchRoom.js";

/**
 * Party: a public lobby for a group race with people you don't know. Quick Match is still
 * the instant 1v1; Party is for "a game with a few people".
 *
 * `client.joinOrCreate("party")` puts the player in an open Party room (the fullest one
 * first) or makes a new one. There is no host and no room code. The race starts by itself:
 *
 *   - the wait begins when `PARTY_MIN_PLAYERS` (default 2) are in the room and lasts
 *     `PARTY_FILL_SECONDS` (default 20), then the race starts with whoever is there;
 *   - if the room fills up (`PARTY_MAX_PLAYERS`, default 8) the race starts after
 *     `PARTY_FULL_START_SECONDS` (default 3);
 *   - a player waiting alone hears `no_opponent` after `PARTY_WAIT_SECONDS` (default 60).
 *
 * Once the race starts the room is locked. After the results it stays open for
 * `POST_GAME_CHAT_SECONDS` so players can keep chatting; there is no rematch here.
 *
 * Messages the SERVER sends (on top of the race messages in MatchRoom):
 *   lobby         { kind: "party", code: null, host: null, maxPlayers, minPlayers, startsInSeconds,
 *                   players: [{ id, ready: false, name, picture, color, pattern, accent }] }
 *                 `startsInSeconds` is the time left before the race starts, or null while
 *                 there are not enough players yet
 *   no_opponent   { waitedSeconds }                    nobody else joined in time
 *   opponent_left {}                                   everyone else left during the countdown or race
 */
export class PartyRoom extends MatchRoom {
  protected readonly mode = "party" as const;
  private waitTimer?: Timer;
  private fillTimer?: Timer;
  /** When the race will start (ms), or 0 when no start is scheduled. */
  private startsAt = 0;

  protected isGroup() {
    return true;
  }

  /** Strangers in a Party can tell each other apart in the race: each player gets a color (and a member's pattern), like Custom Game. */
  protected usesColors() {
    return true;
  }

  onCreate(options: any) {
    this.readSettings();
    this.maxClients = this.config.partyMaxPlayers;
    console.log("party room", this.roomId, "created for up to", this.maxClients, "players");
    this.armWaitTimer();
  }

  /** Nobody to race against yet: after a while, tell the players still here and close. */
  private armWaitTimer() {
    this.waitTimer?.clear();
    this.waitTimer = this.clock.setTimeout(() => {
      if (this.phase !== "waiting" || this.clients.length >= this.config.partyMinPlayers) return;
      this.phase = "finished";
      this.broadcast("no_opponent", { waitedSeconds: this.config.partyWaitSeconds });
      this.disconnect();
    }, this.config.partyWaitSeconds * 1000);
  }

  protected onPlayerJoin(client: Client, options: any) {
    console.log(client.sessionId, "joined party", this.roomId, `(${this.clients.length}/${this.maxClients})`);
    if (this.clients.length >= this.config.partyMinPlayers) this.scheduleStart();
    this.broadcastLobby();
  }

  protected onLeaveBeforeMatch(client: Client) {
    if (this.clients.length === 0) return;
    if (this.clients.length < this.config.partyMinPlayers) {
      // Too few again: stop the clock and wait for more.
      this.fillTimer?.clear();
      this.startsAt = 0;
      this.armWaitTimer();
    }
    this.broadcastLobby();
  }

  /**
   * Starts (or shortens) the wait before the race. The first call sets the full wait; when
   * the room fills up the wait is cut to the short one. It never gets longer.
   */
  private scheduleStart() {
    const now = Date.now();
    const full = this.clients.length >= this.maxClients;
    const wanted = (full ? this.config.partyFullStartSeconds : this.config.partyFillSeconds) * 1000;
    if (this.startsAt && this.startsAt - now <= wanted) return;
    this.fillTimer?.clear();
    this.startsAt = now + wanted;
    this.waitTimer?.clear();
    this.fillTimer = this.clock.setTimeout(() => {
      this.startsAt = 0;
      if (this.phase === "waiting" && this.clients.length >= this.config.partyMinPlayers) this.startMatch();
    }, wanted);
  }

  protected onLobbyChanged() {
    this.broadcastLobby();
  }

  private broadcastLobby() {
    const profiles = this.profilesById();
    const startsInSeconds = this.startsAt ? Math.max(0, Math.ceil((this.startsAt - Date.now()) / 1000)) : null;
    this.broadcast("lobby", {
      kind: "party",
      code: null,
      host: null,
      maxPlayers: this.maxClients,
      minPlayers: this.config.partyMinPlayers,
      startsInSeconds,
      players: this.clients.map((c) => ({
        id: c.sessionId,
        ready: false,
        name: profiles[c.sessionId]?.name ?? "Guest",
        picture: profiles[c.sessionId]?.picture ?? null,
        color: profiles[c.sessionId]?.color ?? null,
        pattern: profiles[c.sessionId]?.pattern ?? null,
        accent: profiles[c.sessionId]?.accent ?? null,
      })),
    });
  }
}
