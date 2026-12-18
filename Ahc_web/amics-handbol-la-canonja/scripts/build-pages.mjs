import { appendFile, copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildData, TEAM_CONFIG } from "../worker/index.js";
import { embedPlayerPortraits, readSiteAssets } from "./site-images.mjs";
import { generateLeaguePdfs } from "./league-pdfs.mjs";
import { copyPublishedLeaguePdfs, loadPublishedCalendar, loadPublishedInstagramPost, loadPublishedLeagueDetails, loadWindowsCalendar, validateCalendarSnapshot } from "./published-snapshot.mjs";
import { makeLeagueDetails, mergeBootstrapResults, readBootstrapLeagueDetails, updateFromPrintableCalendars } from "./isquad-export-sync.mjs";
import { mergeCalendarSnapshots, needsClubDetails, resultsCheckTime } from "./calendar-sync.mjs";

const madridClock = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function vespraKickoff(line) {
  const match = /^(DTSTART(?:;TZID=Europe\/Madrid)?):(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(line || "");
  if (!match) return null;
  const [, property, year, month, day, hour, minute, seconds, utc] = match;
  if (utc ? property !== "DTSTART" : property === "DTSTART") return null;
  const date = `${year}-${month}-${day}`;
  const time = `${hour}:${minute}`;
  const parsed = new Date(`${date}T${time}:${seconds}Z`);
  if (!Number.isFinite(+parsed) || !parsed.toISOString().startsWith(`${date}T${time}`)) return null;
  if (!utc) return { date, time };
  const parts = Object.fromEntries(madridClock.formatToParts(parsed).map(({ type, value }) => [type, value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

function readVespraEvents(body) {
  const lines = body.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  if (lines[0] !== "BEGIN:VCALENDAR" || !lines.includes("END:VCALENDAR")) throw new Error("Invalid Vespra calendar");
  const matches = new Map();
  let event;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") event = [];
    else if (line === "END:VEVENT" && event) {
      const id = /^UID:vespra-match-(\d+)@vespra\.app$/.exec(event.find((field) => field.startsWith("UID:")) || "")?.[1];
      if (id) {
        if (matches.has(id)) throw new Error("Repeated Vespra fixture ID");
        const confirmed = event.includes("STATUS:CONFIRMED");
        const kickoff = confirmed && vespraKickoff(event.find((field) => field.startsWith("DTSTART")));
        const summary = confirmed && event.find((field) => field.startsWith("SUMMARY:"));
        const score = summary && /^SUMMARY:\s*(?:🤾\s*)?(.+?)\s+(\d{1,3})[–-](\d{1,3})\s+(.+)$/.exec(summary);
        matches.set(id, { kickoff, score });
      }
      event = null;
    } else if (event) event.push(line);
  }
  if (!matches.size) throw new Error("No recognized Vespra matches");
  return matches;
}

const vespraName = (name) => String(name || "").normalize("NFD").toLowerCase().replace(/[^a-z0-9]/g, "");

function mergeVespraFixture(fixture, match, freshOfficial) {
  if (!match || fixture.state === "suspended") return fixture;
  let updated = fixture;
  if (match.kickoff && !(freshOfficial && fixture.time && !fixture.vespraPreviousSchedule)) {
    updated = { ...updated, ...match.kickoff, vespraPreviousSchedule: fixture.vespraPreviousSchedule ||
      { date: fixture.date || "", time: fixture.time || "" } };
  } else if (!match.kickoff && fixture.vespraPreviousSchedule && fixture.state !== "played") {
    const { vespraPreviousSchedule, ...rest } = fixture;
    updated = { ...rest, date: vespraPreviousSchedule.date, time: "" };
  }
  if (fixture.state === "pending" && match.score) {
    const [, home, homeScore, awayScore, away] = match.score;
    if (vespraName(home) === vespraName(fixture.homeName) && vespraName(away) === vespraName(fixture.awayName)) {
      updated = { ...updated, homeScore, awayScore, state: "played" };
    }
  }
  return updated;
}

async function refreshVespraSchedules(snapshot, recentSince) {
  let checked = 0;
  let timed = 0;
  const teams = await Promise.all(snapshot.teams.map(async (team) => {
    try {
      if (!/^\d+$/.test(String(team.id))) throw new Error("Invalid team ID");
      const response = await fetch(`https://vespra.app/cal/${team.id}.ics`, {
        headers: { accept: "text/calendar" }, signal: AbortSignal.timeout(12000), redirect: "error",
      });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("text/calendar")) {
        throw new Error(`Unexpected calendar response (HTTP ${response.status})`);
      }
      const body = await response.text();
      if (body.length > 512_000) throw new Error("Calendar response is too large");
      const matches = readVespraEvents(body);
      const freshOfficial = Date.parse(team.detailsCheckedAt) >= recentSince;
      const fixtures = team.fixtures.map((fixture) => {
        const match = matches.get(String(fixture.matchId));
        if (match?.kickoff) timed++;
        return mergeVespraFixture(fixture, match, freshOfficial);
      });
      if (!team.fixtures.some(({ matchId }) => matches.has(String(matchId)))) throw new Error("No matching club fixtures");
      const club = new Map(fixtures.filter(({ matchId }) => matchId).map((fixture) => [String(fixture.matchId), fixture]));
      const rounds = team.league.rounds.map((round) => {
        if (!Array.isArray(round.fixtures)) return round;
        const fixtures = round.fixtures.map((fixture) => club.get(String(fixture.matchId)) || fixture);
        const played = fixtures.filter(({ state }) => state === "played").length;
        const total = fixtures.length;
        return { ...round, fixtures, progress: { total, played, pending: total - played, complete: total > 0 && played === total } };
      });
      checked++;
      return { ...team, fixtures, league: { ...team.league, rounds }, vespraCheckedAt: new Date().toISOString() };
    } catch (error) {
      console.warn(`Keeping published schedule for ${team.key}: ${error.message}`);
      return team;
    }
  }));
  console.log(`Vespra: ${checked}/${teams.length} calendars, ${timed} club fixtures with confirmed kickoff times`);
  return checked ? { ...snapshot, teams, generatedAt: new Date().toISOString() } : snapshot;
}

async function addOfficialKickoffs(snapshot) {
  // The competition page verifies both time and hall for this rescheduled fixture.
  // The public subscription provides the kickoff but currently omits halls.
  const verifiedTortosa = { date: "2026-12-19", time: "20:00", venue: "Pavelló Firal de Remolins (Tortosa)" };
  let loaded = 0;
  const teams = await Promise.all(snapshot.teams.map(async (team) => {
    const confirmed = new Map();
    try {
      if (!/^\d+$/.test(String(team.id))) throw new Error("Invalid iSquad team");
      const response = await fetch(`https://balonmano.isquad.es/json/equipo_google_calendar.php?id_equipo=${team.id}`, {
        headers: { accept: "text/calendar" }, signal: AbortSignal.timeout(8000), redirect: "error",
      });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("text/calendar")) throw new Error(`HTTP ${response.status}`);
      const body = (await response.text()).replace(/\r?\n[ \t]/g, "");
      if (!body.startsWith("BEGIN:VCALENDAR") || !body.includes("END:VCALENDAR")) throw new Error("Invalid iSquad calendar");
      for (const [, event] of body.matchAll(/^BEGIN:VEVENT\r?\n([\s\S]*?)^END:VEVENT\r?$/gm)) {
        const id = /^UID:partido-(\d+)@balonmano\.isquad\.es\r?$/m.exec(event)?.[1];
        const kickoff = vespraKickoff(event.split(/\r?\n/).find((field) => field.startsWith("DTSTART")));
        if (id && kickoff) confirmed.set(id, kickoff);
      }
      loaded++;
    } catch (error) {
      console.warn(`Official subscription unavailable for ${team.key}: ${error.message}`);
    }
    const updates = new Map();
    const fixtures = team.fixtures.map((fixture) => {
      if (fixture.state === "suspended") return fixture;
      const id = String(fixture.matchId || "");
      const correctTortosa = id === "1597534" && !fixture.time ? verifiedTortosa : null;
      const kickoff = confirmed.get(id) || correctTortosa;
      if (!kickoff) return fixture;
      const venue = id === "1597534" && kickoff.date === verifiedTortosa.date && kickoff.time === verifiedTortosa.time
        ? verifiedTortosa.venue : kickoff.date !== fixture.date ? "" : fixture.venue;
      const updated = { ...fixture, date: kickoff.date, time: kickoff.time, venue };
      updates.set(id, updated);
      return updated;
    });
    if (!updates.size) return team;
    const rounds = team.league.rounds.map((round) => Array.isArray(round.fixtures)
      ? { ...round, fixtures: round.fixtures.map((fixture) => updates.get(String(fixture.matchId)) || fixture) } : round);
    return { ...team, fixtures, league: { ...team.league, rounds } };
  }));
  console.log(`Official iSquad subscriptions: ${loaded}/${teams.length}`);
  return teams.some((team, index) => team !== snapshot.teams[index])
    ? { ...snapshot, teams, generatedAt: new Date().toISOString() } : snapshot;
}

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const startedAt = Date.now();
const distRoot = resolve(projectRoot, "dist");
if (dirname(distRoot) !== projectRoot || distRoot === projectRoot) {
  throw new Error(`Refusing to write output outside this project: ${distRoot}`);
}

async function fetchLatestInstagramPost() {
  try {
    const response = await fetch("https://www.instagram.com/amicshandbolcanonja/embed/", {
      headers: {
        accept: "text/html,application/xhtml+xml",
        "user-agent": "Mozilla/5.0",
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error("Instagram returned HTTP " + response.status);

    const html = await response.text();
    const mediaIndex = html.indexOf("graphql_media");
    if (mediaIndex < 0) throw new Error("Instagram did not return profile media");
    const media = html.slice(mediaIndex, mediaIndex + 80000)
      .replaceAll(String.fromCharCode(92) + '"', '"');
    const markerIndex = media.indexOf('"shortcode_media":');
    const objectStart = media.indexOf("{", markerIndex);
    if (markerIndex < 0 || objectStart < 0) throw new Error("Instagram did not return a post");

    let depth = 0;
    let inString = false;
    let escaped = false;
    let objectEnd = -1;
    for (let index = objectStart; index < media.length; index += 1) {
      const character = media[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
        continue;
      }
      if (character === '"') inString = true;
      else if (character === "{") depth += 1;
      else if (character === "}") {
        depth -= 1;
        if (depth === 0) {
          objectEnd = index + 1;
          break;
        }
      }
    }
    if (objectEnd < 0) throw new Error("Instagram returned incomplete post data");

    const post = JSON.parse(media.slice(objectStart, objectEnd));
    const shortcode = String(post.shortcode || "");
    if (!/^[A-Za-z0-9_-]+$/.test(shortcode)) throw new Error("Instagram returned an invalid post link");
    const decodeEscapes = (value) => String(value || "")
      .replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16)))
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\\//g, "/")
      .replace(/\\\\/g, "\\");
    const imageUrls = post.edge_sidecar_to_children?.edges
      ?.map((edge) => decodeEscapes(edge?.node?.display_url || edge?.node?.display_resources?.at(-1)?.src || ""))
      .filter(Boolean) || [];
    if (!imageUrls?.length && post.display_url) imageUrls.push(decodeEscapes(post.display_url));
    const caption = decodeEscapes(post.edge_media_to_caption?.edges?.[0]?.node?.text).trim();
    const timestamp = Number(post.taken_at_timestamp);
    const downloadedImages = [];
    let totalImageBytes = 0;
    const images = [];
    for (const [index, imageUrl] of (imageUrls || []).entries()) {
      try {
        const parsedImageUrl = new URL(imageUrl);
        if (parsedImageUrl.protocol !== "https:" || !(parsedImageUrl.hostname === "cdninstagram.com" || parsedImageUrl.hostname.endsWith(".cdninstagram.com"))) {
          throw new Error("Instagram returned an unexpected image host");
        }
        const imageResponse = await fetch(parsedImageUrl, {
          headers: { accept: "image/avif,image/webp,image/*,*/*;q=0.8", "user-agent": "Mozilla/5.0", referer: "https://www.instagram.com/" },
          signal: AbortSignal.timeout(20000),
        });
        const contentType = imageResponse.headers.get("content-type") || "";
        if (!imageResponse.ok || !contentType.startsWith("image/")) throw new Error("Instagram image could not be downloaded");
        const imageBytes = Buffer.from(await imageResponse.arrayBuffer());
        if (imageBytes.length > 15 * 1024 * 1024 || totalImageBytes + imageBytes.length > 50 * 1024 * 1024) {
          throw new Error("Instagram carousel images are too large to snapshot");
        }
        totalImageBytes += imageBytes.length;
        const extension = contentType.includes("webp") ? "webp" : contentType.includes("png") ? "png" : contentType.includes("avif") ? "avif" : contentType.includes("gif") ? "gif" : "jpg";
        const imageFile = `instagram-latest-${index + 1}.${extension}`;
        downloadedImages.push({ imageFile, imageBytes });
        images.push("./images/" + imageFile);
      } catch (error) {
        console.warn(`Could not snapshot Instagram image ${index + 1}: ` + (error instanceof Error ? error.message : String(error)));
        images.push(imageUrl);
      }
    }

    return {
      post: {
        permalink: "https://www.instagram.com/p/" + shortcode + "/",
        caption,
        publishedAt: Number.isFinite(timestamp) ? new Date(timestamp * 1000).toISOString() : "",
        isVideo: Boolean(post.is_video),
        images,
        image: images[0] || "",
      },
      downloadedImages,
    };
  } catch (error) {
    console.warn("Could not resolve the latest Instagram post: " + (error instanceof Error ? error.message : String(error)));
    return { post: { permalink: "", caption: "", publishedAt: "", isVideo: false, images: [], image: "" }, downloadedImages: [] };
  }
}

const [sourcePage, { siteImages, playerPortraits }] = await Promise.all([
  readFile(resolve(projectRoot, "site/index.html"), "utf8"),
  readSiteAssets(projectRoot),
]);
function replaceOnce(source, from, to) {
  const first = source.indexOf(from);
  if (first < 0 || source.indexOf(from, first + from.length) >= 0) {
    throw new Error(`Expected exactly one occurrence of ${JSON.stringify(from)}`);
  }
  return `${source.slice(0, first)}${to}${source.slice(first + from.length)}`;
}

const pageWithRelativeImages = sourcePage.replace(
  /\b(src|srcset)="([^"]*)"/g,
  (_, attribute, value) => `${attribute}="${value.replace(/(^|,\s*)\/images\//g, "$1./images/")}"`,
);
const pageWithSnapshot = replaceOnce(pageWithRelativeImages, '"/api/data"', '"./api/data.json"');
const page = embedPlayerPortraits(replaceOnce(pageWithSnapshot,
  'const liveResultsUrl = "";', 'const liveResultsUrl = "./assets/isquad/isquad-live.mjs";',
), playerPortraits);

const event = process.env.GITHUB_EVENT_NAME;
const allowPublishedFallback = Boolean(event) || process.env.AHC_USE_PUBLISHED_SNAPSHOT === "1";
const expectedTeams = new Set(TEAM_CONFIG.map(({ key }) => key));
let windowsRevision;
if (event === "repository_dispatch") {
  const { client_payload: payload } = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  windowsRevision = payload?.revision;
  if (!/^[a-f0-9]{40}$/.test(windowsRevision || "")) throw new Error("Missing verified iSquad snapshot revision");
}
async function optionalCalendar(label, load) {
  try { return await load(); }
  catch (error) {
    console.warn(`${label}: ${error.message}`);
    return null;
  }
}

const [publicCopy, windowsCalendar, requestedCalendar] = await Promise.all([
  optionalCalendar("Published calendar unavailable", () => loadPublishedCalendar(expectedTeams)),
  event ? optionalCalendar("Club calendar snapshot unavailable", () => loadWindowsCalendar(expectedTeams)) : null,
  windowsRevision ? optionalCalendar("Requested calendar revision unavailable", () => loadWindowsCalendar(expectedTeams, windowsRevision)) : null,
]);
let data = mergeCalendarSnapshots(windowsCalendar, requestedCalendar);
data = mergeCalendarSnapshots(data, publicCopy?.data);
let leagueDetails;

const recentSince = startedAt - 15 * 60 * 1000;
const needsDetails = !data || data.teams.some((team) => needsClubDetails(team, data, recentSince));
if (needsDetails) {
  const live = await optionalCalendar("Live calendars unavailable", async () => {
    const snapshot = await buildData(data);
    validateCalendarSnapshot(snapshot, expectedTeams, { published: true });
    return snapshot;
  });
  data = mergeCalendarSnapshots(data, live);
}
if (!data) throw new Error("No verified iSquad calendar is available");

let hasFullRounds = validateCalendarSnapshot(data, expectedTeams, { published: true });
if (!hasFullRounds) {
  leagueDetails = await optionalCalendar("Published match details unavailable", loadPublishedLeagueDetails);
  if (leagueDetails?.generatedAt !== (data.detailsGeneratedAt || data.generatedAt)) {
    const bootstrap = await readBootstrapLeagueDetails();
    leagueDetails = bootstrap?.generatedAt === (data.detailsGeneratedAt || data.generatedAt) ? bootstrap : null;
  }
}
const restored = await mergeBootstrapResults(data, leagueDetails);
if (restored) data = restored;
const staleResults = new Set(data.teams.filter((team) => resultsCheckTime(team, data) < recentSince).map(({ key }) => key));
if (staleResults.size) {
  try {
    data = await updateFromPrintableCalendars(data, leagueDetails, staleResults);
  } catch (exportError) {
    if (!restored && !allowPublishedFallback && staleResults.size === data.teams.length) {
      throw new Error(`Official printable calendars unavailable: ${exportError.message}`, { cause: exportError });
    }
    console.warn(`Official printable calendars unavailable: ${exportError.message}`);
  }
}
data = await refreshVespraSchedules(data, recentSince);
data = await addOfficialKickoffs(data);
hasFullRounds = validateCalendarSnapshot(data, expectedTeams, { published: true });
if (hasFullRounds) leagueDetails = makeLeagueDetails(data);

let instagramSnapshot = await fetchLatestInstagramPost();
if (!instagramSnapshot.post.permalink || !instagramSnapshot.post.images.length ||
    instagramSnapshot.downloadedImages.length < instagramSnapshot.post.images.length) {
  try {
    const previous = await loadPublishedInstagramPost();
    if (previous && (!instagramSnapshot.post.permalink || previous.downloadedImages.length)) {
      instagramSnapshot = previous;
      console.warn("Reusing the published Instagram post");
    }
  } catch (error) {
    console.warn(`Could not preserve the published Instagram post: ${error.message}`);
  }
}

await rm(distRoot, { recursive: true, force: true });
const imageDirectories = new Set(siteImages.map(({ file }) => dirname(file)));
await Promise.all([
  mkdir(resolve(distRoot, "api"), { recursive: true }),
  ...Array.from(imageDirectories, (directory) => mkdir(resolve(distRoot, "images", directory), { recursive: true })),
]);
const teamsWithAllMatches = data.teams.filter((team) =>
  team.league.rounds.every((round) => Array.isArray(round.fixtures) && Array.isArray(round.byes)),
);
await generateLeaguePdfs({ ...data, teams: teamsWithAllMatches }, distRoot);
if (!hasFullRounds) {
  await copyPublishedLeaguePdfs({ teams: data.teams.filter((team) => !teamsWithAllMatches.includes(team)) }, distRoot);
}

const liveAssets = resolve(distRoot, "assets/isquad");
const pdfJsAssets = resolve(liveAssets, "pdfjs");
const pdfJsPackage = dirname(fileURLToPath(import.meta.resolve("pdfjs-dist/package.json")));
await mkdir(pdfJsAssets, { recursive: true });
await Promise.all([
  writeFile(resolve(distRoot, "index.html"), page, "utf8"),
  writeFile(resolve(distRoot, "api/data.json"), `${JSON.stringify(data)}\n`, "utf8"),
  ...(leagueDetails ? [writeFile(resolve(distRoot, "api/league-details.json"), `${JSON.stringify(leagueDetails)}\n`, "utf8")] : []),
  ...siteImages.map(({ file, bytes }) => writeFile(resolve(distRoot, "images", file), bytes)),
  writeFile(resolve(distRoot, "api/instagram.json"), JSON.stringify(instagramSnapshot.post) + "\n", "utf8"),
  ...instagramSnapshot.downloadedImages.map(({ imageFile, imageBytes }) => writeFile(resolve(distRoot, "images", imageFile), imageBytes)),
  ...["isquad-live.mjs", "isquad-match-results.mjs", "isquad-calendar-pdf.mjs"].map((file) =>
    copyFile(resolve(projectRoot, "scripts", file), resolve(liveAssets, file))),
  ...["pdf.min.mjs", "pdf.worker.min.mjs"].map((file) => copyFile(resolve(pdfJsPackage, "build", file), resolve(pdfJsAssets, file))),
  copyFile(resolve(pdfJsPackage, "LICENSE"), resolve(pdfJsAssets, "LICENSE")),
  cp(resolve(pdfJsPackage, "standard_fonts"), resolve(pdfJsAssets, "standard_fonts"), { recursive: true }),
  writeFile(resolve(distRoot, ".nojekyll"), ""),
]);
console.log(`Built GitHub Pages snapshot in ${distRoot}`);

if (process.env.GITHUB_STEP_SUMMARY) {
  const checkedAt = data.teams.map((team) => resultsCheckTime(team, data));
  const current = checkedAt.filter((time) => time >= recentSince).length;
  const last = Math.max(...checkedAt.filter(Number.isFinite));
  const formatted = new Intl.DateTimeFormat("es-ES", {
    dateStyle: "long", timeStyle: "short", timeZone: "Europe/Madrid",
  }).format(last);
  const lines = [
    "## Sincronización de iSquad",
    "",
    `Equipos con resultados verificados en los últimos 15 minutos: **${current}/${data.teams.length}**.`,
    `Consulta más reciente de la copia publicada: ${formatted} (hora peninsular española).`,
  ];
  if (current < data.teams.length) {
    lines.push("", "Para los equipos sin conexión se conservan los últimos resultados verificados.");
    console.warn(`::warning title=Sincronización iSquad::${current}/${data.teams.length} calendarios verificados en los últimos 15 minutos`);
  }
  await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
}
