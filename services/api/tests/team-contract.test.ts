import { describe, expect, it } from "vitest";
import { teamCursor, teamListQuery, teamName } from "../src/projects/team-contract.js";

const org = "00000000-013b-4000-8000-000000000001";
const foreign = "00000000-013b-4000-8000-000000000002";
const team = "00000000-013b-4000-8000-000000000031";
const member = "00000000-013b-4000-8000-000000000021";
const secret = Buffer.alloc(32, 12).toString("base64url");

describe("team request contracts", () => {
  it("validates names and strict pagination inputs", () => {
    expect(teamName.parse("  Platform  ")).toBe("Platform");
    for (const name of [" ", "x".repeat(121), "a\0b"]) expect(teamName.safeParse(name).success).toBe(false);
    expect(teamListQuery.parse({})).toEqual({ limit: 50, search: "" });
    expect(teamListQuery.parse({ limit: "100", search: "   Platform " })).toEqual({ limit: 100, search: "Platform" });
    for (const query of [{ limit: "0" }, { limit: "101" }, { limit: "1e1" }, { cursor: team },
      { search: ["alpha", "beta"] }, { search: "x".repeat(121) }, { search: "bad\0search" }, { page: "2" }]) {
      expect(teamListQuery.safeParse(query).success).toBe(false);
    }
  });

  it("binds cursors to endpoint, tenant, team, filter and page size", () => {
    const query = { limit: 25, search: "Operations" };
    const roster = teamCursor(secret, "roster", org, team, query);
    const cursor = roster.encode(member);
    expect(roster.decode(cursor)).toBe(member);
    for (const alternate of [
      teamCursor(secret, "eligible", org, team, query),
      teamCursor(secret, "roster", foreign, team, query),
      teamCursor(secret, "roster", org, foreign, query),
      teamCursor(secret, "roster", org, team, { ...query, search: "Platform" }),
      teamCursor(secret, "roster", org, team, { ...query, limit: 24 }),
    ]) expect(alternate.decode(cursor)).toBeUndefined();
    expect(roster.decode(cursor.replace(member, team))).toBeUndefined();
    expect(roster.decode("truncated")).toBeUndefined();
  });
});
