import { appendFile, copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildData, TEAM_CONFIG } from "../worker/index.js";
import { embedPlayerPortraits, readSiteAssets } from "./site-images.mjs";
import { generateLeaguePdfs } from "./league-pdfs.mjs";
import { copyPublishedLeaguePdfs, loadPublishedCalendar, loadPublishedInstagramPost, loadPublishedLeagueDetails, loadWindowsCalendar, validateCalendarSnapshot } from "./published-snapshot.mjs";
import { makeLeagueDetails, mergeBootstrapResults, readBootstrapLeagueDetails, updateFromPrintableCalendars } from "./isquad-export-sync.mjs";
import { mergeCalendarSnapshots, needsClubDetails, resultsCheckTime } from "./calendar-sync.mjs";
import { syncPublicPortal } from "./isquad-portal.mjs";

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
if (process.env.GITHUB_ACTIONS === "true" && data && (event === "workflow_dispatch" || data.teams.some((team) =>
  resultsCheckTime(team, data) < recentSince || needsClubDetails(team, data, recentSince)))) {
  const portal = await optionalCalendar("Public iSquad portal unavailable in GitHub Actions", async () => {
    const snapshot = await syncPublicPortal(data, { headless: true });
    validateCalendarSnapshot(snapshot, expectedTeams, { published: true });
    return snapshot;
  });
  data = mergeCalendarSnapshots(data, portal);
}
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
  const verifiedInRun = checkedAt.filter((time) => time >= startedAt).length;
  const last = Math.max(...checkedAt.filter(Number.isFinite));
  const formatted = new Intl.DateTimeFormat("es-ES", {
    dateStyle: "long", timeStyle: "short", timeZone: "Europe/Madrid",
  }).format(last);
  const lines = [
    "## Sincronización de iSquad",
    "",
    `Equipos con resultados verificados en los últimos 15 minutos: **${current}/${data.teams.length}**.`,
    `Equipos con resultados verificados durante esta ejecución: **${verifiedInRun}/${data.teams.length}**.`,
    `Consulta más reciente de la copia publicada: ${formatted} (hora peninsular española).`,
  ];
  if (current < data.teams.length) {
    lines.push("", "Para los equipos sin conexión se conservan los últimos resultados verificados.");
    console.warn(`::warning title=Sincronización iSquad::${current}/${data.teams.length} calendarios verificados en los últimos 15 minutos`);
  }
  await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
}
