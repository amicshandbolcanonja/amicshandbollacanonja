import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { fetchPrintableTeam, mergeTournament, wasPlayed } from "./isquad-match-results.mjs";

const bootstrapDetails = new URL("./data/league-details-2026-11-04.json", import.meta.url);
const bootstrapResults = new URL("./data/league-results-2026-12-01.json", import.meta.url);
const standardFontDataUrl = fileURLToPath(new URL("./standard_fonts/", import.meta.resolve("pdfjs-dist/package.json"))).replaceAll("\\", "/");
const unreachableHostErrors = new Set(["UND_ERR_CONNECT_TIMEOUT", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ECONNREFUSED"]);

function connectionCode(error) {
  return error.cause?.code || error.cause?.errors?.[0]?.code || "";
}

export function makeLeagueDetails(data) {
  return {
    generatedAt: data.detailsGeneratedAt || data.generatedAt,
    teams: Object.fromEntries(data.teams.map((team) => [
      team.key,
      Object.fromEntries(team.league.rounds.map((round) => [
        round.number,
        round.fixtures.filter(({ date, time, venue }) => date || time || venue)
          .map(({ homeName, awayName, date, time, venue }) => ({ homeName, awayName, date, time, venue })),
      ])),
    ])),
  };
}

export async function readBootstrapLeagueDetails() {
  try { return JSON.parse(await readFile(bootstrapDetails, "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

export async function mergeBootstrapResults(previous, knownDetails) {
  const { teams: saved } = JSON.parse(await readFile(bootstrapResults, "utf8"));
  const detailsGeneratedAt = previous.detailsGeneratedAt || previous.generatedAt;
  const supplemental = knownDetails?.generatedAt === detailsGeneratedAt ? knownDetails.teams : null;
  let updated = 0;
  const teams = previous.teams.map((team) => {
    const candidate = saved[team.key];
    const checkedAt = team.resultsCheckedAt || previous.generatedAt;
    const retained = { ...team, resultsCheckedAt: checkedAt };
    if (!candidate || candidate.tournamentId !== team.league.tournamentId || !(Date.parse(candidate.checkedAt) > Date.parse(checkedAt))) {
      return retained;
    }
    try {
      const merged = mergeTournament(team, candidate, supplemental?.[team.key], team.league.printableUrl);
      updated++;
      return { ...merged, resultsCheckedAt: candidate.checkedAt };
    } catch (error) {
      console.warn(`Keeping published results for ${team.key}: ${error.message}`);
      return retained;
    }
  });
  if (!updated) return null;
  console.log(`Restored verified iSquad results for ${updated}/${teams.length} teams`);
  return { ...previous, teams, generatedAt: new Date().toISOString(), detailsGeneratedAt, sourceMode: "isquad-printable" };
}

export async function updateFromPrintableCalendars(previous, knownDetails, selected = new Set(previous.teams.map(({ key }) => key))) {
  const candidates = previous.teams.filter(({ key }) => selected.has(key));
  if (!candidates.length) return previous;
  const detailsGeneratedAt = previous.detailsGeneratedAt || previous.generatedAt;
  const supplemental = knownDetails?.generatedAt === detailsGeneratedAt ? knownDetails.teams : null;
  const failures = [];
  const updated = new Map();
  for (let offset = 0; offset < candidates.length; offset += 3) {
    const batch = candidates.slice(offset, offset + 3);
    const results = await Promise.allSettled(batch.map((team) =>
      fetchPrintableTeam(team, supplemental?.[team.key], getDocument, standardFontDataUrl),
    ));
    if (offset === 0 && results.every((result) =>
      result.status === "rejected" && unreachableHostErrors.has(connectionCode(result.reason)),
    )) {
      const codes = [...new Set(results.map(({ reason }) => connectionCode(reason)))];
      throw new Error(`The iSquad PDF host was unreachable for the first ${batch.length} tournaments (${codes.join(", ")})`);
    }
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") {
        updated.set(result.value.key, result.value);
      } else {
        const team = batch[index];
        const code = connectionCode(result.reason);
        failures.push(`${team.key}: ${result.reason.message}${code ? ` (${code})` : ""}`);
      }
    }
  }
  if (!updated.size) throw new Error(failures.join(" | "));
  if (failures.length) console.warn(`Keeping published results for ${failures.join(" | ")}`);
  const matches = [...updated.values()].flatMap((team) => team.league.rounds).flatMap((round) => round.fixtures);
  const teams = previous.teams.map((team) => updated.get(team.key) ||
    { ...team, resultsCheckedAt: team.resultsCheckedAt || previous.generatedAt });
  console.log(`Imported ${updated.size}/${candidates.length} official iSquad PDFs: ${matches.length} matches, ${matches.filter(wasPlayed).length} results`);
  return { ...previous, teams, generatedAt: new Date().toISOString(), detailsGeneratedAt, sourceMode: "isquad-printable" };
}
