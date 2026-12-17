// Satellite directory view: search, category chips, fleet/label visibility,
// keyboard-navigable listbox, and loading/empty/error states.
// Uses safe DOM APIs (textContent) exclusively for all backend strings.

import { getCategoryStyle } from "../config.js";
import { filterCatalogLocally } from "../telemetry.js";
import { hasAnyKey, setText, setToggle } from "./dom.js";

const WATCH_CATS = ["catalog", "categories", "activeCategory", "apiMode"];
const WATCH_LIST = ["catalog", "catalogLoading", "catalogError", "searchQuery", "activeCategory", "selectedNoradId"];
const WATCH_VIS = ["showFleet", "showLabels", "apiMode", "globeReady"];

export function createDirectoryView(els, store, { onSelect, onRetry, onToggleFleet, onToggleLabels }) {
  let visibleSatellites = [];

  function renderVisibility() {
    const s = store.get();
    const isLegacy = s.apiMode === "legacy-iss";
    if (els.dirVisibilityControls) els.dirVisibilityControls.hidden = isLegacy;
    setToggle(els.btnVisFleet, s.showFleet);
    setToggle(els.btnVisLabels, s.showLabels);
    if (els.btnVisFleet) els.btnVisFleet.disabled = !s.globeReady || isLegacy;
    if (els.btnVisLabels) els.btnVisLabels.disabled = !s.globeReady || isLegacy || !s.showFleet;
  }

  function renderCategories() {
    const container = els.dirCategories;
    if (!container) return;
    const s = store.get();
    const isLegacy = s.apiMode === "legacy-iss";
    container.hidden = isLegacy || s.catalog.length <= 1;
    container.replaceChildren();
    if (container.hidden) return;

    const addChip = ({ id, label, count, color }) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "vgr-chip";
      setToggle(btn, s.activeCategory === id);

      if (color) {
        const dot = document.createElement("span");
        dot.className = "vgr-chip__dot";
        dot.style.backgroundColor = color;
        dot.setAttribute("aria-hidden", "true");
        btn.appendChild(dot);
      }

      const text = document.createElement("span");
      text.textContent = count !== undefined ? `${label} ${count}` : label;
      btn.appendChild(text);

      btn.addEventListener("click", () => {
        if (store.get().activeCategory !== id) store.set({ activeCategory: id });
      });
      container.appendChild(btn);
    };

    addChip({ id: "", label: "All", count: s.catalog.length || undefined, color: null });
    for (const cat of s.categories) {
      if (!cat.count) continue;
      const style = getCategoryStyle(cat.id);
      addChip({ id: cat.id, label: style.label, count: cat.count, color: style.color });
    }
  }

  function renderList({ scrollSelected = false } = {}) {
    const listEl = els.dirList;
    if (!listEl) return;
    const s = store.get();
    listEl.replaceChildren();

    if (els.dirSearchClear) els.dirSearchClear.hidden = s.searchQuery.length === 0;
    if (els.dirSearch && els.dirSearch.value !== s.searchQuery) {
      els.dirSearch.value = s.searchQuery;
    }

    if (s.catalogLoading && s.catalog.length === 0) {
      visibleSatellites = [];
      for (let i = 0; i < 5; i += 1) {
        const skel = document.createElement("div");
        skel.className = "vgr-skeleton";
        skel.setAttribute("aria-hidden", "true");
        listEl.appendChild(skel);
      }
      setText(els.dirCount, "…");
      return;
    }

    if (s.catalogError && s.catalog.length === 0) {
      visibleSatellites = [];
      const box = document.createElement("div");
      box.className = "vgr-empty";
      const msg = document.createElement("p");
      msg.textContent = s.catalogError;
      box.appendChild(msg);

      if (s.apiConfigured) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "vgr-btn-retry";
        retry.textContent = "Retry";
        retry.addEventListener("click", () => onRetry?.());
        box.appendChild(retry);
      }
      listEl.appendChild(box);
      setText(els.dirCount, "0");
      return;
    }

    visibleSatellites = filterCatalogLocally(s.catalog, {
      query: s.searchQuery,
      category: s.activeCategory
    });

    setText(
      els.dirCount,
      visibleSatellites.length === s.catalog.length
        ? String(s.catalog.length)
        : `${visibleSatellites.length}/${s.catalog.length}`
    );

    if (visibleSatellites.length === 0) {
      const empty = document.createElement("div");
      empty.className = "vgr-empty";
      const p = document.createElement("p");
      p.textContent = "No satellites match the current filter.";
      const clear = document.createElement("button");
      clear.type = "button";
      clear.className = "vgr-link-btn";
      clear.textContent = "Clear filters";
      clear.addEventListener("click", () => {
        store.set({ searchQuery: "", activeCategory: "" });
        els.dirSearch?.focus();
      });
      empty.append(p, clear);
      listEl.appendChild(empty);
      return;
    }

    for (const sat of visibleSatellites) {
      const isSelected = sat.norad_id === s.selectedNoradId;
      const style = getCategoryStyle(sat.category);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("role", "option");
      btn.className = "vgr-sat-item";
      btn.dataset.selected = String(isSelected);
      btn.dataset.noradId = String(sat.norad_id);
      btn.setAttribute("aria-selected", String(isSelected));
      btn.style.setProperty("--sat-color", style.color);

      const dot = document.createElement("span");
      dot.className = "vgr-sat-item__dot";
      dot.style.backgroundColor = style.color;
      if (isSelected) dot.style.boxShadow = `0 0 8px ${style.color}`;
      dot.setAttribute("aria-hidden", "true");

      const meta = document.createElement("div");
      meta.className = "vgr-sat-item__meta";
      const nameEl = document.createElement("div");
      nameEl.className = "vgr-sat-item__name";
      nameEl.textContent = sat.name;
      const subEl = document.createElement("div");
      subEl.className = "vgr-sat-item__sub";
      subEl.textContent = sat.catalog_name || sat.short_name;
      meta.append(nameEl, subEl);

      const right = document.createElement("div");
      right.className = "vgr-sat-item__right";
      const idEl = document.createElement("span");
      idEl.className = "vgr-sat-item__id";
      idEl.textContent = String(sat.norad_id);
      const regimeEl = document.createElement("span");
      regimeEl.className = "vgr-sat-item__regime";
      regimeEl.textContent = sat.orbit_regime || "—";
      right.append(idEl, regimeEl);

      btn.append(dot, meta, right);
      btn.addEventListener("click", () => {
        if (sat.norad_id !== store.get().selectedNoradId) onSelect?.(sat);
      });
      listEl.appendChild(btn);
    }

    if (scrollSelected) {
      listEl.querySelector(`button[data-norad-id="${s.selectedNoradId}"]`)?.scrollIntoView({
        block: "nearest"
      });
    }
  }

  const handleInput = (e) => store.set({ searchQuery: e.target.value || "" });
  const handleClear = () => {
    store.set({ searchQuery: "" });
    els.dirSearch?.focus();
  };
  const handleKeyDown = (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (visibleSatellites.length === 0) return;
    e.preventDefault();
    const curId = store.get().selectedNoradId;
    const idx = visibleSatellites.findIndex((sat) => sat.norad_id === curId);
    const delta = e.key === "ArrowDown" ? 1 : -1;
    const nextIdx = idx === -1 ? 0 : (idx + delta + visibleSatellites.length) % visibleSatellites.length;
    const nextSat = visibleSatellites[nextIdx];
    if (!nextSat) return;
    onSelect?.(nextSat);
    els.dirList?.querySelector(`button[data-norad-id="${nextSat.norad_id}"]`)?.focus();
  };
  const handleFleet = () => onToggleFleet?.();
  const handleLabels = () => onToggleLabels?.();

  els.dirSearch?.addEventListener("input", handleInput);
  els.dirSearchClear?.addEventListener("click", handleClear);
  els.dirList?.addEventListener("keydown", handleKeyDown);
  els.btnVisFleet?.addEventListener("click", handleFleet);
  els.btnVisLabels?.addEventListener("click", handleLabels);

  const unsubscribe = store.subscribe((_s, _prev, keys) => {
    if (hasAnyKey(keys, WATCH_VIS)) renderVisibility();
    if (hasAnyKey(keys, WATCH_CATS)) renderCategories();
    if (hasAnyKey(keys, WATCH_LIST)) {
      renderList({ scrollSelected: keys.includes("selectedNoradId") });
    }
  });

  renderVisibility();
  renderCategories();
  renderList();

  return {
    focusSearch() {
      els.dirSearch?.focus();
      els.dirSearch?.select?.();
    },
    destroy() {
      unsubscribe();
      els.dirSearch?.removeEventListener("input", handleInput);
      els.dirSearchClear?.removeEventListener("click", handleClear);
      els.dirList?.removeEventListener("keydown", handleKeyDown);
      els.btnVisFleet?.removeEventListener("click", handleFleet);
      els.btnVisLabels?.removeEventListener("click", handleLabels);
    }
  };
}
