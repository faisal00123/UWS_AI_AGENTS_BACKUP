/**
 * Leads board: discovery panel (scraper + city + niche + limit, hard caps),
 * filtered list, CSV/XLSX import (preview → commit), new lead.
 */
import {
  $,
  $$,
  api,
  esc,
  errMsg,
  toast,
  promptDialog,
  confirmDialog,
  bandBadge,
  stageBadge,
  eligBadge,
  fmtDateTime,
  fmtBytes,
  tableHtml,
  STAGES,
  titleCase,
  label,
  readCookie,
} from "../lib.js";

const state = {
  q: "",
  stage: "",
  eligibility: "",
  emailFilter: "",
  city: "",
  category: "",
  source: "",
  unique: "",
  contact: "",
  discoveredFrom: "",
  discoveredTo: "",
  sort: "discovered_at",
  order: "desc",
  salesStatus: "",
  page: 1,
  pageSize: 25,
};

function querystring() {
  const p = new URLSearchParams();
  if (state.q) p.set("q", state.q);
  if (state.stage) p.set("stage", state.stage);
  if (state.eligibility) p.set("eligibility", state.eligibility);
  if (state.emailFilter === "has_email") p.set("hasEmail", "true");
  else if (state.emailFilter === "ready") {
    p.set("hasEmail", "true");
    p.set("emailStatus", "not_sent");
  } else if (state.emailFilter) p.set("emailStatus", state.emailFilter);
  if (state.city) p.set("city", state.city);
  if (state.category) p.set("category", state.category);
  if (state.source) p.set("source", state.source);
  if (state.salesStatus) p.set("salesStatus", state.salesStatus);
  if (state.unique) p.set("unique", state.unique);
  if (state.contact) p.set("contact", state.contact);
  if (state.discoveredFrom) p.set("discoveredFrom", state.discoveredFrom);
  if (state.discoveredTo) p.set("discoveredTo", state.discoveredTo);
  p.set("contact", "has_phone");
  p.set("sort", state.sort);
  p.set("order", state.order);
  p.set("page", String(state.page));
  p.set("pageSize", String(state.pageSize));
  return p.toString();
}

export function importPreviewHtml(preview) {
  const rows = (preview.rows ?? []).slice(0, 200).map((r) => {
    const status =
      r.status === "imported" ? '<span class="badge ok">imported</span>'
      : r.status === "merged" ? '<span class="badge info">merged</span>'
      : r.status === "needs_review" ?
        '<span class="badge warn">needs review</span>'
      : '<span class="badge danger">rejected</span>';
    const dup =
      r.duplicate ?
        `<span class="muted small">${esc(r.duplicate.strategy)} · ${esc(r.duplicate.score)}${r.duplicate.autoMerge ? " · auto-merge" : ""}</span>`
      : "";
    return `<tr>
      <td class="muted small">${esc(r.line)}</td>
      <td>${esc(r.name ?? r.candidate?.displayName ?? r.raw?.name ?? "")}</td>
      <td>${status} ${dup}</td>
      <td class="small">${(r.problems ?? []).map((p) => esc(p?.message ?? p)).join("; ")}</td>
    </tr>`;
  });
  return `
    <div class="grid cols-4" style="margin-bottom:12px">
      <div class="stat"><div class="label">Rows</div><div class="value sm" style="color:#ffffff">${esc(preview.totalRows)}</div></div>
      <div class="stat"><div class="label">Will import</div><div class="value sm" style="color:#ffffff">${esc(preview.imported)}</div></div>
      <div class="stat"><div class="label">Merged</div><div class="value sm" style="color:#ffffff">${esc(preview.merged)}</div></div>
      <div class="stat"><div class="label">Needs review</div><div class="value sm" style="color:#ffffff">${esc(preview.needsReview)}</div></div>
    </div>
    ${
      (preview.unmappedHeaders ?? []).length ?
        `<p class="small muted">Unmapped headers (ignored): ${esc((preview.unmappedHeaders ?? []).join(", "))}</p>`
      : ""
    }
    ${
      (preview.parseErrors ?? []).length ?
        `<div class="banner warn"><div><strong>Parse problems</strong>
          <ul class="small">${(preview.parseErrors ?? []).map((e) => `<li>Line ${esc(e.line)}: ${esc(e.message)}</li>`).join("")}</ul>
        </div></div>`
      : ""
    }
    ${tableHtml({
      head: ["Line", "Name", "Outcome", "Problems"],
      rows,
      empty: "No rows found in this file.",
    })}`;
}

async function runImport(root) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".csv,.xlsx,text/csv";
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) return;
    const isXlsx = /\.xlsx$/i.test(file.name) || file.type.includes("sheet");
    try {
      let preview;
      let commit;
      if (isXlsx) {
        const buf = await file.arrayBuffer();
        let bin = "";
        const bytes = new Uint8Array(buf);
        for (let i = 0; i < bytes.length; i += 8192) {
          bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        const json = { format: "xlsx", filename: file.name, base64: btoa(bin) };
        preview = await api("POST", "/api/leads/import/preview", { json });
        commit = async () => api("POST", "/api/leads/import", { json });
      } else {
        const text = await file.text();
        const raw = { raw: text, contentType: "text/csv" };
        preview = await api("POST", "/api/leads/import/preview", raw);
        commit = async () => api("POST", "/api/leads/import", raw);
      }

      const back = document.createElement("div");
      back.className = "modal-backdrop";
      back.innerHTML = `<div class="modal wide">
        <div class="modal-head"><h2>Import preview — ${esc(file.name)} (${esc(fmtBytes(file.size))})</h2>
          <button class="btn sm ghost" data-close>✕</button></div>
        <div data-preview>${importPreviewHtml(preview)}</div>
        <div class="modal-actions">
          <button class="btn" data-cancel>Cancel</button>
          <button class="btn primary" data-commit ${preview.totalRows === 0 ? "disabled" : ""}>Commit import</button>
        </div>
      </div>`;
      document.body.appendChild(back);
      const close = () => back.remove();
      $("[data-close]", back).addEventListener("click", close);
      $("[data-cancel]", back).addEventListener("click", close);
      $("[data-commit]", back).addEventListener("click", async (e) => {
        e.target.disabled = true;
        try {
          const result = await commit();
          close();
          toast(
            "Import committed",
            `${result.imported} imported, ${result.merged} merged, ${result.needsReview} need review, ${result.rejected} rejected.`,
          );
          state.page = 1;
          renderList(root);
        } catch (err) {
          toast("Import failed", errMsg(err), "err");
          e.target.disabled = false;
        }
      });
    } catch (err) {
      toast("Preview failed", errMsg(err), "err");
    }
  });
  input.click();
}

async function newLead(root) {
  const input = await promptDialog({
    title: "Add a lead manually",
    submitLabel: "Create lead",
    fields: [
      {
        name: "displayName",
        label: "Business name",
        type: "text",
        required: true,
      },
      {
        name: "websiteUrl",
        label: "Website URL",
        type: "text",
        placeholder: "https://…",
      },
      {
        name: "phoneE164",
        label: "Phone (E.164)",
        type: "text",
        placeholder: "+92…",
      },
      { name: "email", label: "Email", type: "text" },
      { name: "city", label: "City", type: "text" },
      { name: "address", label: "Address", type: "text" },
      {
        name: "category",
        label: "Category",
        type: "text",
        placeholder: "e.g. restaurant",
      },
      { name: "contactPersonName", label: "Contact person", type: "text" },
      { name: "requirements", label: "Requirements / notes", type: "textarea" },
    ],
  });
  if (!input) return;
  try {
    const payload = {};
    for (const [k, v] of Object.entries(input)) {
      if (typeof v === "string" && v.trim() !== "") payload[k] = v.trim();
    }
    if (!payload.displayName) {
      toast("Not created", "A business name is required.", "warn");
      return;
    }
    const result = await api("POST", "/api/leads", { json: payload });
    toast("Lead created", payload.displayName);
    state.page = 1;
    renderList(root);
    return result;
  } catch (err) {
    toast("Create failed", errMsg(err), "err");
  }
}

function emailStatusBadge(status) {
  if (status === "sent") return '<span class="badge ok">sent</span>';
  if (status === "failed") return '<span class="badge danger">failed</span>';
  if (status === "suppressed")
    return '<span class="badge warn">suppressed</span>';
  return '<span class="badge info">not sent</span>';
}

/* ---------------------------------------------------- discovery panel -- */

const SCRAPER_LABELS = {
  google_maps: "Google Maps",
  linkedin: "LinkedIn",
  website: "Website",
};

function capsLineHtml(caps) {
  if (!caps)
    return "Caps unavailable (backend discovery endpoint not reachable).";
  const per = (caps.scrapers ?? [])
    .map(
      (s) =>
        `${esc(SCRAPER_LABELS[s.scraper] ?? titleCase(s.scraper))} ${esc(s.todayUsed)}/${esc(s.todayCap)} today`,
    )
    .join(" · ");
  const token =
    caps.apifyTokenPresent ?
      '<span class="badge ok">Apify token set</span>'
    : '<span class="badge warn">Apify token not set</span>';
  return `${per} · Month $${esc(Number(caps.monthSpendUsd ?? 0).toFixed(2))} / $${esc(Number(caps.monthCapUsd ?? 0).toFixed(2))} ${token}`;
}

async function refreshCaps(root) {
  const el = $("[data-discovery-caps]", root);
  if (!el) return;
  try {
    const caps = await api("GET", "/api/leads/discover/caps");
    el.innerHTML = capsLineHtml(caps);
  } catch (err) {
    el.textContent = `Caps unavailable: ${errMsg(err)}`;
  }
}

function websiteCell(url) {
  if (!url) return '<span class="muted">—</span>';
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    host = String(url)
      .replace(/^https?:\/\//, "")
      .split("/")[0];
  }
  return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" data-website-link>${esc(host)}</a>`;
}

async function renderList(root) {
  const container = $("[data-list]", root);
  container.innerHTML = `<div class="loading"><span class="spinner"></span> Loading leads…</div>`;
  try {
    const res = await api("GET", `/api/leads?${querystring()}`);
    const rows = (res.items ?? []).map(
      (l) => `<tr class="clickable" data-id="${esc(l.id)}">
      <td><strong>${esc(l.displayName)}</strong>
        <div class="muted small">${esc(l.city ?? "")}${l.city && l.category ? " · " : ""}${esc(l.category ?? "")}</div>
        ${l.address ? `<div class="muted small">${esc(l.address)}</div>` : ""}</td>
      <td class="small">${esc(l.email ?? "—")}</td>
      <td class="small">${esc(l.phoneE164 ?? "—")}</td>
      <td class="small">${websiteCell(l.websiteUrl)}</td>
      <td class="small">${esc({ google_maps: "Google Maps", linkedin: "LinkedIn", website: "Website", openstreetmap: "OpenStreetMap", directory: "Google Maps", social: "LinkedIn", web_search: "Website", manual: "Manual" }[l.sourceRef ?? l.sourceType] ?? titleCase(String(l.sourceType ?? "—").replaceAll("_", " ")))}</td>
      <td>${emailStatusBadge(l.emailOutreachStatus)}</td>
      <td class="small"><span style="color:${{ interested: "#22c55e", not_interested: "#ef4444", no_answer: "#f59e0b", call_later: "#38bdf8", phone_busy: "#fb923c", send_details: "#a78bfa", send_prices: "#e879f9", meeting_fixed: "#2dd4bf", followup_required: "#facc15", deal_closed: "#4ade80" }[l.salesStatus] ?? "#94a3b8"};font-weight:600">${esc(l.salesStatus ? titleCase(l.salesStatus.replaceAll("_", " ")) : "—")}</span></td>
      <td class="muted small nowrap">${esc(fmtDateTime(l.discoveredAt))}</td>
    </tr>`,
    );
    const total = res.total ?? 0;
    const pages = Math.max(
      1,
      Math.ceil(total / (res.pageSize || state.pageSize)),
    );
    container.innerHTML = `
      ${tableHtml({ head: ["Business", "Email", "Phone", "Website", "Source", "Email status", "Sales Remarks", "Discovered"], rows, empty: "No leads match these filters." })}
      <div class="pager">
        <span class="muted small">${total} lead${total === 1 ? "" : "s"} · page ${res.page ?? 1} of ${pages}</span>
        <button class="btn sm" data-prev ${(res.page ?? 1) <= 1 ? "disabled" : ""}>← Prev</button>
        <button class="btn sm" data-next ${(res.page ?? 1) >= pages ? "disabled" : ""}>Next →</button>
      </div>
      <p class="muted small" style="margin:10px 0 0">
        Leads discovered from OpenStreetMap ©
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>
        — Data available under the
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">Open Database License (ODbL)</a>.
      </p>`;
    const prev = $("[data-prev]", container);
    const next = $("[data-next]", container);
    if (prev)
      prev.addEventListener("click", () => {
        state.page -= 1;
        renderList(root);
      });
    if (next)
      next.addEventListener("click", () => {
        state.page += 1;
        renderList(root);
      });
    $$("[data-sales-status]", container).forEach((sel) => {
      sel.addEventListener("click", (e) => e.stopPropagation());
      sel.addEventListener("change", async () => {
        try {
          await api(
            "PATCH",
            `/api/leads/${encodeURIComponent(sel.dataset.salesStatus)}`,
            {
              json: {
                updates: [{ field: "salesStatus", value: sel.value || null }],
              },
            },
          );
          toast("Saved", "Sales status saved.");
        } catch (err) {
          toast("Save failed", errMsg(err), "err");
        }
      });
    });
    $$("tr.clickable", container).forEach((tr) => {
      tr.addEventListener("click", () => {
        location.hash = `#/leads/${tr.dataset.id}`;
      });
    });
    $$("[data-website-link]", container).forEach((a) => {
      a.addEventListener("click", (e) => e.stopPropagation());
    });
  } catch (err) {
    container.innerHTML = `<div class="banner danger"><div><strong>Failed to load leads.</strong> ${esc(errMsg(err))}</div></div>`;
  }
}

export async function renderLeads(root, ctx) {
  let facets = { cities: [], categories: [], sources: [] };
  try {
    facets = await api("GET", "/api/leads/facets");
  } catch {
    /* dropdowns stay empty until backend facets endpoint lands */
  }
  const facetOptions = (values, current) =>
    (values ?? [])
      .map(
        (v) =>
          `<option value="${esc(v)}" ${current === v ? "selected" : ""}>${esc(titleCase(String(v).replaceAll("_", " ")))}</option>`,
      )
      .join("");
  root.innerHTML = `
    <div class="page-head">
      <div><h1>Leads</h1><p class="desc">Discovered and imported Pakistani businesses, scored and deduplicated.</p></div>
      <div class="btn-row">
        <button class="btn" data-action="send-emails">Send emails to new leads</button>
        <button class="btn" data-action="import">Import CSV / Excel</button>
        <button class="btn" data-action="export-excel">Export Excel</button>
        <button class="btn" data-action="export-pdf">Export PDF</button>
        <button class="btn primary" data-action="new">New lead</button>
      </div>
    </div>
    <div class="card tight">
      <form class="inline-form" data-discovery>
        <label class="field"><span>Scraper</span>
          <select name="scraper">
            <option value="google_maps">Google Maps</option>
            <option value="linkedin">LinkedIn</option>
            <option value="website">Website</option>
            <option value="openstreetmap">OpenStreetMap</option>
          </select></label>
        <label class="field"><span>City</span>
          <input type="text" name="city" list="discovery-cities" placeholder="e.g. Lahore" required/>
          <datalist id="discovery-cities">
            ${(facets.cities ?? []).map((c) => `<option value="${esc(c)}"></option>`).join("")}
          </datalist></label>
        <label class="field"><span>Niche / category</span>
          <input type="text" name="niche" list="discovery-niches" placeholder="e.g. gym" required/>
          <datalist id="discovery-niches">
            ${(facets.categories ?? []).map((c) => `<option value="${esc(c)}"></option>`).join("")}
          </datalist></label>
        <label class="field"><span>Limit</span>
          <input type="number" name="limit" value="5" min="1" max="50" step="1" required/></label>
        <button type="submit" class="btn primary" data-discovery-run>Run discovery</button>
      </form>
      <div data-discovery-result></div>
    </div>
    <div class="card tight">
      <form class="inline-form" data-filters>
        <label class="field"><span>Search</span>
          <input type="search" name="q" value="${esc(state.q)}" placeholder="name, city, phone…"/></label>
        <label class="field"><span>City</span>
          <input type="search" name="city" list="filter-cities" value="${esc(state.city)}" placeholder="type any city…"/>
          <datalist id="filter-cities">
            ${(facets.cities ?? []).map((c) => `<option value="${esc(c)}"></option>`).join("")}
          </datalist></label>
        <label class="field"><span>Category / niche</span>
          <input type="search" name="category" list="filter-categories" value="${esc(state.category)}" placeholder="type any category…"/>
          <datalist id="filter-categories">
            ${(facets.categories ?? []).map((c) => `<option value="${esc(c)}"></option>`).join("")}
          </datalist></label>
        <label class="field"><span>Source</span>
          <select name="source">
            <option value="">All sources</option>
            ${[
              ["google_maps", "Google Maps"],
              ["linkedin", "LinkedIn"],
              ["website", "Website"],
              ["openstreetmap", "OpenStreetMap"],
            ]
              .map(
                ([v, l]) =>
                  `<option value="${v}" ${state.source === v ? "selected" : ""}>${l}</option>`,
              )
              .join("")}
          </select></label>
        <label class="field"><span>Sales Remarks</span>
          <select name="salesStatus">
            <option value="">All remarks</option>
            <option value="interested" ${state.salesStatus === "interested" ? "selected" : ""}>Interested</option>
            <option value="not_interested" ${state.salesStatus === "not_interested" ? "selected" : ""}>Not Interested</option>
            <option value="no_answer" ${state.salesStatus === "no_answer" ? "selected" : ""}>No Answer</option>
            <option value="call_later" ${state.salesStatus === "call_later" ? "selected" : ""}>Call Later</option>
            <option value="phone_busy" ${state.salesStatus === "phone_busy" ? "selected" : ""}>Phone Busy</option>
            <option value="send_details" ${state.salesStatus === "send_details" ? "selected" : ""}>Send Details</option>
            <option value="send_prices" ${state.salesStatus === "send_prices" ? "selected" : ""}>Send Prices</option>
            <option value="meeting_fixed" ${state.salesStatus === "meeting_fixed" ? "selected" : ""}>Meeting Fixed</option>
            <option value="followup_required" ${state.salesStatus === "followup_required" ? "selected" : ""}>Follow-up Required</option>
            <option value="deal_closed" ${state.salesStatus === "deal_closed" ? "selected" : ""}>Deal Closed</option>
          </select></label>
        <button type="submit" class="btn primary">Apply</button>
        <button type="button" class="btn" data-action="clear-filters">Clear</button>
      </form>
    </div>
    <div data-email-counters></div>
    <div data-list></div>`;

  refreshCaps(root);
  $("[data-discovery]", root).addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    const btn = $("[data-discovery-run]", root);
    const resultBox = $("[data-discovery-result]", root);
    const payload = {
      scraper: f.elements.scraper.value,
      city: f.elements.city.value.trim(),
      niche: f.elements.niche.value.trim(),
      limit: Number(f.elements.limit.value),
    };
    if (!payload.city || !payload.niche) {
      toast(
        "City and niche required",
        "Pick both before running discovery.",
        "warn",
      );
      return;
    }
    if (
      !Number.isInteger(payload.limit) ||
      payload.limit < 1 ||
      payload.limit > 50
    ) {
      toast(
        "Limit must be 1 to 50",
        "Daily caps still apply on the server.",
        "warn",
      );
      return;
    }
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = "Running…";
    resultBox.innerHTML = "";
    try {
      if (payload.scraper === "openstreetmap") {
        // OpenStreetMap runs through the existing discovery service
        // (Geoapify/Overpass provider), not Apify. Niche must be a
        // supported category: clinic, restaurant, cafe, fast_food,
        // school, real_estate, retail, ecommerce,
        // professional_services, gym, fitness.
        const out = await api("POST", "/api/discovery/run", {
          json: {
            categories: [payload.niche.toLowerCase().replaceAll(" ", "_")],
            cities: [payload.city],
            maxPerRun: payload.limit,
          },
        });
        const r = out.run;
        const message =
          `openstreetmap run finished: ${r.hits} found, ${r.created} new leads, ` +
          `${r.merged} merged into existing, ${r.pendingReview} pending review, ` +
          `${r.skipped} skipped.`;
        resultBox.innerHTML = `<div class="banner info" style="margin-top:8px"><div>${esc(message)}</div></div>`;
        toast("Discovery finished", message, r.created > 0 ? "ok" : "warn");
        return;
      }
      // Direct fetch, not api(): the backend returns honest JSON bodies with
      // 501 (not connected) / 429 (cap) status, and api() would throw away
      // the server message. CSRF header mirrors lib.js api().
      const res = await fetch("/api/leads/discover", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-csrf-token": readCookie("uws_csrf") || "",
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      const message =
        data.message ?? data.error?.message ?? `HTTP ${res.status}`;
      const counts = [
        ["found", data.itemsFound ?? data.found],
        ["qualified", data.itemsQualified ?? data.qualified],
        ["rejected", data.itemsRejected ?? data.rejected],
        ["created", data.created],
      ].filter(([, v]) => v !== undefined && v !== null);
      const countsText =
        counts.length ?
          ` (${counts.map(([k, v]) => `${k} ${v}`).join(", ")})`
        : "";
      const ok = res.ok && data.ok !== false;
      resultBox.innerHTML = `<div class="banner ${ok ? "info" : "warn"}" style="margin-top:8px"><div>${esc(message)}${esc(countsText)}</div></div>`;
      toast(
        ok ? "Discovery finished" : "Discovery not run",
        `${message}${countsText}`,
        ok ? "ok" : "warn",
      );
    } catch (err) {
      resultBox.innerHTML = `<div class="banner danger" style="margin-top:8px"><div>${esc(errMsg(err))}</div></div>`;
      toast("Discovery failed", errMsg(err), "err");
    } finally {
      btn.disabled = false;
      btn.textContent = label;
      await refreshCaps(root);
      state.page = 1;
      await renderList(root);
    }
  });

  // One place that copies the filter form into state. Apply uses it,
  // and Export uses it too, so a download always carries what is typed
  // on screen right now, even if Apply was never pressed (2026-12-15:
  // Excel exported the old filter state while PDF looked correct).
  const syncFiltersFromForm = () => {
    const f = $("[data-filters]", root);
    if (!f) return;
    state.q = f.elements.q.value.trim();
    state.stage = "";
    state.unique = "";
    state.contact = "";
    state.sort = "discovered_at";
    state.order = "desc";
    state.emailFilter = state.emailFilter || "";
    state.city = f.elements.city.value.trim();
    state.category = f.elements.category.value.trim();
    state.source = f.elements.source.value;
    state.salesStatus = f.elements.salesStatus.value;
    state.discoveredFrom = "";
    state.discoveredTo = "";
  };
  $("[data-filters]", root).addEventListener("submit", (e) => {
    e.preventDefault();
    syncFiltersFromForm();
    state.page = 1;
    renderList(root);
  });
  $("[data-action=clear-filters]", root).addEventListener("click", () => {
    Object.assign(state, {
      q: "",
      stage: "",
      emailFilter: "",
      city: "",
      category: "",
      source: "",
      salesStatus: "",
      unique: "",
      contact: "",
      discoveredFrom: "",
      discoveredTo: "",
      sort: "discovered_at",
      order: "desc",
      page: 1,
    });
    renderLeads(root, ctx);
  });
  $("[data-action=import]", root).addEventListener("click", () =>
    runImport(root),
  );
  $("[data-action=new]", root).addEventListener("click", () => newLead(root));

  // Filtered export (filtration v2): Excel and PDF downloads carry the
  // current search, city, category and date-range filters, all pages.
  const exportFiltered = async (format, btn) => {
    btn.disabled = true;
    try {
      // Read the form as it stands, not the last Applied state.
      syncFiltersFromForm();
      const p = new URLSearchParams(querystring());
      p.delete("page");
      p.delete("pageSize");
      p.set("format", format);
      const res = await fetch(`/api/leads/export?${p.toString()}`, {
        credentials: "same-origin",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const cd = res.headers.get("content-disposition") ?? "";
      const match = /filename="([^"]+)"/.exec(cd);
      const filename = match ? match[1] : `leads-export.${format}`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast("Export ready", filename);
    } catch (err) {
      toast("Export failed", errMsg(err), "err");
    } finally {
      btn.disabled = false;
    }
  };
  $("[data-action=export-excel]", root).addEventListener("click", (e) =>
    exportFiltered("xlsx", e.currentTarget),
  );
  $("[data-action=export-pdf]", root).addEventListener("click", (e) =>
    exportFiltered("pdf", e.currentTarget),
  );

  // One-click email outreach: sends the generic UWS services email only to
  // leads with an email whose email_outreach_status is still not_sent.
  // Backend marks each lead sent/failed/suppressed, so repeats never resend.
  $("[data-action=send-emails]", root).addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const status = (await api("GET", "/api/email-outreach/status"))
        .emailOutreach;
      if (!status || status.ready === 0) {
        toast(
          "No new email leads",
          "Every lead with an email has already been emailed, failed, or suppressed.",
          "warn",
        );
        return;
      }
      const ok = await confirmDialog({
        title: "Send emails to new leads?",
        body: `<p><strong>${esc(status.ready)}</strong> lead(s) with an email have not been emailed yet.
          The generic Universal Web Solutions services email will be sent to them one by one.</p>
          <p class="muted small">Subject: ${esc(status.subjectPreview)}</p>
          <p class="muted small">Already-sent leads are skipped automatically. Real sending requires LIVE mode and outreach resumed.</p>`,
        confirmLabel: "Send emails",
      });
      if (!ok) return;
      const label = btn.textContent;
      btn.textContent = "Sending emails…";
      try {
        const out = await api("POST", "/api/email-outreach/send-new", {
          json: {},
        });
        const r = out.result;
        toast(
          "Email outreach finished",
          `${r.sent} sent, ${r.failed} failed, ${r.suppressed} suppressed, ${r.remainingReady} still ready.`,
          r.sent > 0 ? "ok" : "warn",
        );
        await renderList(root);
      } finally {
        btn.textContent = label;
      }
    } catch (err) {
      toast("Email outreach failed", errMsg(err), "err");
    } finally {
      btn.disabled = false;
    }
  });

  try {
    const s = (await api("GET", "/api/email-outreach/status")).emailOutreach;
    $("[data-email-counters]", root).innerHTML = `
      <div class="grid cols-4" style="margin-bottom:12px">
        <button type="button" class="stat" style="color:#ffffff;text-align:left;cursor:pointer" data-counter="ready"><div class="label" style="color:#ffffff">Ready to email</div><div class="value sm" style="color:#ffffff">${esc(s.ready)}</div></button>
        <button type="button" class="stat" style="color:#ffffff;text-align:left;cursor:pointer" data-counter="sent"><div class="label" style="color:#ffffff">Emailed</div><div class="value sm" style="color:#ffffff">${esc(s.sent)}</div></button>
        <button type="button" class="stat" style="color:#ffffff;text-align:left;cursor:pointer" data-counter="failed"><div class="label" style="color:#ffffff">Failed</div><div class="value sm" style="color:#ffffff">${esc(s.failed)}</div></button>
        <button type="button" class="stat" style="color:#ffffff;text-align:left;cursor:pointer" data-counter="suppressed"><div class="label" style="color:#ffffff">Suppressed</div><div class="value sm" style="color:#ffffff">${esc(s.suppressed)}</div></button>
      </div>`;
    $$("[data-counter]", root).forEach((el) =>
      el.addEventListener("click", () => {
        state.emailFilter = el.dataset.counter;
        state.page = 1;
        renderLeads(root, ctx);
      }),
    );
  } catch {
    /* counters are display only; table still loads */
  }

  await renderList(root);
}

export { label };

export { renderLeads as initLeads };
