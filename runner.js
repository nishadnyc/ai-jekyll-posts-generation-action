const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");

const githubToken = process.env.GITHUB_TOKEN;
// Kept for compatibility: the blog workflow still passes ollama-api-key.
// Local Ollama needs no key, so it is accepted but not used.
const ollamaKey = process.env.OLLAMA_API_KEY;

// Local Ollama by default; override with OLLAMA_HOST / OLLAMA_MODEL if needed.
const ollamaHost = (process.env.OLLAMA_HOST || "http://localhost:11434").replace(/\/$/, "");
const ollamaModel = process.env.OLLAMA_MODEL || "gemma3:4b";

// FIX 1: Explicitly grab index [0] to extract ONLY the username string
const repoEnv = process.env.GITHUB_REPOSITORY || "";
const username = repoEnv.split("/")[0];

// Target the caller's checked out repository workspace folder root
const userWorkspace = process.env.USER_WORKSPACE || process.cwd();
const postsDir = path.join(userWorkspace, "_posts");

if (!fs.existsSync(postsDir)) fs.mkdirSync(postsDir, { recursive: true });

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

// Fetch authenticated GitHub username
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

// Call the local Ollama API (started by the action itself, see action.yml)
async function generateArticle(readme) {
  // Long READMEs overflow the model's default context window (Ollama
  // serves gemma3 with num_ctx 4096 unless told otherwise — the
  // crawler-maze README killed the 2026-12-07 run with HTTP 400).
  // The full README always goes in (no truncation — the article should
  // be written from the whole thing); the generate call below requests
  // a 65536-token context, which fits the largest current README
  // (~78k chars ≈ 48k tokens) plus the article, and gemma3:4b supports
  // up to 128k.
  const prompt =
    "You are a technical writer. Write a comprehensive blog article about the software project described in the README below.\n\n" +
    "Rules:\n" +
    "- Start the article directly. Do not include any preamble, disclaimer, or meta-commentary.\n" +
    "- Do not mention the README, yourself, or what you are about to do.\n" +
    '- Do not say phrases like "Based on the README", "I have extrapolated", "As described", or similar.\n' +
    "- If information is limited, write what you can from what is given. Do not acknowledge gaps.\n" +
    "- Use markdown formatting with headers, bullet points where appropriate.\n" +
    "- Use any markdown image or url that's available for your article. \n" +
    "- Don't invent any image url out of blue, use only what's available in the project source code or readme.md" +
    "- Write the articles in first person, since you are writing the articles on behalf of someone, use 'I', 'me' when referring" +
    "- Cover: what the project is, its purpose, key features, and potential use cases.\n\n" +
    "README:\n" +
    readme;

  let res;
  try {
    res = await makeRequest(
      `${ollamaHost}/api/generate`,
      "POST",
      { "Content-Type": "application/json" },
      {
        model: ollamaModel,
        prompt,
        stream: false,
        options: { num_ctx: 65536 },
      },
      0,
    );
  } catch (err) {
    // Generation failures must fail the run, not silently skip (that is
    // how the blog died quietly when Ollama Cloud started returning 402).
    err.isGenerationError = true;
    throw err;
  }

  const data = JSON.parse(res.data);
  return data.response || "";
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

        console.log("Generating article...");
        const article = await generateArticle(readme);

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
      } catch (err) {
        if (err.isGenerationError) {
          console.log(`Generation FAILED: ${err.message}`);
          generationFailures++;
        } else {
          console.log(`Error: ${err.message}`);
          skipped++;
        }
      }
    }

    removeOrphanedPosts(repos.map((r) => r.name));
    console.log(
      `\nSummary: ${created} created, ${updated} updated, ${skipped} skipped, ${generationFailures} generation failures`,
    );
    if (generationFailures > 0) {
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
