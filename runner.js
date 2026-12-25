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
  parseInt(process.env.ARTICLE_TIME_BUDGET_MS || "", 10) || 90 * 60 * 1000;

// FIX 1: Explicitly grab index [0] to extract ONLY the username string
const repoEnv = process.env.GITHUB_REPOSITORY || "";
const username = repoEnv.split("/")[0];

// Target the caller's checked out repository workspace folder root
const userWorkspace = process.env.USER_WORKSPACE || process.cwd();
const postsDir = path.join(userWorkspace, "_posts");

if (!fs.existsSync(postsDir)) fs.mkdirSync(postsDir, { recursive: true });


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
async function ollamaGenerate(prompt, numCtx, label = "generation") {
  assertPromptFits(prompt, numCtx, label);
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
      "Open the article: what the project is and the problem it solves. Plain paragraphs, no heading.",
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

// Opening variety. Left to itself, the model opens every article with
// the same first-person formula ("I created X...", "I built X...") —
// verified across all 11 posts of run 47984280269. Two defences: the
// introduction prompt assigns each repo a rotating opening angle and
// bans the formula outright, and the checker rejects formula openings
// plus any opening that repeats one already used in this run.
const OPENING_ANGLES = [
  "Open with the problem this project solves, described plainly, and only then bring in the project itself.",
  "Open by naming the project and saying what it is and what it does (for example: \"<project> is a ... that ...\").",
  "Open with a concrete situation someone faces where this project is the answer.",
  "Open with the manual work, friction, or frustration this project removes.",
  "Open with the end result a user gets from this project, then explain that the project is how they get it.",
];
const FORMULA_OPENING_RE = /^\W{0,3}I\s+(created|built|developed|made|designed|wanted|started|wrote|crafted|launched)\b/i;
const usedOpenings = new Set();

function openingAngleFor(repoName) {
  let h = 0;
  for (const ch of repoName) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return OPENING_ANGLES[h % OPENING_ANGLES.length];
}

function openingKey(text) {
  const first = (text.trim().split(/[.!?]/)[0] || "").toLowerCase();
  return first.replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean).slice(0, 5).join(" ");
}

// Register an opening only once its article has passed final validation.
// checkSegment() is deliberately pure: it must never record what it checks,
// because the same intro is checked twice (segment generation, then final
// validation) and a self-collision would fail every article.
function registerOpening(text) {
  const key = openingKey(text);
  if (key) usedOpenings.add(key);
}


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

  if (seg.id === "introduction") {
    const firstSentence = text.trim().split(/[.!?]/)[0] || "";
    if (FORMULA_OPENING_RE.test(firstSentence)) {
      failures.push("opens with the first-person formula (\"I created/built/...\") - open with the problem, the tool, or a scenario instead");
    } else {
      const key = openingKey(text);
      if (key && usedOpenings.has(key)) {
        failures.push(`repeats the opening of an earlier article from this run - vary the opening (opening: "${key}")`);
      }
    }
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

// [context-budget:start]
// ---------------------------------------------------------------------------
// Generic context budget (issue #23): a README can grow without limit (the
// crawler-maze README hit 111k chars of number-heavy stats and its single
// summary prompt blew past the 64k context — HTTP 400, every run since
// 2026-12-16). No prompt is ever sent that estimates over budget, and an
// oversized README is summarized by map-reduce instead of in one prompt:
// split by headings into under-budget chunks, summarize EVERY chunk into
// factual notes, combine the notes (re-reducing while they are still too
// big), and build the final summary from the notes. Nothing is truncated —
// the whole README is still read, just in pieces the model can hold.

// Conservative token estimate. Digit-heavy text tokenizes at roughly
// 1.6 chars/token (observed on the stats README: ~78k chars ≈ 48k tokens);
// plain prose is closer to 4 chars/token, so this overestimates prose and
// errs on the safe side everywhere.
function estimateTokens(text) {
  return Math.ceil((text || "").length / 1.6);
}

const PROMPT_OUTPUT_RESERVE = 1200; // room for the model's reply

function assertPromptFits(prompt, numCtx, label) {
  const est = estimateTokens(prompt);
  if (est + PROMPT_OUTPUT_RESERVE > numCtx) {
    const err = new Error(
      `prompt for ${label} estimates ${est} tokens, over the ${numCtx} context budget — refusing to send it`,
    );
    err.isGenerationError = true;
    throw err;
  }
}

// A chunk must leave room for its instruction plus the notes it returns.
const CHUNK_MAX_CHARS = 16000; // ≈10k estimated tokens, sent at num_ctx 16384
// The final summary is built from source up to this estimate at 64k context.
const SUMMARY_SOURCE_MAX_EST = 20000;

function splitBlocks(text) {
  const blocks = [];
  let current = [];
  for (const line of text.split("\n")) {
    if (/^#{1,4}\s+/.test(line) && current.length) {
      blocks.push(current.join("\n"));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length) blocks.push(current.join("\n"));
  return blocks;
}

function hardSplit(block, maxChars) {
  if (block.length <= maxChars) return [block];
  const pieces = [];
  let cur = "";
  for (const line of block.split("\n")) {
    if (line.length > maxChars) {
      if (cur) { pieces.push(cur); cur = ""; }
      for (let i = 0; i < line.length; i += maxChars) pieces.push(line.slice(i, i + maxChars));
    } else if (cur.length + line.length + 1 > maxChars) {
      pieces.push(cur); cur = line;
    } else {
      cur = cur ? cur + "\n" + line : line;
    }
  }
  if (cur) pieces.push(cur);
  return pieces;
}

function chunkText(text, maxChars = CHUNK_MAX_CHARS) {
  const pieces = splitBlocks(text).flatMap((b) => hardSplit(b, maxChars));
  const chunks = [];
  let cur = "";
  for (const piece of pieces) {
    if (cur && cur.length + piece.length + 2 > maxChars) {
      chunks.push(cur); cur = piece;
    } else {
      cur = cur ? cur + "\n\n" + piece : piece;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}
// [context-budget:end]

async function summarizeChunk(repo, chunk, i, n, kind) {
  const prompt =
    `Project "${repo.name}". This is part ${i + 1} of ${n} of its ${kind}. ` +
    `Extract factual notes about the PROJECT itself: what it is, what it does, its key features, how it works, and who it is for. ` +
    `If this part is mostly reports, logs, statistics or raw data, note only what that data shows about the project, in one or two notes — never copy the data itself. ` +
    `Output 3 to 6 short factual notes, one per line, no preamble, no headings, no bullet markers.\n\n` +
    `${kind}:\n${chunk}`;
  let last = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const text = await ollamaGenerate(prompt, 16384, `${kind} chunk ${i + 1}/${n}`);
    last = text;
    const clean = !LEAK_PHRASES.some((p) => text.toLowerCase().includes(p));
    if (wordCount(text) >= 8 && clean) return text;
    console.log(`    ${kind} chunk ${i + 1}/${n} attempt ${attempt} rejected (too short or leaked)`);
  }
  const err = new Error(`could not summarize ${kind} chunk ${i + 1}/${n} for ${repo.name}: ${last.slice(0, 120)}`);
  err.isGenerationError = true;
  err.failedSegment = "summary";
  throw err;
}

async function mapReduceSummarySource(repo, readme) {
  const chunks = chunkText(readme);
  const covered = chunks.reduce((a, c) => a + c.length, 0);
  console.log(
    `    summary: README estimates ${estimateTokens(readme)} tokens — too big for one prompt; map-reduce over ${chunks.length} chunks (${covered} of ${readme.length} chars covered)`,
  );
  const notes = [];
  for (let i = 0; i < chunks.length; i++) {
    notes.push(await summarizeChunk(repo, chunks[i], i, chunks.length, "README"));
  }
  let combined = notes.join("\n");
  for (let depth = 1; estimateTokens(combined) > SUMMARY_SOURCE_MAX_EST && depth <= 3; depth++) {
    const sub = chunkText(combined);
    console.log(`    summary: notes still estimate ${estimateTokens(combined)} tokens — reduce round ${depth} over ${sub.length} chunks`);
    const subNotes = [];
    for (let i = 0; i < sub.length; i++) {
      subNotes.push(await summarizeChunk(repo, sub[i], i, sub.length, "NOTES"));
    }
    combined = subNotes.join("\n");
  }
  return combined;
}

// Step 1: summarize the whole project from the full README. The full
// README always goes in (no cap — Nishad's rule); when it outgrows the
// context it is map-reduced into notes first (issue #23) and the summary
// is built from those notes — still the whole README, read in pieces.
async function generateSummary(repo, readme) {
  let source = readme;
  let sourceLabel = "README";
  if (estimateTokens(readme) + PROMPT_OUTPUT_RESERVE + 500 > 65536) {
    source = await mapReduceSummarySource(repo, readme);
    sourceLabel = "README NOTES (condensed from the full README, read in chunks)";
  }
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
      `${sourceLabel}:\n${source}`;
    const promptEst = estimateTokens(prompt) + PROMPT_OUTPUT_RESERVE;
    const numCtx = promptEst <= 15000 ? 16384 : promptEst <= 30000 ? 32768 : 65536;
    let text = await ollamaGenerate(prompt, numCtx, "summary");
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
    seg.id === "introduction"
      ? `- Opening angle for this article: ${ctx.openingAngle}`
      : null,
    seg.id === "introduction"
      ? `- NEVER begin with "I created", "I built", "I developed", "I made", "I wanted", or any other first-person creation formula. The first sentence must follow the opening angle above.`
      : null,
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
    openingAngle: openingAngleFor(repo.name),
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
  registerOpening(texts.get("introduction"));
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
      removeOrphanedPosts(repos.map((r) => r.name));
    }
    console.log(
      `\nSummary: ${created} created, ${updated} updated, ${skipped} skipped, ${generationFailures} generation failures`,
    );
    if (generationFailures > 0) {
      // The commit step in action.yml runs with `if: always()`, so the
      // good articles above are committed and pushed BEFORE this exit
      // code fails the run (Nishad's policy, 2026-12-07: commit the good
      // ones first, then fail loud).
      console.error(
        "Article generation failed for at least one repo — failing the run so it cannot pass silently.",
      );
      process.exit(1);
    }
  } catch (err) {
    console.error("Fatal error:", err.message);
    process.exit(1);
  }
})();
