import { setTimeout as sleep } from "node:timers/promises";

const portal = "https://resultadosbalonmano.isquad.es/maqueta/";
const dataUrl = new URL("json/beta.php", portal).href;
const documentOrigin = "https://balonmano.isquad.es";
const text = (value) => typeof value === "string" ? value.trim() : "";
const id = (value) => /^[1-9]\d{0,14}$/.test(String(value)) ? String(value) : "";

function badge(value) {
  const url = new URL(text(value) || "/", documentOrigin);
  return url.origin === documentOrigin && /^\/images\/afiliacion_clubs\/\d+\//.test(url.pathname) ? url.href : "";
}

function acta(value, matchId, state) {
  if (!value || state !== "played") return "";
  const url = new URL(value, documentOrigin);
  return url.origin === documentOrigin && /^\/(?:balonmano_)?acta_completa_pdf\.php$/.test(url.pathname) &&
    url.searchParams.get("id_partido") === matchId && [...url.searchParams].length === 1 ? url.href : "";
}

function dateOnly(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return "";
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : "";
}

function normalizeFixture(match) {
  const matchId = id(match.id);
  const homeId = id(match.l?.id);
  const awayId = id(match.v?.id);
  const homeName = text(match.l?.n);
  const awayName = text(match.v?.n);
  if (!matchId || !homeId || !awayId || homeId === awayId || !homeName || !awayName) {
    throw new Error("An official match is missing its identity");
  }
  const status = text(match.estado).toLowerCase();
  const state = /cancel|suspend|aplaz|anul/.test(status) ? "suspended" :
    /^(final|finalizado|terminado)$/.test(status) ? "played" : "pending";
  const score = (value) => state === "played" && /^\d{1,3}$/.test(String(value)) ? String(value) : "";
  const homeScore = score(match.gl);
  const awayScore = score(match.gv);
  if (state === "played" && (!homeScore || !awayScore)) throw new Error(`Official final match ${matchId} has no score`);
  const scheduled = text(match.fecha);
  const date = dateOnly(scheduled.slice(0, 10));
  const time = scheduled.slice(11, 16);
  return {
    matchId, homeId, awayId, homeName, awayName, homeScore, awayScore, state,
    homeBadgeUrl: badge(match.l.e), awayBadgeUrl: badge(match.v.e),
    date, time: date && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) && (time !== "00:00" || Number(match.confirmada) === 1) ? time : "",
    venue: text(match.campo),
    round: Number(match.j),
    actaUrl: acta(match.acta, matchId, state),
  };
}

function normalizeStandings(payload, participants, team, tournament) {
  if (!Array.isArray(payload?.filas) || !payload.filas.length) return null;
  const rows = payload.filas.map((entry) => {
    const teamId = id(entry.id_equipo);
    const name = participants.get(teamId);
    if (!name || id(entry.id_torneo) !== tournament) return null;
    return {
      position: Number(entry.posicion), name, isClub: teamId === String(team.id),
      points: Number(entry.puntos), played: Number(entry.jugados), wins: Number(entry.ganados),
      draws: Number(entry.empatados), losses: Number(entry.perdidos), goalsFor: Number(entry.goles_a_favor),
      goalsAgainst: Number(entry.goles_en_contra), goalDifference: Number(entry.diferencia_goles),
    };
  });
  if (rows.some((row) => !row || !Number.isSafeInteger(row.position) || row.position < 1 ||
      Object.values(row).some((value) => typeof value === "number" && !Number.isSafeInteger(value)))) return null;
  return rows.some((row) => row.isClub) ? rows : null;
}

export function mergePortalTournament(team, calendar, classification, checkedAt) {
  const tournament = id(team.league.tournamentId);
  const size = Number(calendar?.jornadas);
  if (!tournament || !Array.isArray(calendar?.partidos) || !Number.isSafeInteger(size) || size < 1 || size > 100) {
    throw new Error(`Invalid calendar for ${team.key}`);
  }
  const rounds = Array.from({ length: size }, (_, index) => ({ number: index + 1, date: "", fixtures: [], byes: [] }));
  const participants = new Map();
  const clubFixtures = [];
  const matches = new Set();
  for (const match of calendar.partidos) {
    const round = rounds[Number(match.j) - 1];
    if (id(match.torneo) !== tournament || !round) throw new Error(`Unexpected tournament or round for ${team.key}`);
    const fixture = normalizeFixture(match);
    if (matches.has(fixture.matchId)) throw new Error(`Duplicate official match ${fixture.matchId}`);
    matches.add(fixture.matchId);
    participants.set(fixture.homeId, fixture.homeName);
    participants.set(fixture.awayId, fixture.awayName);
    const date = text(match.fj).split("-").reverse().join("-");
    round.date ||= dateOnly(date);
    round.fixtures.push(fixture);
    if (fixture.homeId === String(team.id) || fixture.awayId === String(team.id)) clubFixtures.push(fixture);
  }
  if (!clubFixtures.length || rounds.some((round) => !round.fixtures.length)) {
    throw new Error(`Incomplete tournament for ${team.key}`);
  }
  if (participants.size % 2 === 1) {
    for (const round of rounds) {
      const playing = new Set(round.fixtures.flatMap(({ homeId, awayId }) => [homeId, awayId]));
      if (playing.size === participants.size - 1) {
        round.byes = [...participants].filter(([teamId]) => !playing.has(teamId)).map(([, name]) => name);
      }
    }
  }
  const first = calendar.partidos[0];
  const label = [text(first.fase), text(first.grupo)].filter(Boolean).join(" - ");
  const standings = normalizeStandings(classification, participants, team, tournament);
  return {
    ...team,
    clubLabel: participants.get(String(team.id)),
    league: { ...team.league, tournamentId: tournament, label, rounds },
    fixtures: clubFixtures,
    standings: standings || team.standings,
    resultsCheckedAt: checkedAt,
    detailsCheckedAt: checkedAt,
    ...(standings ? { standingsCheckedAt: checkedAt } : {}),
  };
}

function readPortalResponse(page, tournament, type, timeout, teamId) {
  return page.waitForResponse((response) => {
    const request = response.request();
    if (response.url() !== dataUrl || request.method() !== "POST") return false;
    const params = new URLSearchParams(request.postData());
    return params.get("tipo") === type && params.get("id") === tournament && (!teamId || params.get("team") === teamId);
  }, { timeout });
}

function navigatePortal(page, team, view) {
  return page.goto(portalPage(team, view), { waitUntil: "domcontentloaded", timeout: 15000 }).then((response) => {
    if (response && !response.ok()) throw new PortalResponseError(response.status());
  });
}

class PortalResponseError extends Error {
  constructor(status) {
    super(`iSquad portal returned HTTP ${status}`);
    this.limited = status === 403 || status === 429;
  }
}

function portalPage(team, view) {
  const state = new URLSearchParams({
    v: view, t: "17", am: "0", s: "1", se: "0", temp: "2627", id: team.league.tournamentId,
  });
  if (view === "equipo") state.set("team", team.id);
  return `${portal}#${state}`;
}

function mergePublicRoster(team, payload, checkedAt) {
  const { jugadores, invitados, tecnicos } = payload || {};
  if (![jugadores, invitados, tecnicos].every(Array.isArray) || !jugadores.length) return team;
  const active = (entry) => !entry.baja || entry.baja === "0";
  const names = (entries) => [...new Set(entries.filter(active).map((entry) => text(entry.n)).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, "ca"));
  const members = jugadores.filter((entry) => !/^invitad[oa]$/i.test(text(entry.rol)));
  const guests = names([...invitados, ...jugadores.filter((entry) => /^invitad[oa]$/i.test(text(entry.rol)))]);
  const staff = tecnicos.filter(active).map((entry) => ({ name: text(entry.n), role: text(entry.rol) }))
    .filter(({ name, role }) => name && role);
  return { ...team, players: names(members), guests, staff, rosterAvailable: true, rosterCheckedAt: checkedAt };
}

function mergePublicScorers(team, payload, checkedAt) {
  if (!Array.isArray(payload) || !payload.length) return team;
  const scorers = payload.filter((entry) => id(entry.eq) === String(team.id))
    .map((entry) => ({ name: text(entry.n), goals: Number(entry.g) }))
    .filter(({ name, goals }) => name && Number.isSafeInteger(goals) && goals > 0);
  if (!scorers.length) return team;
  const maximum = Math.max(...scorers.map(({ goals }) => goals));
  return { ...team, scorers, topScorers: scorers.filter(({ goals }) => goals === maximum).map(({ name }) => name),
    scorersAvailable: true, scorersUrl: portalPage(team, "goleadoras"), scorersCheckedAt: checkedAt };
}

export async function syncPublicPortal(previous, { headless = false } = {}) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch(headless
    ? { headless: true }
    : { channel: "msedge", headless: false, args: ["--start-minimized"] });
  let updated = 0;
  let limited = false;
  const teams = [];
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    for (const team of previous.teams) {
      let result = team;
      if (!limited) {
        const tournament = id(team.league.tournamentId);
        try {
          const [calendar, classification] = await Promise.all([
            readPortalResponse(page, tournament, "torneo", 15000),
            readPortalResponse(page, tournament, "clasificacion", 9000).catch(() => null),
            navigatePortal(page, team, "jornada"),
          ]);
          if (!calendar.ok()) throw new PortalResponseError(calendar.status());
          limited = classification?.status() === 429 || classification?.status() === 403;
          const standings = classification?.ok() ? await classification.json().catch(() => null) : null;
          result = mergePortalTournament(team, await calendar.json(), standings, new Date().toISOString());
          updated++;
        } catch (error) {
          limited ||= error.limited === true;
          console.warn(`${team.key}: ${error.message.split("\n")[0]}`);
        }
        if (!limited && result !== team) {
          await sleep(900);
          try {
            const [roster] = await Promise.all([
              readPortalResponse(page, tournament, "plantilla", 12000, String(team.id)),
              navigatePortal(page, team, "equipo"),
            ]);
            limited = roster.status() === 429 || roster.status() === 403;
            if (roster.ok()) result = mergePublicRoster(result, await roster.json(), new Date().toISOString());
            if (!limited && team.key === "senior-masculi") {
              await sleep(900);
              const scorerPage = await context.newPage();
              try {
                const [scorers] = await Promise.all([
                  readPortalResponse(scorerPage, tournament, "goleadores", 12000),
                  navigatePortal(scorerPage, team, "goleadoras"),
                ]);
                limited = scorers.status() === 429 || scorers.status() === 403;
                if (scorers.ok()) result = mergePublicScorers(result, await scorers.json(), new Date().toISOString());
              } finally {
                await scorerPage.close();
              }
            }
          } catch (error) {
            limited ||= error.limited === true;
            console.warn(`${team.key} public team details: ${error.message.split("\n")[0]}`);
          }
        }
        if (!limited) await sleep(900);
      }
      teams.push(result.resultsCheckedAt ? result : { ...result, resultsCheckedAt: previous.generatedAt });
    }
  } finally {
    await browser.close();
  }
  if (!updated) throw new Error("No official calendar could be read from the public iSquad portal");
  const generatedAt = new Date().toISOString();
  console.log(`Read ${updated}/${teams.length} calendars, including public match documents and standings where available`);
  const { windowsSyncStartedAt, ...snapshot } = previous;
  return { ...snapshot, teams, generatedAt, detailsGeneratedAt: generatedAt, sourceMode: "isquad-portal" };
}
