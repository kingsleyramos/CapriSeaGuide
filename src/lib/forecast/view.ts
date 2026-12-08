/**
 * View layer: turns the numeric forecast into display-ready view-models using
 * the centralized copy. This is the ONLY place model numbers become sentences,
 * and it runs at render time so time-relative wording ("3 min ago", "Today")
 * stays live. Colors never cross this boundary. Components map the semantic
 * `tone` values to design-system classes.
 */

import { type ActivityKey, ACTIVITIES, TODAY_TOP_ACTIVITIES } from "@/config/activities";
import { COPY, type ConfidenceTone } from "@/config/copy";
import { isWithinGrottoHours } from "./grotto-hours";
import {
  GROTTO,
  GROTTO_CLOSING_DIRS,
  HOURLY_MAX_LEAD,
  LOCATION,
  NORTHERLY_SAILOR,
  REFRESH,
  SLOT_HOURS,
  SLOT_DELTA_NOTE,
  WHY_PRESSURE_WARN,
  WHY_SPREAD_WARN,
  type NowTone,
  type PillTone,
  type VerdictTone,
} from "@/config/tuning";
import { buildSlot } from "./aggregate";
import { compass, pct } from "./math";
import {
  confidenceTone,
  headProb,
  isFarLead,
  nowTintTone,
  patternBand,
  pillTone,
  swellReach,
  verdictTone,
} from "./model";
import type { CompactHour, DayForecast, Slot } from "./types";

export type DisplayTone = VerdictTone | "none";

export interface VerdictView {
  tone: DisplayTone;
  label: string;
}
export interface ConfidenceView {
  tone: ConfidenceTone;
  line: string;
  short: string;
}
export interface StatView {
  label: string;
  value: string;
}
export interface OddsView {
  key: string;
  name: string;
  pct: string;
  tone: PillTone;
}

/* ------------------------------------------------------------------ helpers */

const fmtTime = (d: Date, timezone: string) =>
  d.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: timezone,
  });

/** Capri-local calendar day, for "is this the same day" comparisons. */
const capriDay = (d: Date, timezone: string) =>
  d.toLocaleDateString("en-CA", { timeZone: timezone });

/** e.g. "6 Aug" -- only ever shown alongside a time from another day. */
const fmtDayMonth = (d: Date, timezone: string) =>
  d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: timezone });

/** Sea from one of `dirs`, big enough to be the reason rather than a bystander. */
const seaFrom = (s: Slot, dirs: readonly string[]) =>
  s.wave >= GROTTO.swell.effMid && dirs.includes(compass(s.wDir));

/** Wind from the north past the point where it shuts the grotto by itself. */
const northWind = (s: Slot) => s.north >= GROTTO.northWind.mid;
/** Within the few days around a new or full moon that GROTTO.springTide leans on. */
const springTide = (s: Slot) => s.springTide >= GROTTO.springTide.mid;

/** The plain-language sea summary for a slot. `reportedClosed` applies only to
 *  the live slot: a future slot has nothing observed to contradict it. `season`
 *  is the winter shutdown (isSeasonClosed), which settles the grotto for every
 *  slot shown. */
export const sailorLine = (s: Slot, reportedClosed = false, season = false) =>
  season ? COPY.seasonLine(s.p.tour) : COPY.sailorLine({
    grotto: s.p.grotto,
    tour: s.p.tour,
    northerly: seaFrom(s, NORTHERLY_SAILOR),
    northWind: northWind(s),
    springTide: springTide(s),
    reportedClosed,
  });

export const verdictView = (head: number): VerdictView => {
  const tone = verdictTone(head);
  return { tone, label: COPY.verdictLabel[tone] };
};

/** The headline for a slot. With the grotto shut for the season it is not a
 *  plan anyone can make, so the chips follow the rest. */
const headOf = (s: Slot, season: boolean) => (season ? headProb(s.p, "grotto") : s.head);

/** Verdict for a possibly-empty slot; renders a dash when there's no data. */
export const verdictOrDash = (slot: Slot | null, season = false): VerdictView =>
  slot ? verdictView(headOf(slot, season)) : { tone: "none", label: "—" };

/** The grotto's odds, or "Closed" through the winter shutdown. */
const grottoOdds = (p: number, season: boolean) =>
  season
    ? { pct: COPY.grottoSeasonPill, tone: "high" as const }
    : { pct: pct(p), tone: pillTone(p) };

export const confidenceView = (slot: Slot, lead: number): ConfidenceView => {
  const tone = confidenceTone(slot.conf);
  return {
    tone,
    line: COPY.confidenceLine({ tone, farOut: isFarLead(lead, slot.conf) }),
    short: COPY.confidenceShort[tone],
  };
};

/* --------------------------------------------------------------- now card */

/** Pick the forecast hour whose Capri wall-clock time is closest to now. */
export function pickCurrentHour(
  hours: CompactHour[],
  now: Date,
  timezone: string = LOCATION.timezone,
): CompactHour {
  const wall = new Date(now.toLocaleString("en-US", { timeZone: timezone }));
  const target = new Date(
    wall.getFullYear(),
    wall.getMonth(),
    wall.getDate(),
    wall.getHours(),
  ).getTime();
  let best = Infinity;
  let cur = hours[0];
  for (const h of hours) {
    const diff = Math.abs(new Date(h.t).getTime() - target);
    if (diff < best) {
      best = diff;
      cur = h;
    }
  }
  return cur;
}

export interface NowView {
  verdict: VerdictView;
  tint: NowTone;
  headline: string;
  pattern: string;
  stats: StatView[];
  /** "Updated 09:20 Capri time (5 min ago)". Excludes the "Updated" prefix. */
  updatedLine: string;
  /** "Sunday, 3 August · 09:20 in Capri" */
  capriNowLine: string;
  /** Our modeled grotto closure probability for the current hour (0-1). */
  grottoProbNow: number;
}

export function buildNowView(
  hours: CompactHour[],
  fetchedAt: number,
  now: Date,
  timezone: string,
  /** The boatmen's reported status, when there is one. Only the live card takes
   *  it: an observation can contradict today's forecast, not next Friday's. */
  reportedStatus?: "open" | "closed" | "unknown",
  season = false,
): NowView {
  const cur = pickCurrentHour(hours, now, timezone);
  const slot = buildSlot([cur], 0)!;
  const c = COPY.now;

  const mins = Math.round((now.getTime() - fetchedAt) / 60000);
  const at = new Date(fetchedAt);
  // A bare clock time from another day reads as the future next to the live
  // clock beside it, so a stale reading has to name its day.
  const sameDay = capriDay(at, timezone) === capriDay(now, timezone);
  const updatedLine =
    `${fmtTime(at, timezone)} ` +
    (sameDay ? "" : `${c.onDate(fmtDayMonth(at, timezone))} `) +
    c.capriTimeSuffix +
    (mins > REFRESH.agoThresholdMin ? ` ${c.ago(mins)}` : "");

  const capriNowLine =
    now.toLocaleDateString("en-GB", {
      weekday: "long",
      day: "numeric",
      month: "long",
      timeZone: timezone,
    }) +
    ` · ${fmtTime(now, timezone)} ${c.inCapriSuffix}`;

  return {
    verdict: verdictView(headOf(slot, season)),
    grottoProbNow: cur.probs.grotto,
    tint: nowTintTone(headOf(slot, season)),
    headline: sailorLine(
      slot,
      reportedStatus === "closed" && isWithinGrottoHours(now, timezone),
      season,
    ),
    pattern: COPY.patternLine({ band: patternBand(cur.dp), pressHpa: cur.press }),
    updatedLine,
    capriNowLine,
    stats: [
      { label: c.statLabels.waves, value: `${cur.wave.toFixed(1)} m` },
      { label: c.statLabels.swell, value: `${cur.swell.toFixed(1)} m ${compass(cur.wDir)}` },
      { label: c.statLabels.period, value: `${Math.round(cur.per)} s` },
      { label: c.statLabels.wind, value: `${Math.round(cur.wind)} kt ${compass(cur.dir)}` },
      { label: c.statLabels.gusts, value: `${Math.round(cur.gust)} kt` },
      {
        label: c.statLabels.grotto,
        value: season ? c.grottoSeasonClosed : `${pct(cur.probs.grotto)} ${c.grottoChanceClosed}`,
      },
    ],
  };
}

/* -------------------------------------------------------------- today cards */

export interface TodayCardView {
  key: "morning" | "afternoon";
  title: string;
  sub: string;
  verdict: VerdictView;
  line: string;
  confidence: ConfidenceView;
  top: OddsView[];
  /** Grotto odds hour by hour, or null past HOURLY_MAX_LEAD. */
  hourly: { hour: number; label: string; tone: PillTone }[] | null;
}

const AFTERNOON_END_HOUR = Math.max(...SLOT_HOURS.afternoon) + 1;

const pad2 = (n: number) => String(n).padStart(2, "0");
const isoDate = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/** Capri wall-clock time for a real instant. */
const capriWall = (now: Date, timezone: string) =>
  new Date(now.toLocaleString("en-US", { timeZone: timezone }));

/**
 * Which day the "today" cards should describe. After the afternoon slot ends
 * (18:00 Capri) the cards roll to tomorrow -- "This morning" must not label a
 * morning that is already over. Matching by date rather than taking days[0]
 * also survives a report cached across midnight, where days[0] is yesterday.
 */
export function pickTodayCardsDay(
  days: DayForecast[],
  now: Date,
  timezone: string = LOCATION.timezone,
): { day: DayForecast; isTomorrow: boolean } | null {
  const wall = capriWall(now, timezone);
  const todayDate = isoDate(wall);

  let i = days.findIndex((d) => d.date >= todayDate);
  if (i === -1) return null;
  if (days[i].date === todayDate && wall.getHours() >= AFTERNOON_END_HOUR && days[i + 1]) {
    i += 1;
  }
  return { day: days[i], isTomorrow: days[i].date !== todayDate };
}

/** Hourly while the forecast can carry that resolution, the slot average once
 *  it cannot. See HOURLY_MAX_LEAD. */
function hourlyOdds(
  hours: CompactHour[],
  date: string,
  slotHours: readonly number[],
  lead: number,
): TodayCardView["hourly"] {
  if (lead > HOURLY_MAX_LEAD) return null;
  const cells = hours
    .filter((h) => h.date === date && slotHours.includes(h.hour))
    .map((h) => ({ hour: h.hour, label: `${pad2(h.hour)}:00`, tone: pillTone(h.probs.grotto) }));
  return cells.length ? cells : null;
}

export function buildTodayCards(
  days: DayForecast[],
  hours: CompactHour[],
  now: Date,
  timezone: string = LOCATION.timezone,
  season = false,
): TodayCardView[] {
  const picked = pickTodayCardsDay(days, now, timezone);
  if (!picked) return [];
  const { day: today, isTomorrow } = picked;
  const defs = [
    { key: "morning" as const, ...(isTomorrow ? COPY.today.tomorrowMorning : COPY.today.morning) },
    {
      key: "afternoon" as const,
      ...(isTomorrow ? COPY.today.tomorrowAfternoon : COPY.today.afternoon),
    },
  ];
  const cards: TodayCardView[] = [];
  for (const def of defs) {
    const slot = today[def.key];
    if (!slot) continue;
    cards.push({
      key: def.key,
      title: def.title,
      sub: def.sub,
      verdict: verdictView(headOf(slot, season)),
      line: sailorLine(slot, false, season),
      confidence: confidenceView(slot, today.lead),
      top: TODAY_TOP_ACTIVITIES.map((key) => ({
        key,
        name: COPY.today.topActivityLabels[key],
        ...(key === "grotto"
          ? grottoOdds(slot.p[key], season)
          : { pct: pct(slot.p[key]), tone: pillTone(slot.p[key]) }),
      })),
      hourly: season ? null : hourlyOdds(hours, today.date, SLOT_HOURS[def.key], today.lead),
    });
  }
  return cards;
}

/* ----------------------------------------------------------- seven-day rows */

export interface DayActivityRow {
  key: ActivityKey;
  name: string;
  morningPct: string;
  afternoonPct: string;
  morningTone: PillTone | "none";
  afternoonTone: PillTone | "none";
}
export interface DayNumberRow {
  label: string;
  value: string;
}
export interface DayRowView {
  date: string;
  label: string;
  line: string;
  confidence: ConfidenceView;
  morning: VerdictView;
  afternoon: VerdictView;
  activities: DayActivityRow[];
  numbers: DayNumberRow[];
  why: string;
}

/** "Today"/"Tomorrow" come from the client clock, not the report's `lead`:
 *  a report cached across midnight would otherwise label yesterday "Today". */
const dayLabel = (date: string, now: Date, timezone: string) => {
  const full = new Date(`${date}T12:00:00`).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "short",
  });
  const wall = capriWall(now, timezone);
  if (date === isoDate(wall)) return `${COPY.sevenDay.todayPrefix} · ${full}`;
  wall.setDate(wall.getDate() + 1);
  if (date === isoDate(wall)) return `${COPY.sevenDay.tomorrowPrefix} · ${full}`;
  return full;
};

const trend = (day: DayForecast, season: boolean) => {
  if (!day.morning || !day.afternoon) return null;
  const am = headOf(day.morning, season);
  const pm = headOf(day.afternoon, season);
  if (pm > am + SLOT_DELTA_NOTE) return "worse" as const;
  if (am > pm + SLOT_DELTA_NOTE) return "better" as const;
  return null;
};

export function buildDayRow(
  day: DayForecast,
  now: Date,
  timezone: string = LOCATION.timezone,
  season = false,
): DayRowView | null {
  // A day with hours but none in the AM/PM windows has no summary to build.
  // Open-Meteo returns full local days so this is defensive, not expected.
  if (!day.morning && !day.afternoon) return null;
  const s = day.morning ?? day.afternoon!;
  const L = COPY.sevenDay.numberLabels;
  const pair = (f: (slot: Slot) => string) =>
    `${day.morning ? f(day.morning) : "—"} / ${day.afternoon ? f(day.afternoon) : "—"}`;

  return {
    date: day.date,
    label: dayLabel(day.date, now, timezone),
    line: sailorLine(s, false, season) + COPY.slotTrendNote(trend(day, season)),
    confidence: confidenceView(s, day.lead),
    morning: verdictOrDash(day.morning, season),
    afternoon: verdictOrDash(day.afternoon, season),
    activities: ACTIVITIES.map((a) => {
      const odds = (slot: Slot | null) =>
        !slot
          ? { pct: "—", tone: "none" as const }
          : a.key === "grotto"
            ? grottoOdds(slot.p[a.key], season)
            : { pct: pct(slot.p[a.key]), tone: pillTone(slot.p[a.key]) };
      const am = odds(day.morning);
      const pm = odds(day.afternoon);
      return {
        key: a.key,
        name: a.name,
        morningPct: am.pct,
        afternoonPct: pm.pct,
        morningTone: am.tone,
        afternoonTone: pm.tone,
      };
    }),
    numbers: [
      { label: L.waves, value: pair((x) => `${x.wave.toFixed(1)} m`) },
      { label: L.swell, value: pair((x) => `${x.swell.toFixed(1)} m`) },
      { label: L.from, value: pair((x) => compass(x.wDir)) },
      { label: L.period, value: pair((x) => `${Math.round(x.per)} s`) },
      { label: L.wind, value: pair((x) => `${Math.round(x.wind)} kt ${compass(x.dir)}`) },
      { label: L.gusts, value: pair((x) => `${Math.round(x.gust)} kt`) },
      { label: L.pressure, value: pair((x) => `${Math.round(x.press)} hPa`) },
    ],
    why: COPY.dayWhyLine({
      closes: seaFrom(s, GROTTO_CLOSING_DIRS),
      fromLabel: compass(s.wDir),
      northWind: northWind(s),
      springTide: springTide(s),
      reaches: swellReach(s.wDir) > 0,
      spreadWarn: s.spread > WHY_SPREAD_WARN,
      pressureWarn: s.dp < WHY_PRESSURE_WARN,
    }),
  };
}
