import { toCsv } from "./lib/csv-writer.js";
import { ALL_AA_CRITERIA, extractCriteriaFromTags } from "./lib/wcag-tags.js";

const MAX_MULTI_URLS = 30;
const CONCURRENT_TABS = 5;
const TAB_TIMEOUT_MS = 45_000;
const SETTLE_MS = 1_200;

const pending = new Map();
const reports = new Map();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "SCAN_CURRENT") sendResponse(await scanCurrent(msg.tabId));
      else if (msg.type === "SCAN_MULTI") sendResponse(await scanMulti(msg.tabId));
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

async function scanMulti(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const links = await collectLinks(tabId);
  const startUrl = tab.url;
  const urls = dedupe([startUrl, ...links]).slice(0, MAX_MULTI_URLS);

  const results = [];
  results.push({ url: startUrl, title: tab.title, ...(await scanInExistingTab(tabId)) });

  const rest = urls.filter(u => u !== startUrl);
  const queue = [...rest];
  const active = new Set();

  async function launch(url) {
    try {
      const r = await scanInNewTab(url);
      results.push({ url, ...r });
    } catch (err) {
      results.push({ url, error: String(err?.message || err), violations: [], passes: [], incomplete: [], inapplicable: [] });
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

  const report = buildReport(results, { mode: "multi", seedUrl: startUrl });
  const reportId = `r-${Date.now()}`;
  reports.set(reportId, report);
  await chrome.tabs.create({ url: chrome.runtime.getURL(`report/report.html?id=${reportId}`) });
  return { ok: true, reportId };
}

async function collectLinks(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const loc = location;
      const seen = new Set();
      const out = [];
      for (const a of document.querySelectorAll("a[href]")) {
        try {
          const u = new URL(a.getAttribute("href"), loc.href);
          if (u.protocol !== "http:" && u.protocol !== "https:") continue;
          if (u.hostname !== loc.hostname) continue;
          u.hash = "";
          const s = u.toString();
          if (!seen.has(s) && s !== loc.href) { seen.add(s); out.push(s); }
        } catch {}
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

async function scanInNewTab(url) {
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await waitForTabComplete(tab.id, TAB_TIMEOUT_MS);
    await sleep(SETTLE_MS);
    await injectAxe(tab.id);
    const r = await runContentScan(tab.id);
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
    ["url", "status", "violations", "error"],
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
