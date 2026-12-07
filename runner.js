const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const { execSync } = require("child_process");

const githubToken = process.env.GITHUB_TOKEN;
// Kept for compatibility: the blog workflow still passes ollama-api-key.
// Local Ollama needs no key, so it is accepted but not used.
const ollamaKey = process.env.OLLAMA_API_KEY;

// Local Ollama by default; override with OLLAMA_HOST / OLLAMA_MODEL if needed.
const ollamaHost = (process.env.OLLAMA_HOST || "http://localhost:11434").replace(/\/$/, "");
const ollamaModel = process.env.OLLAMA_MODEL || "gemma3:4b";

// Per-article wall-clock budget for generation + repairs (ms). Repairs can
// never push one article past this; the repo is abandoned for this run.
const ARTICLE_TIME_BUDGET_MS =
  parseInt(process.env.ARTICLE_TIME_BUDGET_MS || "", 10) || 40 * 60 * 1000;

// FIX 1: Explicitly grab index [0] to extract ONLY the username string
const repoEnv = process.env.GITHUB_REPOSITORY || "";
const username = repoEnv.split("/")[0];

// Target the caller's checked out repository workspace folder root
const userWorkspace = process.env.USER_WORKSPACE || process.cwd();
const postsDir = path.join(userWorkspace, "_posts");

if (!fs.existsSync(postsDir)) fs.mkdirSync(postsDir, { recursive: true });

// ---------------------------------------------------------------------------
// The Backup Dog — a failsafe watchdog for this run.
//
// Before each article, the generator leashes a tiny scheduled workflow
// (the dog) into the blog repo, set to wake 45 minutes later: the
// 40-minute article budget plus slack. Every article re-leashes it, so
// while the main run is healthy the dog never wakes. If the main run
// dies, the dog wakes, judges the run (success / still running /
// failed), and fetches exactly one fresh main run if there is a corpse.
// A clean finish takes the dog home: the file is deleted and nothing is
// left behind. Every leash, bump and verdict is logged (the leash log),
// so the intended behaviour is visible in the run log while it happens.
// ---------------------------------------------------------------------------
const DOG_FILE = ".github/workflows/blog-watchdog.yml";
const DOG_BUMP_MINUTES = 45;
const MAIN_WORKFLOW = process.env.GITHUB_WORKFLOW || "daily-blog-generation.yml";
const RUN_ID = process.env.GITHUB_RUN_ID || "local";
let dogRevivalsUsed = 0;
let dogArmed = false;

function git(args) {
  return execSync(`git -C "${userWorkspace}" ${args}`, { encoding: "utf8" });
}

let gitIdentitySet = false;
function ensureGitIdentity() {
  if (gitIdentitySet) return;
  gitIdentitySet = true;
  try {
    git('config user.name "github-actions[bot]"');
    git('config user.email "41898282+github-actions[bot]@users.noreply.github.com"');
  } catch {}
}

// Commit + push specific paths. Never throws: on any failure the
// end-of-run sweep commit in action.yml picks the changes up instead.
function commitAndPush(paths, message) {
  try {
    ensureGitIdentity();
    git(`add -- ${paths.map((p) => `"${p}"`).join(" ")}`);
    if (!git("diff --cached --name-only").trim()) return false;
    git(`commit -m "${message.replace(/["$`\\]/g, "")}"`);
    try {
      git("push");
    } catch {
      git("pull --rebase");
      git("push");
    }
    return true;
  } catch (e) {
    console.log(
      `    (commit/push skipped: ${e.message} — the sweep commit will catch it)`,
    );
    return false;
  }
}

function dogYaml(deadline) {
  const cron = `${deadline.getUTCMinutes()} ${deadline.getUTCHours()} ${deadline.getUTCDate()} ${deadline.getUTCMonth() + 1} *`;
  return `name: Backup Dog
run-name: "Backup Dog watching run ${RUN_ID}"
on:
  schedule:
    - cron: "${cron}"
  workflow_dispatch:
permissions:
  actions: write
  contents: write
env:
  GUARDED_RUN_ID: "${RUN_ID}"
  REVIVALS_USED: "${dogRevivalsUsed}"
  MAIN_WORKFLOW: "${MAIN_WORKFLOW}"
  DOG_FILE: ".github/workflows/blog-watchdog.yml"
jobs:
  judge:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Judge the main run
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          set -u
          echo "Backup Dog woke up — checking on main run $GUARDED_RUN_ID"
          STATUS=$(gh api repos/$GITHUB_REPOSITORY/actions/runs/$GUARDED_RUN_ID --jq .status || echo unknown)
          CONCLUSION=$(gh api repos/$GITHUB_REPOSITORY/actions/runs/$GUARDED_RUN_ID --jq .conclusion || echo unknown)
          echo "Main run $GUARDED_RUN_ID — status: $STATUS, conclusion: $CONCLUSION"
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          unleash() {
            git rm -q $DOG_FILE || rm -f $DOG_FILE
            git add -A
            git commit -q -m "Backup Dog: leash off — standing down" || true
            git pull --rebase -q || true
            git push -q || true
          }
          releash() {
            NEWCRON=$(date -u -d "+45 minutes" "+%M %H %d %m")
            sed -i -E "s|- cron: .*|- cron: \\"$NEWCRON *\\"|" $DOG_FILE
            git add $DOG_FILE
            git commit -q -m "Backup Dog: re-leashed for 45 more minutes" || true
            git pull --rebase -q || true
            git push -q || true
          }
          if [ "$STATUS" = "completed" ] && [ "$CONCLUSION" = "success" ]; then
            echo "Main finished clean. Sweeping the dog house..."
            gh api "repos/$GITHUB_REPOSITORY/actions/workflows/blog-watchdog.yml/runs?per_page=100" --jq ".workflow_runs[].id" | while read -r rid; do
              if [ -n "$rid" ] && [ "$rid" != "$GITHUB_RUN_ID" ]; then
                gh api --method DELETE "repos/$GITHUB_REPOSITORY/actions/runs/$rid" || true
              fi
            done
            unleash
            exit 0
          fi
          if [ "$STATUS" != "completed" ]; then
            echo "Main is still out there. Re-leashing for another 45 minutes."
            releash
            exit 0
          fi
          echo "Main run did not make it (conclusion: $CONCLUSION)"
          ACTIVE=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs?per_page=20" --jq ".workflow_runs[] | select(.name == \\"${MAIN_WORKFLOW}\\") | select(.status == \\"queued\\" or .status == \\"in_progress\\") | .id" | head -1)
          if [ -n "$ACTIVE" ]; then
            echo "Another main run ($ACTIVE) is already on the job — backing off, not fetching a duplicate."
            releash
            exit 0
          fi
          if [ "$REVIVALS_USED" -ge 1 ]; then
            echo "Already fetched help once — standing down. The daily schedule takes it from here."
            unleash
            exit 0
          fi
          echo "Fetching a fresh main run..."
          gh workflow run "$MAIN_WORKFLOW" --repo $GITHUB_REPOSITORY
          sleep 10
          NEWID=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs?event=workflow_dispatch&per_page=5" --jq ".workflow_runs[0].id")
          NEWCRON=$(date -u -d "+45 minutes" "+%M %H %d %m")
          sed -i -E "s|- cron: .*|- cron: \\"$NEWCRON *\\"|" $DOG_FILE
          sed -i -E "s|GUARDED_RUN_ID: .*|GUARDED_RUN_ID: \\"$NEWID\\"|" $DOG_FILE
          sed -i -E "s|REVIVALS_USED: .*|REVIVALS_USED: \\"1\\"|" $DOG_FILE
          sed -i -E "s|run-name: .*|run-name: \\"Backup Dog watching run $NEWID\\"|" $DOG_FILE
          git add $DOG_FILE
          git commit -q -m "Backup Dog: fetched a fresh main run ($NEWID)" || true
          git pull --rebase -q || true
          git push -q || true
`;
}

// (Re)write the dog file with a fresh 45-minute deadline and push it, so
// the leash on the remote always covers the work happening right now.
function leashTheDog(covering) {
  const deadline = new Date(Date.now() + DOG_BUMP_MINUTES * 60 * 1000);
  const full = path.join(userWorkspace, DOG_FILE);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, dogYaml(deadline));
  dogArmed = true;
  console.log(
    `    Backup Dog leashed until ${deadline.toISOString()} (covering ${covering})`,
  );
  commitAndPush([DOG_FILE], `Backup Dog: leashed for ${covering}`);
}

// If a dog file was checked out with the repo, a dead run (or a dog)
// left it behind. Adopt its revival count, clear it locally, and let
// this run re-leash as needed — the end of the run sorts the rest out.
function adoptDog() {
  const full = path.join(userWorkspace, DOG_FILE);
  try {
    const y = fs.readFileSync(full, "utf8");
    const m = y.match(/REVIVALS_USED: "(\d+)"/);
    if (m) dogRevivalsUsed = parseInt(m[1], 10) || 0;
    fs.unlinkSync(full);
    dogArmed = true;
    console.log(
      `Backup Dog: found a leftover leash (revivals already used: ${dogRevivalsUsed}) — taking over the watch.`,
    );
  } catch {}
}

// Clean finish: delete the dog file and commit the deletion, so a
// healthy run leaves no watchdog behind.
function takeTheDogHome() {
  if (!dogArmed) return;
  const full = path.join(userWorkspace, DOG_FILE);
  try {
    fs.unlinkSync(full);
  } catch {}
  commitAndPush([DOG_FILE], "Backup Dog: main finished clean — dog is home, leash off");
  console.log("Backup Dog: main finished clean — dog is home, leash off.");
}

// Utility: Make an HTTP(S) request with Node's http/https modules.
// Deliberately NOT fetch: undici (Node's fetch) gives up waiting for
// response headers after 300s by default, and a non-streaming local
// generate sends no headers until the article is fully written —
// that 300s wall is what killed the crawler-maze generation in run
// 47859494393 ("fetch failed" at exactly ~300s). http/https have no
// such default; timeoutMs is a socket-inactivity timeout, and 0
// disables it (needed for the long silent prompt-processing phase).
function makeRequest(url, method = "GET", headers = {}, body = null, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const lib = urlObj.protocol === "http:" ? http : https;
    const req = lib.request(
      {
        hostname: urlObj.hostname,
        port: urlObj.port || (urlObj.protocol === "http:" ? 80 : 443),
        path: urlObj.pathname + urlObj.search,
        method,
        headers: { "User-Agent": "GitHub-Actions-Bot", ...headers },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ status: res.statusCode, data });
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${data}`));
          }
        });
      },
    );
    req.on("error", reject);
    if (timeoutMs) {
      req.setTimeout(timeoutMs, () =>
        req.destroy(new Error(`Request timed out after ${timeoutMs}ms`)),
      );
    }
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

// Fetch the user's public repos (with the metadata the fact segment uses)
async function getPublicRepos() {
  console.log(`Fetching public repos for ${username}...`);
  const repos = [];
  let page = 1;

  while (true) {
    const url = `https://api.github.com/users/${username}/repos?type=public&page=${page}&per_page=100`;
    const res = await makeRequest(url, "GET", {
      Authorization: `Bearer ${githubToken}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    });

    const data = JSON.parse(res.data);
    if (!Array.isArray(data) || data.length === 0) break;

    data.forEach((repo) => {
      if (
        !repo.archived &&
        repo.name.toLowerCase() !== username.toLowerCase()
      ) {
        repos.push({
          name: repo.name,
          default_branch: repo.default_branch,
          description: repo.description || "",
          language: repo.language || "",
          topics: Array.isArray(repo.topics) ? repo.topics : [],
          html_url: repo.html_url || "",
          stargazers_count: repo.stargazers_count || 0,
        });
      }
    });
    page++;
  }

  return repos;
}

// Get last commit date on default branch
async function getLastCommitDate(repo) {
  const url = `https://api.github.com/repos/${username}/${repo.name}/commits?per_page=1`;
  const res = await makeRequest(url, "GET", {
    Authorization: `Bearer ${githubToken}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  });

  const data = JSON.parse(res.data);
  // FIX 2: Restored the [0] array index notation from your original script
  if (Array.isArray(data) && data.length > 0) {
    return new Date(data[0].commit.committer.date);
  }
  return null;
}

// Get raw README content
async function getReadme(repo) {
  const url = `https://api.github.com/repos/${username}/${repo.name}/readme`;
  try {
    const res = await makeRequest(url, "GET", {
      Authorization: `Bearer ${githubToken}`,
      Accept: "application/vnd.github.v3.raw",
    });
    return res.data;
  } catch {
    console.log(`  No README found for ${repo.name}`);
    return null;
  }
}

// One call to the local Ollama API (started by the action, see action.yml).
// Any failure here is a generation failure: it must fail the run loudly,
// never silently skip (that is how the blog died quietly in Nov 2026).
async function ollamaGenerate(prompt, numCtx) {
  let res;
  try {
    res = await makeRequest(
      `${ollamaHost}/api/generate`,
      "POST",
      { "Content-Type": "application/json" },
      { model: ollamaModel, prompt, stream: false, options: { num_ctx: numCtx } },
      0,
    );
  } catch (err) {
    err.isGenerationError = true;
    throw err;
  }
  const data = JSON.parse(res.data);
  return (data.response || "").trim();
}

// ---------------------------------------------------------------------------
// Segmented generation (BLOG-ACTION-SEGMENTED-GENERATION, issue #7)
//
// The old generator used one giant prompt per article; the small local
// model regularly returned messy output — leaked prompt text, unfinished
// endings, invented image URLs, once even a completely empty article
// (the 2026-12-07 crawler-maze post shipped as frontmatter only).
//
// New flow per repo:
//   1. Summary step: the model summarizes the whole project from the full
//      README (validated by the checker). Everything later anchors on it.
//   2. The article is generated segment by segment against a fixed format
//      spec; each segment prompt is small and grounded (summary + a
//      README excerpt chosen by keyword scoring; full README on demand).
//   3. A deterministic checker (plain code, no AI) validates every segment
//      and the assembled article. Failures go through a bounded repair
//      ladder — a segment never gets the same task twice.
//   4. Only an article that passes final validation is written to disk.
// ---------------------------------------------------------------------------

// The format spec. Headings are exact strings the prompts demand verbatim;
// the checker matches them loosely so minor drift is still repairable.
const SEGMENTS = [
  {
    id: "introduction", heading: null, mandatory: true,
    minWords: 60, maxWords: 170,
    keywords: ["overview", "about", "introduction", "what is"],
    guidance:
      "Open the article: what the project is, the problem it solves, and why I built it. Plain paragraphs, no heading.",
  },
  { id: "facts", heading: "Project Facts", mandatory: true, kind: "fact" },
  {
    id: "overview", heading: "Overview", mandatory: true,
    minWords: 80, maxWords: 230,
    keywords: ["overview", "about", "description", "what is", "purpose"],
    guidance:
      "What the project does, its purpose, and how it is typically used.",
  },
  {
    id: "features", heading: "Key Features", mandatory: true,
    minWords: 60, maxWords: 230, bullets: 3,
    keywords: ["features", "feature", "capabilities", "highlights"],
    guidance:
      "The main features, as a bullet list of at least 3 bullets with a brief explanation each.",
  },
  {
    id: "how", heading: "How It Works", mandatory: true,
    minWords: 80, maxWords: 250,
    keywords: ["how it works", "architecture", "workflow", "how", "works", "under the hood"],
    guidance:
      "How the project works technically: main components, the flow, notable implementation details.",
  },
  {
    id: "usecases", heading: "Use Cases", mandatory: false,
    minWords: 40, maxWords: 170,
    keywords: ["use cases", "use case", "examples", "example", "scenarios"],
    guidance: "Practical situations where this project is useful.",
  },
  {
    id: "gettingstarted", heading: "Getting Started", mandatory: false,
    minWords: 30, maxWords: 190,
    keywords: ["installation", "install", "getting started", "setup", "quick start", "requirements"],
    guidance:
      "How to install or start using the project, following the README's own instructions.",
  },
  {
    id: "conclusion", heading: "Conclusion", mandatory: true,
    minWords: 40, maxWords: 150,
    keywords: ["conclusion", "summary", "final"],
    guidance:
      "Wrap up: what the project achieves and who should try it. End with a complete final sentence.",
  },
];

// Phrases that mean the model leaked its instructions or talked about the
// task instead of writing the article. Any hit fails the check.
const LEAK_PHRASES = [
  "as an ai",
  "here is the article",
  "here's the article",
  "based on the readme",
  "as described in the readme",
  "i have extrapolated",
  "this segment",
  "in this segment",
  "according to the summary",
  "the provided summary",
  "write a comprehensive blog article",
];

const PLACEHOLDER_RE = /\[(insert|todo|tbd|placeholder|lorem)[^\]]*\]/i;

function normalizeHeading(s) {
  return (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function wordCount(text) {
  return text.replace(/[#>*`_[\]()]/g, " ").split(/\s+/).filter(Boolean).length;
}

// Strip the wrappers models like to add: a code fence around the whole
// output, or chatter before the section heading.
function cleanSegmentText(seg, raw) {
  let text = (raw || "").trim();
  const fence = text.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/);
  if (fence) text = fence[1].trim();
  if (seg.heading) {
    const want = normalizeHeading(seg.heading);
    const lines = text.split("\n");
    const idx = lines.findIndex(
      (l) => /^#{1,4}\s+/.test(l) && normalizeHeading(l.replace(/^#{1,4}\s+/, "")) === want,
    );
    if (idx > 0) text = lines.slice(idx).join("\n").trim();
    else if (idx === -1 && !/^#{1,4}\s+/.test(text)) {
      // No heading anywhere: keep the text; the checker will flag it and
      // the complaint rung will demand the heading explicitly.
    } else if (idx === -1) {
      text = text; // starts with a different heading; checker flags it
    }
    // Force the exact heading line so assembly is deterministic.
    if (idx >= 0) {
      const rest = text.split("\n").slice(1).join("\n").trim();
      text = `## ${seg.heading}` + (rest ? `\n\n${rest}` : "");
    }
  } else {
    // Introduction: drop any heading line the model added at the top.
    text = text.replace(/^#{1,4}\s+.*\n+/, "").trim();
  }
  return text;
}

// The checker. Returns a list of failure strings; empty means pass.
function checkSegment(seg, text, imageWhitelist) {
  const failures = [];
  if (!text || !text.trim()) return ["output was empty"];
  const lower = text.toLowerCase();

  for (const phrase of LEAK_PHRASES) {
    if (lower.includes(phrase)) failures.push(`contains leaked instruction text ("${phrase}")`);
  }
  if (PLACEHOLDER_RE.test(text) || /\blorem ipsum\b/i.test(text)) {
    failures.push("contains placeholder text");
  }
  const fences = (text.match(/```/g) || []).length;
  if (fences % 2 !== 0) failures.push("has an unclosed code fence");

  if (seg.heading) {
    const firstLine = text.split("\n")[0] || "";
    if (normalizeHeading(firstLine.replace(/^#{1,4}\s+/, "")) !== normalizeHeading(seg.heading)) {
      failures.push(`does not start with the exact heading "## ${seg.heading}"`);
    }
  } else if (/^#{1,4}\s+/m.test(text)) {
    failures.push("introduction must not contain a heading");
  }

  const words = wordCount(text);
  if (seg.minWords && words < seg.minWords) {
    failures.push(`too short (${words} words, need at least ${seg.minWords})`);
  }
  if (seg.maxWords && words > seg.maxWords * 1.6) {
    failures.push(`far too long (${words} words, target at most ${seg.maxWords})`);
  }
  if (seg.bullets) {
    const n = (text.match(/^\s*[-*]\s+\S/gm) || []).length;
    if (n < seg.bullets) failures.push(`has ${n} bullet points, need at least ${seg.bullets}`);
  }

  // Images: the model decides whether to use any, but every URL it uses
  // must be a real image URL from the README (Nishad's rule, 2026-12-07).
  const used = new Set();
  for (const m of text.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) used.add(m[1]);
  for (const m of text.matchAll(/<img[^>]+src="([^"]+)"/gi)) used.add(m[1]);
  for (const url of used) {
    if (!imageWhitelist.has(url)) failures.push(`uses an image URL that is not in the README: ${url}`);
  }

  // Unfinished ending: last meaningful line must end a sentence, unless
  // it is a list item or a code fence close.
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const last = (lines[lines.length - 1] || "").replace(/[*_`"]+$/, "");
  if (last && !/^[-*]\s/.test(last) && !/^\d+\.\s/.test(last) && last !== "```" && !/[.!?:]$/.test(last)) {
    failures.push("appears to end mid-sentence");
  }
  return failures;
}

function extractImageUrls(readme) {
  const urls = new Set();
  for (const m of readme.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) urls.add(m[1]);
  for (const m of readme.matchAll(/<img[^>]+src="([^"]+)"/gi)) urls.add(m[1]);
  return urls;
}

// Pick the README blocks most relevant to a segment: split on headings,
// score by keyword hits, take the best blocks in original order.
function extractExcerpt(readme, keywords, maxChars) {
  if (readme.length <= maxChars) return readme;
  const blocks = [];
  let current = [];
  for (const line of readme.split("\n")) {
    if (/^#{1,4}\s+/.test(line) && current.length) {
      blocks.push(current.join("\n"));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length) blocks.push(current.join("\n"));

  const scored = blocks.map((block, i) => {
    const low = block.toLowerCase();
    let score = 0;
    for (const kw of keywords) {
      const hits = low.split(kw).length - 1;
      score += hits;
    }
    if (i === 0) score += 2; // the top of the README is usually the intro
    return { block, i, score };
  });
  const picked = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .reduce(
      (acc, s) => {
        if (acc.chars + s.block.length <= maxChars) {
          acc.items.push(s);
          acc.chars += s.block.length;
        }
        return acc;
      },
      { items: [], chars: 0 },
    ).items;
  if (!picked.length) return readme.substring(0, maxChars);
  return picked
    .sort((a, b) => a.i - b.i)
    .map((s) => s.block)
    .join("\n\n");
}

// Step 1: summarize the whole project from the full README. The full
// README always goes in (no cap — Nishad's rule); 64k context fits the
// largest current README (~48k tokens) plus the summary.
async function generateSummary(repo, readme) {
  const nameVariants = [repo.name.toLowerCase(), repo.name.toLowerCase().replace(/[-_]+/g, " ")];
  const nameParts = repo.name.toLowerCase().split(/[-_]+/).filter(Boolean);
  const complaints = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    // Attempt 3 changes strategy (ladder rule: never the same task
    // twice) — exactly 7 numbered sentences is a shape the model can
    // follow mechanically when free prose keeps overflowing.
    const numbered = attempt === 3;
    const prompt =
      (numbered
        ? `Summarize the software project "${repo.name}" as exactly 7 numbered sentences (write "1. " then one sentence, "2. " then one sentence, and so on up to 7). Together the 7 sentences must cover: what it is, what it does, its key features, how it works, and who it is for. `
        : `Summarize the software project "${repo.name}" in 5 to 10 sentences: what it is, what it does, its key features, how it works, and who it is for. `) +
      `Summarize the PROJECT itself — not any reports, logs, statistics or data that the README happens to contain. ` +
      `Name the project "${repo.name}" in the summary. ` +
      `This summary is an internal working note that later writing steps will rely on, so be factual and specific. ` +
      `No preamble: start directly with the first sentence of the summary. Output only the summary.\n\n` +
      (complaints.length ? `Previous attempts were rejected: ${complaints.join("; ")}. Fix all of that.\n\n` : "") +
      `README:\n${readme}`;
    let text = await ollamaGenerate(prompt, 65536);
    if (numbered) text = text.replace(/^\s*\d+\.\s+/gm, "").trim();
    // Name and leak checks run on the RAW text: the cleanups below must
    // never be able to strip the only mention of the project.
    const rawLower = text.toLowerCase();
    const mentions =
      nameVariants.some((v) => rawLower.includes(v)) ||
      (nameParts.length > 1 && nameParts.every((p) => rawLower.includes(p)));
    const clean = !LEAK_PHRASES.some((p) => rawLower.includes(p));
    // Drop a leading meta sentence ("Okay, here's a summarized version
    // of...") — chatter before the summary, not summary content.
    const firstSentence = text.split(/(?<=[.!?])\s+/)[0] || "";
    if (/^(okay|ok|sure|here('s| is))\b/i.test(firstSentence) && /summar/i.test(firstSentence)) {
      text = text.substring(firstSentence.length).trim();
    }
    // Length is judged in sentences, not words (Nishad's call,
    // 2026-12-07): a sentence count bounds the summary without ever
    // cropping content mid-thought. Markdown structure (heading lines,
    // bold labels) is removed before counting, since it is not prose.
    const prose = text
      .split("\n")
      .filter((l) => !/^\s*#{1,6}\s+/.test(l) && !/^\s*\*\*[^*]+\*\*:?\s*$/.test(l))
      .join(" ")
      .replace(/\*\*/g, "");
    const sentences = (prose.match(/[.!?]+(?=\s|$)/g) || []).length;
    const words = wordCount(prose);
    if (sentences >= 3 && sentences <= 16 && words >= 40 && words <= 800 && mentions && clean) {
      return prose.trim();
    }
    const complaint =
      sentences > 16 ? "the summary had too many sentences — condense it to 5 to 10 complete sentences that still cover the whole project"
      : sentences < 3 ? "the summary had too few sentences — cover the whole project in 5 to 10 sentences"
      : words < 40 ? "the summary was far too short"
      : words > 800 ? "the summary was far too long — condense it to 5 to 10 sentences"
      : !mentions ? `the summary never named the project "${repo.name}"`
      : "the summary contained meta-commentary instead of facts";
    complaints.push(complaint);
    console.log(`    summary attempt ${attempt} rejected: ${complaint}`);
  }
  const err = new Error(`could not produce a valid summary for ${repo.name}`);
  err.isGenerationError = true;
  err.failedSegment = "summary";
  throw err;
}

function segmentPrompt(seg, ctx, { complaint = "", simplified = false } = {}) {
  const minW = simplified ? Math.max(30, Math.floor(seg.minWords / 2)) : seg.minWords;
  const imageList = [...ctx.images].slice(0, 6);
  const lines = [
    `You are writing ONE section of a blog article about the GitHub project "${ctx.repo.name}". I am the project's author and the article is written in first person ("I", "my project").`,
    ``,
    `PROJECT SUMMARY (your anchor for what this project is):`,
    ctx.summary,
    ``,
    `SECTION TO WRITE: ${seg.heading ? `"## ${seg.heading}"` : "the opening introduction (no heading)"}`,
    `What it must cover: ${seg.guidance}`,
    ``,
    `Rules:`,
    seg.heading
      ? `- Start directly with the line "## ${seg.heading}" and nothing before it.`
      : `- No heading. Start directly with the first paragraph.`,
    `- Length: between ${minW} and ${seg.maxWords} words.`,
    seg.bullets ? `- Use a bullet list with at least ${seg.bullets} bullets.` : null,
    `- Write only about this section's topic. Other sections of the article cover the rest.`,
    `- Never mention the README, the summary, these instructions, or that you are writing a section. Never say "based on the README" or similar.`,
    `- Do not acknowledge gaps in the source material; write confidently from what is given.`,
    imageList.length
      ? `- You MAY embed at most one of these real image URLs if it genuinely fits, exactly as written: ${imageList.join(", ")}. Never invent or alter an image URL.`
      : `- Do not include any images or image URLs.`,
    `- End with a complete sentence.`,
    complaint
      ? `\nA previous attempt at this section was rejected for these reasons: ${complaint}. Fix exactly these problems.`
      : null,
    ``,
    `SOURCE MATERIAL (from the project's README):`,
    ctx.excerptFor(seg, simplified),
  ];
  return lines.filter((l) => l !== null).join("\n");
}

// The repair ladder: a failing segment never gets the same task twice.
// Rung 1 normal, rung 2 complaint, rung 3 simplified, rung 4 bullets-then-
// expand. Returns { text } on success, or { failures } after the ladder.
async function generateSegment(seg, ctx) {
  let failures = [];
  for (let rung = 1; rung <= 4; rung++) {
    if (Date.now() - ctx.startedAt > ARTICLE_TIME_BUDGET_MS) {
      const err = new Error(`article time budget exceeded during segment "${seg.id}"`);
      err.isGenerationError = true;
      err.failedSegment = seg.id;
      throw err;
    }
    try {
      let text;
      if (rung < 4) {
        const raw = await ollamaGenerate(
          segmentPrompt(seg, ctx, {
            complaint: rung === 2 ? failures.join("; ") : "",
            simplified: rung === 3,
          }),
          ctx.excerptIsFull(seg) ? 65536 : 16384,
        );
        text = cleanSegmentText(seg, raw);
      } else {
        // Rung 4: change strategy — bullets first, then expand them.
        const bulletsRaw = await ollamaGenerate(
          `Project: "${ctx.repo.name}". Summary: ${ctx.summary}\n\nFrom the source material below, list 4 to 6 bullet points that the "${seg.heading || "Introduction"}" section of a blog article must cover (${seg.guidance}). Output only the bullet list.\n\nSOURCE MATERIAL:\n${ctx.excerptFor(seg, true)}`,
          16384,
        );
        const bullets = bulletsRaw
          .split("\n")
          .filter((l) => /^\s*[-*]\s+\S/.test(l))
          .join("\n");
        if (wordCount(bullets) < 10) {
          failures = ["could not produce usable bullet points"];
          continue;
        }
        const raw = await ollamaGenerate(
          segmentPrompt(seg, ctx, { complaint: failures.join("; "), simplified: true }) +
            `\n\nBuild the section from exactly these points:\n${bullets}`,
          16384,
        );
        text = cleanSegmentText(seg, raw);
      }
      failures = checkSegment(seg, text, ctx.images);
      if (!failures.length) {
        if (rung > 1) console.log(`    segment "${seg.id}" passed on rung ${rung}`);
        return { text };
      }
      console.log(`    segment "${seg.id}" rung ${rung} failed: ${failures.join("; ")}`);
    } catch (err) {
      if (err.failedSegment) throw err; // time budget: not a per-rung failure
      failures = [`generation error: ${err.message}`];
      console.log(`    segment "${seg.id}" rung ${rung} errored: ${err.message}`);
    }
  }
  return { failures };
}

// Fact segments are built by code from GitHub metadata — no model, so
// they cannot come back messy.
function buildFactSegment(repo) {
  const lines = [`## Project Facts`, ``];
  if (repo.html_url) lines.push(`- **Repository:** [${repo.name}](${repo.html_url})`);
  if (repo.description) lines.push(`- **About:** ${repo.description}`);
  if (repo.language) lines.push(`- **Primary language:** ${repo.language}`);
  if (repo.topics && repo.topics.length) lines.push(`- **Topics:** ${repo.topics.join(", ")}`);
  if (repo.stargazers_count) lines.push(`- **Stars:** ${repo.stargazers_count}`);
  return lines.join("\n");
}

function splitByHeadings(body) {
  const parts = [{ heading: null, text: "" }];
  for (const line of body.split("\n")) {
    const m = line.match(/^##\s+(.*)$/);
    if (m) parts.push({ heading: m[1].trim(), text: line });
    else parts[parts.length - 1].text += `\n${line}`;
  }
  parts.forEach((p) => (p.text = p.text.trim()));
  return parts;
}

// Final validation of the assembled article. Returns { failures,
// badSegments } — the only view that sees the whole article at once.
function checkArticle(body, ctx) {
  const failures = [];
  const badSegments = new Set();
  const parts = splitByHeadings(body);
  const byNorm = new Map();
  for (const p of parts) {
    if (p.heading) {
      const key = normalizeHeading(p.heading);
      if (byNorm.has(key)) {
        failures.push(`duplicate section "${p.heading}"`);
      }
      byNorm.set(key, p);
    }
  }
  const intro = parts[0];
  if (intro && intro.text) {
    const f = checkSegment(SEGMENTS[0], intro.text, ctx.images);
    f.forEach((x) => { failures.push(`introduction: ${x}`); badSegments.add("introduction"); });
  } else {
    failures.push("introduction is missing");
    badSegments.add("introduction");
  }

  let lastIndex = -1;
  for (const seg of SEGMENTS.slice(1)) {
    const part = byNorm.get(normalizeHeading(seg.heading));
    if (!part) {
      if (seg.mandatory) {
        failures.push(`missing mandatory section "${seg.heading}"`);
        badSegments.add(seg.id);
      }
      continue;
    }
    const idx = SEGMENTS.findIndex((s) => s.id === seg.id);
    if (idx < lastIndex) failures.push(`section "${seg.heading}" is out of order`);
    lastIndex = Math.max(lastIndex, idx);
    if (seg.kind !== "fact") {
      const f = checkSegment(seg, part.text, ctx.images);
      f.forEach((x) => { failures.push(`${seg.id}: ${x}`); badSegments.add(seg.id); });
    }
  }

  const total = wordCount(body);
  if (total < 280) failures.push(`article too short overall (${total} words)`);
  if (total > 2400) failures.push(`article too long overall (${total} words)`);
  return { failures, badSegments };
}

// Generate one complete article for a repo, segment by segment.
async function generateArticle(repo, readme) {
  const startedAt = Date.now();
  const images = extractImageUrls(readme);
  const summary = await generateSummary(repo, readme);
  console.log(`    summary ok (${wordCount(summary)} words), ${images.size} README image(s) available`);

  const excerpts = new Map();
  const ctx = {
    repo,
    summary,
    images,
    startedAt,
    excerptFor(seg, simplified = false) {
      const key = seg.id + (simplified ? ":s" : "");
      if (!excerpts.has(key)) {
        excerpts.set(key, extractExcerpt(readme, seg.keywords, simplified ? 6000 : 10000));
      }
      return excerpts.get(key);
    },
    excerptIsFull(seg) {
      return this.excerptFor(seg).length >= readme.length;
    },
  };

  const texts = new Map();
  const skippedOptional = [];
  for (const seg of SEGMENTS) {
    if (seg.kind === "fact") {
      texts.set(seg.id, buildFactSegment(repo));
      continue;
    }
    const { text, failures } = await generateSegment(seg, ctx);
    if (text) {
      texts.set(seg.id, text);
    } else if (seg.mandatory) {
      const err = new Error(
        `segment "${seg.id}" failed after the full repair ladder: ${(failures || []).join("; ")}`,
      );
      err.isGenerationError = true;
      err.failedSegment = seg.id;
      throw err;
    } else {
      console.log(`    optional segment "${seg.id}" skipped after the ladder: ${(failures || []).join("; ")}`);
      skippedOptional.push(seg.id);
    }
  }

  const assemble = () =>
    SEGMENTS.filter((s) => texts.has(s.id)).map((s) => texts.get(s.id)).join("\n\n");

  let body = assemble();
  let check = checkArticle(body, ctx);
  if (check.failures.length) {
    console.log(`    final validation failed, repairing: ${check.failures.join("; ")}`);
    for (const segId of check.badSegments) {
      const seg = SEGMENTS.find((s) => s.id === segId);
      if (!seg || seg.kind === "fact") continue;
      const { text } = await generateSegment(seg, ctx);
      if (text) texts.set(segId, text);
    }
    body = assemble();
    check = checkArticle(body, ctx);
    if (check.failures.length) {
      const firstBad = [...check.badSegments][0] || "unknown";
      const err = new Error(`article failed final validation: ${check.failures.join("; ")}`);
      err.isGenerationError = true;
      err.failedSegment = firstBad;
      throw err;
    }
  }
  if (skippedOptional.length) {
    console.log(`    assembled with optional segment(s) skipped: ${skippedOptional.join(", ")}`);
  }
  return body;
}

function shouldUpdatePost(repoName, lastCommitDate) {
  if (!fs.existsSync(postsDir)) return true;
  const files = fs.readdirSync(postsDir);
  const escaped = repoName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^(\\d{4}-\\d{2}-\\d{2})-${escaped}\\.md$`, "i");

  const existing = files.find((f) => pattern.test(f));
  if (!existing) return true;

  const match = existing.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!match) return true;

  const commitDay = lastCommitDate.toISOString().substring(0, 10);
  return commitDay > match[1];
}

function removeOldPost(repoName, newFilename) {
  if (!fs.existsSync(postsDir)) return;
  const files = fs.readdirSync(postsDir);
  const escaped = repoName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${escaped}\\.md$`, "i");

  files
    .filter((f) => pattern.test(f) && f !== newFilename)
    .forEach((f) => {
      fs.unlinkSync(path.join(postsDir, f));
      console.log(`  Removed old post: ${f}`);
    });
}

function getPostFilename(repoName, commitDate) {
  const y = commitDate.getUTCFullYear();
  const m = String(commitDate.getUTCMonth() + 1).padStart(2, "0");
  const d = String(commitDate.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}-${repoName.toLowerCase()}.md`;
}

function getExcerpt(content, length = 100) {
  return (
    content
      .replace(/[#*_`[\]\n\r]/g, " ")
      .replace(/\s+/g, " ")
      .substring(0, length)
      .trim() + "..."
  );
}

function createPost(repoName, commitDate, article) {
  const excerpt = getExcerpt(article).replace(/"/g, "'");
  const dateStr =
    commitDate.toISOString().replace("T", " ").substring(0, 19) + " +0000";

  return [
    "---",
    "layout: post",
    `title: "${repoName}"`,
    `date: ${dateStr}`,
    "categories: projects",
    `excerpt: "${excerpt}"`,
    "---",
    "",
    article,
  ].join("\n");
}

function removeOrphanedPosts(repoNames) {
  if (!fs.existsSync(postsDir)) return;
  const files = fs.readdirSync(postsDir);
  const repoNamesLower = repoNames.map((n) => n.toLowerCase());

  files.forEach((f) => {
    const match = f.match(/^\d{4}-\d{2}-\d{2}-(.+)\.md$/);
    if (!match) return;

    const postRepoName = match[1].toLowerCase();
    if (!repoNamesLower.includes(postRepoName)) {
      fs.unlinkSync(path.join(postsDir, f));
      console.log(`  Removed orphaned post: ${f}`);
    }
  });
}

// Main Runner Execution Engine
(async () => {
  try {
    const repos = await getPublicRepos();
    console.log(`Found ${repos.length} public repositories\n`);

    adoptDog();

    let created = 0;
    let updated = 0;
    let skipped = 0;
    let generationFailures = 0;
    let completedLoop = true;

    // Circuit breaker: if the same segment fails for 3 different repos,
    // the bug is in our prompts/format, not the model — stop early.
    const segmentFailureCounts = new Map();

    for (const repo of repos) {
      process.stdout.write(`Processing ${repo.name}... `);

      try {
        const lastCommitDate = await getLastCommitDate(repo);
        if (!lastCommitDate) {
          console.log("No commits found, skipping");
          skipped++;
          continue;
        }

        if (!shouldUpdatePost(repo.name, lastCommitDate)) {
          console.log("Up to date, skipping");
          skipped++;
          continue;
        }

        const readme = await getReadme(repo);
        if (!readme) {
          skipped++;
          continue;
        }

        // Leash the Backup Dog before the expensive part: if this run
        // dies mid-article, the dog wakes in 45 minutes, finds the
        // corpse, and fetches one fresh run to finish the job.
        leashTheDog(repo.name);
        console.log("Generating article (segmented)...");
        const article = await generateArticle(repo, readme);

        const filename = getPostFilename(repo.name, lastCommitDate);
        removeOldPost(repo.name, filename);
        const postPath = path.join(postsDir, filename);
        const isNew = !fs.existsSync(postPath);

        fs.writeFileSync(
          postPath,
          createPost(repo.name, lastCommitDate, article),
        );
        console.log(`  ${isNew ? "Created" : "Updated"}: ${filename}`);
        isNew ? created++ : updated++;

        // Commit this article right away — a later failure (or a dead
        // run) must not take finished articles down with it. A revived
        // run then only redoes the repos that never landed.
        commitAndPush(["_posts/"], `Fresh article: ${repo.name}`);
      } catch (err) {
        if (err.isGenerationError) {
          console.log(`Generation FAILED: ${err.message}`);
          generationFailures++;
          if (err.failedSegment) {
            const n = (segmentFailureCounts.get(err.failedSegment) || 0) + 1;
            segmentFailureCounts.set(err.failedSegment, n);
            if (n >= 3) {
              console.error(
                `Circuit breaker: segment "${err.failedSegment}" has now failed for 3 repos — this points at our prompt/format, not the model. Stopping early.`,
              );
              completedLoop = false;
              break;
            }
          }
        } else {
          console.log(`Error: ${err.message}`);
          skipped++;
        }
      }
    }

    // Orphan cleanup only when the loop actually finished; on an early
    // stop, unprocessed repos' posts must not be mistaken for orphans.
    if (completedLoop) {
      if (dogArmed) leashTheDog("the final sweep");
      removeOrphanedPosts(repos.map((r) => r.name));
    }
    console.log(
      `\nSummary: ${created} created, ${updated} updated, ${skipped} skipped, ${generationFailures} generation failures`,
    );
    if (generationFailures > 0) {
      // Leave the Backup Dog leashed to this run: when it wakes, it
      // finds this run failed and fetches one fresh run to retry.
      if (dogArmed) leashTheDog("one last check on this run");
      // The commit step in action.yml runs with `if: always()`, so the
      // good articles above are committed and pushed BEFORE this exit
      // code fails the run (Nishad's policy, 2026-12-07: commit the good
      // ones first, then fail loud).
      console.error(
        "Article generation failed for at least one repo — failing the run so it cannot pass silently.",
      );
      process.exit(1);
    }
    // Clean finish: take the dog home so no watchdog file is left behind.
    if (completedLoop) takeTheDogHome();
  } catch (err) {
    console.error("Fatal error:", err.message);
    process.exit(1);
  }
})();
