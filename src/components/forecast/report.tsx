"use client";

import { COPY } from "@/config/copy";
import { REFRESH } from "@/config/tuning";
import { buildGrottoTimeline, buildGrottoView, grottoSeasonNote } from "@/lib/forecast/grotto-view";
import type { ForecastReport } from "@/lib/forecast/types";
import { buildNowView, buildTodayCards } from "@/lib/forecast/view";
import { useForecast } from "@/hooks/use-forecast";
import { useGrotto } from "@/hooks/use-grotto";
import { useGrottoHistory } from "@/hooks/use-grotto-history";
import { useNow } from "@/hooks/use-now";
import { GrottoStatus } from "./grotto-status";
import { Methodology } from "./methodology";
import { NowCard } from "./now-card";
import { SevenDay } from "./seven-day";
import { NowCardSkeleton, SevenDaySkeleton, TodayCardsSkeleton } from "./skeletons";
import { ErrorReport } from "./states";
import { TodayCards } from "./today-cards";

/** A report we can actually render from: the engine needs both series. */
const usable = (r: ForecastReport | null): r is ForecastReport =>
  !!r && r.hours.length > 0 && r.days.length > 0;

interface ReportProps {
  /** The forecast the page rendered with; null if that load failed, leaving the
   *  client to fetch it as before. */
  initialReport?: ForecastReport | null;
  /** The server's clock at render, so hydration reproduces the same strings. */
  serverNow?: number;
}

/** Top-level client orchestrator: fetches data, holds the live clock, and
 *  derives every display string from the numeric report at render time. */
export function Report({ initialReport, serverNow }: ReportProps) {
  const { status, report, error, retry } = useForecast(initialReport);
  const { live, settled: liveSettled } = useGrotto();
  const { data: history, settled: historySettled } = useGrottoHistory();
  const now = useNow(REFRESH.clockTickMs, serverNow);

  if (status === "error" || (status === "ready" && !usable(report))) {
    return <ErrorReport message={error || COPY.states.genericError} onRetry={retry} />;
  }

  // Each region renders as soon as its own fetch lands; the placeholders in
  // ./skeletons reserve the exact space, which is what keeps the swaps from
  // shifting the layout.
  const ready = usable(report);
  const season = !!live?.seasonClosed;
  const nowView = ready
    ? buildNowView(report.hours, report.fetchedAt, now, report.timezone, live?.status, season)
    : null;

  // The chip also waits for the forecast: its unknown-verdict line quotes our
  // own odds, which come from the report.
  const grottoSettled = liveSettled && ready;
  const grottoView = buildGrottoView({
    verdict: live?.status ?? "unknown",
    conflict: !!live?.conflict,
    now,
    timezone: report?.timezone,
    forecastGrottoProb: nowView?.grottoProbNow ?? 0,
    season,
  });
  const timeline = history ? buildGrottoTimeline(history) : null;

  return (
    <div className="grid gap-3.5">
      {nowView ? <NowCard now={nowView} /> : <NowCardSkeleton />}
      <GrottoStatus
        view={grottoView}
        seasonNote={grottoSeasonNote(now, report?.timezone, season)}
        timeline={timeline}
        liveSettled={grottoSettled}
        historySettled={historySettled}
      />
      {ready ? (
        <TodayCards
          cards={buildTodayCards(report.days, report.hours, now, report.timezone, season)}
        />
      ) : (
        <TodayCardsSkeleton />
      )}
      {ready ? (
        <SevenDay days={report.days} now={now} timezone={report.timezone} season={season} />
      ) : (
        <SevenDaySkeleton />
      )}
      <Methodology updatedLine={nowView?.updatedLine} />
    </div>
  );
}
