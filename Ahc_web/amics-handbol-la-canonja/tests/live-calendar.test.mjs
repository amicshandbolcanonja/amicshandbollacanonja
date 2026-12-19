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
