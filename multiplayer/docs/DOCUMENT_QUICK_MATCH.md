# Quick Match: Server Reference

Everything about the Quick Match room (1v1 typing race) in one place, for anyone on the team who needs to connect to it, change it, or test it.

Covers Trello P15 (queue, wait timeout), P17 (opponent leaves), P19 (shared words, synced start), P21 (results). Emotes (P43) and Supabase login checks are not built yet (see "Not built yet").

## 1. Where things are

| Path (inside `multiplayer/`) | What it is |
|---|---|
| `src/rooms/QuickMatchRoom.ts` | The room. All match logic lives here. |
| `src/rooms/words.ts` | The placeholder word list and `pickWords()`, used when the word engine can't run. |
| `src/wordBank.ts`, `src/supabaseWordBank.ts`, `src/wordEngine/` | The averaged word bank (P49, section 12). |
| `src/app.config.ts` | Registers the room under the name `quick_match`. |
| `test/QuickMatchRoom.test.ts` | Automated tests (`npm test`). |
| `test-players/QUICK_quick-client.mjs` | A bot that plays a match by itself. See `test-players/DOCUMENT_TEST_PLAYERS.md`. |
| `docs/DOCUMENT_QUICK_MATCH.md` | This file. |

Room name to join: `quick_match`.

## 2. How a match runs

`waiting` -> `countdown` -> `racing` -> `finished`

1. A player calls `joinOrCreate("quick_match")`. The first player waits. The second player fills the room (`maxClients = 2`) and the match starts. A third player automatically gets a new room.
   Skill-based pairing (P47): the client adds `band` (a whole number, see section 11) to the join options, and the room name is filtered on it, so only players asking for the same `band` share a room. A client that sends no `band` (an older one) is only paired with others who send none.
2. If nobody joins within the wait time, the server sends `no_opponent` and closes the room.
3. The server sends `match_found` (same words for both), then `countdown` 3, 2, 1, then `go`.
4. While racing, each client sends `progress`. The server checks it and passes it to the other player only.
5. When the timer ends (or a player types the whole text, which ends the race early) the server works out Net WPM, accuracy and the winner, and sends `match_result` to both. The room then stays open for `POST_GAME_CHAT_SECONDS` (default 120) so the players can keep sending emotes. It closes sooner (after `RESULT_CLOSE_DELAY_MS`) when one player leaves.
6. If a player leaves or drops during countdown or race, the other gets `opponent_left` and the room closes. No result is produced.

The server is the referee: it chooses the words, runs the clock, validates the numbers and decides the winner. The browser only reports what the player typed.

## 3. The contract with the web client

### Messages the server sends

| Event | Data | When | What the client should do |
|---|---|---|---|
| `match_found` | `{ players, words, countdownSeconds, durationSeconds, wordBank? }` | Room is full | Show the words. `words` is identical for both players. `players` is both session ids. `wordBank` is only sent with `WORD_BANK_DEBUG=true` (section 12). |
| `countdown` | `{ seconds }` | 3, 2, 1 | Show the number. |
| `go` | `{ durationSeconds }` | Race starts | Enable typing, start the timer display. |
| `opponent_progress` | `{ typed, correct, wordResults? }` | While racing, only to the opponent | Update the opponent's progress display. `wordResults` has one letter per completed word, in order: `g` no mistakes, `r` had a mistake. It is optional and only used for the opponent's progress bar. The server accepts only `g` and `r`, at most one per word and never more than `typed`. |
| `match_result` | `{ winner, results }` | Race over | `winner` is a session id, or `null` for a draw. `results[sessionId] = { wpm, accuracy, correct, typed, errors }`. `wpm` is Net WPM. `durationSeconds` is the time the race really took (shorter than the full time when someone finished the text). |
| `emote` | `{ id, from }` | A player sent an emote in the lobby (Custom Game), during the race or after the results. **Both** players get it, the sender too. | Show it in the match chat. `id` is one of the preset emote ids (below); `from` is the sender's session id. |
| `chat` | `{ text, from }` | A player sent a typed message (below). **Both** players get it, the sender too. | Show `text` in the match chat as it is: it has already been cleaned and censored by the server. `from` is the sender's session id. |
| `features` | `{ chat }` | Once, when you join. | `chat: true` means this server understands typed chat. Only show the typing box when you get it: an older server disconnects a client that sends a message it does not know. |
| `opponent_left` | `{}` | Opponent left mid-match | Go back to the Main Menu with a message. |
| `no_opponent` | `{ waitedSeconds }` | Nobody joined in time | Go back to the Main Menu with a message. |

### Message the client sends

`progress` with `{ typed, correct, wordResults?, errors? }` (see `opponent_progress` above for `wordResults`)
- `typed`: total key presses since `go` (backspace does not undo).
- `correct`: how many of those were correct.
- `errors` (optional): how many letters are wrong on the board right now. Unlike the other counts it can go down, because backspacing over a mistake fixes it. A missing `errors` (an older client) counts as 0.
- `typed` and `correct` are cumulative totals, not per keystroke.
- Send at most about 10 per second. More than 30 per second gets the client disconnected.

`emote` with `{ id }` (P43)
- `id` must be exactly one of the preset emote ids: `gg`, `nice`, `wow`, `oops`, `gl`, `hf`, `ez`, `close`, `fast`, `lol`, `sorry`, `thanks`, `again`, `ouch`, `focus`, `hurry` (the list is `EMOTE_IDS` in `src/rooms/MatchRoom.ts`). Anything else is ignored. There is no free text: the client owns the words for each id and each player chooses which emote goes on which arrow key.
- Quick Match and Custom Game both use it.
- Emotes are accepted in the Custom Game lobby once both friends are in the room (before the first match), during the countdown and the race, and after the results (until the next match starts or a player leaves). Not to a host who is alone in a lobby. (Typed chat is different: it is not open during the countdown or the race, see below.)
- Rate limit: one emote per player every `EMOTE_COOLDOWN_MS` (default 500). Faster ones are ignored, not an error, and nobody is disconnected.

`chat` with `{ text }` (P43, typed chat)
- Free text, so everything is cleaned on the server (`src/chat/censor.ts`) before anyone sees it, because children play. The client must show the `text` it gets and never the text it sent.
- Open in the Custom Game lobby once both friends are in the room, and after the results (until the next match starts or a player leaves). Closed during the countdown and the race (the keys are typing the words), in a Quick Match before the results, and to a host who is alone in a lobby.
- Cleaning: control and invisible characters are removed, full-width letters become normal ones, spaces are squeezed, and the text is cut to `CHAT_MAX_LENGTH` (default 80). Swear words, letters spread out to dodge the filter (`f u c k`), mild swearing and wishing harm on someone are replaced by asterisks. Web addresses, emails and anything that looks like a phone number (7 or more digits) are replaced by asterisks too. Empty or non-text messages are ignored.
- The word lists are the `obscenity` English list plus `EXTRA_WORDS` and `EXTRA_PHRASES` at the top of `src/chat/censor.ts`. Add or remove words there.
- Rate limit: one message per player every `CHAT_COOLDOWN_MS` (default 1000). Faster ones are ignored, not an error.
- No filter is perfect. A filter cannot catch every spelling, or links written as "dot com". If this needs to be stricter, report/mute is the next step, not a longer word list.

### Connecting from the web client

```js
import { Client } from "@colyseus/sdk";

const client = new Client("ws://localhost:2567"); // wss://... once deployed
const room = await client.joinOrCreate("quick_match");

// Register ALL handlers right here, straight after joining,
// so no message can arrive before it has a listener.
room.onMessage("match_found", ({ words, countdownSeconds, durationSeconds }) => {});
room.onMessage("countdown", ({ seconds }) => {});
room.onMessage("go", ({ durationSeconds }) => {});
room.onMessage("opponent_progress", ({ typed, correct }) => {});
room.onMessage("match_result", ({ winner, results }) => {
  const youWon = winner === room.sessionId; // null = draw
  const mine = results[room.sessionId];
});
room.onMessage("emote", ({ id, from }) => {});
room.onMessage("opponent_left", () => {});
room.onMessage("no_opponent", () => {});

room.send("progress", { typed, correct }); // while racing
room.send("emote", { id: "gg" });          // while racing
room.leave();                              // cancel while waiting, or quit
```

Play Again: call `joinOrCreate("quick_match")` again. The old room is already closed.

## 4. Scoring

- Net WPM = `max(0, round(typed / 5 / minutes - errors / minutes))`. `minutes` is the full race length, or the real elapsed time when a player finished the text early. This is the same formula as Time Attack.
- Accuracy = `round(correct / typed * 100)`, or 0 if nothing was typed
- Winner: higher Net WPM wins. Tie: higher accuracy wins. Still tied: draw, `winner` is `null`. The winner always matches the numbers the players see.

## 5. Function reference

### `src/rooms/QuickMatchRoom.ts`

| Function | Called by | What it does |
|---|---|---|
| `readConfig()` | `onCreate`, field init | Reads the settings in section 6 from environment variables. Bad or missing values fall back to defaults. Never reads anything from clients. |
| `isCount(value)` | `handleProgress` | True only for whole numbers that are 0 or more. Used to reject junk input. |
| `onCreate(options)` | Colyseus | Re-reads config and starts the wait timer. When it fires with nobody matched: sends `no_opponent`, closes the room (P15). |
| `onJoin(client, options)` | Colyseus | When the second player joins, calls `startMatch()`. |
| `onLeave(client, code)` | Colyseus | If it happens during countdown or race: stops the timers, sends `opponent_left`, closes the room shortly after (P17). Leaving while still waiting just frees the room. |
| `onDispose()` | Colyseus | Logging only. |
| `startMatch()` | `onJoin` | Stops the wait timer, locks the room, picks the shared words (the averaged word bank, section 12), sets both players' counts to 0, sends `match_found`, and runs the 3-2-1 countdown (P19). |
| `beginRace()` | `startMatch` countdown | Sets phase to racing, records the start time, sends `go`, starts the race timer. |
| `handleProgress(client, message)` | `progress` message handler | Checks the numbers (section 7). If valid, saves them and sends them to the other player. If not, ignores the message. |
| `finishMatch()` | Race timer, or a player finishing the text | Computes Net WPM, accuracy and winner, sends `match_result` to both, keeps the room open for the post-game chat, then closes it (P21). |

Class settings: `maxClients = 2`, `maxMessagesPerSecond = 30`.

### `src/rooms/words.ts`

| Function | What it does |
|---|---|
| `pickWords(count)` | Returns `count` random words from the word bank, never the same word twice in a row. The room calls it once per match and sends the same array to both players. |

The list in this file is a placeholder. When the shared word bank (P9) is decided, replace `WORD_BANK` with it. `pickWords` is the only thing the room uses, so nothing else changes.

### How to replace the word bank

The list in `words.ts` is a placeholder. To use the team's real list (P9):

1. Open `src/rooms/words.ts`.
2. Replace the strings inside the `WORD_BANK` array with the real words. Keep them as lowercase strings separated by commas. Do not change the `pickWords` function or its name.
3. Keep at least a few dozen words. `pickWords` avoids repeating the same word twice in a row, and an array with only one word would loop forever.
4. Run `npm test`. All 9 tests should still pass, because none of them depend on specific words.
5. Run the server and play one match with `test-players/QUICK_quick-client.mjs` to see the new words arrive.
6. Commit `src/rooms/words.ts` and push.

To change how many words are sent per match, set `WORD_COUNT` (section 6), for example `./mp-config.sh -w 30`. It does not need a code change.

## 6. Settings (environment variables, server only)

Read when a room is created. Set them before `npm start`, for example `QUICK_MATCH_WAIT_SECONDS=10 npm start`.

| Variable | Default | Meaning |
|---|---|---|
| `QUICK_MATCH_WAIT_SECONDS` | 30 | How long a lone player waits before `no_opponent` |
| `COUNTDOWN_SECONDS` | 3 | Countdown length |
| `MATCH_DURATION_SECONDS` | 30 | Race length |
| `WORD_COUNT` | 100 | Words sent per match |
| `MAX_CHARS_PER_SECOND` | 18 | Plausibility limit (about 216 WPM, plus a 10-character allowance at the start) |
| `RESULT_CLOSE_DELAY_MS` | 1000 | Pause before closing when a player leaves (or the match is cut short) |
| `POST_GAME_CHAT_SECONDS` | 120 | How long a Quick Match room stays open after the results for emotes |
| `EMOTE_COOLDOWN_MS` | 500 | Least time between two emotes from the same player |
| `CHAT_COOLDOWN_MS` | 1000 | Least time between two typed chat messages from the same player |
| `CHAT_MAX_LENGTH` | 80 | Longest typed chat message; longer ones are cut |

### Setting them on the Docker server: `mp-config.sh`

`mp-config.sh` (in `multiplayer/`) writes the main settings to `multiplayer/.env`. `docker-compose.yml` passes them into the container. Every flag is optional. Flags you leave out keep their current value in `.env`, and other entries in `.env` (such as `MONITOR_PASSWORD`) are kept.

| Flag | Variable | Meaning |
|---|---|---|
| `-d <seconds>` | `QUICK_MATCH_WAIT_SECONDS` | Wait for an opponent before being dropped back to the main menu |
| `-t <seconds>` | `MATCH_DURATION_SECONDS` | Match length |
| `-w <count>` | `WORD_COUNT` | Words per match |

```bash
./mp-config.sh -d 20 -t 45 -w 40
```

After writing `.env`, the script runs `docker compose up -d`, which recreates the container only if a value changed. Running `docker compose restart` by hand does not reload `.env`. Values must be positive whole numbers; anything else stops the script before it writes. To go back to a default, delete that line from `.env`.

## 7. What the server checks on `progress`

A message is ignored (not trusted, no error) if any of these is true:
- it is not whole non-negative numbers
- `correct` is greater than `typed`
- the counts go backwards
- `correct` is past the end of the text
- `errors` is not a whole non-negative number, is more than `typed`, or is past the end of the text (`errors` is the one count that is allowed to go down)
- `typed` is more than `MAX_CHARS_PER_SECOND` allows for the time since `go`, by the server's own clock

This is a plausibility check, not full anti-cheat. Per-keystroke timing checks are ticket P35.

## 8. Adding something new (example: emotes, P43)

1. Add a handler to `messages` in `QuickMatchRoom`, for example `emote`.
2. In it, check the value against a fixed list of allowed emotes.
3. Send it to the other player: `this.broadcast("opponent_emote", { emote }, { except: client })`.
4. Add the new events to the tables in section 3 and add a test.

## 9. Testing

### Automated tests

`npm test` in `multiplayer/` runs the tests below and the others in `test/` (this file: `test/QuickMatchRoom.test.ts`). They run against real rooms with simulated players.

| # | Test | What it checks | Card |
|---|---|---|---|
| 1 | pairs two players, gives them the same words, and starts them together | Two players are paired, both get the identical word list, and the countdown starts for both at once. | P15, P19 |
| 2 | relays checked progress to the opponent only, then sends identical results | Progress goes to the other player only, not back to the sender. Both players get the same final results. | P19, P21 |
| 3 | calls it a draw when both players finish level | Equal Net WPM and equal accuracy gives `winner: null`. | P21 |
| 4 | ignores progress that is impossible or malformed | Junk or cheating messages are ignored: more correct than typed, counts going backwards, typing faster than a human can. | Anti-cheat |
| 5 | tells a lone player when nobody joined, then closes the room | After the wait time a lone player gets `no_opponent` and the room closes. | P16 |
| 6 | ends the match for the other player when someone leaves mid-race | If a player leaves during the race, the other gets `opponent_left`. | P17 |
| 7 | ends the match when someone leaves during the countdown | Same as test 6, but during the 3-2-1. | P17 |
| 8 | treats a dropped connection like a leave | A connection that closes without warning counts as a leave. | P18 |
| 9 | puts a third player in a new room instead of the full one | A room holds two players. A third player gets their own new room. | P15 |
| 10 | relays emotes to both players, and ignores unknown ids, bad messages and spam | The sender and the opponent both get `emote { id, from }`. Ids not in the list (including the old `up`/`down`), non-objects and emotes inside the cooldown are ignored. | P43 |
| 11 | relays emotes during the countdown, the race and after the results | An emote sent during the countdown reaches both players. After `match_result` emotes still work, so players can chat. | P43 |
| 11b | closes the post-game chat soon after one player leaves the results screen | After a player leaves, the room closes after `RESULT_CLOSE_DELAY_MS`. | P43 |
| 11c | tells a player the server can do typed chat, and relays typed chat only after the results | `features { chat: true }` on join. Typed chat is ignored in the countdown and the race, then relayed (censored) to both players after `match_result`. | P43 |

These test the server only. They do not test the browser, a real wifi drop, or two physical computers.

### Manual testing

- `test-players/QUICK_quick-client.mjs`: a bot for manual and demo runs. Step-by-step instructions (server, two bots, different speeds, the other situations) are in `test-players/DOCUMENT_TEST_PLAYERS.md`.
- `/monitor` on the server (for example `http://localhost:2567/monitor`) shows live rooms and players.

## 10. Known limitations / not built yet

- Counts are reported by the client (see section 7).
- A real wifi loss is noticed only after Colyseus's heartbeat times out, a few seconds. Tested with a closed socket, not a real wifi drop.
- Not tested across two physical computers yet.
- Players are not checked against Supabase login yet. Anyone who can reach the server can join.
- A Quick Match rematch with the same opponent is not built. Play Again joins the queue fresh. (Custom Game has rematch.)
- A draw is `winner: null`. The stored `MultiplayerMatch.winner` is a Boolean, so draw handling needs a team decision.

## 11. Skill-based matchmaking (P47)

The server only keeps skill bands apart. The client works out the band and widens the search.

- **Band:** `band = min(7, floor(effectiveWpm / 25))`. The WPM comes from the database function `sbmm_wpm()` (it answers for the signed-in player; see `db/words/functions.sql` in the client repo). No history (a guest, a new account) or any error counts as 40 WPM, so those players meet typical beginners.
- **Server:** `quick_match` is registered with `filterBy(["band"])` (`src/app.config.ts`). Nothing else changed: the band is a matchmaking hint only. A wrong or made-up band can only change who a player is paired with, so the server does not check it.
- **Widening (client):** the search starts in the player's band. Every 5 seconds without an opponent it leaves its room and looks one band further out: first it tries to join a room that is already waiting in the bands that far away (`client.join`, never creates), then it waits again in its own band. After 7 steps it accepts anyone. Players of very different skill therefore meet after about 15 seconds, and the 30 second wait limit (`QUICK_MATCH_WAIT_SECONDS`) is still the longest anyone waits.
- **Tests:** `test/QuickMatchRoom.test.ts` covers same band pairing, different bands staying apart, and `join` into a waiting room.

## 12. Word bank from every player's weak bigrams (P49)

Everyone in a match gets one word bank that favors the letter pairs (bigrams) the players miss most on average. Quick Match, Custom Game and Party all use it. The message contract doesn't change: `match_found.words` is still one array of lowercase words for every player.

- **Engine:** `src/wordEngine/engine.ts` is a copy of the web repo's word engine (`src/features/word-engine/engine.ts`), which has the README and tests. Change it there first, then copy it here. `buildSharedWordBank` averages each player's target weight per bigram over everyone in the match.
- **Word list:** the `words` table (about 9,000 words), read once with `SUPABASE_PUBLISHABLE_KEY` when the server starts, and kept in memory.
- **Player stats:** read in `onAuth` with the player's own token through `get_player_stats`, the same call the web client makes. The function only answers for the signed-in player, so the server never needs a secret key for it. Members and guests both have stats (guests are anonymous Supabase users). The read is capped at 2 seconds, because the join waits for it.
- **Groups (2 to 8 players):** the same mean, divided by the number of players. Targeted words are drawn in proportion to their weight, so when players are weak on different bigrams each gets about an equal share of the targeted words (more if their weaknesses are stronger), and a bigram several players miss gets more.
- **No data:** a player with no token (sign-in off), no stats yet, too few samples, below the beginner speed, or whose read failed adds nothing. The bank then targets the other players' weak bigrams, or is common words only if nobody has data.
- **Fallbacks:** without the word list (no publishable key, sign-in off, or Supabase down) or if the engine throws, the match uses `pickWords()` from the placeholder list. A failed word list load is retried when the next player joins. None of this can stop a match from starting.
- **Not built:** Quick Match keystrokes don't update the players' stats, and recently played words aren't tracked across matches. Stats are read once, when a player joins, so a Custom Game rematch uses the same stats (with new words drawn).
- **Debug overlay:** with `WORD_BANK_DEBUG=true`, `match_found` also has `wordBank: { source, players, averaged, targeted }`. `source` is `engine`, or `placeholder` without the word list. `players[sessionId]` is `{ mode, bigrams }`, where `mode` is `speed`, `cold_start`, `beginner` or `no_data` and `bigrams` is that player's strongest target bigrams with their weights. `averaged` is the players' mean weight per bigram, and `targeted` lists the words picked by it. The web client shows it in an overlay behind a red dot (`src/features/versus/WordBankDebug.tsx`). The server also logs one `word bank: ...` line per match, with or without the setting.
- **Tests:** `test/wordBank.test.ts` covers the averaged bank, a player with no data, the fallbacks, the Supabase calls (with a fake `fetch`), a group of four, and real Quick Match, Custom Game and Party rooms.
