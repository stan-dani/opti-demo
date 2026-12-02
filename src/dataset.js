// Loads data/questions.txt into [{ id, game, text, samples: { common, rare, invalid, synonym?, unlisted? } }]
const fs = require("fs");
const path = require("path");

function loadDataset() {
  const raw = fs.readFileSync(path.join(__dirname, "..", "data", "questions.txt"), "utf8");
  const games = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || (t.startsWith("#") && !t.startsWith("## "))) continue;
    if (t.startsWith("## ")) { games.push([]); continue; }
    const [text, common, rare, invalid, synonym, unlisted] = t.split("|").map((s) => s.trim());
    const g = games.length;
    const q = games[g - 1].length + 1;
    games[g - 1].push({
      id: `g${String(g).padStart(2, "0")}q${q}`,
      game: g,
      text,
      samples: { common, rare, invalid, ...(synonym && synonym !== "-" && { synonym }), ...(unlisted && unlisted !== "-" && { unlisted }) },
    });
  }
  return games;
}

module.exports = { loadDataset };
