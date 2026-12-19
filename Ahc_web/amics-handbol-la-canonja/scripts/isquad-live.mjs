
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
    const cancelled = /^STATUS:CANCELLED\r?$/mi.test(body);
    const start = /^DTSTART:(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z\r?$/m.exec(body);
    if (!start) {
      const day = /^DTSTART;VALUE=DATE:(\d{4})(\d\d)(\d\d)\r?$/m.exec(body);
      if (day) {
        const date = day.slice(1).join("-");
        const valid = new Date(date + "T00:00:00Z");
        if (Number.isFinite(+valid) && valid.toISOString().startsWith(date)) {
          matches.set(id, { date, time: "", cancelled });
        }
      }
      continue;
    }
    const [, y, mo, d, h, min, s] = start;
    const iso = `${y}-${mo}-${d}T${h}:${min}:${s}`;
    const dateTime = new Date(iso + "Z");
    if (!Number.isFinite(+dateTime) || !dateTime.toISOString().startsWith(iso)) continue;
    const parts = Object.fromEntries(madrid.formatToParts(dateTime).map(({ type, value }) => [type, value]));
    const venue = /^LOCATION(?:;[^:\r\n]+)?:([^\r\n]+)\r?$/m.exec(body)?.[1]?.replace(/\\([,;\\])/g, "$1");
    matches.set(id, { date: `${parts.year}-${parts.month}-${parts.day}`, time: cancelled ? "" : `${parts.hour}:${parts.minute}`, venue, cancelled });
  }
  if (!matches.size) throw new Error("No recognized iSquad fixtures");
  return matches;
}

export function mergeOfficialKickoffs(team, ics) {
  const matches = officialSchedules(ics);
  const updated = new Map();
  let covered = 0;
  const fixtures = team.fixtures.map((fixture) => {
    const id = String(fixture.matchId || "");
    if (!matches.has(id)) return fixture;
    covered++;
    const kickoff = matches.get(id);
    if (fixture.state === "played" && (!kickoff.time || kickoff.cancelled)) return fixture;
    if (fixture.state === "suspended" && !kickoff.cancelled && !kickoff.time) return fixture;
    const dateChanged = kickoff.date !== fixture.date;
    const next = {
      ...fixture, date: kickoff.date, time: kickoff.time,
      venue: kickoff.cancelled ? "" : kickoff.venue ?? (dateChanged ? "" : fixture.venue),
      state: kickoff.cancelled ? "suspended" : fixture.state === "suspended" ? "pending" : fixture.state,
    };
    updated.set(id, next);
    return next;
  });
  if (!covered) throw new Error("Official calendar does not cover this team");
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
  const [{ getDocument, GlobalWorkerOptions }, { fetchPrintableTeam }] = await Promise.all([
    import("./pdfjs/pdf.min.mjs"), import("./isquad-match-results.mjs"),
  ]);
  GlobalWorkerOptions.workerSrc = new URL("./pdfjs/pdf.worker.min.mjs", import.meta.url).href;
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

const maxAge = 7 * 86400 * 1000;
const maxBytes = { team: 96_000, league: 450_000 };

function sourceIdentity(team) {
  const url = new URL(team.league?.sourceUrl || team.teamUrl);
  const season = url.searchParams.get("id_temp");
  const phase = team.league?.tournamentId;
  if (url.hostname !== "resultadosbalonmano.isquad.es" ||
      ![team.id, season, phase].every((id) => typeof id !== "undefined" && /^\d+$/.test(String(id)))) {
    throw new Error("Missing federation season or phase");
  }
  return { season, phase, competition: url.searchParams.get("id_competicion") };
}

function cacheKey(team, kind) {
  return `amics-calendar-v2-${kind}-${team.id}`;
}

export function readVerifiedSchedule(team, kind, now = Date.now()) {
  try {
    const { season, phase } = sourceIdentity(team);
    const item = JSON.parse(globalThis.localStorage.getItem(cacheKey(team, kind)));
    const age = now - Date.parse(item?.checkedAt);
    if (item?.season !== season || item?.phase !== phase || !(age >= 0 && age < maxAge) ||
        typeof item?.ics !== "string" || item.ics.length > maxBytes[kind]) return null;
    return item;
  } catch {
    return null;
  }
}

export function saveVerifiedSchedule(team, kind, ics, checkedAt) {
  try {
    if (ics.length > maxBytes[kind]) return;
    const { season, phase } = sourceIdentity(team);
    const previous = readVerifiedSchedule(team, kind);
    if (previous && Date.parse(previous.checkedAt) > Date.parse(checkedAt)) return;
    globalThis.localStorage.setItem(cacheKey(team, kind), JSON.stringify({ season, phase, ics, checkedAt }));
  } catch {
    // The site must still update when local storage is unavailable or full.
  }
}

const windows1252 = new TextDecoder("windows-1252");
const legacyBytes = new Map(Array.from({ length: 256 }, (_, n) =>
  [windows1252.decode(Uint8Array.of(n)), n]));

function nameKey(value) {
  let name = String(value || "").replace(/\\([,;\\])/g, "$1");
  // Some older federation competitions misdecode UTF-8 titles as Windows-1252.
  if (/[ÃÂ]/.test(name) && [...name].every((ch) => legacyBytes.has(ch))) {
    try {
      name = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(name, (ch) => legacyBytes.get(ch)));
    } catch { /* leave valid titles alone */ }
  }
  return name.normalize("NFD").toLowerCase().replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, "");
}

function eventKey(round, home, away) {
  return [Number(round), nameKey(home), nameKey(away)].join("|");
}

export function mergeLeagueKickoffs(team, ics) {
  const group = /\bGrup[o]?\s+([A-Z0-9]+)\s*$/i.exec(team.league?.label || "")?.[1]?.toUpperCase();
  if (!group) throw new Error("Missing official group");
  const unfolded = ics.replace(/\r?\n[ \t]/g, "");
  if (!unfolded.startsWith("BEGIN:VCALENDAR") || !/^END:VCALENDAR\r?$/m.test(unfolded)) {
    throw new Error("Invalid federation competition calendar");
  }
  const matches = new Map();
  let groupEvents = 0;
  for (const [, event] of unfolded.matchAll(/^BEGIN:VEVENT\r?\n([\s\S]*?)^END:VEVENT\r?$/gm)) {
    const title = /^SUMMARY:Grup[o]?\s+([A-Z0-9]+)\s*-\s*J(\d+)\s*-\s*(.*?)\s+vs\s+([^\r\n]+)\r?$/mi.exec(event);
    if (!title || title[1].toUpperCase() !== group) continue;
    groupEvents++;
    const key = eventKey(title[2], title[3], title[4]);
    if (matches.has(key)) { matches.set(key, null); continue; }
    const start = /^DTSTART;TZID=Europe\/Madrid:(\d{4})(\d\d)(\d\d)T([01]\d|2[0-3])([0-5]\d)[0-5]\d\r?$/m.exec(event);
    const cancelled = /^STATUS:CANCELLED\r?$/mi.test(event);
    const date = start && `${start[1]}-${start[2]}-${start[3]}`;
    const time = start && `${start[4]}:${start[5]}`;
    const validDate = date && new Date(date + "T00:00:00Z");
    matches.set(key, !cancelled && time && time !== "00:00" &&
      Number.isFinite(+validDate) && validDate.toISOString().startsWith(date) ? { date, time } : null);
  }
  if (!groupEvents) throw new Error("Official group absent from the competition calendar");
  const clubFixtureIds = new Set(team.fixtures.map((f) => String(f.matchId || "")).filter(Boolean));
  const clubFixtureKeys = new Set(team.fixtures.map((f) => eventKey(f.round, f.homeName, f.awayName)));
  const rounds = team.league.rounds.map((round) => {
    if (!Array.isArray(round.fixtures)) return round;
    const keys = round.fixtures.map((f) => eventKey(round.number, f.homeName, f.awayName));
    const duplicates = new Set(keys.filter((key, index) => keys.indexOf(key) !== index));
    return { ...round, fixtures: round.fixtures.map((f, index) => {
      const key = keys[index];
      const kickoff = matches.get(key);
      if (!kickoff || duplicates.has(key) || clubFixtureIds.has(String(f.matchId || "")) ||
          clubFixtureKeys.has(key) || String(f.homeId) === String(team.id) || String(f.awayId) === String(team.id) ||
          f.state === "played" || f.state === "suspended") return f;
      return { ...f, ...kickoff, venue: kickoff.date === f.date ? f.venue : "" };
    }) };
  });
  return { ...team, league: { ...team.league, rounds } };
}

async function fetchLeagueKickoffs(team) {
  const { competition } = sourceIdentity(team);
  if (!/^\d+$/.test(competition || "")) throw new Error("Missing official competition");
  const url = new URL("https://balonmano.isquad.es/json/competicion_google_calendar.php");
  url.searchParams.set("id_competicion", competition);
  const response = await fetch(url, { signal: AbortSignal.timeout(10000), cache: "no-cache" });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("text/calendar")) {
    throw new Error("Could not read the official competition calendar");
  }
  const body = await response.text();
  if (body.length > maxBytes.league) throw new Error("Competition calendar too large");
  return body;
}

export async function refreshTeamResults(team, detailsGeneratedAt, onSchedule = () => {}) {
  let base = team;
  let schedule = readVerifiedSchedule(team, "team");
  let league = readVerifiedSchedule(team, "league");
  let scheduleError = schedule ? new Error("Refreshing stored schedule") : null;
  function compose() {
    let output = base;
    // The optional competition feed can never change the club's own fixtures.
    try { if (league) output = mergeLeagueKickoffs(output, league.ics); } catch { /* keep last baseline */ }
    if (schedule) {
      try {
        output = { ...mergeOfficialKickoffs(output, schedule.ics), scheduleCheckedAt: schedule.checkedAt };
      } catch {
        // Even a cached feed must still match the active snapshot.
      }
    }
    return output;
  }
  const notify = () => onSchedule(compose(), scheduleError);
  if (schedule || league) notify();
  const scheduleRequest = fetchOfficialKickoffs(team).then((ics) => {
    mergeOfficialKickoffs(team, ics);
    const checkedAt = new Date().toISOString();
    saveVerifiedSchedule(team, "team", ics, checkedAt);
    schedule = { ics, checkedAt };
    scheduleError = null;
    notify();
  }).catch((error) => {
    scheduleError = error;
    notify();
  });
  const leagueRequest = fetchLeagueKickoffs(team).then((ics) => {
    mergeLeagueKickoffs(team, ics);
    const checkedAt = new Date().toISOString();
    saveVerifiedSchedule(team, "league", ics, checkedAt);
    league = { ics, checkedAt };
    notify();
  }).catch(() => {});
  const resultsRequest = refreshPrintableResults(team, detailsGeneratedAt).then((newBase) => {
    base = newBase;
    notify();
  }).catch(() => {});
  await Promise.all([scheduleRequest, leagueRequest, resultsRequest]);
  return compose();
}
