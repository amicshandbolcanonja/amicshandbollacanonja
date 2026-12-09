import { mergeTournament } from "./isquad-match-results.mjs";

const checkGroups = [
  ["standingsCheckedAt", ["standings"]],
  ["rosterCheckedAt", ["players", "guests", "staff", "rosterAvailable"]],
  ["scorersCheckedAt", ["scorers", "topScorers", "scorersAvailable", "scorersUrl"]],
];

export function resultsCheckTime(team, snapshot) {
  return Date.parse(team.resultsCheckedAt || snapshot.generatedAt) || 0;
}

function detailsCheckTime(team, snapshot) {
  const legacy = !snapshot.windowsSyncStartedAt && (!snapshot.sourceMode || snapshot.sourceMode === "isquad-printable");
  return Date.parse(team.detailsCheckedAt || (legacy && (snapshot.detailsGeneratedAt || snapshot.generatedAt))) || 0;
}

function groupCheckTime(team, snapshot, field) {
  const legacy = !snapshot.sourceMode && !snapshot.windowsSyncStartedAt;
  return Date.parse(team[field] || (legacy && snapshot.generatedAt)) || 0;
}

export function needsClubDetails(team, snapshot, since) {
  return detailsCheckTime(team, snapshot) < since || checkGroups.some(([field]) =>
    (field !== "scorersCheckedAt" || Boolean(team.scorersUrl)) && groupCheckTime(team, snapshot, field) < since);
}

function fullRounds(team) {
  return team.league.rounds.every((round) => Array.isArray(round.fixtures) && Array.isArray(round.byes));
}

function stampLegacyChecks(team, snapshot) {
  const checks = {
    resultsCheckedAt: resultsCheckTime(team, snapshot),
    detailsCheckedAt: detailsCheckTime(team, snapshot),
    ...Object.fromEntries(checkGroups.map(([field]) => [field, groupCheckTime(team, snapshot, field)])),
  };
  const inherited = Object.entries(checks).filter(([field, time]) => !team[field] && time);
  if (!inherited.length) return team;
  return { ...team, ...Object.fromEntries(inherited.map(([field, time]) => [field, new Date(time).toISOString()])) };
}

function mergeTeam(previous, before, candidate, after) {
  const newerDetails = detailsCheckTime(after, candidate) > detailsCheckTime(before, previous);
  if (String(before.league.tournamentId) !== String(after.league.tournamentId)) return newerDetails ? after : before;

  const preferCandidate = newerDetails || (detailsCheckTime(after, candidate) === detailsCheckTime(before, previous) &&
    fullRounds(after) && !fullRounds(before));
  const [detailTeam, detailsSnapshot, resultTeam, resultsSnapshot] = preferCandidate
    ? [after, candidate, before, previous]
    : [before, previous, after, candidate];
  let team = detailTeam;
  const resultTime = resultsCheckTime(resultTeam, resultsSnapshot);
  if (resultTime > resultsCheckTime(detailTeam, detailsSnapshot) && fullRounds(resultTeam)) {
    try {
      const merged = mergeTournament(detailTeam, resultTeam.league, undefined, resultTeam.league.printableUrl);
      team = { ...merged, resultsCheckedAt: new Date(resultTime).toISOString() };
    } catch (error) {
      console.warn(`Keeping the complete calendar for ${team.key}: ${error.message}`);
    }
  }
  for (const [field, properties] of checkGroups) {
    const time = groupCheckTime(resultTeam, resultsSnapshot, field);
    if (time <= groupCheckTime(detailTeam, detailsSnapshot, field)) continue;
    team = { ...team, ...Object.fromEntries(properties.map((property) => [property, resultTeam[property]])),
      [field]: new Date(time).toISOString() };
  }
  return team;
}

export function mergeCalendarSnapshots(previous, candidate) {
  if (!previous) return candidate;
  if (!candidate) return previous;
  const byKey = new Map(candidate.teams.map((team) => [team.key, stampLegacyChecks(team, candidate)]));
  const teams = previous.teams.map((team) => mergeTeam(previous, stampLegacyChecks(team, previous), candidate, byKey.get(team.key)));
  if (teams.every((team, index) => team === previous.teams[index])) return previous;
  const latest = Date.parse(candidate.generatedAt) >= Date.parse(previous.generatedAt) ? candidate : previous;
  const detailsTime = Math.max(...teams.map((team) => Date.parse(team.detailsCheckedAt) || 0),
    Date.parse(previous.detailsGeneratedAt || previous.generatedAt) || 0,
    Date.parse(candidate.detailsGeneratedAt || candidate.generatedAt) || 0);
  return { ...latest, teams, generatedAt: new Date().toISOString(), detailsGeneratedAt: new Date(detailsTime).toISOString() };
}
