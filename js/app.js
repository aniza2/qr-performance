// Основной сценарий веб-приложения «Производительность».
// Связывает OAuth, Яндекс Диск, sql.js, расчёт, график, кэш и автообновление.

import {
  PERF_ALL_PALLETS,
  PERF_PALETTE,
  PERF_DEFAULT_WINDOW,
  computePerformance,
  computeMA,
  palletStats,
  normalizeWindow,
  fmtDateTime,
  fmtDayTime,
  fmtDuration,
  fmtTimeSpan,
  fmtWorkTime,
  fmtClock,
} from "./perf.js";
import * as oauth from "./oauth.js";
import {
  YaDisk,
  AuthError,
  DiskNotFoundError,
  NoDataError,
} from "./yadisk.js";
import { readBoxRows } from "./db.js";
import * as cache from "./cache.js";
import { PerfChart } from "./chart.js";

const SETTINGS_KEY = "perf_web_settings_v1";
// v2: значение окна среднего по умолчанию изменено на 100; старые сохранённые настройки вида не используем.
const VIEW_KEY = "perf_web_view_v2";
const RETRY_MS = 20000;

const $ = (id) => document.getElementById(id);

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fmtLocal(ms) {
  const d = new Date(ms);
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtLocalTime(ms) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function safeGet(storage, key) {
  try { return storage.getItem(key); } catch (e) { return null; }
}
function safeSet(storage, key, val) {
  try { storage.setItem(key, val); return true; } catch (e) { return false; }
}
function safeRemove(storage, key) {
  try { storage.removeItem(key); } catch (e) { /* ignore */ }
}

// ---------- настройки и вид ----------

function loadSettings() {
  let s = {};
  try { s = JSON.parse(safeGet(localStorage, SETTINGS_KEY) || "null") || {}; } catch (e) { s = {}; }
  const cfg = window.APP_CONFIG || {};
  const savedId = String(s.clientId != null ? s.clientId : "").trim();
  const clientId = savedId || String(cfg.CLIENT_ID || "").trim();
  // Папки с датами и файлы .db всегда лежат в корне Диска; выбор папки — в списке «Папка».
  return { clientId, rootPath: "/" };
}

function loadView() {
  let v = {};
  try { v = JSON.parse(safeGet(localStorage, VIEW_KEY) || "null") || {}; } catch (e) { v = {}; }
  return {
    windowN: normalizeWindow(v.window, PERF_DEFAULT_WINDOW),
    showMa: v.showMa === undefined ? true : !!v.showMa,
  };
}

function saveView() {
  safeSet(localStorage, VIEW_KEY, JSON.stringify({ window: state.windowN, showMa: state.showMa }));
}

// ---------- состояние ----------

const state = {
  clientId: "",
  rootPath: "/",
  rootKey: "/",
  folders: [],
  selectedFolder: "",
  windowN: PERF_DEFAULT_WINDOW,
  showMa: true,
  selectedPallet: PERF_ALL_PALLETS,
  selectedItem: null,
  data: null,
  stats: [],
  meta: null,
  planKey: "",
  rootKeyForData: "",
  rowsByFile: null,
  complete: false,
  refreshing: false,
  refreshQueued: false,
  lastCheckedAt: 0,
  lastError: "",
  autoTimer: null,
  retryTimer: null,
};

// Поколение запуска: увеличивается при смене корневой папки и выходе из аккаунта.
// Результаты refresh, начатого в старом поколении, не должны применяться к новому.
let appGen = 0;

let chart = null;
let touchPrimary = false;
try { touchPrimary = window.matchMedia("(pointer: coarse)").matches; } catch (e) { touchPrimary = false; }

function autoRefreshMs() {
  const cfg = window.APP_CONFIG || {};
  const v = Number(cfg.AUTO_REFRESH_MS);
  if (!(v >= 15000)) return 90000;
  return Math.min(v, 3600000);
}

function isMainActive() {
  return $("mainView") && !$("mainView").hidden && $("setupView").hidden;
}

function hasData() {
  return !!(state.data && state.rootKeyForData === state.rootKey);
}

// ---------- сборка данных ----------

function buildData(items, order, excluded, palletNames) {
  const colorMap = new Map();
  const palletNumbers = new Map();
  const palletStartTs = new Map();
  const ord = Array.isArray(order) ? order.slice() : [];
  const names = new Map();
  if (palletNames && typeof palletNames === "object") {
    for (const [p, n] of Object.entries(palletNames)) {
      names.set(String(p), n ? String(n) : "Без названия");
    }
  }
  ord.forEach((p, i) => {
    palletNumbers.set(p, i + 1);
    colorMap.set(p, PERF_PALETTE[i % PERF_PALETTE.length]);
    if (!names.has(p)) names.set(p, "Без названия");
  });
  for (const it of items) {
    const cur = palletStartTs.get(it.pallet);
    if (cur == null || it.first < cur) palletStartTs.set(it.pallet, it.first);
  }
  // Группы паллет по названию продукта (порядок групп — по первому появлению паллеты).
  const groups = [];
  const groupByName = new Map();
  for (const p of ord) {
    const name = names.get(p) || "Без названия";
    let g = groupByName.get(name);
    if (!g) {
      g = { name, pallets: [] };
      groupByName.set(name, g);
      groups.push(g);
    }
    g.pallets.push(p);
  }
  return { items, order: ord, excluded: excluded || 0, colorMap, palletNumbers, palletStartTs, palletNames: names, groups };
}

function fileMetaKey(f) {
  return `${f.name}:${f.size}:${f.modified}:${f.md5}`;
}

function buildPlanKey(folder, files) {
  return folder + "|" + files.map(fileMetaKey).join("|");
}

// ---------- сообщения / баннеры ----------

function showBanner(text, type) {
  const el = $("banner");
  el.textContent = text;
  el.className = "banner" + (type === "error" ? " error" : "");
  el.hidden = false;
}

function hideBanner() {
  $("banner").hidden = true;
  $("banner").textContent = "";
}

function setChartMessage(text) {
  const el = $("chartMessage");
  if (!text) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.textContent = text;
  el.hidden = false;
}

function hideChartMessage() {
  setChartMessage("");
}

function showChartLoader(text, withProgress) {
  $("loaderText").textContent = text || "Загрузка данных…";
  $("progressBar").hidden = !withProgress;
  $("progressFill").style.width = "0%";
  $("chartLoader").hidden = false;
}

function setLoaderProgress(frac) {
  const f = Math.max(0, Math.min(1, Number(frac) || 0));
  $("progressFill").style.width = Math.round(f * 100) + "%";
}

function hideChartLoader() {
  $("chartLoader").hidden = true;
}

function setTopProgress(v) {
  const box = $("topProgress");
  const fill = $("topProgressFill");
  if (v === false) {
    box.hidden = true;
    box.classList.remove("indeterminate");
    return;
  }
  box.hidden = false;
  if (v === null) {
    box.classList.add("indeterminate");
    fill.style.width = "35%";
  } else {
    box.classList.remove("indeterminate");
    const f = Math.max(0, Math.min(1, Number(v) || 0));
    fill.style.width = Math.round(f * 100) + "%";
  }
}

function setBoxMessage(elId, text, info) {
  const box = $(elId);
  if (!text) {
    box.hidden = true;
    box.textContent = "";
    box.className = "form-message";
    return;
  }
  box.textContent = text;
  box.className = "form-message" + (info ? " info" : "");
  box.hidden = false;
}

// ---------- экраны ----------

function updateRedirectUris() {
  const uri = oauth.getRedirectUri();
  for (const id of ["redirectUriSetup", "redirectUri"]) {
    const el = $(id);
    if (el) el.value = uri;
  }
}

function showSetup(message, opts = {}) {
  $("mainView").hidden = true;
  $("topActions").hidden = true;
  $("setupView").hidden = false;
  setTopProgress(false);
  hideChartLoader();
  hideBanner();
  $("settingsModal").hidden = true;
  $("inputClientIdSetup").value = state.clientId || "";
  updateRedirectUris();
  setBoxMessage("setupMessage", message || "", !!opts.info);
}

function showMain() {
  $("setupView").hidden = true;
  $("mainView").hidden = false;
  $("topActions").hidden = false;
  requestAnimationFrame(() => {
    try { chart.resize(); } catch (e) { /* ignore */ }
  });
}

function openSettings() {
  $("inputClientId").value = state.clientId || "";
  updateRedirectUris();
  setBoxMessage("settingsMessage", "", false);
  $("settingsModal").hidden = false;
  setTimeout(() => { try { $("inputClientId").focus(); } catch (e) { /* ignore */ } }, 30);
}

function closeSettings() {
  $("settingsModal").hidden = true;
}

// ---------- шапка, статус, селектор, легенда ----------

function updateRefreshButton() {
  const b = $("btnRefresh");
  if (!b) return;
  b.disabled = !!state.refreshing;
  b.classList.toggle("loading", !!state.refreshing);
}

function plural(n, one, few, many) {
  const n10 = n % 10, n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return one;
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
  return many;
}

/** Текст с полным вариантом для широкого экрана и коротким — для узкого. */
function setVariants(el, full, short) {
  el.textContent = "";
  const a = document.createElement("span");
  a.className = "only-wide";
  a.textContent = full;
  const b = document.createElement("span");
  b.className = "only-narrow";
  b.textContent = short;
  el.appendChild(a);
  el.appendChild(b);
}

function updateHeader() {
  const dl = $("datasetLine");
  const ul = $("updateLine");
  const has = hasData();
  if (has && state.meta) {
    const m = state.meta;
    const nf = m.files.length;
    const np = state.data.order.length;
    const nc = state.data.items.length;
    const full = `Папка ${m.folder} · файлов: ${nf} · паллет: ${np} · коробок: ${nc}`;
    const short = `${m.folder} · ${nf} ${plural(nf, "файл", "файла", "файлов")} · ${np} ${plural(np, "паллета", "паллеты", "паллет")} · ${nc} ${plural(nc, "коробка", "коробки", "коробок")}`;
    setVariants(dl, full, short);
  } else if (state.refreshing) {
    dl.textContent = "Загрузка данных с Яндекс Диска…";
  } else if (state.lastError) {
    dl.textContent = "Нет данных";
  } else {
    dl.textContent = state.clientId ? "Подготовка…" : "Подключение…";
  }
  const parts = [];
  if (has && state.meta && state.meta.updatedAt) {
    parts.push(`Обновлено: ${fmtLocal(state.meta.updatedAt)}${state.meta.fromCache ? " (из кэша)" : ""}`);
  }
  if (state.lastCheckedAt) parts.push(`проверено ${fmtLocalTime(state.lastCheckedAt)}`);
  if (state.refreshing) parts.push("обновление…");
  ul.textContent = parts.join(" · ");
}

function updateStatus() {
  const el = $("statusLine");
  if (!hasData()) {
    el.textContent = state.refreshing && !state.lastError && !state.data ? "Загрузка данных…" : "";
    return;
  }
  const d = state.data;
  if (!d.items.length) {
    el.textContent = `Нет коробок для расчёта (исключено: ${d.excluded})`;
    return;
  }
  const sel = state.selectedPallet;
  let text;
  if (sel === PERF_ALL_PALLETS) {
    text = `Коробок: ${d.items.length}   |   Паллет: ${d.order.length}   |   Исключено (такт ≤ 0 или ошибка времени): ${d.excluded}`;
  } else {
    const cnt = d.items.filter((it) => it.pallet === sel).length;
    text = `Паллета: ${sel}   |   Коробок: ${cnt}   |   Исключено всего по БД: ${d.excluded}`;
  }
  if (chart && chart.zoom && chart.zoom.length === 2) {
    text += `   |   Масштаб: ${fmtClock(chart.zoom[0])}–${fmtClock(chart.zoom[1])} (двойной клик — сброс)`;
  } else {
    text += touchPrimary
      ? "   |   Щипок двумя пальцами — масштаб по времени"
      : "   |   Колесо мыши над графиком — масштаб по времени";
  }
  el.textContent = text;
}

function renderFolderSelect(effective) {
  const sel = $("selFolder");
  if (!sel) return;
  const names = state.folders.map((f) => f.name);
  let cur = effective || state.selectedFolder || (state.meta && state.meta.folder) || "";
  sel.textContent = "";
  const list = names.slice();
  if (cur && !list.includes(cur)) list.unshift(cur);
  if (!list.length) {
    const o = document.createElement("option");
    o.value = "";
    o.textContent = "Загрузка…";
    sel.appendChild(o);
    sel.disabled = true;
    return;
  }
  if (!cur) cur = list[0];
  for (const name of list) {
    const o = document.createElement("option");
    o.value = name;
    o.textContent = name;
    sel.appendChild(o);
  }
  sel.value = cur;
  // Выбирать другую папку можно, только когда список папок получен с Диска.
  sel.disabled = names.length === 0;
}

function palletGroups() {
  const groups = (state.data && state.data.groups) || [];
  if (groups.length) return groups;
  // запасной вариант, если данные ещё не собраны в группы
  return state.stats.length ? [{ name: "Без названия", pallets: state.stats.map((s) => s.pallet) }] : [];
}

function renderPalletSelect() {
  const sel = $("selPallet");
  sel.textContent = "";
  const all = document.createElement("option");
  all.value = PERF_ALL_PALLETS;
  all.textContent = "Все паллеты";
  sel.appendChild(all);
  const byPallet = new Map(state.stats.map((s) => [s.pallet, s]));
  for (const g of palletGroups()) {
    const og = document.createElement("optgroup");
    og.label = g.name;
    for (const p of g.pallets) {
      const s = byPallet.get(p);
      if (!s) continue;
      const o = document.createElement("option");
      o.value = s.pallet;
      o.textContent = `П${s.number} ${s.pallet} · ${s.count} кор. · ср. ${s.avg.toFixed(0)} кор/ч`;
      og.appendChild(o);
    }
    if (og.children.length) sel.appendChild(og);
  }
  sel.value = state.selectedPallet;
  if (sel.value !== state.selectedPallet) sel.value = PERF_ALL_PALLETS;
}

function renderLegend() {
  const box = $("legend");
  box.textContent = "";
  if (!state.stats.length) {
    const p = document.createElement("div");
    p.className = "legend-empty";
    p.textContent = "нет данных";
    box.appendChild(p);
    return;
  }
  const byPallet = new Map(state.stats.map((s) => [s.pallet, s]));
  for (const g of palletGroups()) {
    const groupEl = document.createElement("div");
    groupEl.className = "legend-group";
    const title = document.createElement("div");
    title.className = "legend-group-title";
    title.textContent = g.name;
    groupEl.appendChild(title);
    for (const p of g.pallets) {
      const s = byPallet.get(p);
      if (!s) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "legend-item" + (state.selectedPallet === s.pallet ? " active" : "");
      b.style.setProperty("--c", s.color);
      b.title = "Показать только эту паллету";
      const dot = document.createElement("span");
      dot.className = "legend-dot";
      b.appendChild(dot);
      const txt = document.createElement("div");
      txt.className = "legend-text";
      const name = document.createElement("div");
      name.className = "legend-name";
      name.textContent = `П${s.number} ${s.pallet}`;
      const sub = document.createElement("div");
      sub.className = "legend-sub";
      sub.textContent = `коробок: ${s.count}, ср.: ${s.avg.toFixed(0)} кор/ч`;
      const subTime = document.createElement("div");
      subTime.className = "legend-sub";
      subTime.textContent = `время: ${fmtWorkTime(s.total)}`;
      const sub2 = document.createElement("div");
      sub2.className = "legend-sub";
      sub2.textContent = fmtTimeSpan(s.firstTs, s.endTs);
      txt.appendChild(name);
      txt.appendChild(sub);
      txt.appendChild(subTime);
      txt.appendChild(sub2);
      b.appendChild(txt);
      b.addEventListener("click", () => {
        setPalletFilter(state.selectedPallet === s.pallet ? PERF_ALL_PALLETS : s.pallet);
      });
      groupEl.appendChild(b);
    }
    box.appendChild(groupEl);
  }
}

// ---------- карточка коробки ----------

function hideDetails() {
  $("details").hidden = true;
}

function showDetails(it) {
  const pno = (state.data && state.data.palletNumbers.get(it.pallet)) || 0;
  const endNote = it.isLast ? "конец паллеты" : "старт след. коробки";
  const rows = [
    ["Коробка", it.box],
    ["Паллета", `П${pno}  ${it.pallet}`],
    ["Первое", fmtDateTime(it.first)],
    ["Последнее", fmtDateTime(it.last)],
    ["Конец такта", `${fmtDayTime(it.cycleEnd)} (${endNote})`],
    ["Время такта", fmtDuration(it.dur)],
    ["Скорость", `${it.speed.toFixed(0)} кор/ч`],
    [`Среднее (окно ${state.windowN})`, `${(it.ma == null ? it.speed : it.ma).toFixed(0)} кор/ч`],
  ];
  $("detailsTitle").textContent = `Коробка ${it.box}`;
  const dl = $("detailsBody");
  dl.textContent = "";
  for (const [k, v] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    dl.appendChild(dt);
    dl.appendChild(dd);
  }
  $("details").hidden = false;
}

function onPointSelect(it) {
  if (!it) {
    state.selectedItem = null;
    chart.setSelected(null);
    hideDetails();
    return;
  }
  state.selectedItem = it;
  chart.setSelected(it);
  showDetails(it);
  const el = $("details");
  if (el && typeof el.scrollIntoView === "function") {
    try { el.scrollIntoView({ block: "nearest", behavior: "smooth" }); } catch (e) { /* ignore */ }
  }
}

// ---------- применение данных ----------

function applyData(data) {
  state.data = data;
  state.stats = palletStats(data);
  let sel = state.selectedPallet;
  if (sel !== PERF_ALL_PALLETS && !data.order.includes(sel)) sel = PERF_ALL_PALLETS;
  state.selectedPallet = sel;
  state.selectedItem = null;
  hideDetails();
  computeMA(data.items, state.windowN);
  chart.setDataset(data, { selectedPallet: sel, windowN: state.windowN, showMa: state.showMa });
  renderPalletSelect();
  renderLegend();
  if (!data.items.length) {
    setChartMessage(`Нет коробок с положительным тактом (исключено: ${data.excluded})`);
  } else {
    hideChartMessage();
  }
  updateHeader();
  updateStatus();
}

function applySnapshot(snap, opts = {}) {
  const items = Array.isArray(snap.items) ? snap.items : [];
  const order = Array.isArray(snap.order) ? snap.order : [];
  const data = buildData(items, order, Number(snap.excluded) || 0, snap.palletNames || null);
  state.rootKeyForData = state.rootKey;
  state.planKey = snap.planKey || "";
  state.complete = !!opts.complete;
  state.rowsByFile = snap.fileRows || null;
  state.meta = {
    folder: snap.folder || "",
    folderPath: snap.folderPath || "",
    files: Array.isArray(snap.files) ? snap.files : [],
    updatedAt: Number(snap.updatedAt) || 0,
    fromCache: !!opts.fromCache,
    complete: !!opts.complete,
  };
  renderFolderSelect(snap.folder || "");
  applyData(data);
}

function setPalletFilter(p) {
  if (!state.data) return;
  if (p !== PERF_ALL_PALLETS && !state.data.order.includes(p)) p = PERF_ALL_PALLETS;
  state.selectedPallet = p;
  state.selectedItem = null;
  hideDetails();
  chart.setSelected(null);
  chart.setPallet(p);
  renderPalletSelect();
  renderLegend();
  updateStatus();
}

// ---------- выбор папки с датой ----------

function setFolderFilter(name) {
  const folder = String(name || "");
  if (!folder) return;
  const shown = (state.meta && state.meta.folder) || "";
  if (folder === shown) {
    // Выбрана та же папка, что уже показана: закрепляем выбор.
    state.selectedFolder = folder;
    renderFolderSelect(folder);
    return;
  }
  state.selectedFolder = folder;
  appGen++;
  state.refreshing = false;
  state.refreshQueued = false;
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  state.data = null;
  state.meta = null;
  state.stats = [];
  state.planKey = "";
  state.rootKeyForData = "";
  state.rowsByFile = null;
  state.complete = false;
  state.selectedPallet = PERF_ALL_PALLETS;
  state.selectedItem = null;
  state.lastCheckedAt = 0;
  state.lastError = "";
  chart.clear();
  hideDetails();
  hideBanner();
  hideChartLoader();
  hideChartMessage();
  setTopProgress(false);
  renderPalletSelect();
  renderLegend();
  renderFolderSelect(folder);
  updateHeader();
  updateStatus();
  updateRefreshButton();
  refresh({ manual: true });
}

// ---------- окно среднего ----------

function applyWindow(raw, commit) {
  let n;
  if (commit) {
    n = normalizeWindow(raw, state.windowN);
  } else {
    const s = String(raw == null ? "" : raw).trim();
    if (!/^\d+$/.test(s)) return;
    n = Math.max(1, Math.min(1000, parseInt(s, 10)));
  }
  const input = $("inputWindow");
  if (n === state.windowN) {
    if (commit) input.value = String(n);
    return;
  }
  state.windowN = n;
  if (commit) input.value = String(n);
  if (state.data) {
    computeMA(state.data.items, n);
    chart.setWindow(n);
    if (state.selectedItem) showDetails(state.selectedItem);
  }
  saveView();
}

// ---------- таймеры ----------

function stopAutoRefresh() {
  if (state.autoTimer) {
    clearInterval(state.autoTimer);
    state.autoTimer = null;
  }
}

function startAutoRefresh() {
  stopAutoRefresh();
  const ms = autoRefreshMs();
  $("footerAuto").textContent = String(Math.round(ms / 1000));
  state.autoTimer = setInterval(() => {
    if (document.hidden) return;
    if (!isMainActive()) return;
    if (!$("settingsModal").hidden) return;
    refresh({ auto: true });
  }, ms);
}

function scheduleRetry(ms) {
  if (state.retryTimer) clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    if (document.hidden) return;
    if (!isMainActive()) return;
    refresh({ auto: true });
  }, ms);
}

// ---------- ошибки ----------

function errShort(e) {
  if (!e) return "неизвестная ошибка";
  let msg = e.message ? String(e.message) : String(e);
  if (e.name === "Error") {
    if (/not a database|malformed|file is encrypted|database disk image/i.test(msg)) return "файл повреждён или ещё дописывается";
  }
  return msg.replace(/[.\s]+$/, "");
}

function handleAuthLost(message) {
  oauth.clearTokens();
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  state.refreshing = false;
  state.refreshQueued = false;
  hideChartLoader();
  setTopProgress(false);
  hideBanner();
  showSetup(message || "Сессия входа истекла. Войдите через Яндекс ещё раз.");
  updateRefreshButton();
}

// ---------- обновление данных ----------

async function refresh(opts = {}) {
  const gen = appGen;
  if (state.refreshing) {
    state.refreshQueued = true;
    return;
  }
  if (!state.clientId || !state.rootKey) {
    showSetup("Укажите Client ID приложения, затем нажмите «Войти через Яндекс».");
    return;
  }
  state.refreshing = true;
  state.refreshQueued = false;
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }

  const hadData = hasData();
  updateRefreshButton();
  if (!hadData) {
    hideChartMessage();
    setChartMessage("");
    showChartLoader("Проверка Яндекс Диска…", false);
  } else {
    updateHeader();
    updateStatus();
  }
  setTopProgress(null);

  let authLost = false;
  try {
    const token = await oauth.ensureAccessToken(state.clientId);
    if (gen !== appGen) return;
    if (!token) {
      throw new AuthError("Сессия входа истекла. Войдите через Яндекс ещё раз.");
    }
    const disk = new YaDisk(token);
    const folders = await disk.listDayFolders(state.rootKey);
    if (gen !== appGen) return;
    state.folders = folders;
    state.lastCheckedAt = Date.now();
    if (!folders.length) {
      renderFolderSelect();
      throw new NoDataError("В корне Яндекс Диска нет папок с датами вида ГГГГ_ММ_ДД (например, 2026_12_22).");
    }

    // Если пользователь выбрал папку вручную — берём её (если она ещё есть в корне).
    let wanted = null;
    if (state.selectedFolder) {
      wanted = folders.find((d) => d.name === state.selectedFolder) || null;
      if (!wanted) state.selectedFolder = "";
    }

    let found = null;
    if (wanted) {
      found = await disk.listDayFolder(wanted);
      if (gen !== appGen) return;
    } else {
      // По умолчанию — самая свежая папка, в которой есть файлы .db.
      for (const dir of folders) {
        const res = await disk.listDayFolder(dir);
        if (gen !== appGen) return;
        if (res.files.length) { found = res; break; }
      }
      if (!found) {
        renderFolderSelect(folders[0].name);
        const names = folders.slice(0, 3).map((d) => d.name).join(", ");
        throw new NoDataError(`В папках с датами (${names}${folders.length > 3 ? ", …" : ""}) нет файлов .db.`);
      }
    }
    renderFolderSelect(found.folder);
    if (!found.files.length) {
      throw new NoDataError(`В папке ${found.folder} нет файлов .db.`);
    }
    const files = found.files;
    const planKey = buildPlanKey(found.folder, files);

    // 1. Эти же данные уже показаны и подтверждены — ничего не делаем.
    if (hadData && state.complete && state.planKey === planKey && state.meta && state.meta.folder === found.folder) {
      hideBanner();
      state.lastError = "";
      if (state.meta) state.meta.fromCache = false;
      return;
    }

    const cached = await cache.getSnapshot();
    if (gen !== appGen) return;
    const cacheUsable = !!(cached && cached.v === 2 && cached.rootKey === state.rootKey && cached.folder === found.folder &&
      Array.isArray(cached.items) && cached.items.length > 0 && cached.palletNames);

    // 2. Полный снимок этих же данных уже есть в кэше — скачивать не нужно.
    if (cacheUsable && cached.complete && cached.planKey === planKey && cached.fileRows) {
      hideBanner();
      state.lastError = "";
      applySnapshot(cached, { complete: true, fromCache: true });
      // данные подтверждены свежим списком файлов
      if (state.meta) state.meta.fromCache = false;
      updateHeader();
      return;
    }

    // 3. Скачиваем только новые/изменившиеся файлы, остальные берём из кэша.
    const base = (cacheUsable && cached.folder === found.folder && cached.fileRows) ? cached.fileRows : null;
    const rowsByFile = {};
    const rowsList = [];
    const rowsNamesList = [];
    const failed = [];
    let anyDownload = false;

    for (let idx = 0; idx < files.length; idx++) {
      if (gen !== appGen) return;
      const f = files[idx];
      const mk = fileMetaKey(f);
      const baseRec = base ? base[f.name] : null;
      if (baseRec && baseRec.metaKey === mk && Array.isArray(baseRec.rows)) {
        rowsByFile[f.name] = { metaKey: mk, rows: baseRec.rows };
        rowsList.push(baseRec.rows);
        rowsNamesList.push(f.name);
        continue;
      }

      let rows = null;
      let lastErr = null;
      for (let attempt = 0; attempt < 2 && !rows; attempt++) {
        if (attempt > 0) {
          await sleep(1800);
          if (gen !== appGen) return;
          if (!hadData) $("loaderText").textContent = `Повторная попытка: ${f.name}…`;
        }
        try {
          const cachedFile = await cache.getFile(found.folder, f.name);
          if (cachedFile && cachedFile.metaKey === mk) {
            try {
              rows = await readBoxRows(cachedFile.buffer);
              if (rows) break;
            } catch (e) {
              rows = null; // файл в кэше не читается — скачаем заново
            }
          }
          const href = await disk.getDownloadHref(f.path);
          anyDownload = true;
          if (!hadData) showChartLoader(`Скачивание: ${f.name} (${idx + 1} из ${files.length})…`, true);
          const buf = await disk.download(href, (loaded, total) => {
            const inner = total > 0 ? Math.min(1, loaded / total) : 0.3;
            const frac = (idx + inner) / files.length;
            if (gen !== appGen) return;
            if (!hadData) {
              $("loaderText").textContent = `Скачивание: ${f.name} (${idx + 1} из ${files.length})…`;
              setLoaderProgress(frac);
            }
            setTopProgress(frac);
          });
          if (gen !== appGen) return;
          rows = await readBoxRows(buf);
          if (!rows) throw new Error("не удалось прочитать строки");
          await cache.putFile(found.folder, f.name, mk, buf);
        } catch (e) {
          if (e instanceof AuthError) throw e;
          lastErr = e;
          rows = null;
        }
      }

      if (gen !== appGen) return;
      if (rows) {
        rowsByFile[f.name] = { metaKey: mk, rows };
        rowsList.push(rows);
        rowsNamesList.push(f.name);
      } else {
        failed.push({ name: f.name, error: lastErr });
      }
    }

    if (anyDownload && !hadData) {
      setLoaderProgress(1);
      setTopProgress(1);
    }

    // 4. Хотя бы один файл не прочитался (например, ещё дописывается).
    if (failed.length) {
      const lines = failed.map((x) => `${x.name} — ${errShort(x.error)}`).join("; ");
      const head = `Не удалось прочитать свежие данные из папки ${found.folder}: ${lines}.`;
      const retryNote = `Повторю проверку через ${Math.round(RETRY_MS / 1000)} с.`;
      state.lastError = head;
      if (hadData && state.data) {
        state.complete = false;
        const prev = state.meta
          ? ` (${state.meta.fromCache ? "сохранённая копия" : "предыдущая удачная версия"}, папка ${state.meta.folder}, обновлено ${fmtLocal(state.meta.updatedAt)})`
          : "";
        showBanner(`${head}\nПоказаны предыдущие данные${prev}. ${retryNote}`, "warning");
        scheduleRetry(RETRY_MS);
      } else if (cacheUsable) {
        applySnapshot(cached, { complete: false, fromCache: true });
        showBanner(`${head}\nПоказана сохранённая копия (папка ${cached.folder}, обновлено ${fmtLocal(cached.updatedAt)}). ${retryNote}`, "warning");
        scheduleRetry(RETRY_MS);
      } else {
        hideChartLoader();
        hideBanner();
        setChartMessage(`${head}\n${retryNote}`);
        scheduleRetry(RETRY_MS);
      }
      return;
    }

    // 5. Успех: считаем и показываем.
    if (gen !== appGen) return;
    const result = computePerformance(rowsList, rowsNamesList);
    const data = buildData(result.items, result.order, result.excluded, result.palletNames);
    const now = Date.now();
    state.rootKeyForData = state.rootKey;
    state.planKey = planKey;
    state.complete = true;
    state.rowsByFile = rowsByFile;
    state.lastError = "";
    state.meta = {
      folder: found.folder,
      folderPath: found.folderPath,
      files,
      updatedAt: now,
      fromCache: false,
      complete: true,
    };
    hideBanner();
    applyData(data);
    cache.putSnapshot({
      v: 2,
      rootKey: state.rootKey,
      folder: found.folder,
      folderPath: found.folderPath,
      planKey,
      complete: true,
      files,
      fileRows: rowsByFile,
      items: data.items,
      order: data.order,
      excluded: data.excluded,
      palletNames: result.palletNames,
      updatedAt: now,
    });
    cache.pruneFolders([found.folder]);
  } catch (e) {
    if (gen !== appGen) return;
    if (e instanceof AuthError) {
      authLost = true;
      handleAuthLost(e.message || "Сессия входа истекла. Войдите через Яндекс ещё раз.");
      return;
    }
    if (!state.lastCheckedAt) state.lastCheckedAt = Date.now();
    const nowHasData = hasData();
    if (e instanceof NoDataError) {
      state.lastError = e.message;
      if (nowHasData) {
        showBanner(`${e.message} Показаны ранее загруженные данные${state.meta ? ` (папка ${state.meta.folder})` : ""}. Повторю проверку позже.`, "warning");
        scheduleRetry(30000);
      } else {
        hideChartLoader();
        setChartMessage(e.message);
        // Если папка выбрана вручную и в ней нет .db — повтор не нужен.
        if (!state.selectedFolder) scheduleRetry(30000);
      }
    } else if (e instanceof DiskNotFoundError) {
      const msg = "Корневая папка на Яндекс Диске не найдена.";
      state.lastError = msg;
      if (nowHasData) {
        showBanner(`${msg} Показаны ранее загруженные данные.`, "error");
      } else {
        hideChartLoader();
        setChartMessage(msg);
      }
    } else {
      const msg = (e && e.message) ? e.message : String(e);
      state.lastError = msg;
      const retryNote = `Повторю проверку через ${Math.round(RETRY_MS / 1000)} с.`;
      if (nowHasData) {
        showBanner(`${msg} Показаны ранее загруженные данные. ${retryNote}`, "warning");
      } else {
        hideChartLoader();
        setChartMessage(`${msg}\n${retryNote}`);
      }
      scheduleRetry(RETRY_MS);
    }
  } finally {
    if (gen === appGen) {
      state.refreshing = false;
      if (!authLost) {
        hideChartLoader();
        setTopProgress(false);
        updateHeader();
        updateStatus();
        updateRefreshButton();
        if (state.refreshQueued) {
          state.refreshQueued = false;
          refresh({ auto: true });
        }
      } else {
        updateRefreshButton();
      }
    }
  }
}

// ---------- запуск после входа ----------

async function startApp() {
  const gen = ++appGen;
  state.refreshing = false;
  state.refreshQueued = false;
  state.data = null;
  state.meta = null;
  state.stats = [];
  state.planKey = "";
  state.rootKeyForData = "";
  state.rowsByFile = null;
  state.complete = false;
  state.selectedPallet = PERF_ALL_PALLETS;
  state.selectedItem = null;
  state.selectedFolder = "";
  state.folders = [];
  state.lastCheckedAt = 0;
  state.lastError = "";
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  state.rootPath = "/";
  state.rootKey = "/";
  $("settingsModal").hidden = true;
  hideDetails();
  hideBanner();
  hideChartLoader();
  hideChartMessage();
  setTopProgress(false);
  chart.clear();
  renderFolderSelect();
  renderPalletSelect();
  renderLegend();
  updateRefreshButton();
  showMain();

  // Сначала показываем сохранённый снимок (если он от этой же папки) — быстрый старт.
  const cached = await cache.getSnapshot();
  if (gen !== appGen) return;
  if (cached && cached.v === 2 && cached.rootKey === state.rootKey && Array.isArray(cached.items) && cached.items.length) {
    applySnapshot(cached, { complete: !!cached.complete, fromCache: true });
    state.lastCheckedAt = 0;
    updateHeader();
    updateStatus();
  }

  startAutoRefresh();
  refresh({ initial: true });
}

// ---------- вход / настройки / выход ----------

async function loginFromSetup() {
  const clientId = $("inputClientIdSetup").value.trim();
  if (!clientId) {
    setBoxMessage("setupMessage", "Укажите Client ID приложения из настроек oauth.yandex.ru.", false);
    return;
  }
  state.clientId = clientId;
  state.rootPath = "/";
  state.rootKey = "/";
  safeSet(localStorage, SETTINGS_KEY, JSON.stringify({ clientId: state.clientId, rootPath: "/" }));
  setBoxMessage("setupMessage", "", false);
  try {
    await oauth.startLogin(clientId);
  } catch (e) {
    setBoxMessage("setupMessage", e && e.message ? e.message : String(e), false);
  }
}

function saveSettingsFromModal() {
  const clientId = $("inputClientId").value.trim();
  if (!clientId) {
    setBoxMessage("settingsMessage", "Укажите Client ID приложения.", false);
    return;
  }
  const clientChanged = clientId !== state.clientId;
  state.clientId = clientId;
  state.rootPath = "/";
  state.rootKey = "/";
  safeSet(localStorage, SETTINGS_KEY, JSON.stringify({ clientId: state.clientId, rootPath: "/" }));
  $("settingsModal").hidden = true;

  if (clientChanged) {
    oauth.clearTokens();
    if (state.retryTimer) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    stopAutoRefresh();
    appGen++;
    showSetup("Client ID изменён. Войдите через Яндекс заново.");
    return;
  }
  refresh({ manual: true });
}

async function logout() {
  const ok = window.confirm("Выйти из аккаунта? Кэш данных на этом устройстве будет очищен.");
  if (!ok) return;
  appGen++;
  oauth.clearTokens();
  stopAutoRefresh();
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  state.refreshing = false;
  state.refreshQueued = false;
  state.data = null;
  state.meta = null;
  state.stats = [];
  state.rootKeyForData = "";
  state.planKey = "";
  state.rowsByFile = null;
  state.complete = false;
  state.selectedItem = null;
  state.selectedPallet = PERF_ALL_PALLETS;
  state.selectedFolder = "";
  state.folders = [];
  state.lastCheckedAt = 0;
  state.lastError = "";
  chart.clear();
  hideDetails();
  hideBanner();
  hideChartMessage();
  hideChartLoader();
  setTopProgress(false);
  renderFolderSelect();
  renderPalletSelect();
  renderLegend();
  $("settingsModal").hidden = true;
  try { await cache.clearAll(); } catch (e) { /* ignore */ }
  showSetup("Вы вышли из аккаунта. Чтобы снова увидеть график, войдите через Яндекс.", { info: true });
}

async function copyRedirect(btn) {
  const text = oauth.getRedirectUri();
  const input = btn.previousElementSibling;
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch (e) { ok = false; }
  if (!ok) {
    try {
      if (input && typeof input.select === "function") {
        input.focus();
        input.select();
      }
      ok = document.execCommand("copy");
    } catch (e) { ok = false; }
  }
  const old = btn.textContent;
  btn.textContent = ok ? "Скопировано" : "Скопируйте вручную";
  setTimeout(() => { btn.textContent = old; }, 1600);
}

// ---------- service worker ----------

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  if (!/^https?:$/.test(window.location.protocol)) return;
  const doRegister = () => {
    navigator.serviceWorker.register("./sw.js").catch(() => { /* офлайн-режим недоступен — не критично */ });
  };
  if (document.readyState === "complete") doRegister();
  else window.addEventListener("load", doRegister, { once: true });
}

// ---------- привязка событий ----------

function bindEvents() {
  $("btnRefresh").addEventListener("click", () => {
    if (state.refreshing) {
      state.refreshQueued = true;
      return;
    }
    refresh({ manual: true });
  });
  $("btnSettings").addEventListener("click", openSettings);
  $("btnSettingsClose").addEventListener("click", closeSettings);
  $("btnSettingsCancel").addEventListener("click", closeSettings);
  $("settingsBackdrop").addEventListener("click", closeSettings);
  $("btnSettingsSave").addEventListener("click", saveSettingsFromModal);
  $("btnSettingsLogout").addEventListener("click", logout);
  $("btnLogin").addEventListener("click", loginFromSetup);

  $("selFolder").addEventListener("change", (e) => setFolderFilter(e.target.value));
  $("selPallet").addEventListener("change", (e) => setPalletFilter(e.target.value));
  $("inputWindow").addEventListener("input", (e) => applyWindow(e.target.value, false));
  $("inputWindow").addEventListener("change", (e) => applyWindow(e.target.value, true));
  $("chkMa").addEventListener("change", (e) => {
    state.showMa = !!e.target.checked;
    chart.setShowMa(state.showMa);
    saveView();
  });
  $("btnZoomIn").addEventListener("click", () => chart.zoomBy(0.8));
  $("btnZoomOut").addEventListener("click", () => chart.zoomBy(1.25));
  $("btnZoomReset").addEventListener("click", () => chart.resetZoom());
  $("btnDetailsClose").addEventListener("click", () => onPointSelect(null));

  $("btnCopyRedirectSetup").addEventListener("click", (e) => copyRedirect(e.currentTarget));
  $("btnCopyRedirect").addEventListener("click", (e) => copyRedirect(e.currentTarget));

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("settingsModal").hidden) closeSettings();
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && isMainActive() && state.clientId && oauth.hasTokens()) {
      refresh({ auto: true });
    }
  });
  window.addEventListener("online", () => {
    if (isMainActive() && state.clientId && oauth.hasTokens()) refresh({ auto: true });
  });
}

// ---------- инициализация ----------

async function init() {
  const s = loadSettings();
  state.clientId = s.clientId;
  state.rootPath = "/";
  state.rootKey = "/";
  const v = loadView();
  state.windowN = v.windowN;
  state.showMa = v.showMa;

  chart = new PerfChart($("chart"), {
    onSelect: onPointSelect,
    onZoomChange: () => updateStatus(),
  });

  bindEvents();
  updateRedirectUris();
  $("inputWindow").value = String(state.windowN);
  $("chkMa").checked = !!state.showMa;
  $("footerAuto").textContent = String(Math.round(autoRefreshMs() / 1000));
  updateHeader();
  registerServiceWorker();

  // Возврат со страницы Яндекс OAuth (?code=... или ?error=...).
  let callbackError = null;
  try {
    await oauth.completeLoginIfCallback();
  } catch (e) {
    callbackError = (e && e.message) ? e.message : String(e);
  }

  if (callbackError) {
    showSetup(callbackError, { info: false });
    return;
  }
  if (!state.clientId) {
    showSetup("Укажите Client ID приложения, затем нажмите «Войти через Яндекс».", { info: true });
    return;
  }
  if (!oauth.hasTokens()) {
    showSetup("Нажмите «Войти через Яндекс» и разрешите доступ к Диску (только чтение).", { info: true });
    return;
  }
  await startApp();
}

init().catch((e) => {
  try {
    showSetup("Не удалось запустить приложение: " + (e && e.message ? e.message : String(e)), { info: false });
  } catch (e2) { /* ignore */ }
});
