import { getDocument, GlobalWorkerOptions } from "./pdfjs/pdf.min.mjs";
import { fetchPrintableTeam } from "./isquad-match-results.mjs";

GlobalWorkerOptions.workerSrc = new URL("./pdfjs/pdf.worker.min.mjs", import.meta.url).href;
const standardFontDataUrl = new URL("./pdfjs/standard_fonts/", import.meta.url).href;

const madrid = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function officialSchedules(ics) {
  const unfolded = ics.replace(/\r?\n[ \t]/g, "");
  if (!unfolded.startsWith("BEGIN:VCALENDAR") || !unfolded.includes("END:VCALENDAR")) throw new Error("Invalid iSquad subscription");
  const matches = new Map();
  for (const [, body] of unfolded.matchAll(/^BEGIN:VEVENT\r?\n([\s\S]*?)^END:VEVENT\r?$/gm)) {
    const id = /^UID:partido-(\d+)@balonmano\.isquad\.es\r?$/m.exec(body)?.[1];
    if (!id) continue;
    if (matches.has(id)) throw new Error("Repeated iSquad match");
    const start = /^DTSTART:(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z\r?$/m.exec(body);
    if (!start) {
      if (/^DTSTART;VALUE=DATE:\d{8}\r?$/m.test(body)) matches.set(id, null);
      continue;
    }
    const [, y, mo, d, h, min, s] = start;
    const iso = `${y}-${mo}-${d}T${h}:${min}:${s}`;
    const dateTime = new Date(iso + "Z");
    if (!Number.isFinite(+dateTime) || !dateTime.toISOString().startsWith(iso)) continue;
    const parts = Object.fromEntries(madrid.formatToParts(dateTime).map(({ type, value }) => [type, value]));
    const venue = /^LOCATION(?:;[^:\r\n]+)?:([^\r\n]+)\r?$/m.exec(body)?.[1]?.replace(/\\([,;\\])/g, "$1");
    matches.set(id, { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, venue });
  }
  if (!matches.size) throw new Error("No recognized iSquad fixtures");
  return matches;
}

export function mergeOfficialKickoffs(team, ics) {
  const matches = officialSchedules(ics);
  const updated = new Map();
  const fixtures = team.fixtures.map((fixture) => {
    const id = String(fixture.matchId || "");
    if (!matches.has(id) || fixture.state === "suspended") return fixture;
    const kickoff = matches.get(id);
    if (!kickoff && (fixture.state === "played" || !fixture.time)) return fixture;
    const next = kickoff
      ? { ...fixture, date: kickoff.date, time: kickoff.time,
        venue: kickoff.venue ?? (kickoff.date === fixture.date ? fixture.venue : "") }
      : { ...fixture, time: "" };
    updated.set(id, next);
    return next;
  });
  if (!updated.size) return team;
  return { ...team, fixtures, league: { ...team.league, rounds: team.league.rounds.map((round) =>
    Array.isArray(round.fixtures) ? { ...round,
      fixtures: round.fixtures.map((fixture) => updated.get(String(fixture.matchId)) || fixture) } : round) } };
}

async function fetchOfficialKickoffs(team) {
  const id = String(team.id);
  if (!/^\d+$/.test(id)) throw new Error("Invalid iSquad team");
  const url = new URL("https://balonmano.isquad.es/json/equipo_google_calendar.php");
  url.searchParams.set("id_equipo", id);
  const response = await fetch(url, { signal: AbortSignal.timeout(10000), cache: "no-cache" });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("text/calendar")) {
    throw new Error("Could not read the official iSquad calendar");
  }
  return response.text();
}

async function refreshPrintableResults(team, detailsGeneratedAt) {
  let supplemental;
  if (team.league.rounds.some((round) => !Array.isArray(round.fixtures))) {
    try {
      const url = new URL("../../api/league-details.json", import.meta.url);
      const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (response.ok) {
        const details = await response.json();
        if (details.generatedAt === detailsGeneratedAt) supplemental = details.teams?.[team.key];
      }
    } catch {
      // The official PDF can still update results without the published details.
    }
  }
  return fetchPrintableTeam(team, supplemental, getDocument, standardFontDataUrl);
}

export async function refreshTeamResults(team, detailsGeneratedAt) {
  const [results, official] = await Promise.allSettled([
    refreshPrintableResults(team, detailsGeneratedAt),
    fetchOfficialKickoffs(team),
  ]);
  if (official.status === "fulfilled") {
    return mergeOfficialKickoffs(results.status === "fulfilled" ? results.value : team, official.value);
  }
  if (results.status === "fulfilled") return results.value;
  throw results.reason;
}
