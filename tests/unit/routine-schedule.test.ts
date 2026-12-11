import { describe, expect, it } from "vitest";
import {
  addDaysKey, assessArrival, buildWeeklyReport, countdown, MIN_OBSERVATIONS, mondayOf, planBackwards, plausibleSample, progress, recover,
  routineStartFor, suggestDurations, taskMinutes, weekdayOfKey, type CoachTask, type SessionFacts,
} from "../../src/modules/routine/schedule";

const d = (s: string) => new Date(s);
const TZ = "Europe/London";
const t = (id: string, name: string, minutes: number, over: Partial<CoachTask> = {}): CoachTask => ({
  id, name, minutes, extraMinutes: 0, optional: false, essential: false, status: "pending", startedAt: null, finishedAt: null, pausedAt: null, pausedSeconds: 0, ...over,
});
const iso = (h: number, m = 0) => d(`2026-12-10T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`);

describe("dynamic routine start: work BACKWARDS from the real deadline", () => {
  // Brief: arrival 9:00, commute 45, prep 45, buffer 15 -> leave 08:00 -> routine starts 07:15
  const prep = [t("a", "Shower", 15), t("b", "Dress", 15), t("c", "Breakfast", 15)];

  it("the worked example from the brief", () => {
    const leaveAt = iso(8, 0); // 09:00 - 15 buffer - 45 journey
    expect(routineStartFor(prep, leaveAt).toISOString()).toBe("2026-12-10T07:15:00.000Z");
  });
  it("if the commute grows to 60 minutes the routine start moves EARLIER; the deadline does not move", () => {
    const leaveAt = iso(7, 45); // 09:00 - 15 buffer - 60 journey
    expect(routineStartFor(prep, leaveAt).toISOString()).toBe("2026-12-10T07:00:00.000Z");
  });
  it("lays tasks end-to-end so the last one finishes exactly at departure", () => {
    const { slots, routineStart } = planBackwards(prep, iso(8, 0));
    expect(slots.map((s) => [s.start.toISOString().slice(11, 16), s.end.toISOString().slice(11, 16)])).toEqual([["07:15", "07:30"], ["07:30", "07:45"], ["07:45", "08:00"]]);
    expect(routineStart.toISOString()).toBe("2026-12-10T07:15:00.000Z");
  });
  it("skipped tasks free up time (start moves later); added extra minutes move the start earlier", () => {
    expect(routineStartFor([t("a", "A", 15), t("b", "B", 15, { status: "skipped" })], iso(8, 0)).toISOString()).toBe("2026-12-10T07:45:00.000Z");
    expect(routineStartFor([t("a", "A", 15, { extraMinutes: 5 })], iso(8, 0)).toISOString()).toBe("2026-12-10T07:40:00.000Z");
    expect(taskMinutes(t("a", "A", 15, { extraMinutes: 5 }))).toBe(20);
  });
  it("an empty routine starts at departure", () => {
    expect(routineStartFor([], iso(8, 0)).toISOString()).toBe(iso(8, 0).toISOString());
  });
});

describe("countdown and progress", () => {
  const started = iso(7, 15);
  it("counts down, then reports overtime as information (never negative remaining)", () => {
    const a = t("a", "Shower", 10, { status: "active", startedAt: started });
    expect(countdown(a, iso(7, 20))).toMatchObject({ remainingSeconds: 300, overtimeSeconds: 0, paused: false });
    expect(countdown(a, iso(7, 25))).toMatchObject({ remainingSeconds: 0, overtimeSeconds: 0 });
    expect(countdown(a, iso(7, 27))).toMatchObject({ remainingSeconds: 0, overtimeSeconds: 120 });
  });
  it("pausing freezes the clock; accumulated pauses are excluded", () => {
    const paused = t("a", "Shower", 10, { status: "active", startedAt: started, pausedAt: iso(7, 20) });
    expect(countdown(paused, iso(7, 40)).remainingSeconds).toBe(300);  // still 5 minutes left, however long the pause
    expect(countdown(paused, iso(7, 40)).paused).toBe(true);
    const resumed = t("a", "Shower", 10, { status: "active", startedAt: started, pausedSeconds: 600 });
    expect(countdown(resumed, iso(7, 30)).remainingSeconds).toBe(300); // 15 min elapsed - 10 min paused = 5 elapsed
  });
  it("adding extra time extends the countdown", () => {
    const a = t("a", "Shower", 10, { status: "active", startedAt: started, extraMinutes: 5 });
    expect(countdown(a, iso(7, 20)).remainingSeconds).toBe(600);
  });
  it("a task that has not started shows its full time", () => {
    expect(countdown(t("a", "A", 7), iso(7, 0)).remainingSeconds).toBe(420);
  });
  it("progress is weighted by minutes, names the current and next task, and projects when you will be ready", () => {
    const tasks = [t("a", "Shower", 10, { status: "done" }), t("b", "Dress", 10, { status: "active", startedAt: started }), t("c", "Breakfast", 20), t("d", "Pack", 10)];
    const p = progress(tasks, iso(7, 20)); // dress: 5 of 10 min used
    expect(p.active?.name).toBe("Dress");
    expect(p.next?.name).toBe("Breakfast");
    expect(p.done).toBe(1);
    expect(p.percent).toBe(30);               // (10 + 5) / 50 minutes
    expect(p.remainingMinutes).toBe(35);      // 5 + 20 + 10
    expect(p.projectedReadyAt.toISOString()).toBe("2026-12-10T07:55:00.000Z");
  });
  it("overtime on the active task is flagged but adds no extra projected time (we assume you finish now)", () => {
    const p = progress([t("a", "A", 5, { status: "active", startedAt: started }), t("b", "B", 10)], iso(7, 30));
    expect(p.overtime).toBe(true);
    expect(p.projectedReadyAt.toISOString()).toBe("2026-12-10T07:40:00.000Z");
  });
  it("skipped tasks count as finished for the progress bar", () => {
    expect(progress([t("a", "A", 10, { status: "skipped" }), t("b", "B", 10)], iso(7, 0)).percent).toBe(50);
  });
});

describe("arrival status comes from real margins in minutes", () => {
  const base = { now: iso(7, 30), arriveBy: iso(9, 0), bufferMinutes: 15, journeyMinutes: 45, unreflectedDisruption: false, timeZone: TZ };
  const at = (readyH: number, readyM: number, over = {}) => assessArrival({ ...base, projectedReadyAt: iso(readyH, readyM), ...over });

  it("on track when the margin covers the whole buffer", () => {
    const a = at(8, 0); // arrive 08:45, margin 15
    expect(a).toMatchObject({ status: "on_track", marginMinutes: 15 });
    expect(a.messages[0]).toBe("You are on schedule. You would arrive around 08:45.");
  });
  it("minor delay: some buffer used, still comfortably before the deadline", () => {
    expect(at(8, 5)).toMatchObject({ status: "minor_delay", marginMinutes: 10 });
  });
  it("at risk: under 5 minutes to spare", () => {
    const a = at(8, 12); // arrive 08:57
    expect(a.status).toBe("at_risk");
    expect(a.messages[0]).toMatch(/just 3 minutes before 09:00/);
  });
  it("likely late only when the projected arrival is after the deadline, stated plainly and without blame", () => {
    const a = at(8, 20); // arrive 09:05
    expect(a).toMatchObject({ status: "likely_late", marginMinutes: -5 });
    expect(a.messages[0]).toBe("At this pace you would arrive around 09:05, 5 minutes after 09:00.");
    expect(a.messages.join(" ")).not.toMatch(/should have|fail|your fault|lazy/i);
  });
  it("arriving exactly on the deadline is 'at risk', not late", () => {
    expect(at(8, 15)).toMatchObject({ status: "at_risk", marginMinutes: 0 });
  });
  it("a disruption the journey time may not reflect downgrades otherwise-fine states to at_risk", () => {
    expect(at(8, 0, { unreflectedDisruption: true }).status).toBe("at_risk");
    expect(at(8, 20, { unreflectedDisruption: true }).status).toBe("likely_late"); // never softened
  });
  it("without any journey time the status is unknown and says what to add (no invented arrival)", () => {
    const a = assessArrival({ ...base, journeyMinutes: null, projectedReadyAt: iso(8, 0) });
    expect(a).toMatchObject({ status: "unknown", projectedArrival: null, marginMinutes: null });
    expect(a.messages[0]).toMatch(/Add your typical journey time/);
  });
});

describe("late-start recovery (the 7:35 example from the brief)", () => {
  // Plan: 07:15 Shower, 07:25 Dress, 07:35 Breakfast, 07:45 Pack bag, leave 07:55. Required arrival 08:30, journey 25 min, buffer 10.
  const leaveAt = iso(7, 55);
  const arriveBy = iso(8, 30);
  const mk = (over: Record<string, Partial<CoachTask>> = {}) => [
    t("shower", "Shower", 10, over.shower), t("dress", "Dress", 10, over.dress), t("breakfast", "Breakfast", 10, { optional: true, ...over.breakfast }), t("bag", "Pack bag", 10, over.bag),
  ];
  const run = (tasks: CoachTask[], now = iso(7, 35)) => recover({ now, tasks, leaveAt, arriveBy, journeyMinutes: 25, timeZone: TZ });

  it("opened at 07:35 having started nothing: identifies missed activities and remaining tasks", () => {
    const r = run(mk());
    expect(r.missed.map((x) => x.name)).toEqual(["Shower", "Dress"]);          // their planned slots are over
    expect(r.remaining.map((x) => x.name)).toEqual(["Shower", "Dress", "Breakfast", "Pack bag"]); // NOTHING is dropped
    expect(r.behindMinutes).toBe(20);                                           // would be ready 08:15 vs 07:55
    expect(r.slackMinutes).toBe(10);                                            // latest leave 08:05
    expect(r.leaveIfProceed.toISOString()).toBe("2026-12-10T08:15:00.000Z");
    expect(r.arrivalIfProceed.toISOString()).toBe("2026-12-10T08:40:00.000Z");
  });
  it("proposes ONLY the optional task, shows what it would achieve, and is honest that the plan cannot be fully restored", () => {
    const r = run(mk());
    expect(r.plan).toBe("skip_optional");
    expect(r.skippable.map((x) => x.name)).toEqual(["Breakfast"]);
    expect(r.skipToRestore).toBeNull();                                           // skipping breakfast alone does not recover all 20 minutes
    expect(r.skipWithBuffer?.map((x) => x.name)).toEqual(["Breakfast"]);          // but it does let you arrive on time using the buffer
    expect(r.messages.join(" ")).toMatch(/skip "Breakfast" \(10 min\)/);
    expect(r.messages.join(" ")).toMatch(/Nothing is removed unless you choose it/);
    expect(r.messages[0]).toBe("You started some time later than planned. Let's adjust your morning.");
  });
  it("with more optional tasks, offers a set that fully restores the planned departure", () => {
    const r = run(mk({ bag: { optional: true } }));
    expect(r.skipToRestore?.map((x) => x.name).sort()).toEqual(["Breakfast", "Pack bag"]);
    expect(r.messages.join(" ")).toMatch(/you can still leave at 07:55 as planned/);
  });
  it("on schedule: nothing to change", () => {
    const r = run(mk(), iso(7, 15));
    expect(r.plan).toBe("on_track");
    expect(r.behindMinutes).toBe(0);
    expect(r.messages).toEqual(["You are on schedule. Nothing needs to change."]);
    expect(r.skipToRestore).toEqual([]);
  });
  it("slightly behind: use part of the buffer, no skipping needed", () => {
    const r = run(mk(), iso(7, 22)); // ready 08:02 -> 7 minutes behind, slack 10
    expect(r).toMatchObject({ plan: "use_buffer", behindMinutes: 7 });
    expect(r.messages[0]).toMatch(/7 minutes behind, but you can still arrive on time by using part of your buffer/);
    expect(r.skipWithBuffer).toEqual([]);
  });
  it("ESSENTIAL tasks are never proposed, however late; the plan then honestly says it cannot be made", () => {
    const tasks = [t("shower", "Shower", 10), t("hob", "Turn off the hob", 5, { essential: true }), t("keys", "Check keys", 5, { essential: true }), t("bag", "Pack bag", 10)];
    const r = recover({ now: iso(7, 50), tasks, leaveAt, arriveBy, journeyMinutes: 25, timeZone: TZ });
    expect(r.plan).toBe("cannot_make_it");
    expect(r.skippable).toEqual([]);
    expect(r.skipToRestore).toBeNull();
    expect(r.skipWithBuffer).toBeNull();
    expect(r.messages.join(" ")).toMatch(/Your essential tasks stay in your routine/);
    expect(r.messages.join(" ")).toMatch(/letting your team know/);
    expect(r.messages.join(" ")).toMatch(/matters more than rushing/);
    expect(r.remaining.map((x) => x.name)).toEqual(["Shower", "Turn off the hob", "Check keys", "Pack bag"]); // nothing removed
  });
  it("a task flagged both optional AND essential (should be impossible) is never proposed", () => {
    const r = run(mk({ breakfast: { optional: true, essential: true } }));
    expect(r.skippable).toEqual([]);
  });
  it("cannot-make-it reports the best achievable arrival if every optional task were skipped", () => {
    const tasks = [t("a", "A", 20), t("b", "B", 10, { optional: true }), t("c", "C", 20)];
    const r = recover({ now: iso(7, 45), tasks, leaveAt, arriveBy, journeyMinutes: 25, timeZone: TZ });
    expect(r.plan).toBe("cannot_make_it");
    // 50 minutes of tasks from 07:45 -> ready 08:35 -> arrive 09:00; skipping the 10-minute optional task -> 08:50. Both are after the 08:30 deadline.
    expect(r.arrivalIfProceed.toISOString()).toBe("2026-12-10T09:00:00.000Z");
    expect(r.bestPossibleArrival.toISOString()).toBe("2026-12-10T08:50:00.000Z");
  });
  it("an active task in progress is part of what remains and its progress counts", () => {
    const tasks = mk({ shower: { status: "done" }, dress: { status: "active", startedAt: iso(7, 25) } });
    const r = run(tasks, iso(7, 35)); // dress finished its 10 min exactly now; breakfast + bag remain = 20
    expect(r.remaining.map((x) => x.name)).toEqual(["Dress", "Breakfast", "Pack bag"]);
    expect(r.missed).toEqual([]);                                  // nothing is waiting unstarted behind schedule
    expect(r.leaveIfProceed.toISOString()).toBe("2026-12-10T07:55:00.000Z");
    expect(r.plan).toBe("on_track");
  });
  it("skipped tasks are not 'remaining' and not 'missed'", () => {
    const r = run(mk({ breakfast: { status: "skipped" } }));
    expect(r.remaining.map((x) => x.name)).not.toContain("Breakfast");
    expect(r.missed.map((x) => x.name)).not.toContain("Breakfast");
  });
});

describe("adaptive durations: only suggestions, only with enough evidence", () => {
  const stat = (actualSeconds: number[], over = {}) => ({ taskId: "s", name: "Shower", plannedMinutes: 10, dismissedMinutes: null, actualSeconds, ...over });
  const mins = (...m: number[]) => m.map((x) => x * 60);

  it("the brief's example: 12, 14, 11, 15 is NOT enough evidence yet; a fifth observation makes a suggestion", () => {
    expect(MIN_OBSERVATIONS).toBe(5);
    expect(suggestDurations([stat(mins(12, 14, 11, 15))])).toEqual([]);
    expect(suggestDurations([stat(mins(13, 12, 14, 11, 15))])).toEqual([{ taskId: "s", name: "Shower", plannedMinutes: 10, suggestedMinutes: 13, samples: 5 }]);
  });
  it("uses the median so one odd morning does not skew it", () => {
    expect(suggestDurations([stat(mins(13, 12, 14, 11, 40))])[0]?.suggestedMinutes).toBe(13);
  });
  it("ignores implausible samples (pressed complete instantly / forgot to press complete) when counting evidence", () => {
    expect(plausibleSample(5, 10)).toBe(false);
    expect(plausibleSample(10 * 60 * 4 + 1, 10)).toBe(false);
    expect(plausibleSample(10 * 60, 10)).toBe(true);
    expect(suggestDurations([stat([5, 6, ...mins(13, 14, 12)])])).toEqual([]); // only 3 plausible samples
  });
  it("does not nag about small differences", () => {
    expect(suggestDurations([stat(mins(10, 11, 10, 11, 10))])).toEqual([]);        // 10 vs 10-11
    expect(suggestDurations([stat(mins(11, 12, 11, 12, 11), { plannedMinutes: 10 })])).toEqual([]); // 1-2 min: below 20%/2min thresholds
  });
  it("can suggest SHORTER times too", () => {
    expect(suggestDurations([stat(mins(6, 7, 6, 7, 6), { plannedMinutes: 10 })])[0]?.suggestedMinutes).toBe(6);
  });
  it("a suggestion the person dismissed is not repeated until the evidence changes by 2+ minutes", () => {
    const history = mins(13, 12, 14, 11, 15);
    expect(suggestDurations([stat(history, { dismissedMinutes: 13 })])).toEqual([]);
    expect(suggestDurations([stat(history, { dismissedMinutes: 12 })])).toEqual([]);
    expect(suggestDurations([stat(history, { dismissedMinutes: 10 })])).toHaveLength(1);
  });
  it("only the most recent 10 observations count, biggest change first", () => {
    const many = [...mins(13, 13, 13, 13, 13, 13, 13, 13, 13, 13), ...mins(5, 5, 5, 5, 5, 5)]; // most recent first
    expect(suggestDurations([stat(many)])[0]?.samples).toBe(10);
    const out = suggestDurations([stat(mins(13, 13, 13, 13, 13), { taskId: "a", name: "A" }), stat(mins(20, 20, 20, 20, 20), { taskId: "b", name: "B" })]);
    expect(out.map((x) => x.taskId)).toEqual(["b", "a"]);
  });
});

describe("weekly reliability report", () => {
  // Week of Mon 2026-12-07; today is Thu 2026-12-10; working days Mon-Fri
  const WEEK = "2026-12-07";
  const sess = (date: string, over: Partial<SessionFacts> = {}): SessionFacts => ({
    date, routineCompleted: true, leftOnTime: true, prepSeconds: 40 * 60, estimatedOnTime: true, reportedOnTime: null, corrected: false, tasks: [], ...over,
  });
  const base = { weekStart: WEEK, todayKey: "2026-12-10", workingDays: [1, 2, 3, 4, 5] };

  it("counts scheduled commutes only up to today, and distinguishes estimated from self-reported arrival", () => {
    const r = buildWeeklyReport({ ...base, sessions: [
      sess("2026-12-07", { reportedOnTime: true }), sess("2026-12-08", { leftOnTime: false, estimatedOnTime: false, reportedOnTime: false }),
      sess("2026-12-09", { routineCompleted: false, leftOnTime: null, prepSeconds: null, estimatedOnTime: null }),
    ] });
    expect(r.scheduledCommutes).toBe(4);                                   // Mon-Thu
    expect(r.routinesCompleted).toBe(2);
    expect(r).toMatchObject({ leftOnTime: 1, leaveRecorded: 2 });
    expect(r.estimatedArrivals).toEqual({ onTime: 1, counted: 2 });        // estimates
    expect(r.selfReportedArrivals).toEqual({ onTime: 1, counted: 2 });     // reported by the person: a separate figure
    expect(r.averagePrepMinutes).toBe(40);
  });
  it("working days and weekends: a weekend-only worker sees no scheduled commutes mid-week", () => {
    expect(buildWeeklyReport({ ...base, workingDays: [6, 7], sessions: [] }).scheduledCommutes).toBe(0);
    expect(buildWeeklyReport({ ...base, workingDays: [6, 7], sessions: [] }).summary).toEqual(["No commutes were scheduled so far this week."]);
  });
  it("finds the activities that most often run over (at least twice), with a gentle suggestion", () => {
    const run = (name: string, planned: number, actual: number) => ({ name, plannedSeconds: planned * 60, actualSeconds: actual * 60, status: "done" as const });
    const r = buildWeeklyReport({ ...base, sessions: [
      sess("2026-12-07", { tasks: [run("Shower", 10, 14), run("Dress", 10, 10)] }),
      sess("2026-12-08", { tasks: [run("Shower", 10, 15), run("Dress", 10, 13)] }),
      sess("2026-12-09", { tasks: [run("Shower", 10, 13), run("Dress", 10, 10)] }),
    ] });
    expect(r.mostDelayedActivities).toEqual([{ name: "Shower", times: 3, averageOverrunMinutes: 4 }]); // Dress ran over only once
    expect(r.summary.join(" ")).toMatch(/Shower most often ran over \(about 4 minutes\). If that is normal for you, you can adjust its time\./);
  });
  it("ignores skipped tasks and small overruns when finding delayed activities", () => {
    const r = buildWeeklyReport({ ...base, sessions: [
      sess("2026-12-07", { tasks: [{ name: "Breakfast", plannedSeconds: 600, actualSeconds: null, status: "skipped" }, { name: "Pack", plannedSeconds: 300, actualSeconds: 330, status: "done" }] }),
      sess("2026-12-08", { tasks: [{ name: "Breakfast", plannedSeconds: 600, actualSeconds: null, status: "skipped" }, { name: "Pack", plannedSeconds: 300, actualSeconds: 340, status: "done" }] }),
    ] });
    expect(r.mostDelayedActivities).toEqual([]);
  });
  it("trend compares with last week and needs data from both; it is never invented", () => {
    const prev = buildWeeklyReport({ weekStart: "2026-11-30", todayKey: "2026-12-04", workingDays: [1, 2, 3, 4, 5], sessions: [
      sess("2026-11-30", { leftOnTime: false }), sess("2026-12-01", { leftOnTime: false }), sess("2026-12-02", { leftOnTime: true }), sess("2026-12-03", { leftOnTime: false }),
    ] });
    const better = buildWeeklyReport({ ...base, previous: prev, sessions: [sess("2026-12-07"), sess("2026-12-08"), sess("2026-12-09")] });
    expect(better.trend).toBe("improving");
    expect(better.summary.join(" ")).toMatch(/Nice progress/);
    const worse = buildWeeklyReport({ ...base, previous: { ...prev, leftOnTime: 4, leaveRecorded: 4 }, sessions: [sess("2026-12-07", { leftOnTime: false }), sess("2026-12-08", { leftOnTime: false })] });
    expect(worse.trend).toBe("needs_attention");
    expect(worse.summary.join(" ")).toMatch(/small changes can help/);
    expect(buildWeeklyReport({ ...base, sessions: [sess("2026-12-07"), sess("2026-12-08")] }).trend).toBe("not_enough_data");          // no previous week
    expect(buildWeeklyReport({ ...base, previous: prev, sessions: [sess("2026-12-07")] }).trend).toBe("not_enough_data");                // one day only
  });
  it("tone: never shames", () => {
    const r = buildWeeklyReport({ ...base, sessions: [sess("2026-12-07", { leftOnTime: false, routineCompleted: false })] });
    expect(r.summary.join(" ")).not.toMatch(/fail|bad|poor|late again|should|lazy|worst/i);
  });
  it("records the number of corrected records so the person's fixes are visible", () => {
    expect(buildWeeklyReport({ ...base, sessions: [sess("2026-12-07", { corrected: true }), sess("2026-12-08")] }).correctedRecords).toBe(1);
  });
});

describe("date keys", () => {
  it("weekday, Monday-of and day arithmetic work across month and year boundaries", () => {
    expect(weekdayOfKey("2026-12-10")).toBe(4);   // Thursday
    expect(weekdayOfKey("2026-12-13")).toBe(7);   // Sunday
    expect(mondayOf("2026-12-10")).toBe("2026-12-07");
    expect(mondayOf("2026-12-07")).toBe("2026-12-07");
    expect(mondayOf("2027-01-01")).toBe("2026-12-28");
    expect(addDaysKey("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDaysKey("2026-03-01", -1)).toBe("2026-02-28");
  });
});
