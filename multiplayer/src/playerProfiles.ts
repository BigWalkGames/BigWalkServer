import { authRequired, type AuthUser } from "./auth.js";
import { censorText } from "./chat/censor.js";

/**
 * What other players see of someone in a lobby, the race and the chat: a name and a
 * picture. Both are display only. Nothing here is used to decide who someone is.
 *
 *  - Name: with sign-in on (REQUIRE_AUTH=true) it comes from the signed token, so it can't be
 *    faked: members show their username, guests show "Guest". The server never takes a name
 *    from the client then. With sign-in off (local development and tests) the client's name
 *    is accepted, but only if it passes the same rules and the word filter.
 *  - Picture: saved in the player's browser for now, so the client sends its id. The server
 *    only accepts ids from the fixed list below, so nothing else can be injected.
 *  - Color: the player's highlight color in the lobby and the race. Also saved in their browser,
 *    so the client sends its id, and only ids from the fixed list below are accepted.
 *  - Look (members only): a pattern (dots, stripes...) and the color of its marks, drawn over the
 *    player's color. Members are the players with an account (not guests), which the signed
 *    token says. A guest's pattern is ignored, so only members can show one to others.
 *  - A name the filter would change is replaced with "Player", because children read it.
 */

/** Keep in step with PROFILE_PICTURES in the client (src/features/profile/profilePicture.ts). */
export const PROFILE_PICTURE_IDS = ["bear", "bird", "pigeon", "frog", "wolf"] as const;

/** Keep in step with PLAYER_COLORS in the client (src/features/profile/playerColor.ts). */
export const PLAYER_COLOR_IDS = ["orange", "purple", "blue", "teal", "green", "pink", "red", "gold"] as const;

/** Keep in step with PLAYER_PATTERNS in the client (src/features/profile/playerPattern.ts). */
export const PLAYER_PATTERN_IDS = ["dots", "stripes", "diagonal", "checks"] as const;

/** The marks of a pattern: any highlight color, or black or white. */
export const PLAYER_ACCENT_IDS = [...PLAYER_COLOR_IDS, "black", "white"] as const;

export interface PlayerProfile {
  name: string;
  picture: string | null;
  /** One of PLAYER_COLOR_IDS, or null for the default (orange). */
  color: string | null;
  /** A member's pattern (one of PLAYER_PATTERN_IDS), or null for a plain color. */
  pattern: string | null;
  /** The color of the pattern's marks (one of PLAYER_ACCENT_IDS), or null for the default (black). */
  accent: string | null;
}

/** A profile plus whether the player is a member. The room keeps `member` to itself. */
export type ProfileClaim = PlayerProfile & { member: boolean };

const NAME_RULE = /^[A-Za-z0-9_]{3,20}$/;

export function cleanPicture(value: unknown): string | null {
  return typeof value === "string" && (PROFILE_PICTURE_IDS as readonly string[]).includes(value) ? value : null;
}

export function cleanColor(value: unknown): string | null {
  return typeof value === "string" && (PLAYER_COLOR_IDS as readonly string[]).includes(value) ? value : null;
}

export function cleanPattern(value: unknown): string | null {
  return typeof value === "string" && (PLAYER_PATTERN_IDS as readonly string[]).includes(value) ? value : null;
}

export function cleanAccent(value: unknown): string | null {
  return typeof value === "string" && (PLAYER_ACCENT_IDS as readonly string[]).includes(value) ? value : null;
}

/** The name if it is a valid username that the word filter leaves alone, otherwise null. */
export function cleanName(value: unknown): string | null {
  if (typeof value !== "string" || !NAME_RULE.test(value)) return null;
  return censorText(value) === value ? value : null;
}

/**
 * Who counts as a member: with sign-in on, a player whose token is for a real account. With it
 * off (local development and tests) nobody has a token, so the client says so (`member: true`),
 * which lets the member look be tried locally. A real server runs with sign-in on.
 */
function isMember(user: AuthUser, given: { member?: unknown }) {
  return authRequired() ? !user.anonymous : given.member === true;
}

export function profileFor(user: AuthUser, options: unknown): ProfileClaim {
  const given = (options ?? {}) as { name?: unknown; picture?: unknown; color?: unknown; pattern?: unknown; accent?: unknown; member?: unknown };
  const picture = cleanPicture(given.picture);
  const color = cleanColor(given.color);
  const member = isMember(user, given);
  const look = { color, pattern: member ? cleanPattern(given.pattern) : null, accent: member ? cleanAccent(given.accent) : null, member };
  if (authRequired()) {
    if (user.anonymous) return { name: "Guest", picture, ...look };
    return { name: (user.username && cleanName(user.username)) || "Player", picture, ...look };
  }
  return { name: cleanName(given.name) ?? "Guest", picture, ...look };
}
