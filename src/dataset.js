// Loads data/questions.txt into [{ id, game, text, samples: { common, rare, invalid } }]
const fs = require("fs");
const path = require("path");

function loadDataset() {
  const raw = fs.readFileSync(path.join(__dirname, "..", "data", "questions.txt"), "utf8");
  const games = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || (t.startsWith("#") && !t.startsWith("## "))) continue;
    if (t.startsWith("## ")) { games.push([]); continue; }
    const [text, common, rare, invalid] = t.split("|").map((s) => s.trim());
    const g = games.length;
    const q = games[g - 1].length + 1;
    games[g - 1].push({
      id: `g${String(g).padStart(2, "0")}q${q}`,
      game: g,
      text,
      samples: { common, rare, invalid },
    });
  }
  return games;
}

module.exports = { loadDataset };
