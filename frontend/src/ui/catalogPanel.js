// Left panel component: satellite catalog search, category filters, listbox, and mission profile.
// Uses safe DOM APIs (textContent) exclusively — never interpolates backend strings into innerHTML.

import { getCategoryStyle } from "../config.js";
import { filterCatalogLocally, formatLaunchDate } from "../telemetry.js";

function setText(el, value, fallback = "---") {
  if (!el) return;
  el.textContent = value === null || value === undefined || value === "" ? fallback : String(value);
}

export function createCatalogPanel(elements, { onSelect, onRetry }) {
  let allSatellites = [];
  let categories = [];
  let query = "";
  let activeCategory = "";
  let selectedNoradId = null;
  let visibleSatellites = [];
  let isLoading = true;
  let errorMessage = null;

  function renderCategoryPills() {
    const container = elements.categoryFilters;
    if (!container) return;
    container.replaceChildren();

    const makePill = ({ id, label, count, color }) => {
      const btn = document.createElement("button");
      btn.type = "button";
      const active = activeCategory === id;
      btn.className = "filter-pill";
      btn.dataset.active = String(active);
      btn.setAttribute("aria-pressed", String(active));

      if (color) {
        const dot = document.createElement("span");
        dot.className = "h-1.5 w-1.5 shrink-0 rounded-full";
        dot.style.backgroundColor = color;
        dot.setAttribute("aria-hidden", "true");
        btn.appendChild(dot);
      }

      const text = document.createElement("span");
      text.textContent = count !== undefined ? `${label} ${count}` : label;
      btn.appendChild(text);

      btn.addEventListener("click", () => {
        if (activeCategory === id) return;
        activeCategory = id;
        renderCategoryPills();
        renderList();
      });
      return btn;
    };

    container.appendChild(
      makePill({ id: "", label: "All", count: allSatellites.length || undefined, color: null })
    );

    for (const cat of categories) {
      if (cat.count === 0) continue;
      const style = getCategoryStyle(cat.id);
      container.appendChild(
        makePill({ id: cat.id, label: style.label, count: cat.count, color: style.color })
      );
    }
  }

  function renderList() {
    const listEl = elements.satelliteList;
    if (!listEl) return;
    listEl.replaceChildren();

    if (elements.searchClear) {
      elements.searchClear.hidden = query.length === 0;
    }

    if (isLoading && allSatellites.length === 0) {
      for (let i = 0; i < 5; i += 1) {
        const skel = document.createElement("div");
        skel.className = "skeleton-row";
        skel.setAttribute("aria-hidden", "true");
        listEl.appendChild(skel);
      }
      setText(elements.catalogCount, "...");
      return;
    }

    if (errorMessage && allSatellites.length === 0) {
      const box = document.createElement("div");
      box.className = "rounded-lg border border-rose-400/20 bg-rose-950/25 p-3 text-xs text-rose-200/90";
      const msg = document.createElement("p");
      msg.textContent = errorMessage;
      box.appendChild(msg);

      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "mt-2 rounded-sm border border-dark-primary/40 bg-dark-primary/10 px-2.5 py-1 font-label text-[10px] font-semibold tracking-widest text-dark-primary hover:bg-dark-primary/20";
      retry.textContent = "RETRY";
      retry.addEventListener("click", () => onRetry?.());
      box.appendChild(retry);
      listEl.appendChild(box);
      setText(elements.catalogCount, "0");
      return;
    }

    visibleSatellites = filterCatalogLocally(allSatellites, {
      query,
      category: activeCategory
    });

    setText(
      elements.catalogCount,
      visibleSatellites.length === allSatellites.length
        ? `${allSatellites.length}`
        : `${visibleSatellites.length}/${allSatellites.length}`
    );

    if (visibleSatellites.length === 0) {
      const empty = document.createElement("div");
      empty.className = "rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-4 text-center text-xs text-dark-on-surface-variant";
      const p = document.createElement("p");
      p.textContent = "No satellites match the current filter.";
      empty.appendChild(p);

      const reset = document.createElement("button");
      reset.type = "button";
      reset.className = "mt-2 font-label text-[10px] font-semibold tracking-widest text-dark-primary underline underline-offset-2 hover:text-white";
      reset.textContent = "CLEAR FILTERS";
      reset.addEventListener("click", () => {
        query = "";
        activeCategory = "";
        if (elements.searchInput) elements.searchInput.value = "";
        renderCategoryPills();
        renderList();
      });
      empty.appendChild(reset);
      listEl.appendChild(empty);
      return;
    }

    for (const sat of visibleSatellites) {
      const isSelected = sat.norad_id === selectedNoradId;
      const style = getCategoryStyle(sat.category);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "option";
      btn.className = "sat-row";
      btn.dataset.selected = String(isSelected);
      btn.dataset.noradId = String(sat.norad_id);
      btn.setAttribute("aria-selected", String(isSelected));
      btn.style.setProperty("--sat-accent", style.color);

      const left = document.createElement("div");
      left.className = "flex min-w-0 items-center gap-2.5";

      const dot = document.createElement("span");
      dot.className = "h-2 w-2 shrink-0 rounded-full";
      dot.style.backgroundColor = style.color;
      if (isSelected) {
        dot.style.boxShadow = `0 0 8px ${style.color}`;
      }
      dot.setAttribute("aria-hidden", "true");
      left.appendChild(dot);

      const titles = document.createElement("div");
      titles.className = "min-w-0 text-left";
      const nameEl = document.createElement("div");
      nameEl.className = "truncate text-[12.5px] font-medium leading-tight text-dark-on-surface";
      nameEl.textContent = sat.name;
      const subEl = document.createElement("div");
      subEl.className = "mt-0.5 truncate font-mono text-[10px] text-dark-on-surface-variant";
      subEl.textContent = sat.catalog_name || sat.short_name;
      titles.append(nameEl, subEl);
      left.appendChild(titles);

      const right = document.createElement("div");
      right.className = "flex shrink-0 flex-col items-end gap-0.5 text-right";
      const idEl = document.createElement("span");
      idEl.className = "font-mono text-[10.5px] tabular-nums text-slate-300";
      idEl.textContent = String(sat.norad_id);
      const regimeEl = document.createElement("span");
      regimeEl.className = "font-mono text-[9px] tracking-wider text-dark-on-surface-variant";
      regimeEl.textContent = sat.orbit_regime || "—";
      right.append(idEl, regimeEl);

      btn.append(left, right);
      btn.addEventListener("click", () => {
        if (sat.norad_id !== selectedNoradId) {
          onSelect?.(sat);
        }
      });
      listEl.appendChild(btn);
    }
  }

  function renderMissionProfile(sat, propagationModel = null) {
    if (!sat) {
      setText(elements.missionTitle, "Select a satellite");
      setText(elements.missionSubtitle, "Choose an object from the catalog above");
      setText(elements.missionDescription, "Awaiting satellite selection.");
      setText(elements.noradId, "---");
      setText(elements.cosparId, "---");
      setText(elements.orbitClass, "---");
      setText(elements.launchDate, "---");
      setText(elements.operatorName, "---");
      setText(elements.dataSource, "CelesTrak GP");
      setText(elements.missionCategory, "SPACECRAFT");
      return;
    }

    const style = getCategoryStyle(sat.category);
    setText(elements.missionCategory, (sat.category_label || style.shortLabel).toUpperCase());
    if (elements.missionCategoryDot) {
      elements.missionCategoryDot.style.backgroundColor = style.color;
    }
    setText(elements.missionTitle, sat.name);
    setText(elements.missionSubtitle, sat.catalog_name || sat.short_name);
    setText(elements.missionDescription, sat.mission_description);
    setText(elements.noradId, sat.norad_id);
    setText(elements.cosparId, sat.cospar_id || "---");

    const modelTag = propagationModel ? ` · ${propagationModel}` : "";
    setText(elements.orbitClass, `${sat.orbit_regime || "---"}${modelTag}`);
    setText(elements.launchDate, formatLaunchDate(sat.launch_date));
    setText(elements.operatorName, sat.operator || "Unverified");
    setText(elements.dataSource, sat.orbital_data_source || "CelesTrak GP");

    const status = String(sat.tracking_status || "active").toUpperCase();
    setText(elements.missionStatusText, status, "ACTIVE");
    const isActive = status === "ACTIVE";
    if (elements.missionStatusDot) {
      elements.missionStatusDot.style.backgroundColor = isActive ? "#34D399" : "#FBBF24";
    }
    if (elements.missionStatusBadge) {
      elements.missionStatusBadge.dataset.status = isActive ? "active" : "other";
    }
  }

  function handleSearchInput(event) {
    query = event.target.value || "";
    renderList();
  }

  function handleSearchClear() {
    query = "";
    if (elements.searchInput) {
      elements.searchInput.value = "";
      elements.searchInput.focus();
    }
    renderList();
  }

  function handleListKeyDown(event) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (visibleSatellites.length === 0) return;
    event.preventDefault();
    const currentIdx = visibleSatellites.findIndex((s) => s.norad_id === selectedNoradId);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIdx =
      currentIdx === -1
        ? 0
        : (currentIdx + delta + visibleSatellites.length) % visibleSatellites.length;
    const nextSat = visibleSatellites[nextIdx];
    if (nextSat) {
      onSelect?.(nextSat);
      const nextBtn = elements.satelliteList?.querySelector(
        `button[data-norad-id="${nextSat.norad_id}"]`
      );
      nextBtn?.focus();
    }
  }

  elements.searchInput?.addEventListener("input", handleSearchInput);
  elements.searchClear?.addEventListener("click", handleSearchClear);
  elements.satelliteList?.addEventListener("keydown", handleListKeyDown);

  renderList();

  return {
    setLoading() {
      isLoading = true;
      errorMessage = null;
      renderList();
    },
    setError(message) {
      isLoading = false;
      errorMessage = message;
      renderList();
    },
    setCatalog(satellites, categoryList) {
      isLoading = false;
      errorMessage = null;
      allSatellites = Array.isArray(satellites) ? satellites : [];
      categories = Array.isArray(categoryList) ? categoryList : [];
      renderCategoryPills();
      renderList();
    },
    setSelected(noradId, propagationModel = null) {
      selectedNoradId = noradId;
      const sat = allSatellites.find((s) => s.norad_id === noradId) || null;
      renderMissionProfile(sat, propagationModel);
      renderList();
      const activeBtn = elements.satelliteList?.querySelector(
        `button[data-norad-id="${noradId}"]`
      );
      activeBtn?.scrollIntoView({ block: "nearest" });
      return sat;
    },
    updatePropagationModel(model) {
      const sat = allSatellites.find((s) => s.norad_id === selectedNoradId);
      if (sat) {
        setText(elements.orbitClass, `${sat.orbit_regime || "---"}${model ? ` · ${model}` : ""}`);
      }
    },
    focusSearch() {
      elements.searchInput?.focus();
      elements.searchInput?.select?.();
    },
    getSatellite(noradId) {
      return allSatellites.find((s) => s.norad_id === noradId) || null;
    },
    getAll() {
      return allSatellites;
    },
    destroy() {
      elements.searchInput?.removeEventListener("input", handleSearchInput);
      elements.searchClear?.removeEventListener("click", handleSearchClear);
      elements.satelliteList?.removeEventListener("keydown", handleListKeyDown);
    }
  };
}
