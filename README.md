# Automated Repo Article Generator

A GitHub Action that automatically scans your public repositories, generates comprehensive blog articles from their READMEs using a local Ollama model running inside the GitHub Actions runner, and publishes them as dated Jekyll `_posts` markdown files. No Ollama Cloud account, API credits, or subscription needed.

## How It Works

1. Installs Ollama inside the runner and starts it on `http://localhost:11434`
2. Pulls the configured local model (default `gemma3:4b`)
3. Fetches all public, non-archived repositories for the authenticated user
4. Checks each repo's last commit date against any existing post
5. If a repo has a new commit since the last generated post, fetches its `README.md`
6. Sends the README to the local Ollama server to generate a full blog article
7. Writes the article as a dated `_posts/YYYY-MM-DD-repo-name.md` file
8. Removes posts for repos that have been deleted
9. Commits and pushes all changes back to your repository

If article generation fails for any repo, the run fails — it no longer reports success while generating nothing.

## Requirements

- A Jekyll-based blog repository (e.g. GitHub Pages)
- Workflow write permissions enabled

## Usage

```yaml
name: Daily Repo Article Generator

on:
  schedule:
    - cron: "0 8 * * *" # Runs daily at 8 AM UTC
  workflow_dispatch:

permissions:
  contents: write

jobs:
  generate:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Generate blog posts
        uses: nishadnyc/ai-jekyll-posts-generation-action@v1
        with:
          ollama-api-key: ${{ secrets.OLLAMA_API_KEY }}
```

## Inputs

| Input            | Description                                                         | Required | Default                  |
| ---------------- | ------------------------------------------------------------------- | -------- | ------------------------ |
| `github-token`   | GitHub token used to read repo contents and push changes            | No       | `${{ github.token }}`    |
| `ollama-api-key` | Kept for compatibility with existing workflows; accepted, not used  | Yes      | —                        |
| `ollama-model`   | Local Ollama model to pull and generate with                        | No       | `gemma3:4b`              |
| `ollama-host`    | Base URL of the Ollama server the action starts inside the runner   | No       | `http://localhost:11434` |

## Setup

### 1. Enable write permissions

Go to **Settings → Actions → General → Workflow permissions** and select **Read and write permissions**.

### 2. Add the workflow file

Create `.github/workflows/generate-posts.yml` in your Jekyll repo with the usage example above.

### 3. Trigger manually or wait for schedule

Use the **Actions** tab → **Daily Repo Article Generator** → **Run workflow** to trigger it immediately, or wait for the daily cron.

## Generated Post Format

Each generated post includes Jekyll frontmatter and a full AI-written article:

```markdown
---
layout: post
title: "your-repo-name"
date: 2026-09-10 13:23:14 +0000
categories: projects
excerpt: "First 100 characters of the generated article..."
---

## Full article content here...
```

## Smart Update Logic

- **Skips unchanged repos** — only processes repos with a commit newer than the existing post date
- **Cleans up deleted repos** — removes posts for repos that no longer exist
- **No duplicate posts** — replaces the old dated file only when the commit date has changed
- **Skips repos without a README** — silently moves on if no README is found
- **Fails loudly** — a generation error fails the run instead of being counted as a skip

## How Articles Are Generated

Generation is segmented, not one big prompt:

1. The model first summarizes the project from its full README (the README is never truncated).
2. The article is then written one section at a time against a fixed format (Introduction, Project Facts, Overview, Key Features, How It Works, Use Cases, Getting Started, Conclusion). Project Facts is assembled by code from GitHub metadata.
3. A deterministic checker validates every section and the assembled article — structure, length, no leaked prompt text, no unfinished endings, and image URLs only from the README (the model decides whether to use any).
4. A failing section goes through a bounded repair ladder (complaint → simplified → bullets-then-expand); optional sections may be skipped, and a per-article time budget plus a cross-repo circuit breaker keep failures bounded.
5. Good articles are committed even if another repo fails; the run then still fails loudly.

## The Backup Dog

Every article is committed and pushed the moment it is finished, and the run travels with a watchdog — the Backup Dog. Before each article, the generator leashes a tiny scheduled workflow into the blog repository, set to wake 45 minutes later (the per-article budget plus slack), and every finished article bumps the leash. While the run is healthy, the dog never wakes. If the run dies, the dog wakes, judges the run — finished clean, still running, or dead — and, only for a corpse, fetches exactly one fresh run to finish the job. A clean finish takes the dog home: the file is deleted and nothing is left behind. Every leash and verdict is printed in the logs, so you can watch the dog work.

## License

MIT
