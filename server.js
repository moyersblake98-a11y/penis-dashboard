const express = require("express");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");

const app = express();
const PORT = 3000;

const PUBLIC_DIR = path.join(__dirname, "public");
const CACHE_DIR = path.join(__dirname, "cache");

if (!fs.existsSync(CACHE_DIR)) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

app.use(express.static(PUBLIC_DIR));

function convertIP(ip) {
  if (!Number.isFinite(ip)) return 0;
  const whole = Math.floor(ip);
  const decimal = +(ip - whole).toFixed(1);

  if (decimal === 0.1) return whole + 1 / 3;
  if (decimal === 0.2) return whole + 2 / 3;
  return ip;
}

function calculatePenis(stats, decision = "") {
  const ip = convertIP(stats.ip);
  if (!ip || !stats.pitches) return null;

  const strikeDecimal = stats.strikes / stats.pitches;
  const efficiency = Math.max(-3, Math.min(3, 15 - stats.pitches / ip));

  let score =
    1.5 * strikeDecimal +
    stats.k -
    (stats.bb + stats.hbp) -
    0.5 * stats.h -
    stats.er +
    efficiency +
    2;

  if (stats.h === 0) score += 2.5;
  if (ip >= 9) score += 1.5;
  if (stats.er === 0) score += 1.5;
  if (ip >= 9 && stats.h === 0 && stats.bb === 0 && stats.hbp === 0) score += 5;

  if (decision === "W") score += 1;
  if (decision === "L") score -= 1;

  return score;
}

function insertTop25(results, entry) {
  results.push(entry);
  results.sort((a, b) => b.score - a.score);
  if (results.length > 25) results.pop();
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 P.E.N.I.S Dashboard"
    }
  });
  if (!res.ok) {
    throw new Error(`Fetch failed ${res.status} for ${url}`);
  }
  return res.json();
}

async function runWithConcurrency(items, limit, worker) {
  const results = [];
  let index = 0;

  async function runner() {
    while (index < items.length) {
      const currentIndex = index++;
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => runner());
  await Promise.all(runners);
  return results;
}

function getStarterFromTeamBoxscore(teamBox) {
  if (!teamBox || !Array.isArray(teamBox.pitchers) || teamBox.pitchers.length === 0) return null;
  const starterId = teamBox.pitchers[0];
  return teamBox.players?.[`ID${starterId}`] || null;
}

function buildStarterEntry(starter, teamName, date) {
  if (!starter?.stats?.pitching) return null;

  const s = starter.stats.pitching;
  if (!s.inningsPitched || s.inningsPitched === "0.0") return null;

  const stats = {
    ip: parseFloat(s.inningsPitched),
    h: s.hits || 0,
    er: s.earnedRuns || 0,
    bb: s.baseOnBalls || 0,
    k: s.strikeOuts || 0,
    pitches: s.numberOfPitches || 0,
    strikes: s.strikes || 0,
    hbp: s.hitBatsmen || 0
  };

  const decision = s.decision || "";
  const score = calculatePenis(stats, decision);
  if (score === null) return null;

  return {
    name: starter.person.fullName,
    team: teamName,
    date,
    score,
    vag: score < 1,
    stats
  };
}

async function getLeaderboardForDate(date) {
  const schedUrl = `https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=${date}`;
  const sched = await fetchJson(schedUrl);
  const games = sched.dates?.[0]?.games || [];
  if (!games.length) return [];

  const gameResults = await runWithConcurrency(games, 12, async (game) => {
    try {
      const feed = await fetchJson(`https://statsapi.mlb.com/api/v1.1/game/${game.gamePk}/feed/live`);
      const teams = feed.liveData?.boxscore?.teams;
      if (!teams) return [];

      const out = [];
      for (const side of ["home", "away"]) {
        const teamBox = teams[side];
        const starter = getStarterFromTeamBoxscore(teamBox);
        const entry = buildStarterEntry(starter, teamBox?.team?.name || "", date);
        if (entry) out.push(entry);
      }
      return out;
    } catch {
      return [];
    }
  });

  return gameResults.flat().sort((a, b) => b.score - a.score);
}

async function buildHistoryForYear(year, onProgress) {
  const cacheFile = path.join(CACHE_DIR, `penis_${year}.json`);

  if (fs.existsSync(cacheFile)) {
    const cached = JSON.parse(await fsp.readFile(cacheFile, "utf8"));
    return { cached: true, results: cached };
  }

  const startDate = `${year}-03-20`;
  const endDate = `${year}-10-05`;

  const scheduleUrl =
    `https://statsapi.mlb.com/api/v1/schedule?sportId=1&startDate=${startDate}&endDate=${endDate}&gameType=R`;

  const schedule = await fetchJson(scheduleUrl);

  const games = [];
  for (const d of schedule.dates || []) {
    for (const g of d.games || []) {
      games.push({ gamePk: g.gamePk, date: d.date });
    }
  }

  const top25 = [];
  let completed = 0;
  const total = games.length;

  await runWithConcurrency(games, 16, async ({ gamePk, date }) => {
    try {
      const feed = await fetchJson(`https://statsapi.mlb.com/api/v1.1/game/${gamePk}/feed/live`);
      const teams = feed.liveData?.boxscore?.teams;
      if (teams) {
        for (const side of ["home", "away"]) {
          const teamBox = teams[side];
          const starter = getStarterFromTeamBoxscore(teamBox);
          const entry = buildStarterEntry(starter, teamBox?.team?.name || "", date);
          if (entry) insertTop25(top25, entry);
        }
      }
    } catch {
      // skip bad games
    } finally {
      completed += 1;
      if (onProgress) onProgress({ completed, total, percent: Math.floor((completed / total) * 100) });
    }
  });

  top25.sort((a, b) => b.score - a.score);
  await fsp.writeFile(cacheFile, JSON.stringify(top25, null, 2), "utf8");

  return { cached: false, results: top25 };
}

// progress store for history jobs
const historyJobs = new Map();

app.get("/api/leaderboard", async (req, res) => {
  try {
    const { date } = req.query;
    if (!date) return res.status(400).json({ error: "Missing date" });

    const results = await getLeaderboardForDate(date);
    res.json({ results });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to load leaderboard" });
  }
});

app.get("/api/history", async (req, res) => {
  try {
    const year = String(req.query.year || "").trim();
    if (!/^\d{4}$/.test(year)) {
      return res.status(400).json({ error: "Enter a valid year like 2024" });
    }

    if (historyJobs.has(year)) {
      return res.json({ status: "running" });
    }

    const cacheFile = path.join(CACHE_DIR, `penis_${year}.json`);
    if (fs.existsSync(cacheFile)) {
      const results = JSON.parse(await fsp.readFile(cacheFile, "utf8"));
      return res.json({ status: "done", cached: true, results });
    }

    historyJobs.set(year, { completed: 0, total: 1, percent: 0, done: false });

    buildHistoryForYear(year, (p) => {
      historyJobs.set(year, { ...p, done: false });
    })
      .then(({ results }) => {
        historyJobs.set(year, {
          completed: 1,
          total: 1,
          percent: 100,
          done: true,
          results
        });
      })
      .catch((err) => {
        historyJobs.set(year, {
          completed: 1,
          total: 1,
          percent: 100,
          done: true,
          error: err.message || "Failed"
        });
      });

    res.json({ status: "started" });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to start history load" });
  }
});

app.get("/api/history-progress", async (req, res) => {
  const year = String(req.query.year || "").trim();
  if (!year) return res.status(400).json({ error: "Missing year" });

  const cacheFile = path.join(CACHE_DIR, `penis_${year}.json`);
  if (fs.existsSync(cacheFile)) {
    const results = JSON.parse(await fsp.readFile(cacheFile, "utf8"));
    return res.json({ done: true, percent: 100, results, cached: true });
  }

  const job = historyJobs.get(year);
  if (!job) return res.json({ done: false, percent: 0 });

  if (job.done) {
    if (job.error) return res.json({ done: true, error: job.error });
    return res.json({ done: true, percent: 100, results: job.results || [] });
  }

  return res.json({
    done: false,
    completed: job.completed,
    total: job.total,
    percent: job.percent
  });
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
