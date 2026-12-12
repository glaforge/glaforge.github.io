/*
 * Builds cross-blog "web ring" article recommendations by:
 * 1. Fetching article catalogs from Daniela Petruzalek, Mete Atamel, Wietse Venema, and Tom Greenaway.
 * 2. Summarizing uncached colleague articles with Gemini and caching in summaries/webring/.
 * 3. Loading Guillaume's existing post summaries from summaries/posts/.
 * 4. Embedding all summaries with gemini-embedding-001 (SEMANTIC_SIMILARITY, 768d).
 * 5. Computing cosine similarity and writing top 3 matches per post to data/webring.json.
 */

import { GoogleGenAI } from "@google/genai";
import fs from "fs/promises";
import path from "path";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const glob = require("glob");

const API_KEY = process.env.GEMINI_API_KEY;
if (!API_KEY) {
  throw new Error("Please set the GEMINI_API_KEY environment variable.");
}

const genAI = new GoogleGenAI({ apiKey: API_KEY });

const ARTICLES_PATH = "content/posts";
const SUMMARIES_PATH = "summaries";
const WEBRING_CACHE_PATH = "summaries/webring";
const OUTPUT_FILE = "data/webring.json";

const MAX_RECOMMENDATIONS = 3;
const SIMILARITY_THRESHOLD = 0.82;
const MAX_ARTICLE_CHARS = 40000;
const FETCH_CONCURRENCY = 8;
const EMBED_BATCH_SIZE = 100;
const MAX_RETRIES = 3;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientError(err) {
  const status = err?.status ?? err?.statusCode ?? err?.cause?.status;
  if (status === 429 || (status >= 500 && status < 600)) {
    return true;
  }
  const msg = String(err?.message || err || "");
  return /429|500|502|503|504|ECONNRESET|ETIMEDOUT|fetch failed|rate limit/i.test(msg);
}

async function withRetry(fn, label = "operation") {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt++;
      if (attempt > MAX_RETRIES || !isTransientError(err)) {
        throw err;
      }
      const delayMs = 1000 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 500);
      console.warn(`Retry ${attempt}/${MAX_RETRIES} for ${label} after error: ${err.message || err}`);
      await sleep(delayMs);
    }
  }
}

async function fetchText(url) {
  return withRetry(async () => {
    const res = await fetch(url, {
      headers: { "User-Agent": "glaforge-webring-bot/1.0" },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} fetching ${url}`);
      err.status = res.status;
      throw err;
    }
    return res.text();
  }, url);
}

function decodeHtmlEntities(str) {
  const named = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&apos;": "'",
    "&#39;": "'",
    "&#x27;": "'",
    "&nbsp;": " ",
    "&ndash;": "-",
    "&mdash;": "-",
    "&lsquo;": "'",
    "&rsquo;": "'",
    "&ldquo;": '"',
    "&rdquo;": '"',
  };
  return str
    .replace(/&(amp|lt|gt|quot|apos|nbsp|ndash|mdash|lsquo|rsquo|ldquo|rdquo);|&#39;|&#x27;/g, (m) => named[m] ?? m)
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function runner() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runner());
  await Promise.all(workers);
  return results;
}

async function parseDanielaCatalog() {
  const text = await fetchText("https://danicat.dev/llms.txt");
  const sectionMatch = text.match(/## Articles & Deep Dives\s*\n([\s\S]*?)(?=\n## |\s*$)/);
  if (!sectionMatch) {
    throw new Error("Could not find '## Articles & Deep Dives' section in danicat.dev/llms.txt");
  }

  const entries = [];
  const regex = /^- \[(.+?)\]\((https:\/\/danicat\.dev\/posts\/([^)]+?)\/index\.md)\)/gm;
  let m;
  while ((m = regex.exec(sectionMatch[1])) !== null) {
    const [, title, markdownUrl, slug] = m;
    entries.push({
      title: title.trim(),
      author: "Daniela Petruzalek",
      site: "danicat.dev",
      markdownUrl,
      htmlUrl: markdownUrl.replace(/\/index\.md$/, "/"),
      cacheId: `danicat/${slug.replace(/\//g, "__")}`,
    });
  }
  return entries;
}

async function parseMeteCatalog() {
  const text = await fetchText("https://atamel.dev/llms.txt");
  const sectionMatch = text.match(/## All articles\s*\n([\s\S]*)$/);
  if (!sectionMatch) {
    throw new Error("Could not find '## All articles' section in atamel.dev/llms.txt");
  }

  const entries = [];
  const regex = /^- \[(.+?)\]\((https:\/\/atamel\.dev\/posts\/([^)]+?)\.md)\)/gm;
  let m;
  while ((m = regex.exec(sectionMatch[1])) !== null) {
    const [, title, markdownUrl, relPath] = m;
    entries.push({
      title: title.trim(),
      author: "Mete Atamel",
      site: "atamel.dev",
      markdownUrl,
      htmlUrl: markdownUrl.replace(/\.md$/, "/"),
      cacheId: `atamel/${relPath.replace(/\//g, "__")}`,
    });
  }
  return entries;
}

async function parseWietseCatalog() {
  const xml = await fetchText("https://wietsevenema.eu/sitemap.xml");
  const entries = [];
  const seen = new Set();
  const regex = /<loc>(https:\/\/wietsevenema\.eu\/blog\/[^<]+)<\/loc>/g;
  let m;
  while ((m = regex.exec(xml)) !== null) {
    const htmlUrl = m[1].trim();
    if (seen.has(htmlUrl)) continue;
    seen.add(htmlUrl);
    const slugPath = htmlUrl
      .replace(/^https:\/\/wietsevenema\.eu\/blog\//, "")
      .replace(/\/$/, "")
      .replace(/\//g, "__");
    entries.push({
      title: slugPath,
      author: "Wietse Venema",
      site: "wietsevenema.eu",
      markdownUrl: null,
      htmlUrl,
      cacheId: `wietse/${slugPath}`,
    });
  }
  return entries;
}

async function parseTomCatalog() {
  const text = await fetchText("https://tomgreenaway.com/llms.txt");
  const sectionMatch = text.match(/## Published Articles\s*\n([\s\S]*?)(?=\n## |\s*$)/);
  if (!sectionMatch) {
    throw new Error("Could not find '## Published Articles' section in tomgreenaway.com/llms.txt");
  }

  const entries = [];
  const regex = /^- \[(.+?)\]\((https:\/\/tomgreenaway\.com\/blog\/([^)]+?)\.md)\)/gm;
  let m;
  while ((m = regex.exec(sectionMatch[1])) !== null) {
    const [, title, markdownUrl, relPath] = m;
    entries.push({
      title: title.trim(),
      author: "Tom Greenaway",
      site: "tomgreenaway.com",
      markdownUrl,
      htmlUrl: markdownUrl.replace(/\.md$/, ""),
      cacheId: `tom/${relPath.replace(/\//g, "__")}`,
    });
  }
  return entries;
}

function extractWietsePost(html, fallbackTitle) {
  let title = fallbackTitle;
  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const rawTitle = h1Match?.[1] ?? titleMatch?.[1];
  if (rawTitle) {
    title = decodeHtmlEntities(rawTitle.replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
  }

  const bodyMatch =
    html.match(/<article[^>]*>([\s\S]*?)<\/article>/i) ||
    html.match(/<main[^>]*>([\s\S]*?)<\/main>/i);
  const rawBody = bodyMatch?.[1] ?? html;

  const cleaned = rawBody
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<[^>]+>/g, " ");

  const text = decodeHtmlEntities(cleaned).replace(/\s+/g, " ").trim();
  return { title, text };
}

function stripFrontmatter(markdown) {
  const parts = markdown.split("---");
  if (parts.length >= 3 && parts[0].trim() === "") {
    return parts.slice(2).join("---").trim();
  }
  return markdown.trim();
}

async function generateSummary(text) {
  const truncated = text.length > MAX_ARTICLE_CHARS ? text.slice(0, MAX_ARTICLE_CHARS) : text;
  const prompt = `Please provide a long, detailed, and factual summary of the following article.
The summary should capture the main points, key arguments, and any important conclusions.
It should be comprehensive enough to give a good understanding of the article's content.

Article:
${truncated}

Summary:`;

  return withRetry(async () => {
    const result = await genAI.models.generateContent({
      model: "gemini-3.1-flash-lite",
      contents: prompt,
    });
    const summary = result?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!summary || !summary.trim()) {
      throw new Error("Empty summary returned by model");
    }
    return summary.trim();
  }, "generateSummary");
}

async function loadOrBuildColleagueEntry(entry) {
  const cacheFile = path.join(WEBRING_CACHE_PATH, `${entry.cacheId}.json`);
  try {
    const raw = await fs.readFile(cacheFile, "utf-8");
    const cached = JSON.parse(raw);
    if (cached?.summary && cached.summary.trim()) {
      return cached;
    }
  } catch {
    // Cache miss; fetch and summarize below.
  }

  let title = entry.title;
  let url = entry.htmlUrl;
  let articleText = "";

  if (entry.markdownUrl) {
    const md = await fetchText(entry.markdownUrl);
    if (entry.site === "atamel.dev") {
      const canonicalMatch = md.match(/Canonical:\s*(https:\/\/\S+)/);
      if (canonicalMatch) {
        url = canonicalMatch[1].trim();
      }
      articleText = md.trim();
    } else {
      articleText = stripFrontmatter(md);
    }
  } else {
    const html = await fetchText(entry.htmlUrl);
    const extracted = extractWietsePost(html, entry.title);
    title = extracted.title;
    articleText = extracted.text;
  }

  if (!articleText) {
    throw new Error(`Empty article text for ${url}`);
  }

  const summary = await generateSummary(articleText);
  const record = {
    title,
    url,
    author: entry.author,
    site: entry.site,
    summary,
  };

  await fs.mkdir(path.dirname(cacheFile), { recursive: true });
  await fs.writeFile(cacheFile, JSON.stringify(record, null, 2), "utf-8");
  return record;
}

async function loadColleagueArticles() {
  console.log("Fetching colleague article catalogs...");
  const [daniela, mete, wietse, tom] = await Promise.all([
    parseDanielaCatalog(),
    parseMeteCatalog(),
    parseWietseCatalog(),
    parseTomCatalog(),
  ]);

  console.log(
    `Catalog counts -> Daniela: ${daniela.length}, Mete: ${mete.length}, Wietse: ${wietse.length}, Tom: ${tom.length}`
  );

  const allEntries = [...daniela, ...mete, ...wietse, ...tom];
  let processed = 0;
  let failures = 0;

  const records = await runPool(allEntries, FETCH_CONCURRENCY, async (entry) => {
    try {
      const rec = await loadOrBuildColleagueEntry(entry);
      processed++;
      if (processed % 25 === 0 || processed === allEntries.length) {
        console.log(`Colleague summaries ready: ${processed}/${allEntries.length}`);
      }
      return rec;
    } catch (err) {
      failures++;
      console.error(`Failed processing ${entry.htmlUrl}: ${err.message || err}`);
      return null;
    }
  });

  const valid = records.filter(Boolean);
  console.log(`Loaded ${valid.length} colleague summaries (${failures} failures).`);
  return valid;
}

async function getArticleContent(filePath) {
  const fileContent = await fs.readFile(filePath, "utf-8");
  const parts = fileContent.split("---");
  if (parts.length >= 3) {
    return parts.slice(2).join("---").trim();
  }
  return fileContent.trim();
}

async function loadGuillaumeArticles() {
  const articleFiles = await new Promise((resolve, reject) => {
    glob(path.join(ARTICLES_PATH, "**/*.md"), (err, files) => {
      if (err) return reject(err);
      files.sort().reverse();
      resolve(files);
    });
  });

  console.log(`Found ${articleFiles.length} local posts.`);
  const articles = [];

  for (const filePath of articleFiles) {
    const key = filePath.replace(/^content\//, "").replace(/\\/g, "/");
    const summaryPath = path.join(SUMMARIES_PATH, key.replace(/\.md$/, ".txt"));
    let summary = "";

    try {
      summary = (await fs.readFile(summaryPath, "utf-8")).trim();
    } catch {
      const content = await getArticleContent(filePath);
      if (!content) {
        console.warn(`Skipping ${filePath} (empty content).`);
        continue;
      }
      console.log(`Generating missing local summary for ${key}...`);
      summary = await generateSummary(content);
      await fs.mkdir(path.dirname(summaryPath), { recursive: true });
      await fs.writeFile(summaryPath, summary, "utf-8");
    }

    if (summary) {
      articles.push({ key, summary });
    }
  }

  console.log(`Loaded ${articles.length} local post summaries.`);
  return articles;
}

function normalizeVector(values) {
  const norm = Math.sqrt(values.reduce((acc, v) => acc + v * v, 0));
  if (norm === 0) return values;
  return values.map((v) => v / norm);
}

async function embedAll(texts, label) {
  const vectors = new Array(texts.length);
  const totalBatches = Math.ceil(texts.length / EMBED_BATCH_SIZE);

  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
    const batchNum = Math.floor(i / EMBED_BATCH_SIZE) + 1;
    console.log(`Embedding ${label} batch ${batchNum}/${totalBatches} (${batch.length} items)...`);

    const result = await withRetry(
      () =>
        genAI.models.embedContent({
          model: "gemini-embedding-001",
          contents: batch,
          config: {
            taskType: "SEMANTIC_SIMILARITY",
            outputDimensionality: 768,
          },
        }),
      `embed ${label} batch ${batchNum}`
    );

    const embeddings = result?.embeddings;
    if (!embeddings || embeddings.length !== batch.length) {
      throw new Error(`Embedding count mismatch on ${label} batch ${batchNum}`);
    }

    for (let j = 0; j < embeddings.length; j++) {
      vectors[i + j] = normalizeVector(embeddings[j].values);
    }
  }

  return vectors;
}

function dotProduct(vecA, vecB) {
  let sum = 0;
  for (let i = 0; i < vecA.length; i++) {
    sum += vecA[i] * vecB[i];
  }
  return sum;
}

function quantile(sorted, q) {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) {
    return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
  }
  return sorted[base];
}

async function main() {
  const colleagueArticles = await loadColleagueArticles();
  const guillaumeArticles = await loadGuillaumeArticles();

  const [colleagueEmbeddings, guillaumeEmbeddings] = await Promise.all([
    embedAll(
      colleagueArticles.map((a) => a.summary),
      "colleagues"
    ),
    embedAll(
      guillaumeArticles.map((a) => a.summary),
      "guillaume"
    ),
  ]);

  const webring = {};
  const top1Scores = [];
  const authorMatchCounts = new Map();
  let matchedPostsCount = 0;

  for (let i = 0; i < guillaumeArticles.length; i++) {
    const gArt = guillaumeArticles[i];
    const gVec = guillaumeEmbeddings[i];

    const scored = [];
    for (let j = 0; j < colleagueArticles.length; j++) {
      const cArt = colleagueArticles[j];
      const sim = dotProduct(gVec, colleagueEmbeddings[j]);
      scored.push({
        title: cArt.title,
        url: cArt.url,
        author: cArt.author,
        site: cArt.site,
        similarity: sim,
      });
    }

    scored.sort((a, b) => b.similarity - a.similarity);
    if (scored.length > 0) {
      top1Scores.push(scored[0].similarity);
    }

    const matches = scored
      .filter((item) => item.similarity >= SIMILARITY_THRESHOLD)
      .slice(0, MAX_RECOMMENDATIONS)
      .map((item) => ({
        ...item,
        similarity: Number(item.similarity.toFixed(4)),
      }));

    if (matches.length > 0) {
      matchedPostsCount++;
      webring[gArt.key] = matches;
      for (const m of matches) {
        authorMatchCounts.set(m.author, (authorMatchCounts.get(m.author) || 0) + 1);
      }
    }
  }

  const sortedWebring = {};
  for (const key of Object.keys(webring).sort()) {
    sortedWebring[key] = webring[key];
  }

  await fs.mkdir(path.dirname(OUTPUT_FILE), { recursive: true });
  await fs.writeFile(OUTPUT_FILE, JSON.stringify(sortedWebring, null, 2) + "\n", "utf-8");

  top1Scores.sort((a, b) => a - b);

  const colleagueCountsByAuthor = new Map();
  for (const c of colleagueArticles) {
    colleagueCountsByAuthor.set(c.author, (colleagueCountsByAuthor.get(c.author) || 0) + 1);
  }

  console.log("\n=== Web Ring Summary Report ===");
  console.log("Colleague articles loaded:");
  for (const [author, count] of colleagueCountsByAuthor.entries()) {
    console.log(`  - ${author}: ${count}`);
  }
  console.log(
    `Top-1 similarity distribution across ${top1Scores.length} posts: ` +
      `min=${top1Scores[0]?.toFixed(4)}, ` +
      `median=${quantile(top1Scores, 0.5).toFixed(4)}, ` +
      `p90=${quantile(top1Scores, 0.9).toFixed(4)}, ` +
      `max=${top1Scores[top1Scores.length - 1]?.toFixed(4)}`
  );
  console.log(
    `Threshold=${SIMILARITY_THRESHOLD}: ${matchedPostsCount}/${guillaumeArticles.length} posts received >= 1 recommendation.`
  );
  console.log("Recommended links by colleague:");
  for (const [author, count] of authorMatchCounts.entries()) {
    console.log(`  - ${author}: ${count}`);
  }

  const recentKeys = guillaumeArticles
    .map((a) => a.key)
    .filter((k) => k.startsWith("posts/2026/"))
    .slice(0, 8);

  console.log("\n=== 8 Most Recent 2026 Posts ===");
  for (const key of recentKeys) {
    console.log(`\n${key}:`);
    const recs = webring[key] || [];
    if (recs.length === 0) {
      console.log("  (no matches above threshold)");
    } else {
      for (const r of recs) {
        console.log(`  [${r.similarity.toFixed(4)}] ${r.title} — ${r.author} (${r.url})`);
      }
    }
  }

  const olderSamples = guillaumeArticles
    .map((a) => a.key)
    .filter((k) => /^posts\/201[0-5]\//.test(k))
    .slice(0, 3);

  console.log("\n=== Spot Check: 3 Older Posts (2010-2015) ===");
  for (const key of olderSamples) {
    console.log(`\n${key}:`);
    const recs = webring[key] || [];
    if (recs.length === 0) {
      console.log("  (no matches above threshold)");
    } else {
      for (const r of recs) {
        console.log(`  [${r.similarity.toFixed(4)}] ${r.title} — ${r.author} (${r.url})`);
      }
    }
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
