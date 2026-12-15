// ==UserScript==
// @name         Telegram Bulk Media Downloader (WebK)
// @namespace    https://github.com/Neet-Nestor/Telegram-Media-Downloader
// @version      1.2
// @description  Automaticky projde chat/téma (a na přání i všechna témata fóra) a stáhne videa a fotky pomocí "Telegram Media Downloader". Umí i ruční výběr příspěvků.
// @match        https://web.telegram.org/k/*
// @match        https://webk.telegram.org/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/*
 * Companion k userscriptu "Telegram Media Downloader" (https://greasyfork.org/scripts/446342).
 * Ten musí být nainstalovaný a přidává tlačítko stažení do prohlížeče médií.
 * Tento skript otevírá média v chatu, kliká na tlačítko stažení a zase je zavírá.
 * Jen pro Telegram WebK (web.telegram.org/k/).
 */
(() => {
  "use strict";
  if (!location.pathname.startsWith("/k")) return;

  // Nastavení (můžeš upravit):
  const CONFIG = {
    maxItems: 500,              // maximum položek za jedno spuštění (jeden chat/téma)
    itemDelayMs: 2000,          // pauza mezi položkami (ms)
    viewerTimeoutMs: 20000,     // jak dlouho čekat na otevření prohlížeče médií
    buttonTimeoutMs: 20000,     // jak dlouho čekat na tlačítko stažení
    autoScroll: true,           // dojet na začátek historie a načíst starší zprávy
    scrollWaitMs: 2500,         // jak dlouho čekat po posunutí nahoru
    maxScrollRounds: 40,        // maximum načtení starší historie
    topicWaitMs: 1500,         // pauza po přepnutí tématu
    topicStallTimeoutMs: 90000, // když v tématu 90 s nic nepřibude, přeskočí se
    processAllTopics: true,    // projít všechna témata fóra, ne jen otevřené
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const state = { running: false, stop: false, done: 0, failed: 0 };

  // ---------- úložiště (per skupina) ----------
  // ID zpráv je unikátní v rámci skupiny, takže stačí klíčovat podle skupiny.
  const chatIdentityKey = () => {
    const first = location.hash.split("/").filter(Boolean)[0] || "";
    return first.split("_")[0] || "unknown";
  };
  const doneKey = () => "tgb-done:" + chatIdentityKey();
  const selectionKey = () => "tgb-sel:" + chatIdentityKey();
  const readSet = (key) => {
    try { return new Set(JSON.parse(localStorage.getItem(key) || "[]")); }
    catch { return new Set(); }
  };
  const writeSet = (key, set) => {
    try { localStorage.setItem(key, JSON.stringify([...set].slice(-8000))); } catch {}
  };
  const loadDone = () => readSet(doneKey());
  const saveDone = (set) => writeSet(doneKey(), set);

  // Ruční výběr příspěvků
  const selected = readSet(selectionKey());
  const saveSelection = () => writeSet(selectionKey(), selected);

  // ---------- pomocné dotazy do DOM ----------
  const chatRoot = () => document.querySelector("#column-center .bubbles") || document.querySelector(".bubbles");
  const viewer = () => {
    const el = document.querySelector(".media-viewer-whole");
    return el && el.getBoundingClientRect().width > 0 ? el : null;
  };
  const mediaIn = (bubble) => {
    if (bubble.classList.contains("service")) return null;
    if (bubble.querySelector(".sticker, .emoji, .video-round")) return null;
    const media = bubble.querySelector('img.thumbnail, video, a[href*="?download"]');
    return media && media.closest(".bubble") === bubble ? media : null;
  };
  const bubbleId = (bubble) => bubble.getAttribute("data-mid") || bubble.dataset?.mid || "";
  const downloadButton = () => {
    const v = viewer();
    if (!v) return null;
    const mine = v.querySelector("button.tel-download:not([disabled])");
    if (mine) return mine;
    // rezerva: nativní tlačítko Telegramu, když skupina stahování povoluje
    return [...v.querySelectorAll(".media-viewer-buttons button")].find((button) =>
      !button.disabled && (button.title === "Download" ||
        button.getAttribute("aria-label") === "Download" ||
        button.querySelector(".tgico-download"))
    ) || null;
  };
  const scrollContainer = () =>
    document.querySelector("#column-center .bubbles.scrollable-y") ||
    document.querySelector("#column-center .scrollable-y") ||
    document.querySelector(".bubbles.scrollable-y");

  // ---------- témata fóra (vlevo nahoře v chatu) ----------
  const topicItemSelector = ".topics .topic-list .chatlist-chat, .forum-tabs .menu-horizontal-div-item";
  const listTopics = () => [...new Set(document.querySelectorAll(topicItemSelector))];
  const topicLabel = (item) =>
    (item.querySelector(".peer-title, .dialog-title, .row-title")?.textContent ||
      item.textContent || "").trim().slice(0, 60);
  const currentTopicLabel = () => {
    const items = listTopics();
    return topicLabel(items.find((item) => item.classList.contains("active") || item.classList.contains("active-forum-tab")) || {});
  };

  // ---------- dočasně vypnout dialog "kam uložit" (jinak blokuje každé video) ----------
  let savedPicker;
  const patchSavePicker = () => {
    const targets = [window, typeof unsafeWindow !== "undefined" ? unsafeWindow : null].filter(Boolean);
    savedPicker = targets.map((target) => [target, Object.getOwnPropertyDescriptor(target, "showSaveFilePicker")]);
    for (const target of targets) { try { target.showSaveFilePicker = undefined; } catch {} }
  };
  const restoreSavePicker = () => {
    for (const [target, descriptor] of savedPicker || []) {
      try { if (descriptor) Object.defineProperty(target, "showSaveFilePicker", descriptor); else delete target.showSaveFilePicker; } catch {}
    }
    savedPicker = null;
  };

  // ---------- UI panel ----------
  const style = document.createElement("style");
  style.textContent = `
    #tgb-panel { position: fixed; left: 12px; bottom: 12px; z-index: 2147483647;
      width: 280px; padding: 10px 12px; border-radius: 10px; background: #fff; color: #202b36;
      border: 1px solid #d9e1e8; box-shadow: 0 6px 24px #0003; font: 13px/1.4 system-ui, sans-serif; }
    html.night #tgb-panel, html.theme-dark #tgb-panel { background: #202a35; color: #f2f5f8; border-color: #455361; }
    #tgb-panel .tgb-title { font-weight: 700; margin-bottom: 4px; }
    #tgb-panel .tgb-status { color: #556472; overflow-wrap: anywhere; min-height: 2.8em; }
    html.night #tgb-panel .tgb-status, html.theme-dark #tgb-panel .tgb-status { color: #b0bdca; }
    #tgb-panel .tgb-count { margin: 4px 0; font-variant-numeric: tabular-nums; }
    #tgb-panel label { display: flex; align-items: center; gap: 6px; margin: 2px 0 6px; color: #556472; }
    html.night #tgb-panel label, html.theme-dark #tgb-panel label { color: #b0bdca; }
    #tgb-panel .tgb-selection-row { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
    #tgb-panel .tgb-selection-row span { color: #556472; font-variant-numeric: tabular-nums; }
    html.night #tgb-panel .tgb-selection-row span, html.theme-dark #tgb-panel .tgb-selection-row span { color: #b0bdca; }
    #tgb-panel .tgb-actions { display: flex; gap: 6px; }
    #tgb-panel button { flex: 1; min-height: 30px; border: 1px solid #1967b3; background: transparent;
      color: #1967b3; border-radius: 6px; font: inherit; cursor: pointer; }
    #tgb-panel button:disabled { opacity: .45; cursor: default; }
    #tgb-panel #tgb-start { background: #1967b3; color: #fff; }
    /* zaškrtávátko u příspěvku */
    .bubble > .tgb-select { position: absolute; top: 6px; left: 6px; z-index: 50; width: 18px; height: 18px;
      margin: 0; accent-color: #1967b3; cursor: pointer; }
    .bubble:has(> .tgb-select) { position: relative; }
    .bubble > .tgb-select:checked { outline: 2px solid #1967b3; outline-offset: 1px; border-radius: 3px; }
  `;
  document.head.appendChild(style);

  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const button = (id, text, title) => {
    const node = element("button", null, text);
    node.type = "button";
    node.id = id;
    if (title) node.title = title;
    return node;
  };

  const panel = document.createElement("div");
  panel.id = "tgb-panel";
  const titleEl = element("div", "tgb-title", "Hromadné stahování");
  const statusEl = element("div", "tgb-status", "Otevři chat nebo téma a stiskni Start.");
  statusEl.id = "tgb-status";
  const countEl = element("div", "tgb-count");
  countEl.id = "tgb-count";
  panel.append(titleEl, statusEl, countEl);

  const topicLabelEl = element("label");
  const topicCheckbox = document.createElement("input");
  topicCheckbox.type = "checkbox";
  topicCheckbox.id = "tgb-all-topics";
  topicCheckbox.checked = CONFIG.processAllTopics;
  topicLabelEl.append(topicCheckbox, " Všechna témata fóra");
  panel.appendChild(topicLabelEl);

  const selectLabelEl = element("label");
  const selectModeBox = document.createElement("input");
  selectModeBox.type = "checkbox";
  selectModeBox.id = "tgb-select-mode";
  selectLabelEl.append(selectModeBox, " Ruční výběr příspěvků");
  panel.appendChild(selectLabelEl);

  const selectionRow = element("div", "tgb-selection-row");
  selectionRow.hidden = true;
  const clearSelectionButton = button("tgb-clear-selection", "Zrušit výběr");
  const selectedCountEl = element("span", null, "0 vybráno");
  selectionRow.append(clearSelectionButton, selectedCountEl);
  panel.appendChild(selectionRow);

  const actions = element("div", "tgb-actions");
  const startButton = button("tgb-start", "Start");
  const stopButton = button("tgb-stop", "Stop");
  stopButton.disabled = true;
  const resetButton = button("tgb-reset", "Reset", "Zapomenout, co už bylo v tomto chatu staženo");
  actions.append(startButton, stopButton, resetButton);
  panel.appendChild(actions);
  document.body.appendChild(panel);

  const setStatus = (text) => { statusEl.textContent = text; };
  const updateCounters = () => { countEl.textContent = `Staženo: ${state.done}  ·  Neúspěch: ${state.failed}`; };
  const updateSelectionCount = () => { selectedCountEl.textContent = `${selected.size} vybráno`; };
  updateSelectionCount();

  // ---------- ruční výběr: zaškrtávátka u příspěvků ----------
  let decorationTimer;
  const decorateBubbles = () => {
    if (!selectModeBox.checked) return;
    for (const bubble of chatRoot()?.querySelectorAll(".bubble") || []) {
      if (!mediaIn(bubble)) continue;
      const mid = bubbleId(bubble);
      if (!mid || bubble.querySelector(":scope > .tgb-select")) continue;
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "tgb-select";
      checkbox.title = "Vybrat tento příspěvek ke stažení";
      checkbox.checked = selected.has(mid);
      checkbox.addEventListener("click", (event) => event.stopPropagation());
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) selected.add(mid);
        else selected.delete(mid);
        saveSelection();
        updateSelectionCount();
      });
      bubble.appendChild(checkbox);
    }
  };
  const scheduleDecoration = () => {
    if (decorationTimer) return;
    decorationTimer = setTimeout(() => { decorationTimer = null; decorateBubbles(); }, 250);
  };
  const decorationObserver = new MutationObserver(scheduleDecoration);
  let selectMode = false;
  const setSelectMode = (on) => {
    selectMode = on;
    selectionRow.hidden = !on;
    if (on) {
      decorateBubbles();
      decorationObserver.observe(document.body, { childList: true, subtree: true });
    } else {
      decorationObserver.disconnect();
      document.querySelectorAll(".tgb-select").forEach((checkbox) => checkbox.remove());
    }
  };
  selectModeBox.addEventListener("change", () => setSelectMode(selectModeBox.checked));
  clearSelectionButton.addEventListener("click", () => {
    selected.clear();
    saveSelection();
    updateSelectionCount();
    document.querySelectorAll(".tgb-select").forEach((checkbox) => { checkbox.checked = false; });
  });

  // ---------- stahování ----------
  const waitFor = async (fn, timeoutMs) => {
    const started = Date.now();
    while (!state.stop && Date.now() - started < timeoutMs) {
      const value = fn();
      if (value) return value;
      await sleep(250);
    }
    return null;
  };

  const closeViewer = async () => {
    for (let attempt = 0; attempt < 3 && viewer(); attempt++) {
      for (const target of [document, window]) {
        target.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true,
        }));
      }
      viewer()?.querySelector('.media-viewer-topbar button[title="Close"], .media-viewer-topbar .btn-icon:first-child')?.click();
      await sleep(400);
    }
    await waitFor(() => !viewer(), 8000);
  };

  const allSelectedDone = (done) => selected.size > 0 && [...selected].every((mid) => done.has(mid));

  // Stáhne média z aktuálně otevřeného chatu/tématu.
  const processCurrentChat = async () => {
    const done = loadDone();
    const seen = new WeakSet();
    const manual = selectModeBox.checked;
    let count = 0;
    let idleRounds = 0;
    let scrollRounds = 0;
    let lastActivity = Date.now();
    const topicStart = currentTopicLabel();

    while (!state.stop && count < CONFIG.maxItems) {
      if (manual && allSelectedDone(done)) return;

      const bubbles = [...(chatRoot()?.querySelectorAll(".bubble") || [])];

      for (const bubble of bubbles) {
        if (state.stop || count >= CONFIG.maxItems) break;
        if (seen.has(bubble)) continue;
        seen.add(bubble);

        const mid = bubbleId(bubble);
        if (mid && done.has(mid)) continue;
        if (manual && (!mid || !selected.has(mid))) continue;

        const media = mediaIn(bubble);
        if (!media) continue;

        count++;
        lastActivity = Date.now();
        setStatus(`Stahuji položku ${count}…`);
        media.click();

        const opened = await waitFor(viewer, CONFIG.viewerTimeoutMs);
        let clicked = false;
        if (opened) {
          const button = await waitFor(downloadButton, CONFIG.buttonTimeoutMs);
          if (button) {
            button.click();
            clicked = true;
            await sleep(600);
          }
          await closeViewer();
        }

        if (clicked) {
          state.done++;
          if (mid) { done.add(mid); saveDone(done); }
        } else {
          state.failed++;
        }
        updateCounters();
        await sleep(CONFIG.itemDelayMs);
      }

      if (manual && allSelectedDone(done)) return;
      if (!CONFIG.autoScroll || state.stop) break;

      const scroller = scrollContainer();
      if (!scroller) break;
      const heightBefore = scroller.scrollHeight;
      scroller.scrollTop = 0;
      await sleep(CONFIG.scrollWaitMs);

      const grew = scroller.scrollHeight > heightBefore;
      const stillHere = !topicStart || !currentTopicLabel() || currentTopicLabel() === topicStart;
      if (!stillHere) return; // přepnulo se téma – ukončit tento chat
      if (!grew) {
        scrollRounds++;
        if (scrollRounds >= 3) break; // začátek historie
      } else {
        scrollRounds = 0;
        idleRounds = 0;
      }
      if (Date.now() - lastActivity > CONFIG.topicStallTimeoutMs) {
        setStatus("Téma se zaseklo – přeskakuji na další.");
        return;
      }
      if (++idleRounds > CONFIG.maxScrollRounds) break;
    }
  };

  const run = async () => {
    if (state.running) return;
    if (!chatRoot()) { setStatus("Není otevřený žádný chat."); return; }
    if (selectModeBox.checked && selected.size === 0) { setStatus("Nejsi vybraný žádný příspěvek."); return; }
    if (!document.querySelector("button.tel-download, ._tel_download_button_pinned_container")) {
      setStatus("Chybí rozšíření Telegram Media Downloader. Nainstaluj ho a zkus to znovu.");
      return;
    }

    state.running = true; state.stop = false; state.done = 0; state.failed = 0;
    startButton.disabled = true; stopButton.disabled = false; resetButton.disabled = true;
    updateCounters();
    patchSavePicker();

    try {
      const topics = allTopicsBox.checked ? listTopics() : [];
      if (topics.length) {
        setStatus(`Fórum: ${topics.length} témat.`);
        for (let i = 0; i < topics.length && !state.stop; i++) {
          const item = topics[i];
          const label = topicLabel(item) || `téma ${i + 1}`;
          setStatus(`Téma ${i + 1}/${topics.length}: ${label}`);
          item.click();
          await sleep(CONFIG.topicWaitMs);
          await processCurrentChat();
        }
      } else {
        setStatus("Běží…");
        await processCurrentChat();
      }
    } catch (error) {
      setStatus("Chyba: " + (error?.message || error));
    } finally {
      restoreSavePicker();
      state.running = false;
      startButton.disabled = false; stopButton.disabled = true; resetButton.disabled = false;
      setStatus(state.stop
        ? `Zastaveno – staženo ${state.done}, neúspěch ${state.failed}.`
        : `Hotovo – staženo ${state.done}, neúspěch ${state.failed}.`);
    }
  };

  startButton.addEventListener("click", run);
  stopButton.addEventListener("click", () => { state.stop = true; setStatus("Zastavuji…"); });
  resetButton.addEventListener("click", () => {
    try {
      localStorage.removeItem(doneKey());
      localStorage.removeItem(selectionKey());
    } catch {}
    selected.clear();
    updateSelectionCount();
    document.querySelectorAll(".tgb-select").forEach((checkbox) => { checkbox.checked = false; });
    setStatus("Stažené i výběr pro tento chat byly smazány.");
  });
})();
