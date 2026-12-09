import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TEAM_CONFIG } from "../worker/index.js";
import { syncPublicPortal } from "./isquad-portal.mjs";
import { makeLeagueDetails, updateFromPrintableCalendars } from "./isquad-export-sync.mjs";
import { loadPublishedCalendar, loadPublishedLeagueDetails, validateCalendarSnapshot } from "./published-snapshot.mjs";
import { mergeCalendarSnapshots, resultsCheckTime } from "./calendar-sync.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const runtime = resolve(project, "tmp/isquad-windows");
const bare = resolve(runtime, "feed.git");
const dispatchState = resolve(runtime, "last-dispatched.txt");
const remote = "https://github.com/amicshandbolcanonja/amicshandbollacanonja.git";
const feedBranch = "refs/heads/isquad-data";
const expected = new Set(TEAM_CONFIG.map(({ key }) => key));
const startedAt = new Date().toISOString();
const heartbeatMs = 30 * 60 * 1000;

function git(args, input) {
  return execFileSync("git", args, {
    cwd: project, windowsHide: true, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    timeout: 60000, maxBuffer: 3 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
  }).trim();
}

function feedGit(args, input) {
  return git(["--git-dir", bare, ...args], input);
}

function priorFeed() {
  const branch = git(["ls-remote", "--refs", remote, feedBranch]);
  if (!branch) return { revision: "", data: null };
  feedGit(["fetch", "--no-tags", remote, feedBranch]);
  const revision = feedGit(["rev-parse", "FETCH_HEAD"]);
  try {
    const data = JSON.parse(feedGit(["show", `${revision}:calendar.json`]));
    validateCalendarSnapshot(data, expected);
    return { revision, data };
  } catch (error) {
    console.warn(`The club feed needs to be restored: ${error.message}`);
    return { revision, data: null };
  }
}

function calendarContent(data) {
  const dates = new Set([
    "generatedAt", "detailsGeneratedAt", "resultsCheckedAt", "detailsCheckedAt", "standingsCheckedAt",
    "rosterCheckedAt", "scorersCheckedAt", "windowsSyncStartedAt", "progress", "pdfUrls",
  ]);
  return JSON.stringify(data, (key, value) => dates.has(key) ? undefined : value);
}

function publishCalendar(data, parent) {
  const blob = feedGit(["hash-object", "-w", "--stdin"], JSON.stringify(data) + "\n");
  const tree = feedGit(["mktree"], `100644 blob ${blob}\tcalendar.json\n`);
  const name = git(["config", "--get", "user.name"]);
  const email = git(["config", "--get", "user.email"]);
  const revision = feedGit([
    "-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit-tree", tree,
    ...(parent ? ["-p", parent] : []), "-m", "Update verified iSquad calendar",
  ]);
  feedGit(["push", remote, `${revision}:${feedBranch}`]);
  return revision;
}

async function dispatch(revision) {
  const alreadySent = await readFile(dispatchState, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (alreadySent.trim() === revision) return;
  let credential;
  try {
    credential = git(["credential", "fill"],
      "protocol=https\nhost=github.com\npath=amicshandbolcanonja/amicshandbollacanonja.git\n\n");
  } catch {
    throw new Error("GitHub credentials are unavailable for the Pages deployment");
  }
  const password = credential.split(/\r?\n/).find((line) => line.startsWith("password="))?.slice(9);
  if (!password) throw new Error("GitHub credentials are unavailable for the Pages deployment");
  const response = await fetch("https://api.github.com/repos/amicshandbolcanonja/amicshandbollacanonja/dispatches", {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${password}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ event_type: "isquad-calendar-updated", client_payload: { revision } }),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (response.status !== 204) throw new Error(`GitHub rejected the Pages deployment event (HTTP ${response.status})`);
  await writeFile(dispatchState, revision + "\n");
  console.log(`Requested the GitHub Pages deployment of ${revision.slice(0, 7)}`);
}

async function run() {
  await mkdir(runtime, { recursive: true });
  feedGit(["init", "--bare", "--quiet"]);
  const { revision, data: local } = priorFeed();
  const published = await loadPublishedCalendar(expected).catch((error) => {
    if (!local) throw error;
    console.warn(`Published calendar unavailable: ${error.message}`);
    return null;
  });
  const previous = mergeCalendarSnapshots(local, published?.data);
  let data = previous;
  try {
    data = await syncPublicPortal(previous);
  } catch (error) {
    console.warn(`Public iSquad portal unavailable: ${error.message}`);
  }
  const missed = new Set(data.teams.filter((team) => resultsCheckTime(team, data) < Date.parse(startedAt)).map(({ key }) => key));
  if (missed.size) {
    const fullRounds = validateCalendarSnapshot(data, expected, { published: true });
    const details = fullRounds ? makeLeagueDetails(data) : await loadPublishedLeagueDetails().catch(() => null);
    try {
      data = await updateFromPrintableCalendars(data, details, missed);
    } catch (error) {
      if (missed.size === data.teams.length) {
        if (local) await dispatch(revision);
        throw error;
      }
      console.warn(`Keeping unverified groups from the last snapshot: ${error.message}`);
    }
  }
  validateCalendarSnapshot(data, expected);
  data.windowsSyncStartedAt = startedAt;
  const unchanged = local && calendarContent(local) === calendarContent(data);
  const feedFresh = local && Date.now() - Date.parse(local.generatedAt) < heartbeatMs;
  const latest = unchanged && feedFresh ? revision : publishCalendar(data, revision);
  if (latest === revision) console.log("The official calendar has no new changes");
  else console.log(`Published the official calendar snapshot ${latest.slice(0, 7)}`);
  await dispatch(latest);
}

console.log(`iSquad sync started at ${startedAt}`);
try {
  await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
