(async () => {
  try {
    if (typeof window.axe === "undefined") throw new Error("axe-core not loaded");

    if (document.readyState !== "complete") {
      await new Promise(r => window.addEventListener("load", r, { once: true }));
    }

    const started = performance.now();
    const res = await window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      resultTypes: ["violations", "passes", "incomplete", "inapplicable"]
    });
    const durationMs = Math.round(performance.now() - started);

    const violations = [];
    for (const v of res.violations) {
      for (const node of v.nodes) {
        violations.push({
          ruleId: v.id,
          impact: node.impact || v.impact || "minor",
          tags: v.tags,
          helpUrl: v.helpUrl,
          description: v.description,
          selector: Array.isArray(node.target) ? node.target.join(" ") : String(node.target || ""),
          html: (node.html || "").slice(0, 200),
          failureSummary: node.failureSummary || ""
        });
      }
    }

    chrome.runtime.sendMessage({
      type: "SCAN_RESULT",
      payload: {
        title: document.title,
        violations,
        passes: (res.passes || []).map(p => ({ id: p.id, tags: p.tags })),
        incomplete: (res.incomplete || []).map(i => ({ id: i.id, tags: i.tags, nodes: i.nodes.length })),
        inapplicable: (res.inapplicable || []).map(i => ({ id: i.id, tags: i.tags })),
        scanDurationMs: durationMs
      }
    });
  } catch (err) {
    chrome.runtime.sendMessage({
      type: "SCAN_ERROR",
      payload: { reason: String(err?.message || err) }
    });
  }
})();
