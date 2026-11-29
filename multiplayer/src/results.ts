/**
 * Where finished matches are reported (P28: "save Custom Game results with the room
 * code as how the match was made").
 *
 * The room only talks to this small interface. The default sink just logs. With
 * REQUIRE_AUTH=true and SUPABASE_SECRET_KEY set, `app.config.ts` swaps in the Supabase
 * sink (`supabaseResultSink.ts`), which saves to match history. The rooms do not change.
 */
export interface PlayerResult {
  wpm: number;
  accuracy: number;
  correct: number;
  typed: number;
  /** Letters still wrong at the end (not corrected). Net WPM subtracts these. */
  errors: number;
}

export interface MatchSummary {
  /** Unique per match. A Custom Game rematch gets a new one; the room code stays the same. */
  matchId: string;
  /** How the match was made. */
  mode: "quick_match" | "custom" | "party";
  /** The room code, for custom games only. */
  roomCode?: string;
  /** Session id of the winner, or null for a draw. */
  winner: string | null;
  results: Record<string, PlayerResult>;
  /** Supabase user id for each session id ("local" when REQUIRE_AUTH is off). */
  accounts: Record<string, string>;
  durationSeconds: number;
  finishedAt: string;
}

export interface ResultSink {
  save(summary: MatchSummary): Promise<void>;
}

export const consoleResultSink: ResultSink = {
  async save(summary) {
    console.log("match finished", JSON.stringify(summary));
  },
};

let sink: ResultSink = consoleResultSink;

export function setResultSink(next: ResultSink) {
  sink = next;
}

/** Saves a result. A failure is logged and never breaks the match. */
export async function saveResult(summary: MatchSummary) {
  try {
    await sink.save(summary);
  } catch (error) {
    console.error("could not save match result", error);
  }
}
