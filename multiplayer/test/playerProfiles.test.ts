import assert from "assert";
import { cleanColor, cleanName, cleanPicture, profileFor, PROFILE_PICTURE_IDS } from "../src/playerProfiles.js";

/**
 * Names and pictures other players see (lobby, race, chat). Run with:  npm test
 */
describe("Player profiles", () => {
  afterEach(() => {
    delete process.env.REQUIRE_AUTH;
    delete process.env.SUPABASE_URL;
  });

  it("only accepts pictures from the fixed list", () => {
    for (const id of PROFILE_PICTURE_IDS) assert.strictEqual(cleanPicture(id), id);
    for (const bad of ["../x", "BEAR", "", undefined, null, 5, "<img>"]) assert.strictEqual(cleanPicture(bad), null);
  });

  it("only accepts usernames that follow the sign-up rule and that the word filter leaves alone", () => {
    assert.strictEqual(cleanName("Matt_01"), "Matt_01");
    for (const bad of ["ab", "has space", "x".repeat(21), "<b>hi</b>", 7, undefined, "fuck"]) assert.strictEqual(cleanName(bad), null, String(bad));
    assert.strictEqual(cleanName("a1234567890"), null, "digits that look like a phone number are hidden");
  });

  it("with sign-in on, takes the name from the token and never from the client", () => {
    process.env.REQUIRE_AUTH = "true";
    process.env.SUPABASE_URL = "https://example.supabase.co";
    assert.deepStrictEqual(profileFor({ id: "u", anonymous: false, username: "Ana_99" }, { name: "Mallory", picture: "frog", color: null, pattern: null, accent: null, member: false }), { name: "Ana_99", picture: "frog", color: null, pattern: null, accent: null, member: true });
    assert.deepStrictEqual(profileFor({ id: "g", anonymous: true }, { name: "Mallory" }), { name: "Guest", picture: null, color: null, pattern: null, accent: null, member: false });
    assert.deepStrictEqual(profileFor({ id: "u", anonymous: false }, {}), { name: "Player", picture: null, color: null, pattern: null, accent: null, member: true });
    assert.deepStrictEqual(profileFor({ id: "u", anonymous: false, username: "damn" }, {}), { name: "Player", picture: null, color: null, pattern: null, accent: null, member: true }, "a name the filter changes is not shown");
  });

  it("only gives a pattern to members, and only from the fixed lists", () => {
    process.env.REQUIRE_AUTH = "true";
    process.env.SUPABASE_URL = "https://example.supabase.co";
    const look = { color: "teal", pattern: "dots", accent: "black", member: true };
    const member = profileFor({ id: "u", anonymous: false, username: "Ana_99" }, look);
    assert.deepStrictEqual([member.pattern, member.accent, member.member], ["dots", "black", true]);
    const guest = profileFor({ id: "g", anonymous: true }, { ...look, member: true }); // a guest can't claim to be a member
    assert.deepStrictEqual([guest.pattern, guest.accent, guest.member], [null, null, false]);
    const odd = profileFor({ id: "u", anonymous: false, username: "Ana_99" }, { pattern: "<b>", accent: "#fff" });
    assert.deepStrictEqual([odd.pattern, odd.accent], [null, null]);
  });

  it("only accepts a highlight color from the fixed list", () => {
    assert.strictEqual(cleanColor("purple"), "purple");
    for (const bad of ["#ff0000", "Purple", "", 3, null, undefined, "<b>"]) assert.strictEqual(cleanColor(bad), null, String(bad));
    assert.strictEqual(profileFor({ id: "local", anonymous: true }, { color: "teal" }).color, "teal");
    assert.strictEqual(profileFor({ id: "local", anonymous: true }, { color: "javascript:1" }).color, null);
  });

  it("with sign-in off (local development), accepts a clean name from the client", () => {
    assert.deepStrictEqual(profileFor({ id: "local", anonymous: true }, { name: "Dev_One", picture: "wolf", color: null, pattern: null, accent: null, member: false }), { name: "Dev_One", picture: "wolf", color: null, pattern: null, accent: null, member: false });
    assert.deepStrictEqual(profileFor({ id: "local", anonymous: true }, { name: "no way!" }), { name: "Guest", picture: null, color: null, pattern: null, accent: null, member: false });
    assert.deepStrictEqual(profileFor({ id: "local", anonymous: true }, undefined), { name: "Guest", picture: null, color: null, pattern: null, accent: null, member: false });
  });
});
