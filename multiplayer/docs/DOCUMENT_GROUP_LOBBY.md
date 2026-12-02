# Group Lobbies (Custom Game with more players, and Party): Server Reference

Quick Match stays the instant 1v1. Two other ways to race with more than one opponent:

| Mode | How a player gets in | Who starts it | Size |
|---|---|---|---|
| **Custom Game** | Room code from a friend | Everyone presses Ready, **or the host starts it** | 2 up to the host's limit (default 2, at most `CUSTOM_MAX_PLAYERS`, default 8) |
| **Party** | `joinOrCreate("party")`, public | Automatic: after a short wait for more players | 2 up to `PARTY_MAX_PLAYERS` (default 8) |
| **Quick Match** | `joinOrCreate("quick_match")` | Automatic, as soon as two are in | Always 2 |

The race, the countdown, the anti-cheat checks, the emotes and the typed chat are the same as in Quick Match (see `DOCUMENT_QUICK_MATCH.md`). A 2-player Custom Game works exactly as before.

## 1. Names and pictures

Every message that lists players now carries each player's `name` and `picture`.

- **Name.** With `REQUIRE_AUTH=true` it comes from the signed token (`user_metadata.username`), so it cannot be faked: members show their username, guests show `Guest`, a member whose token has no username shows `Player`. A name the word filter would change is shown as `Player`. With sign-in off (local development) the client's `name` join option is used if it follows the username rule (3-20 letters, numbers, underscores) and passes the filter, otherwise `Guest`.
- **Picture.** Pictures are saved in the browser for now, so the client sends the id as the `picture` join option. Only the ids `bear`, `bird`, `pigeon`, `frog` and `wolf` are accepted (`PROFILE_PICTURE_IDS` in `src/playerProfiles.ts`, keep it in step with the client); anything else is `null` (the default picture).
- **Same name twice.** The second becomes `Guest 2`, the third `Guest 3`, and so on, so nobody is confused in the chat. The number is freed when the player leaves.

## 2. Messages

Server to client (new or changed; anything not listed is as in the other documents):

| Message | Data | Notes |
|---|---|---|
| `lobby` | `{ kind, code, host, maxPlayers, rematch, players: [{ id, ready, name, picture, color, pattern, accent }] }` | `rematch` is `true` once a match has finished in this Custom Game room. `kind` is `"custom"` or `"party"`. `code` and `host` are `null` for a Party. A Party also has `minPlayers` and `startsInSeconds` (time left before the race starts, `null` while there are too few players). Sent on every change. |
| `match_found` | `{ players, profiles, words, countdownSeconds, durationSeconds, wordBank? }` | New: `profiles[sessionId] = { name, picture }` for every player. `words` is built from every player's weak bigrams, and `wordBank` is only sent with `WORD_BANK_DEBUG=true` (see `DOCUMENT_QUICK_MATCH.md` section 12). |
| `opponent_progress` | `{ from, typed, correct, wordResults? }` | New: `from` (the sender's session id). Sent to everyone except the sender. |
| `match_result` | `{ winner, results, ranking, durationSeconds }` | New: `ranking`, session ids best first (Net WPM, then accuracy). `winner` is the first one, or `null` when the top two are tied on both. `results` has an entry for everyone still in the race; players who left are not in it. |
| `player_left` | `{ id }` | Group only. One player left during the countdown or race, or was kicked for an impossible typing speed (see below); the race goes on. |
| `opponent_left` | `{}` | 1v1: the opponent left. Group: **everyone else** has left, so the match ends with no result. |

Client to server (new):

| Message | Data | Notes |
|---|---|---|
| `start` | `{}` | Custom Game, host only. Starts the first match now, whoever is ready. Needs at least 2 players. Ignored once a match has finished in the room: a rematch starts only when everyone is ready. |
| `set_max` | `{ maxPlayers }` | Custom Game, host only, in the lobby. Changes the player limit. It cannot go below the number of players already in, or above `CUSTOM_MAX_PLAYERS`. |

Join options (all optional): `create("custom_game", { maxPlayers })` sets the limit at creation. Every join can send `picture` (and `name` when sign-in is off).

## 3. Custom Game rules

- The room has seats for `CUSTOM_MAX_PLAYERS`, and the host's limit is enforced by the server: joining a room that holds as many players as the host allows is refused (`full`), and the code lookup (`/api/room-code/status`) says `full`.
- The host is the player who made the room. If the host leaves the lobby, the next player in the room becomes host.
- **Limit of 2:** unchanged. If either player leaves the lobby, the room closes and the other player gets `opponent_left`.
- **Limit above 2:** a player leaving the lobby does not close it. During the countdown or the race, a leaving player gets `player_left` for the others and is left out of the result. If only one player is left, the match ends (`opponent_left`, no result).
- **Impossible typing speed:** progress faster than `MAX_CHARS_PER_SECOND` (default 18, about 216 WPM) forfeits the match for that player. In a 1v1 the match ends at once and the other player wins (the cheater is sent `kicked` too, and no `match_result`). In a group the cheater is sent `kicked` (`{ reason: "impossible_speed" }`) and disconnected. The others get `player_left` for them and the race goes on; the cheater has no entry in the result. If only one player is left, that player gets `opponent_left` and the match ends.
- After the results the room goes back to its lobby (nobody ready) for a rematch with whoever is still in it.

## 4. Party rules

- `joinOrCreate("party")` joins the fullest open Party room, or makes a new one. Once a race starts the room is locked, so a late player gets a new room.
- The start is scheduled when `PARTY_MIN_PLAYERS` are in: the race starts `PARTY_FILL_SECONDS` later with whoever is there. If the room fills up, it starts after `PARTY_FULL_START_SECONDS`. The wait never gets longer when people join. If too many leave, the start is cancelled.
- A player waiting alone gets `no_opponent` after `PARTY_WAIT_SECONDS` and the room closes.
- After the results the room stays open for `POST_GAME_CHAT_SECONDS` for chat, then closes. There is no rematch.

## 5. Chat

Emotes and typed chat work in group lobbies (2 or more players in the room), after the results and, for emotes, during the countdown and the race, with the same cooldowns and the same word filter as before. Both messages carry `from` (the sender's session id); the client looks the name and picture up from `lobby` or `match_found`.

## 6. Saving results

The database function that saves match history (`save_multiplayer_result`) takes exactly two players. **Party matches and any match with three or more players are only logged on the server (`match finished ...`), not saved to match history or the leaderboard.** A 2-player Custom Game is saved as before. Saving group matches needs a database change and a decision on how they should count on the leaderboard; it is not part of this change.

## 7. Settings

See `DOCUMENT_CONFIGURATION.md`: `CUSTOM_MAX_PLAYERS`, `PARTY_MAX_PLAYERS`, `PARTY_MIN_PLAYERS`, `PARTY_FILL_SECONDS`, `PARTY_FULL_START_SECONDS`, `PARTY_WAIT_SECONDS`.

## 8. Tests

`test/GroupLobby.test.ts` (27 tests), `test/profiles.test.ts`, and additions in `test/auth.test.ts` and `test/supabaseResultSink.test.ts`. They cover the limit and the host's `start` and `set_max`, host hand-over, 3-player races (progress sent to everyone but the sender, ranking, draws, a player leaving), chat in a group, the Party start, fill-up, wait and no-opponent rules, and names and pictures. Run with `npm test`.

## Highlight color and member patterns

Custom Game rooms give each player a highlight color (orange, purple, blue, teal, green, pink, red or gold) that everyone in the room sees. The client only shows them when the room has more than two players. A public Party and a Quick Match give colors too (and a member's pattern); a Party lets players change theirs in the lobby, a Quick Match uses the one picked on the Account page.

- **Members first.** A member (a player with an account, from the signed token) gets the color they asked for. Two members may have the same color. A guest gets the color they asked for only if nobody has it, otherwise the first free one, so a guest never takes a color from a member. A guest can't switch to a color somebody else has; a member can, and a guest who had it is moved.
- **Patterns (members only).** A member can also have a `pattern` (`dots`, `stripes`, `diagonal`, `checks`) drawn over their color, with marks in an `accent` color (any highlight color, `black` or `white`). A guest's pattern and accent are ignored, and a guest can't claim to be a member: with sign-in on, membership comes only from the token. With sign-in off (local development and tests) the client's `member: true` join option is accepted so patterns can be tried locally.
- **Where the preference comes from.** It is saved in the player's browser for now (like the picture), so the client sends `color`, `pattern` and `accent` as join options. Only the ids in `PLAYER_COLOR_IDS`, `PLAYER_PATTERN_IDS` and `PLAYER_ACCENT_IDS` (`src/playerProfiles.ts`, keep them in step with the client) are accepted.
- **Changing it.** In the lobby a player sends `color { color?, pattern?, accent? }`. The room sends the lobby again so every screen shows what was actually accepted. Once the race starts, looks are fixed.
- **Feature flag.** `features` carries `color: true` only in a Custom Game room, so a client never sends `color` to a server or room that does not know it (an older server disconnects a client that sends a message it does not know).
- **In the messages.** `lobby.players[]` and `match_found.profiles[id]` carry `color`, `pattern` and `accent`.
