import { getDocument, GlobalWorkerOptions } from "./pdfjs/pdf.min.mjs";
import { fetchPrintableTeam } from "./isquad-match-results.mjs";

GlobalWorkerOptions.workerSrc = new URL("./pdfjs/pdf.worker.min.mjs", import.meta.url).href;
const standardFontDataUrl = new URL("./pdfjs/standard_fonts/", import.meta.url).href;

export async function refreshTeamResults(team, detailsGeneratedAt) {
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
