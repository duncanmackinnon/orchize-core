const SCENARIOS = {
  invoice: {
    text: "Reconcile 14 supplier invoice totals against purchase order sums.",
    forceHold: false
  },
  pricing: {
    text: "Compare regional internet and mobile plans and draft a summary memo.",
    forceHold: false
  },
  repo: {
    text: "Patch the validation check in packages/router/src/runtime and run tests.",
    forceHold: false
  },
  hold: {
    text: "Draft a quarterly rollout plan while all subscription windows are held at reserve.",
    forceHold: true
  }
};

export function evaluateBrief({ text, forceHold = false }) {
  const prompt = String(text ?? "").trim();
  if (!prompt) {
    return { state: "empty" };
  }

  const lower = prompt.toLowerCase();
  if (forceHold || /\b(reserve|exhausted|all pools held)\b/.test(lower)) {
    return {
      state: "held",
      reason: "Codex and Antigravity are both at or below the 1% reserve threshold, and extra API cash spend is locked at $0.00."
    };
  }

  if (/\b(invoice|reconcil|arithmetic|sum|totals?|median|lookup|one-line|single-line|purchase order)\b/.test(lower)) {
    return {
      state: "receipt",
      admission: "Local rules (0 LLM tokens)",
      route: "Deterministic local executor",
      cash: "$0.00 (no model call)",
      boundary: "Local read-only verification",
      verify: "Typed arithmetic reconciliation",
      rationale: "Task matches typed arithmetic and exact lookup rules, so Orchize finishes locally without consuming provider quota.",
      candidates: [
        { name: "Deterministic local", status: "Selected", note: "Matched typed arithmetic rules" },
        { name: "Codex subscription", status: "Skipped", note: "Model skipped on deterministic match" },
        { name: "Antigravity subscription", status: "Skipped", note: "Model skipped on deterministic match" },
        { name: "BYOK metered API", status: "Skipped", note: "Extra spend cap locked at $0.00" }
      ]
    };
  }

  if (/\b(patch|repo|repository|tests?|bug|diff|packages\/|code|refactor)\b/.test(lower)) {
    return {
      state: "receipt",
      admission: "Local rules (0 LLM tokens)",
      route: "Codex subscription (Deeper reasoning)",
      cash: "$0.00 (included quota)",
      boundary: "Isolated container diff + operator approval",
      verify: "Test suite run + patch read-back",
      rationale: "Multi-file repository change routes to Codex deeper reasoning inside an approval-gated diff boundary.",
      candidates: [
        { name: "Deterministic local", status: "Not matched", note: "Requires multi-file code reasoning" },
        { name: "Codex subscription", status: "Selected", note: "5h: 82%, weekly: 48% (headroom ready)" },
        { name: "Antigravity subscription", status: "Standby", note: "5h: 91%, weekly: 97% (available fallback)" },
        { name: "BYOK metered API", status: "Blocked", note: "Extra spend cap locked at $0.00" }
      ]
    };
  }

  return {
    state: "receipt",
    admission: "Local rules (0 LLM tokens)",
    route: "Antigravity subscription (Focused reasoning)",
    cash: "$0.00 (included quota)",
    boundary: "Scoped read-only session",
    verify: "Deterministic canary + citation checks",
    rationale: "Codex weekly window is at 0% (held at <= 1% reserve), so Orchize hands the task to Antigravity within included capacity.",
    candidates: [
      { name: "Deterministic local", status: "Not matched", note: "Prose synthesis requires model inference" },
      { name: "Codex subscription", status: "Held <= 1%", note: "5h: 87%, weekly: 0% (reserve hold)" },
      { name: "Antigravity subscription", status: "Selected", note: "5h: 91%, weekly: 97% (headroom ready)" },
      { name: "BYOK metered API", status: "Blocked", note: "Extra spend cap locked at $0.00" }
    ]
  };
}

function copyText(text) {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  }
  return fallbackCopy(text);
}

function fallbackCopy(text) {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.left = "-9999px";
  document.body.appendChild(area);
  area.select();
  document.execCommand("copy");
  area.remove();
  return Promise.resolve();
}

function initMobileNav() {
  const menuBtn = document.getElementById("mobile-menu-btn");
  const nav = document.getElementById("mobile-nav");
  const closeBtn = document.getElementById("mobile-nav-close");
  const links = [...nav.querySelectorAll("a[href]")];

  function setOpen(open, restoreFocus = false) {
    nav.hidden = !open;
    menuBtn.setAttribute("aria-expanded", String(open));
    if (open && links[0]) {
      links[0].focus();
    } else if (!open && restoreFocus) {
      menuBtn.focus();
    }
  }

  menuBtn.addEventListener("click", () => setOpen(nav.hidden, false));
  closeBtn.addEventListener("click", () => setOpen(false, true));
  links.forEach((link) => link.addEventListener("click", () => setOpen(false, false)));

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !nav.hidden) {
      setOpen(false, true);
    }
  });
}

function initRouter() {
  const pills = [...document.querySelectorAll("[data-scenario]")];
  const form = document.getElementById("router-form");
  const input = document.getElementById("router-input");
  const clearBtn = document.getElementById("router-clear");
  const statusEl = document.getElementById("router-status");
  const emptyBox = document.getElementById("router-empty");
  const loadingBox = document.getElementById("router-loading");
  const heldBox = document.getElementById("router-held");
  const heldReason = document.getElementById("router-held-reason");
  const receiptBox = document.getElementById("router-receipt");
  const candidateList = document.getElementById("candidate-list");
  const copyJsonBtn = document.getElementById("router-copy-json");
  const copyStatus = document.getElementById("router-copy-status");
  const loadExampleBtn = document.getElementById("router-load-example");
  const recoverPricingBtn = document.getElementById("router-recover-pricing");
  const recoverInvoiceBtn = document.getElementById("router-recover-invoice");

  const recAdmission = document.getElementById("rec-admission");
  const recRoute = document.getElementById("rec-route");
  const recCash = document.getElementById("rec-cash");
  const recBoundary = document.getElementById("rec-boundary");
  const recVerify = document.getElementById("rec-verify");
  const recRationale = document.getElementById("rec-rationale");

  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  let seq = 0;
  let currentReceipt = null;

  function setActivePill(key) {
    pills.forEach((pill) => {
      const match = pill.dataset.scenario === key;
      pill.classList.toggle("is-active", match);
      pill.setAttribute("aria-pressed", String(match));
    });
  }

  function showPane(pane) {
    emptyBox.hidden = pane !== "empty";
    loadingBox.hidden = pane !== "loading";
    heldBox.hidden = pane !== "held";
    receiptBox.hidden = pane !== "receipt";
  }

  function render(result) {
    copyStatus.textContent = "";
    statusEl.classList.remove("is-ok", "is-err");

    if (result.state === "empty") {
      currentReceipt = null;
      showPane("empty");
      statusEl.textContent = "Awaiting brief";
      return;
    }

    if (result.state === "held") {
      currentReceipt = null;
      showPane("held");
      heldReason.textContent = result.reason;
      statusEl.textContent = "Held at reserve";
      statusEl.classList.add("is-err");
      return;
    }

    currentReceipt = {
      admission: result.admission,
      selectedRoute: result.route,
      extraCash: result.cash,
      approvalBoundary: result.boundary,
      verificationGate: result.verify,
      candidates: result.candidates
    };

    recAdmission.textContent = result.admission;
    recRoute.textContent = result.route;
    recCash.textContent = result.cash;
    recBoundary.textContent = result.boundary;
    recVerify.textContent = result.verify;
    recRationale.textContent = result.rationale;

    candidateList.replaceChildren();
    result.candidates.forEach((cand) => {
      const li = document.createElement("li");
      li.className = `candidate-row${cand.status === "Selected" ? " is-selected" : ""}`;

      const head = document.createElement("div");
      head.className = "candidate-head";

      const title = document.createElement("span");
      title.className = "candidate-title";
      title.textContent = cand.name;

      const status = document.createElement("span");
      status.className = "candidate-pill";
      status.textContent = cand.status;

      const note = document.createElement("p");
      note.className = "candidate-note";
      note.textContent = cand.note;

      head.append(title, status);
      li.append(head, note);
      candidateList.appendChild(li);
    });

    showPane("receipt");
    statusEl.textContent = "Route selected";
    statusEl.classList.add("is-ok");
  }

  function evaluate({ forceHold = false, withLoading = false } = {}) {
    const token = ++seq;
    const text = input.value;
    if (withLoading && !reducedMotion && text.trim()) {
      showPane("loading");
      statusEl.classList.remove("is-ok", "is-err");
      statusEl.textContent = "Evaluating";
      window.setTimeout(() => {
        if (token !== seq) return;
        render(evaluateBrief({ text, forceHold }));
      }, 110);
      return;
    }
    render(evaluateBrief({ text, forceHold }));
  }

  function selectScenario(key, withLoading = false) {
    const preset = SCENARIOS[key];
    if (!preset) return;
    input.value = preset.text;
    setActivePill(key);
    evaluate({ forceHold: preset.forceHold, withLoading });
  }

  pills.forEach((pill) => {
    pill.addEventListener("click", () => selectScenario(pill.dataset.scenario, true));
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    setActivePill("");
    evaluate({ withLoading: true });
  });

  input.addEventListener("input", () => {
    setActivePill("");
  });

  clearBtn.addEventListener("click", () => {
    input.value = "";
    setActivePill("");
    evaluate();
    input.focus();
  });

  loadExampleBtn.addEventListener("click", () => selectScenario("invoice", false));
  recoverPricingBtn.addEventListener("click", () => selectScenario("pricing", false));
  recoverInvoiceBtn.addEventListener("click", () => selectScenario("invoice", false));

  copyJsonBtn.addEventListener("click", async () => {
    if (!currentReceipt) return;
    await copyText(JSON.stringify(currentReceipt, null, 2));
    copyStatus.textContent = "Copied JSON";
  });

  selectScenario("invoice", false);
}

function initPilotForm() {
  const form = document.getElementById("pilot-form");
  const summary = document.getElementById("form-error-summary");
  const emailInput = document.getElementById("pilot-email");
  const roleSelect = document.getElementById("pilot-role");
  const workflowInput = document.getElementById("pilot-workflow");
  const outputBox = document.getElementById("pilot-output");
  const briefPre = document.getElementById("pilot-brief-text");
  const copyBtn = document.getElementById("pilot-copy");
  const downloadBtn = document.getElementById("pilot-download");
  const resetBtn = document.getElementById("pilot-reset");
  const copyStatus = document.getElementById("pilot-copy-status");

  let latestPayload = null;

  function setError(input, errorId, message) {
    const el = document.getElementById(errorId);
    if (message) {
      input.setAttribute("aria-invalid", "true");
      el.textContent = message;
      el.hidden = false;
    } else {
      input.removeAttribute("aria-invalid");
      el.textContent = "";
      el.hidden = true;
    }
  }

  function clearErrors() {
    summary.hidden = true;
    summary.textContent = "";
    setError(emailInput, "pilot-email-error", "");
    setError(workflowInput, "pilot-workflow-error", "");
  }

  emailInput.addEventListener("input", () => setError(emailInput, "pilot-email-error", ""));
  workflowInput.addEventListener("input", () => setError(workflowInput, "pilot-workflow-error", ""));

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    clearErrors();
    copyStatus.textContent = "";

    const invalid = [];
    const email = emailInput.value.trim();
    const workflow = workflowInput.value.trim();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError(emailInput, "pilot-email-error", "Enter a valid work email (for example, name@company.com).");
      invalid.push(emailInput);
    }
    if (workflow.length < 10) {
      setError(workflowInput, "pilot-workflow-error", "Describe the recurring workflow in at least 10 characters.");
      invalid.push(workflowInput);
    }

    if (invalid.length > 0) {
      summary.textContent = `${invalid.length} ${invalid.length === 1 ? "field needs" : "fields need"} attention before building the local brief.`;
      summary.hidden = false;
      invalid[0].focus();
      return;
    }

    const roleLabel = roleSelect.options[roleSelect.selectedIndex].text;
    latestPayload = {
      generatedAt: new Date().toISOString(),
      mode: "unhosted-local-brief",
      email,
      role: roleLabel,
      recurringWorkflow: workflow,
      defaultConstraints: {
        extraPaidApiLimitUsd: 0,
        subscriptionReservePct: 1,
        workspaceWrites: "Approval gated"
      }
    };

    briefPre.textContent = [
      "Orchize local pilot brief (browser only)",
      `Email: ${email}`,
      `Role: ${roleLabel}`,
      `Workflow: ${workflow}`,
      "Defaults: $0.00 extra API spend cap, 1% subscription reserve, approval-gated diffs."
    ].join("\n");

    outputBox.hidden = false;
    copyStatus.textContent = "Generated locally. Nothing was transmitted.";
    briefPre.focus();
  });

  copyBtn.addEventListener("click", async () => {
    if (!briefPre.textContent) return;
    await copyText(briefPre.textContent);
    copyStatus.textContent = "Copied local brief to clipboard.";
  });

  downloadBtn.addEventListener("click", () => {
    if (!latestPayload) return;
    const blob = new Blob([JSON.stringify(latestPayload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "orchize-local-pilot-brief.json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    copyStatus.textContent = "Downloaded orchize-local-pilot-brief.json locally.";
  });

  resetBtn.addEventListener("click", () => {
    clearErrors();
    form.reset();
    latestPayload = null;
    outputBox.hidden = true;
    copyStatus.textContent = "";
    emailInput.focus();
  });
}

function initPolicyDialog() {
  const dialog = document.getElementById("data-policy-dialog");
  const openBtn = document.getElementById("open-policy-dialog");
  const footerBtn = document.getElementById("footer-policy-btn");
  const closeBtn = document.getElementById("close-policy-dialog");
  const confirmBtn = document.getElementById("confirm-policy-dialog");
  let lastTrigger = null;

  function openDialog(trigger) {
    lastTrigger = trigger;
    if (typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
  }

  function closeDialog() {
    if (typeof dialog.close === "function" && dialog.open) {
      dialog.close();
    } else {
      dialog.removeAttribute("open");
      lastTrigger?.focus();
    }
  }

  [openBtn, footerBtn].forEach((btn) => {
    if (btn) btn.addEventListener("click", () => openDialog(btn));
  });
  [closeBtn, confirmBtn].forEach((btn) => {
    if (btn) btn.addEventListener("click", closeDialog);
  });

  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeDialog();
  });

  dialog.addEventListener("close", () => {
    lastTrigger?.focus();
  });
}

if (typeof document !== "undefined") {
  initMobileNav();
  initRouter();
  initPilotForm();
  initPolicyDialog();
}
