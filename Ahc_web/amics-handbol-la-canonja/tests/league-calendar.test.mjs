import assert from "node:assert/strict";
import test from "node:test";
import { parseLeagueCalendar } from "../worker/index.js";
import { createLeagueRoundPdf, roundProgress } from "../scripts/league-pdfs.mjs";
import { mergeTournament } from "../scripts/isquad-match-results.mjs";
import { mergePortalTournament } from "../scripts/isquad-portal.mjs";
import { mergeCalendarSnapshots } from "../scripts/calendar-sync.mjs";
import { PDFDocument } from "pdf-lib";

const heading = (number, date = "18-10-2026") => `<tr class="second-table-info"><td><i-t>JORNADA</i-t> ${number} (${date})</td></tr>`;
const row = (home, away, score = " - ", date = "18/10/2026", state = "") => `<tr data-estado="${state}"><td><div class="nombres-equipos"><a href="equipo.php?id_equipo=${home}">CLUB ${home}</a> - <a href="equipo.php?id_equipo=${away}">CLUB ${away}</a></div></td><td class="marcador"><span>${score}</span></td><td class="fecha"><div>${date}</div><div>18:30</div></td><td class="lugar">Pavelló municipal</td></tr>`;

test("the public portal only exposes an official acta for a finished match", () => {
  const team = { key: "senior-masculi", id: "222243", league: { tournamentId: "1038562" }, standings: [] };
  const fixture = {
    id: 1597517, torneo: 1038562, j: 1, fecha: "2026-11-28 18:30:00", fj: "29-11-2026",
    l: { id: 222243, n: "AMICS H.C." }, v: { id: 201923, n: "CLUB HANDBOL SANT JUST" },
    estado: "Finalizado", gl: 33, gv: 29, campo: "Poliesportiu municipal",
    acta: "https://balonmano.isquad.es/acta_completa_pdf.php?id_partido=1597517",
  };
  const next = {
    ...fixture, id: 1597518, j: 2, estado: "Pendiente", gl: 0, gv: 0, fecha: "2026-12-13 00:00:00",
    acta: "https://balonmano.isquad.es/acta_completa_pdf.php?id_partido=1597518",
  };
  const calendar = { jornadas: 2, partidos: [fixture, next] };
  const result = mergePortalTournament(team, calendar, null, "2026-12-01T13:00:00.000Z");
  assert.equal(result.fixtures[0].actaUrl, fixture.acta);
  assert.equal(result.fixtures[0].time, "18:30");
  assert.equal(result.fixtures[1].actaUrl, "");
  assert.equal(result.fixtures[1].homeScore, "");
  assert.equal(result.fixtures[1].time, "");
  const mismatchedActa = mergePortalTournament(team, { jornadas: 1, partidos: [{ ...fixture, acta: next.acta }] }, null, "2026-12-01T13:00:00.000Z");
  assert.equal(mismatchedActa.fixtures[0].actaUrl, "");
});

test("keeps every club and the official round when a match is postponed", () => {
  const rounds = parseLeagueCalendar(heading(2, "04-10-2026") + row("1", "2", "", "25/10/2026") + row("3", "4", "31 - 29") + heading(3) + row("1", "3", "25 - 24") + row("2", "4"));
  assert.deepEqual(rounds.map((round) => round.number), [2, 3]);
  assert.equal(rounds[0].fixtures.length, 2);
  assert.equal(rounds[0].fixtures[0].round, 2);
  assert.equal(rounds[0].fixtures[0].date, "2026-10-25");
  assert.equal(rounds[0].date, "2026-10-04");
  assert.deepEqual(roundProgress(rounds[0]), { total: 2, played: 1, pending: 1, complete: false });
});

test("detects byes omitted by iSquad in a complete odd-sized group", () => {
  const rounds = parseLeagueCalendar(heading(1) + row("1", "2") + row("3", "4") + heading(2) + row("5", "1") + row("2", "3"));
  assert.deepEqual(rounds[0].byes, ["CLUB 5"]);
  assert.deepEqual(rounds[1].byes, ["CLUB 4"]);
});

test("explicit byes need no date cell and duplicate match rows are ignored", () => {
  const bye = '<tr><td><div class="nombres-equipos"><a href="equipo.php?id_equipo=5">CLUB 5</a> - DESCANSA</div></td></tr>';
  const rounds = parseLeagueCalendar(heading(1) + row("1", "2") + row("1", "2") + bye);
  assert.equal(rounds[0].fixtures.length, 1);
  assert.deepEqual(rounds[0].byes, ["CLUB 5"]);
});

test("a round becomes complete only after every result has been published", () => {
  const round = parseLeagueCalendar(heading(4) + row("1", "2", "30 - 29") + row("3", "4", "", "", "Aplazado"))[0];
  assert.equal(round.fixtures[1].state, "suspended");
  assert.equal(round.fixtures[1].date, "");
  assert.equal(roundProgress(round).complete, false);
  round.fixtures[1] = { ...round.fixtures[1], state: "played", homeScore: "0", awayScore: "0" };
  assert.deepEqual(roundProgress(round), { total: 2, played: 2, pending: 0, complete: true });
});

test("an unconfirmed 0-0 is pending, while an explicit final 0-0 is complete", () => {
  const round = parseLeagueCalendar(heading(4) + row("1", "2", "0 - 0") + row("3", "4", "0 - 0", "18/10/2026", "Finalizado"))[0];
  assert.equal(round.fixtures[0].state, "pending");
  assert.equal(round.fixtures[1].state, "played");
  assert.equal(roundProgress(round).played, 1);
});

test("an official venue swap moves team identities and discards the previous venue and time", () => {
  const previous = {
    round: 10, homeId: "204225", homeName: "CHE-SANTS B", homeBadgeUrl: "sants.jpg",
    awayId: "222242", awayName: "AMICS H.C.", awayBadgeUrl: "amics.jpg",
    date: "2026-11-29", time: "18:30", venue: "Espanya Industrial",
    state: "pending", homeScore: "", awayScore: "", actaUrl: "",
  };
  const team = {
    key: "senior-femeni", clubLabel: "AMICS H.C.", standings: [],
    fixtures: [previous], league: { rounds: [{ number: 10, fixtures: [previous] }] },
  };
  const official = { rounds: [{ number: 10, byes: [], fixtures: [
    { homeName: "AMICS H.C.", awayName: "CHE-SANTS B", homeScore: "", awayScore: "" },
  ] }] };
  const updated = mergeTournament(team, official);
  assert.deepEqual(updated.fixtures, [{
    ...previous,
    homeId: "222242", homeName: "AMICS H.C.", homeBadgeUrl: "amics.jpg",
    awayId: "204225", awayName: "CHE-SANTS B", awayBadgeUrl: "sants.jpg",
    date: "", time: "", venue: "",
  }]);
  assert.deepEqual(updated.league.rounds[0].fixtures, updated.fixtures);
});

test("a newly published result keeps newer venue, standings and roster data from the club feed", () => {
  const first = "2026-12-01T10:00:00Z";
  const second = "2026-12-01T10:15:00Z";
  const third = "2026-12-01T10:30:00Z";
  const fixture = { homeName: "CLUB 1", awayName: "CLUB 2", homeId: "1", awayId: "2", round: 1 };
  const makeTeam = (match, resultsCheckedAt, detailsCheckedAt, players, rosterCheckedAt) => ({
    key: "senior-masculi", clubLabel: "CLUB 1", standings: [{ name: "CLUB 1", isClub: true }],
    standingsCheckedAt: detailsCheckedAt, rosterCheckedAt, players, fixtures: [match], resultsCheckedAt, detailsCheckedAt,
    league: { tournamentId: "1038562", rounds: [{ number: 1, fixtures: [match], byes: [] }] },
  });
  const club = makeTeam({ ...fixture, venue: "Nou pavelló", time: "16:00", state: "pending" }, second, second, ["Júlia"], second);
  const actaUrl = "https://balonmano.isquad.es/acta_completa_pdf.php?id_partido=42";
  const published = makeTeam({ ...fixture, venue: "Antic pavelló", homeScore: "0", awayScore: "0", state: "played", actaUrl },
    third, first, ["Maria"], first);
  const resultSnapshot = { generatedAt: third, teams: [published] };
  const clubSnapshot = { generatedAt: second, teams: [club] };
  for (const [before, after] of [[clubSnapshot, resultSnapshot], [resultSnapshot, clubSnapshot]]) {
    const [merged] = mergeCalendarSnapshots(before, after).teams;
    assert.equal(merged.fixtures[0].venue, "Nou pavelló");
    assert.equal(merged.fixtures[0].time, "16:00");
    assert.equal(merged.fixtures[0].state, "played");
    assert.equal(merged.fixtures[0].actaUrl, actaUrl);
    assert.deepEqual(merged.players, ["Júlia"]);
    assert.equal(Date.parse(merged.resultsCheckedAt), Date.parse(third));
    assert.equal(merged.standingsCheckedAt, second);
  }
});

test("PDF generation paginates long names and records the publication time", async () => {
  const fixtures = Array.from({ length: 24 }, (_, index) => ({ homeName: `CLUB HANDBOL SANT JOAN DESPÍ ${index} / nom molt llarg per comprovar la paginació`, awayName: "AMICS H.C. / C.E. TORTOSA - CHMLN - SERVEIS LEGALS ENA SCCL", venue: "Pavelló Municipal de Sant Salvador Tarragona, carrer Stadium 12", date: "2026-10-18", time: "18:30", state: index % 2 ? "pending" : "played", homeScore: index % 2 ? "" : "31", awayScore: index % 2 ? "" : "30" }));
  const data = { club: "Amics Handbol La Canonja", season: "2026/27", generatedAt: "2026-10-19T10:15:00Z" };
  const team = { nameCa: "Sènior masculí", nameEs: "Sénior masculino", competitionCa: "Segona Catalana", competitionEs: "Segunda Catalana", league: { tournamentId: "123", label: "PRIMERA FASE - Grup B", sourceUrl: "https://resultadosbalonmano.isquad.es/calendario.php?id=123" } };
  for (const language of ["ca", "es"]) {
    const bytes = await createLeagueRoundPdf(data, team, { number: 4, fixtures, byes: ["CLUB 25"] }, language);
    assert.equal(Buffer.from(bytes).subarray(0, 5).toString(), "%PDF-");
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    assert.ok(pdf.getPageCount() >= 3);
    assert.equal(pdf.getModificationDate().toISOString(), data.generatedAt.replace("Z", ".000Z"));
    assert.match(pdf.getTitle(), /Jornada 04/);
  }
});
