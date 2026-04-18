import { toCsv } from "./lib/csv-writer.js";
import { ALL_AA_CRITERIA, extractCriteriaFromTags } from "./lib/wcag-tags.js";

const DEFAULT_MAX_URLS = 50;
const DEFAULT_CRAWL_DEPTH = 1;
const HARD_MAX_URLS = 500;
const HARD_MAX_DEPTH = 5;
const CONCURRENT_TABS = 5;
const TAB_TIMEOUT_MS = 60_000;
const SETTLE_MS = 2_500;

const pending = new Map();
const reports = new Map();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "SCAN_CURRENT") sendResponse(await scanCurrent(msg.tabId));
      else if (msg.type === "SCAN_MULTI") sendResponse(await scanMulti(msg.tabId, msg.options));
      else if (msg.type === "SCAN_RESULT") sendResponse(handleResult(msg.payload, sender));
      else if (msg.type === "SCAN_ERROR") sendResponse(handleError(msg.payload, sender));
      else if (msg.type === "GET_REPORT") sendResponse({ ok: true, report: reports.get(msg.reportId) || null });
      else if (msg.type === "DOWNLOAD_CSV") sendResponse(await downloadCsv(msg.reportId));
      else sendResponse({ ok: false, error: "unknown message" });
    } catch (err) {
      console.error("[EU]", err);
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();
  return true;
});

chrome.tabs.onRemoved.addListener(tabId => {
  const entry = pending.get(tabId);
  if (entry) {
    clearTimeout(entry.timeoutId);
    pending.delete(tabId);
    entry.reject(new Error("tab closed"));
  }
});

async function scanCurrent(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const result = await scanInExistingTab(tabId);
  const report = buildReport([{ url: tab.url, title: tab.title, ...result }], { mode: "single", seedUrl: tab.url });
  const reportId = `r-${Date.now()}`;
  reports.set(reportId, report);
  await chrome.tabs.create({ url: chrome.runtime.getURL(`report/report.html?id=${reportId}`) });
  return { ok: true, reportId };
}

async function scanMulti(tabId, options) {
  const maxUrls = clamp(parseInt(options?.maxUrls, 10) || DEFAULT_MAX_URLS, 1, HARD_MAX_URLS);
  const crawlDepth = clamp(parseInt(options?.crawlDepth, 10) || DEFAULT_CRAWL_DEPTH, 1, HARD_MAX_DEPTH);

  const tab = await chrome.tabs.get(tabId);
  const startUrl = tab.url;
  const seen = new Set([startUrl]);
  const results = [];
  const depthStats = { 0: 1 };

  const startScan = await scanInExistingTab(tabId);
  results.push({ url: startUrl, title: tab.title, depth: 0, ...startScan });
  const startLinks = await collectLinks(tabId);

  const seedOrigin = safeOrigin(startUrl);
  const sitemapUrls = seedOrigin ? await discoverSeedUrls(seedOrigin) : [];
  const sitemapNew = sitemapUrls.filter(u => !seen.has(u));
  console.log(`[EU] discovery — start links: ${startLinks.length}, sitemap/robots: ${sitemapUrls.length} (${sitemapNew.length} new)`);

  const initialFrontier = [];
  if (startLinks.length) initialFrontier.push(startLinks);
  if (sitemapNew.length) initialFrontier.push(sitemapNew);
  let frontierLinks = initialFrontier;
  let remainingBudget = Math.max(0, maxUrls - 1);

  for (let depth = 1; depth <= crawlDepth; depth++) {
    if (remainingBudget <= 0 || !frontierLinks.length) break;

    const levelsLeft = crawlDepth - depth + 1;
    const levelBudget = Math.max(1, Math.ceil(remainingBudget / levelsLeft));

    const toScan = [];
    outer: for (const links of frontierLinks) {
      for (const link of links) {
        if (toScan.length >= levelBudget) break outer;
        if (!seen.has(link)) {
          seen.add(link);
          toScan.push(link);
        }
      }
    }
    if (!toScan.length) break;

    remainingBudget -= toScan.length;
    depthStats[depth] = toScan.length;
    console.log(`[EU] depth ${depth}/${crawlDepth}: scanning ${toScan.length} URLs (budget=${levelBudget}, remaining=${remainingBudget})`);

    const collectForNext = depth < crawlDepth;
    const queue = [...toScan];
    const active = new Set();
    const nextLinks = [];

    async function launch(url) {
      try {
        const r = await scanInNewTab(url, collectForNext);
        const { links, ...scan } = r;
        results.push({ url, depth, ...scan });
        if (collectForNext && links && links.length) nextLinks.push(links);
      } catch (err) {
        console.warn(`[EU] scan failed at depth ${depth}: ${url}`, err);
        results.push({ url, depth, error: String(err?.message || err), violations: [], passes: [], incomplete: [], inapplicable: [] });
      }
    }

    function pump() {
      while (active.size < CONCURRENT_TABS && queue.length) {
        const url = queue.shift();
        const p = launch(url).finally(() => { active.delete(p); });
        active.add(p);
      }
    }

    pump();
    while (active.size > 0) {
      await Promise.race(active);
      pump();
    }

    frontierLinks = nextLinks;
  }

  console.log(`[EU] crawl complete — pages per depth:`, depthStats);
  const report = buildReport(results, { mode: "multi", seedUrl: startUrl, maxUrls, crawlDepth, depthStats });
  const reportId = `r-${Date.now()}`;
  reports.set(reportId, report);
  await chrome.tabs.create({ url: chrome.runtime.getURL(`report/report.html?id=${reportId}`) });
  return { ok: true, reportId };
}

async function collectLinks(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));

      try {
        Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
        Object.defineProperty(document, "hidden", { value: false, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      } catch {}

      const selector = 'a[href], area[href], [data-href], [data-url], [data-to], [data-path], [role="link"]';

      async function scrollAll() {
        const doc = document.documentElement;
        const originY = window.scrollY;
        let lastHeight = -1;
        for (let i = 0; i < 20; i++) {
          const h = Math.max(doc.scrollHeight, document.body?.scrollHeight || 0);
          if (h === lastHeight && i > 2) break;
          lastHeight = h;
          window.scrollTo(0, h);
          const scrollables = [...document.querySelectorAll("*")].filter(el => {
            if (!(el instanceof HTMLElement)) return false;
            const s = getComputedStyle(el);
            return (s.overflowY === "auto" || s.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 50;
          });
          for (const el of scrollables) el.scrollTop = el.scrollHeight;
          await sleep(350);
        }
        window.scrollTo(0, originY);
        await sleep(200);
      }

      async function waitStable() {
        let prev = -1, stableFor = 0;
        const start = Date.now();
        while (Date.now() - start < 10000) {
          const count = document.querySelectorAll(selector).length;
          if (count === prev) {
            stableFor += 300;
            if (count > 0 && stableFor >= 600) break;
          } else {
            prev = count;
            stableFor = 0;
          }
          await sleep(300);
        }
      }

      await waitStable();
      await scrollAll();
      await waitStable();

      const loc = location;
      const seen = new Set();
      const out = [];
      const ASSET_RX = /\.(js|mjs|css|png|jpg|jpeg|gif|svg|ico|webp|webm|avif|woff2?|ttf|eot|otf|mp4|mp3|wav|pdf|json|xml|txt|map|zip|gz|br)$/i;
      const SKIP_PREFIX = ["/_next/", "/_nuxt/", "/__nextjs", "/static/", "/assets/", "/api/", "/cdn-cgi/"];

      function tryAdd(raw) {
        if (!raw || typeof raw !== "string") return;
        raw = raw.trim();
        if (!raw || raw.startsWith("#") || raw.startsWith("javascript:") || raw.startsWith("mailto:") || raw.startsWith("tel:")) return;
        try {
          const u = new URL(raw, loc.href);
          if (u.protocol !== "http:" && u.protocol !== "https:") return;
          if (u.hostname !== loc.hostname) return;
          const p = u.pathname;
          if (SKIP_PREFIX.some(pre => p.startsWith(pre))) return;
          if (ASSET_RX.test(p)) return;
          u.hash = "";
          const s = u.toString();
          if (!seen.has(s) && s !== loc.href) { seen.add(s); out.push(s); }
        } catch {}
      }

      for (const el of document.querySelectorAll(selector)) {
        const href =
          el.getAttribute("href") ||
          el.getAttribute("data-href") ||
          el.getAttribute("data-url") ||
          el.getAttribute("data-to") ||
          el.getAttribute("data-path");
        tryAdd(href);
      }

      const PATH_RX = /"(\/[A-Za-z0-9_\-\/.]{1,200})"/g;
      for (const script of document.querySelectorAll('script[type="application/json"], script#__NEXT_DATA__, script#__NUXT_DATA__, script[data-n-data]')) {
        const text = script.textContent || "";
        if (!text || text.length > 2_000_000) continue;
        for (const m of text.matchAll(PATH_RX)) tryAdd(m[1]);
      }

      return out;
    }
  });
  return result || [];
}

async function scanInExistingTab(tabId) {
  await injectAxe(tabId);
  return runContentScan(tabId);
}

async function scanInNewTab(url, collectNextLinks = false) {
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await waitForTabComplete(tab.id, TAB_TIMEOUT_MS);
    await sleep(SETTLE_MS);
    await injectAxe(tab.id);
    const r = await runContentScan(tab.id);
    if (collectNextLinks) {
      try {
        r.links = await collectLinks(tab.id);
        console.log(`[EU]   ${url} → ${r.links.length} link(s)`);
      } catch (err) {
        console.warn(`[EU]   ${url} → collectLinks failed`, err);
        r.links = [];
      }
    }
    return r;
  } finally {
    try { await chrome.tabs.remove(tab.id); } catch {}
  }
}

async function injectAxe(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    files: ["lib/axe.min.js"],
    world: "ISOLATED"
  });
}

function runContentScan(tabId) {
  return new Promise(async (resolve, reject) => {
    const timeoutId = setTimeout(() => {
      pending.delete(tabId);
      reject(new Error("scan timeout"));
    }, TAB_TIMEOUT_MS);
    pending.set(tabId, { resolve, reject, timeoutId });
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: false },
        files: ["content-script.js"],
        world: "ISOLATED"
      });
    } catch (err) {
      clearTimeout(timeoutId);
      pending.delete(tabId);
      reject(err);
    }
  });
}

function handleResult(payload, sender) {
  const tabId = sender?.tab?.id;
  const entry = pending.get(tabId);
  if (!entry) return { ok: true };
  clearTimeout(entry.timeoutId);
  pending.delete(tabId);
  entry.resolve(payload);
  return { ok: true };
}

function handleError(payload, sender) {
  const tabId = sender?.tab?.id;
  const entry = pending.get(tabId);
  if (!entry) return { ok: true };
  clearTimeout(entry.timeoutId);
  pending.delete(tabId);
  entry.reject(new Error(payload?.reason || "content script error"));
  return { ok: true };
}

function buildReport(pages, meta) {
  const issueRows = [];
  const criterionStats = new Map();
  for (const c of ALL_AA_CRITERIA) {
    criterionStats.set(c.num, { pagesPassed: new Set(), pagesFailed: new Set(), totalViolations: 0 });
  }

  for (const p of pages) {
    const pageUrl = p.url;
    const failed = new Set();
    for (const v of p.violations || []) {
      const crits = extractCriteriaFromTags(v.tags || []);
      for (const crit of crits) {
        failed.add(crit.num);
        const st = criterionStats.get(crit.num);
        if (st) { st.pagesFailed.add(pageUrl); st.totalViolations++; }
        issueRows.push({
          url: pageUrl,
          wcag_criterion: crit.num,
          wcag_level: crit.level,
          wcag_name: crit.name,
          rule_id: v.ruleId,
          impact: v.impact,
          selector: v.selector,
          html_snippet: v.html,
          failure_summary: v.failureSummary,
          help_url: v.helpUrl
        });
      }
    }
    for (const c of ALL_AA_CRITERIA) {
      if (!failed.has(c.num)) {
        const st = criterionStats.get(c.num);
        if (st && !p.error) st.pagesPassed.add(pageUrl);
      }
    }
  }

  const summaryRows = ALL_AA_CRITERIA.map(c => {
    const st = criterionStats.get(c.num);
    return {
      wcag_criterion: c.num,
      level: c.level,
      name: c.name,
      status: st.pagesFailed.size === 0 ? "PASS" : "FAIL",
      pages_passed: st.pagesPassed.size,
      pages_failed: st.pagesFailed.size,
      total_violations: st.totalViolations
    };
  });

  const pagesRows = pages.map(p => ({
    url: p.url,
    depth: p.depth ?? "",
    status: p.error ? "failed" : "scanned",
    violations: (p.violations || []).length,
    error: p.error || ""
  }));

  return {
    meta: { ...meta, generatedAt: new Date().toISOString(), totalPages: pages.length },
    summaryRows,
    issueRows,
    pagesRows,
    pages
  };
}

async function downloadCsv(reportId) {
  const report = reports.get(reportId);
  if (!report) return { ok: false, error: "Report expired" };

  const summaryCsv = toCsv(
    ["wcag_criterion", "level", "name", "status", "pages_passed", "pages_failed", "total_violations"],
    report.summaryRows
  );
  const issuesCsv = toCsv(
    ["url", "wcag_criterion", "wcag_level", "wcag_name", "rule_id", "impact", "selector", "html_snippet", "failure_summary", "help_url"],
    report.issueRows
  );
  const pagesCsv = toCsv(
    ["url", "depth", "status", "violations", "error"],
    report.pagesRows
  );

  const combined =
    `# EnableUser Accessibility Report\r\n` +
    `# Generated: ${report.meta.generatedAt}\r\n` +
    `# Seed URL: ${report.meta.seedUrl}\r\n` +
    `# Pages scanned: ${report.meta.totalPages}\r\n` +
    `\r\n## WCAG 2.1 AA Summary\r\n` +
    summaryCsv + `\r\n\r\n## Issues\r\n` + issuesCsv +
    `\r\n\r\n## Pages\r\n` + pagesCsv;

  const dataUrl = "data:text/csv;charset=utf-8," + encodeURIComponent(combined);
  const host = safeHost(report.meta.seedUrl);
  const stamp = report.meta.generatedAt.replace(/[:.]/g, "-");
  await chrome.downloads.download({
    url: dataUrl,
    filename: `enableuser-report-${host}-${stamp}.csv`,
    saveAs: false
  });
  return { ok: true };
}

function safeHost(u) {
  try { return new URL(u).hostname.replace(/[^a-z0-9.-]/gi, "_"); } catch { return "site"; }
}
function dedupe(arr) { return [...new Set(arr)]; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
function safeOrigin(u) { try { return new URL(u).origin; } catch { return null; } }

async function discoverSeedUrls(origin) {
  const sitemapCandidates = new Set([`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`]);
  try {
    const res = await fetch(`${origin}/robots.txt`, { credentials: "omit", cache: "no-store" });
    if (res.ok) {
      const txt = await res.text();
      for (const m of txt.matchAll(/sitemap:\s*(\S+)/gi)) {
        try { sitemapCandidates.add(new URL(m[1], origin).toString()); } catch {}
      }
    }
  } catch {}

  const found = new Set();
  const visited = new Set();
  for (const sm of sitemapCandidates) {
    await walkSitemap(sm, origin, visited, found, 0);
  }
  return [...found];
}

async function walkSitemap(sitemapUrl, origin, visited, found, depth) {
  if (depth > 2 || visited.has(sitemapUrl) || found.size > HARD_MAX_URLS * 4) return;
  visited.add(sitemapUrl);
  let text;
  try {
    const res = await fetch(sitemapUrl, { credentials: "omit", cache: "no-store" });
    if (!res.ok) return;
    text = await res.text();
  } catch { return; }

  const isIndex = /<sitemapindex[\s>]/i.test(text);
  const locs = [...text.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map(m => m[1]);

  if (isIndex) {
    for (const loc of locs) {
      try {
        const u = new URL(loc);
        if (u.origin === origin) await walkSitemap(u.toString(), origin, visited, found, depth + 1);
      } catch {}
    }
  } else {
    for (const loc of locs) {
      try {
        const u = new URL(loc);
        if (u.origin !== origin) continue;
        if (u.protocol !== "http:" && u.protocol !== "https:") continue;
        u.hash = "";
        found.add(u.toString());
      } catch {}
    }
  }
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(handler);
      reject(new Error("tab load timeout"));
    }, timeoutMs);
    function handler(id, info) {
      if (id === tabId && info.status === "complete") {
        clearTimeout(t);
        chrome.tabs.onUpdated.removeListener(handler);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(handler);
    chrome.tabs.get(tabId).then(tab => {
      if (tab.status === "complete") {
        clearTimeout(t);
        chrome.tabs.onUpdated.removeListener(handler);
        resolve();
      }
    }).catch(() => {});
  });
}
