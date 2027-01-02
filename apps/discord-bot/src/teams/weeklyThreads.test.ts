// oxlint-disable effecttsgo/global-date -- tests plain wall-clock timestamps outside the Effect clock
import { describe, expect, it } from "vite-plus/test";

import {
  isTeamsMirrorSourceKey,
  isWeeklyGroupChatSourceKey,
  teamsMirrorSourceKey,
  teamsWeekBucket,
  weeklyThreadKey,
} from "./weeklyThreads.ts";

describe("teamsWeekBucket", () => {
  it("names the Monday that starts the week", () => {
    expect(teamsWeekBucket(new Date("2026-11-23T12:00:00Z"))).toBe("week-2026-11-23");
    expect(teamsWeekBucket(new Date("2026-11-26T12:00:00Z"))).toBe("week-2026-11-23");
    expect(teamsWeekBucket(new Date("2026-11-29T12:00:00Z"))).toBe("week-2026-11-23");
  });

  it("rolls over at Monday midnight in Amsterdam, not UTC", () => {
    // 23:30 UTC on Sunday is already 00:30 on Monday in Amsterdam (CET, UTC+1).
    expect(teamsWeekBucket(new Date("2026-11-29T23:30:00Z"))).toBe("week-2026-11-30");
    expect(teamsWeekBucket(new Date("2026-11-29T22:59:00Z"))).toBe("week-2026-11-23");
  });

  it("crosses month and year boundaries", () => {
    expect(teamsWeekBucket(new Date("2027-01-01T09:00:00Z"))).toBe("week-2026-12-28");
  });

  it("appends the bucket to a group chat key", () => {
    expect(weeklyThreadKey("native/t/group/19:chat", new Date("2026-11-24T09:00:00Z"))).toBe(
      "native/t/group/19:chat/week-2026-11-23",
    );
  });

  it("recognizes both weekly group-chat keys and their Teams mirror keys", () => {
    const weekly = "native/tenant/group/19:chat@thread.v2/week-2026-11-30";
    const mirror = teamsMirrorSourceKey(weekly);
    expect(mirror).toBe(`${weekly}#teams-mirror`);
    expect(teamsMirrorSourceKey(mirror)).toBe(mirror);
    expect(isTeamsMirrorSourceKey(weekly)).toBe(false);
    expect(isTeamsMirrorSourceKey(mirror)).toBe(true);
    expect(isWeeklyGroupChatSourceKey(weekly)).toBe(true);
    expect(isWeeklyGroupChatSourceKey(mirror)).toBe(true);
    expect(isWeeklyGroupChatSourceKey("native/tenant/team/19:c@thread.tacv2/conv")).toBe(false);
  });
});
