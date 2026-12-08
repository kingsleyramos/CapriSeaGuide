import { describe, expect, it } from "vitest";
import { ACTIVITIES, type ActivityKey } from "@/config/activities";
import { COPY } from "@/config/copy";
import type { CompactHour } from "./types";
import { buildDays } from "./aggregate";
import type { HourPoint } from "./types";
import { buildDayRow, buildNowView, buildTodayCards } from "./view";

const TZ = "Europe/Rome";

/** Every activity, all calm. Derived from ACTIVITIES so a new key cannot leave
 *  this fixture short of one and fail somewhere unrelated. */
const probs = Object.fromEntries(ACTIVITIES.map((a) => [a.key, 0.04])) as Record<
  ActivityKey,
  number
>;

/** One hour of flat, calm sea. Only the timestamp fields vary between cases;
 *  the readings exist so buildNowView has a current hour to describe. */
const hour = (date: string, h: number): CompactHour => ({
  t: `${date}T${String(h).padStart(2, "0")}:00`,
  date,
  hour: h,
  wave: 0.2,
  swell: 0.2,
  per: 5,
  wDir: 180,
  wind: 4,
  dir: 180,
  gust: 6,
  press: 1015,
  rain: 0,
  dp: 0.1,
  spread: 0.1,
  north: -4,
  springTide: -1,
  probs,
});

const hours = Array.from({ length: 24 }, (_, h) => hour("2026-08-07", h));
const lineAt = (nowIso: string, fetchedIso: string) =>
  buildNowView(hours, Date.parse(fetchedIso), new Date(Date.parse(nowIso)), TZ).updatedLine;

describe("updatedLine", () => {
  it("is a bare Capri time when the reading is minutes old", () => {
    // 06:06 Capri on a summer day is 04:06 UTC.
    expect(lineAt("2026-08-07T04:06:00Z", "2026-08-07T04:04:00Z")).toBe("06:04 Capri time");
  });

  it("names the day when the reading is not from today", () => {
    // Undated, yesterday's 06:31 reads as the future beside a 06:06 clock.
    const line = lineAt("2026-08-07T04:06:00Z", "2026-08-06T04:31:00Z");
    expect(line).toContain("06:31");
    expect(line).toContain("on 6 Aug");
  });

  it("never reports a stale reading in raw minutes", () => {
    expect(lineAt("2026-08-07T04:06:00Z", "2026-08-06T04:31:00Z")).not.toContain("1414 min");
  });
});

describe("ago", () => {
  const ago = COPY.now.ago;

  it("keeps minutes while they are still readable", () => {
    expect(ago(7)).toBe("(7 min ago)");
    expect(ago(89)).toBe("(89 min ago)");
  });

  it("switches to hours, then to days", () => {
    expect(ago(90)).toBe("(2 h ago)");
    expect(ago(1414)).toBe("(24 h ago)");
    expect(ago(4320)).toBe("(3 d ago)");
  });
});

describe("an observation outranks the forecast", () => {
  // Regression: a headline of "no weather closures expected" above a red CLOSED
  // chip, from a summary that only ever saw the model.
  const calmDay = "2026-08-07T10:00:00Z"; // 12:00 Capri, inside opening hours
  const line = (reported?: "open" | "closed" | "unknown") =>
    buildNowView(hours, Date.parse(calmDay), new Date(Date.parse(calmDay)), TZ, reported).headline;

  it("says the sea is calm when nothing contradicts it", () => {
    expect(line()).toMatch(/no weather closures expected/i);
    expect(line("open")).toMatch(/no weather closures expected/i);
  });

  it("names the disagreement when the boatmen have closed a calm sea", () => {
    expect(line("closed")).toMatch(/boatmen have closed/i);
    expect(line("closed")).not.toMatch(/no weather closures expected/i);
  });

  it("does not call a borderline sea calm", () => {
    const borderline = COPY.sailorLine({
      grotto: 0.45,
      tour: 0,
      northerly: false,
      northWind: false,
      springTide: false,
      reportedClosed: true,
    });
    expect(borderline).toMatch(/boatmen have closed/i);
    expect(borderline).not.toMatch(/calm/i);
  });

  it("ignores a reported closure outside opening hours", () => {
    // 02:00 Capri: the cave is shut because it is the middle of the night, which
    // says nothing about the sea.
    const night = Date.parse("2026-08-07T00:00:00Z");
    const headline = buildNowView(hours, night, new Date(night), TZ, "closed").headline;
    expect(headline).toMatch(/no weather closures expected/i);
  });
});

describe("the winter shutdown", () => {
  // A calm December day on which the model still gives the grotto 90%.
  const dec = Array.from({ length: 24 }, (_, h) => ({
    ...hour("2026-12-07", h),
    probs: { ...probs, grotto: 0.9 },
  }));
  const days = buildDays(dec as HourPoint[]);
  const now = new Date(Date.parse("2026-12-07T09:00:00Z"));

  it("shows the grotto closed, not a chance, and lets the chips follow the boats", () => {
    const [card] = buildTodayCards(days, dec, now, TZ, true);
    expect(card.top.find((o) => o.key === "grotto")).toMatchObject({ pct: "Closed", tone: "high" });
    expect(card.hourly).toBeNull();
    expect(card.verdict.tone).toBe("calm");
    expect(card.line).toMatch(/closed for the winter/i);

    const row = buildDayRow(days[0], now, TZ, true)!;
    expect(row.activities.find((a) => a.key === "grotto")?.morningPct).toBe("Closed");
    expect(row.morning.tone).toBe("calm");

    const live = buildNowView(dec, now.getTime(), now, TZ, "closed", true);
    expect(live.verdict.tone).toBe("calm");
    expect(live.stats.at(-1)?.value).toBe("closed for winter");
  });

  it("leaves the forecast alone outside the shutdown", () => {
    const [card] = buildTodayCards(days, dec, now, TZ);
    expect(card.top.find((o) => o.key === "grotto")?.pct).toBe("90%");
    expect(card.verdict.tone).not.toBe("calm");
  });
});
