const reportId = new URLSearchParams(location.search).get("id");

function send(msg) {
  return new Promise(resolve => chrome.runtime.sendMessage(msg, resolve));
}

function el(tag, props = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v;
    else if (k === "html") e.innerHTML = v;
    else if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of children) e.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  return e;
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

(async () => {
  const res = await send({ type: "GET_REPORT", reportId });
  const report = res?.report;
  if (!report) {
    document.body.innerHTML = "<div class='wrap' style='padding:40px'><h1>Report not available</h1><p>The report has expired. Run a new scan from the popup.</p></div>";
    return;
  }

  let modeLabel;
  if (report.meta.mode === "single") {
    modeLabel = "Single-page scan";
  } else {
    const breakdown = report.meta.depthStats
      ? " · " + Object.entries(report.meta.depthStats)
          .sort((a, b) => Number(a[0]) - Number(b[0]))
          .map(([d, n]) => `d${d}:${n}`).join(" ")
      : "";
    modeLabel = `Multi-page scan (depth ${report.meta.crawlDepth ?? 1}, max ${report.meta.maxUrls ?? report.meta.totalPages})${breakdown}`;
  }
  document.getElementById("meta").textContent =
    `${modeLabel} · ${report.meta.totalPages} page(s) · generated ${new Date(report.meta.generatedAt).toLocaleString()} · seed: ${report.meta.seedUrl}`;

  const totalViolations = report.issueRows.length;
  const byImpact = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  for (const i of report.issueRows) if (byImpact[i.impact] != null) byImpact[i.impact]++;
  const passedCriteria = report.summaryRows.filter(r => r.status === "PASS").length;
  const failedCriteria = report.summaryRows.filter(r => r.status === "FAIL").length;

  const stats = document.getElementById("stats");
  stats.appendChild(makeStat("Pages scanned", report.meta.totalPages));
  stats.appendChild(makeStat("Total issues", totalViolations));
  stats.appendChild(makeStat("Criteria passed", passedCriteria));
  stats.appendChild(makeStat("Criteria failed", failedCriteria, "fail"));
  stats.appendChild(makeStat("Critical", byImpact.critical, "critical"));
  stats.appendChild(makeStat("Serious", byImpact.serious, "serious"));
  stats.appendChild(makeStat("Moderate", byImpact.moderate, "moderate"));
  stats.appendChild(makeStat("Minor", byImpact.minor, "minor"));

  const sumBody = document.querySelector("#summary-table tbody");
  for (const r of report.summaryRows) {
    const tr = el("tr", {}, [
      el("td", {}, [r.wcag_criterion]),
      el("td", {}, [r.level]),
      el("td", {}, [r.name]),
      el("td", { class: r.status === "PASS" ? "pass" : "fail" }, [r.status]),
      el("td", {}, [String(r.pages_passed)]),
      el("td", {}, [String(r.pages_failed)]),
      el("td", {}, [String(r.total_violations)])
    ]);
    sumBody.appendChild(tr);
  }

  const pagesBody = document.querySelector("#pages-table tbody");
  for (const p of report.pagesRows) {
    const a = el("a", { href: p.url, target: "_blank", rel: "noopener" }, [p.url]);
    const urlCell = el("td", { class: "url", title: p.url });
    urlCell.appendChild(a);
    pagesBody.appendChild(el("tr", {}, [
      urlCell,
      el("td", {}, [String(p.depth ?? "")]),
      el("td", {}, [p.status]),
      el("td", {}, [String(p.violations)]),
      el("td", {}, [p.error || ""])
    ]));
  }

  const issuesBody = document.querySelector("#issues-table tbody");
  for (const i of report.issueRows) {
    const mainRow = el("tr", { class: "issue-row" });
    const urlA = el("a", { href: i.url, target: "_blank", rel: "noopener" }, [i.url]);
    const urlCell = el("td", { class: "url", title: i.url });
    urlCell.appendChild(urlA);
    mainRow.appendChild(urlCell);
    mainRow.appendChild(el("td", {}, [i.wcag_criterion]));
    mainRow.appendChild(el("td", {}, [i.wcag_level]));
    mainRow.appendChild(el("td", {}, [i.rule_id]));
    mainRow.appendChild(el("td", { class: `impact-${i.impact || "minor"}` }, [i.impact || ""]));
    mainRow.appendChild(el("td", {}, [i.failure_summary || i.wcag_name]));

    const detailRow = el("tr", { class: "issue-detail-row" });
    const detailCell = el("td", { colspan: "6" });
    detailCell.appendChild(el("div", { class: "issue-details", html:
      `<strong>Selector:</strong> ${escape(i.selector)}\n<strong>HTML:</strong> ${escape(i.html_snippet)}\n<strong>Help:</strong> <a href="${escape(i.help_url)}" target="_blank" rel="noopener">${escape(i.help_url)}</a>`
    }));
    detailRow.appendChild(detailCell);

    mainRow.addEventListener("click", () => mainRow.classList.toggle("expanded"));
    issuesBody.appendChild(mainRow);
    issuesBody.appendChild(detailRow);
  }

  document.getElementById("btn-download").addEventListener("click", async () => {
    const r = await send({ type: "DOWNLOAD_CSV", reportId });
    if (!r?.ok) alert(r?.error || "Download failed");
  });
})();

function makeStat(label, value, cls = "") {
  const e = document.createElement("div");
  e.className = "stat " + cls;
  const l = document.createElement("div");
  l.className = "label"; l.textContent = label;
  const v = document.createElement("div");
  v.className = "value"; v.textContent = String(value);
  e.appendChild(l); e.appendChild(v);
  return e;
}
