import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeOfficialKickoffs } from "../scripts/isquad-live.mjs";

const fixture = { matchId: "1597534", date: "2026-12-20", time: "16:00", state: "pending", venue: "Old venue" };
const team = (row = fixture) => ({ fixtures: [row], league: { rounds: [{ fixtures: [row] }] } });
function ics(start, status = "", id = fixture.matchId) {
  return ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:partido-" + id + "@balonmano.isquad.es",
    start, ...(status ? ["STATUS:" + status] : []), "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
}

test("official kickoff overrides a stale date and converts UTC to Madrid", () => {
  const result = mergeOfficialKickoffs(team(), ics("DTSTART:20261219T190000Z"));
  assert.deepEqual(result.fixtures[0], { ...fixture, date: "2026-12-19", time: "20:00", venue: "" });
  assert.equal(result.league.rounds[0].fixtures[0], result.fixtures[0]);
});

test("date without kickoff updates the date but does not publish an invented time", () => {
  const result = mergeOfficialKickoffs(team(), ics("DTSTART;VALUE=DATE:20261226"));
  assert.deepEqual(result.fixtures[0], { ...fixture, date: "2026-12-26", time: "", venue: "" });
});

test("cancellation clears a stale time and venue; new confirmed kickoff restores match", () => {
  const result = mergeOfficialKickoffs(team(), ics("DTSTART;VALUE=DATE:20261226", "CANCELLED"));
  assert.deepEqual(result.fixtures[0], { ...fixture, date: "2026-12-26", time: "", venue: "", state: "suspended" });
  const restored = mergeOfficialKickoffs(result, ics("DTSTART:20261226T170000Z", "CONFIRMED"));
  assert.equal(restored.fixtures[0].state, "pending");
  assert.equal(restored.fixtures[0].time, "18:00");
});

test("an ambiguous or invalid feed never replaces stored information", () => {
  assert.throws(() => mergeOfficialKickoffs(team(), "<html>Unavailable</html>"));
  assert.throws(() => mergeOfficialKickoffs(team(), ics("DTSTART:20261219T190000Z", "", "7")));
  assert.throws(() => mergeOfficialKickoffs(team(), ics("DTSTART;VALUE=DATE:20260230")));
});

test("a missing or cancelled schedule does not remove a played result", () => {
  const played = { ...fixture, state: "played", homeScore: "31", awayScore: "28" };
  assert.equal(mergeOfficialKickoffs(team(played), ics("DTSTART;VALUE=DATE:20261226", "CANCELLED")).fixtures[0], played);
});

import { mergeLeagueKickoffs, readVerifiedSchedule, saveVerifiedSchedule, refreshTeamResults } from "../scripts/isquad-live.mjs";

const opponent = {
  matchId: "55", round: 12, date: "2026-12-19", time: "",
  homeName: "H.C. Vallag", awayName: "Club Handbol Sant Llorenç B", state: "pending", venue: "Old venue",
};
const groupTeam = {
  id: 222243,
  fixtures: [{ ...fixture, round: 12, homeName: "Tortosa", awayName: "Amics H.C." }],
  league: { label: "PRIMERA FASE - Grup B", tournamentId: "1038562",
    sourceUrl: "https://resultadosbalonmano.isquad.es/calendario.php?id_competicion=211808&id_temp=2627",
    rounds: [{number: 12, fixtures: [opponent]}] },
};
const comp = (...items) => ["BEGIN:VCALENDAR", ...items.flatMap(([title, date]) =>
  ["BEGIN:VEVENT", "SUMMARY:" + title,"DTSTART;TZID=Europe/Madrid:" + date, "END:VEVENT"]), "END:VCALENDAR", ""].join("\r\n");
const groupMatch = "Grup B - J12 - H.C. VALLAG vs CLUB HANDBOL SANT LLORENÃ‡ B";

test("the competition feed updates an exact pairing in its group and round", () => {
  const update = mergeLeagueKickoffs(groupTeam, comp(
    [groupMatch, "20261220T190000"],
    ["Grup A - J12 - H.C. VALLAG vs CLUB HANDBOL SANT LLORENÇ B", "20261220T130000"]));
  assert.deepEqual(update.league.rounds[0].fixtures[0], { ...opponent, date: "2026-12-20", time: "19:00", venue: "" });
  assert.equal(update.fixtures, groupTeam.fixtures);
});

test("ambiguous matches, midnight placeholders, and reversed teams are not used", () => {
  for (const feed of [
    comp([groupMatch, "20261220T190000"], [groupMatch, "20261220T170000"]),
    comp([groupMatch, "20261220T000000"]),
    comp(["Grup B - J12 - CLUB HANDBOL SANT LLORENÇ B vs H.C. VALLAG", "20261220T170000"]),
  ]) assert.equal(mergeLeagueKickoffs(groupTeam, feed).league.rounds[0].fixtures[0], opponent);
});

test("a verified cache survives reloads but cannot carry over to another phase", () => {
  const records = new Map();
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, value: { getItem: (key) => records.get(key), setItem: (key, value) => records.set(key, value) },
  });
  try {
    const checkedAt = new Date().toISOString();
    const body = ics("DTSTART:20261219T190000Z");
    saveVerifiedSchedule(groupTeam, "team", body, checkedAt);
    const cached = readVerifiedSchedule(groupTeam, "team");
    assert.equal(cached.checkedAt, checkedAt);
    assert.equal(mergeOfficialKickoffs(groupTeam, cached.ics).fixtures[0].time, "20:00");
    assert.equal(readVerifiedSchedule(groupTeam, "team", Date.now() + 8 * 86400 * 1000), null);
    assert.equal(readVerifiedSchedule({ ...groupTeam, league: {...groupTeam.league, tournamentId:"7654321"} }, "team"), null);
  } finally {
    if (prior) Object.defineProperty(globalThis, "localStorage", prior);
    else delete globalThis.localStorage;
  }
});

test("a fresh page retains both verified calendars when the federation goes offline", async () => {
  const priorStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const priorFetch = globalThis.fetch;
  const records = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, value: { getItem: (key) => records.get(key), setItem: (key, value) => records.set(key, value) },
  });
  let offline = false;
  globalThis.fetch = async (url) => new Response(
    url.pathname.endsWith("/competicion_google_calendar.php")
      ? comp([groupMatch, "20261220T190000"])
      : ics("DTSTART:20261219T190000Z"),
    { status: offline ? 503 : 200, headers: { "content-type": "text/calendar" } });
  try {
    const initial = await refreshTeamResults(groupTeam, "");
    assert.equal(initial.fixtures[0].time, "20:00");
    assert.equal(initial.league.rounds[0].fixtures[0].time, "19:00");
    offline = true;
    const stale = JSON.parse(JSON.stringify(groupTeam));
    const seen = [];
    const fallback = await refreshTeamResults(stale, "", (data, error) => seen.push([data, error]));
    assert.equal(fallback.fixtures[0].time, "20:00");
    assert.equal(fallback.league.rounds[0].fixtures[0].time, "19:00");
    assert.equal(fallback.scheduleCheckedAt, initial.scheduleCheckedAt);
    assert.ok(seen.at(-1)[1] instanceof Error);
  } finally {
    globalThis.fetch = priorFetch;
    if (priorStorage) Object.defineProperty(globalThis, "localStorage", priorStorage);
    else delete globalThis.localStorage;
  }
});
