import { describe, expect, it } from "vitest";
import { directoryCursor, directoryListQuery, teamName } from "../src/projects/team-contract.js";

const org = "00000000-013b-4000-8000-000000000001";
const foreign = "00000000-013b-4000-8000-000000000002";
const team = "00000000-013b-4000-8000-000000000031";
const member = "00000000-013b-4000-8000-000000000021";
const secret = Buffer.alloc(32, 12).toString("base64url");

describe("team request contracts", () => {
  it("validates names and strict pagination inputs", () => {
    expect(teamName.parse("  Platform  ")).toBe("Platform");
    for (const name of [" ", "x".repeat(121), "a\0b"]) expect(teamName.safeParse(name).success).toBe(false);
    expect(directoryListQuery.parse({})).toEqual({ limit: 50, search: "" });
    expect(directoryListQuery.parse({ limit: "100", search: "   Platform " })).toEqual({ limit: 100, search: "Platform" });
    for (const query of [{ limit: "0" }, { limit: "101" }, { limit: "1e1" }, { cursor: team },
      { search: ["alpha", "beta"] }, { search: "x".repeat(121) }, { search: "bad\0search" }, { page: "2" }]) {
      expect(directoryListQuery.safeParse(query).success).toBe(false);
    }
  });

  it("binds cursors to endpoint, tenant, team, filter and page size", () => {
    const query = { limit: 25, search: "Operations" };
    const roster = directoryCursor(secret, "roster", org, team, query);
    const cursor = roster.encode(member);
    expect(roster.decode(cursor)).toBe(member);
    for (const alternate of [
      directoryCursor(secret, "eligible", org, team, query),
      directoryCursor(secret, "roster", foreign, team, query),
      directoryCursor(secret, "roster", org, foreign, query),
      directoryCursor(secret, "roster", org, team, { ...query, search: "Platform" }),
      directoryCursor(secret, "roster", org, team, { ...query, limit: 24 }),
    ]) expect(alternate.decode(cursor)).toBeUndefined();
    expect(roster.decode(cursor.replace(member, team))).toBeUndefined();
    expect(roster.decode("truncated")).toBeUndefined();
  });
});

it("keeps project people cursors distinct from team pages, grant history and other projects", () => {
  const query = { limit: 25, search: "Alex" };
  for (const scope of ["grants", "active-grants", "grant-candidates", "assignees"] as const) {
    const cursor = directoryCursor(secret, scope, org, team, query).encode(member);
    for (const other of ["eligible", "grants", "active-grants", "grant-candidates", "assignees"] as const) {
      expect(directoryCursor(secret, other, org, team, query).decode(cursor)).toBe(other === scope ? member : undefined);
    }
    expect(directoryCursor(secret, scope, org, foreign, query).decode(cursor)).toBeUndefined();
  }
});
