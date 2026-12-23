// Расчёт производительности — точный перенос логики вкладки «Производительность»
// из Просмотр11.py. Время из БД трактуется как «настенное» (без часового пояса):
// все метки времени хранятся как секунды UTC-эпохи, полученные из строки БД,
// а форматируются через UTC-геттеры — поэтому на телефоне в любом поясе
// показывается то же время, что записано в цехе.

export const PERF_ALL_PALLETS = "__all__";
export const PERF_DEFAULT_WINDOW = 100;

export const PERF_PALETTE = [
  "#1f77b4", "#d62728", "#2ca02c", "#ff7f0e", "#9467bd",
  "#17becf", "#e377c2", "#8c564b", "#bcbd22", "#393b79",
  "#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4",
  "#008080", "#f032e6", "#808000", "#000075", "#9a6324",
];

export function niceStep(raw) {
  if (!(raw > 0)) return 1.0;
  const exp = Math.floor(Math.log10(raw));
  const base = Math.pow(10, exp);
  const frac = raw / base;
  for (const m of [1.0, 2.0, 2.5, 5.0, 10.0]) {
    if (frac <= m + 1e-9) return m * base;
  }
  return 10.0 * base;
}

export function normalizeWindow(raw, fallback = PERF_DEFAULT_WINDOW) {
  const s = String(raw == null ? "" : raw).replace(",", ".").trim();
  if (s === "" || !/^[+-]?\d+$/.test(s)) return fallback;
  const v = parseInt(s, 10);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(1, Math.min(1000, v));
}

// ---------- разбор и форматирование времени ----------

const TS_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

/** Строка вида "2026-12-21 10:58:42.872" -> секунды (UTC-эпоха, без сдвига пояса) или null. */
export function parseTimestamp(value) {
  if (value == null) return null;
  const s = String(value).slice(0, 19);
  const m = TS_RE.exec(s);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5], se = +m[6];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return null;
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  dt.setUTCHours(h, mi, se, 0);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d ||
      dt.getUTCHours() !== h || dt.getUTCMinutes() !== mi || dt.getUTCSeconds() !== se) {
    return null;
  }
  return dt.getTime() / 1000;
}

function pad2(n) {
  return n < 10 ? "0" + n : "" + n;
}

function parts(ts) {
  const d = new Date(ts * 1000);
  return {
    y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(),
    h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(),
  };
}

/** "21.12.2026 11:00:57" */
export function fmtDateTime(ts) {
  const p = parts(ts);
  return `${pad2(p.d)}.${pad2(p.mo)}.${p.y} ${pad2(p.h)}:${pad2(p.mi)}:${pad2(p.s)}`;
}

/** "21.12 11:01:22" */
export function fmtDayTime(ts) {
  const p = parts(ts);
  return `${pad2(p.d)}.${pad2(p.mo)} ${pad2(p.h)}:${pad2(p.mi)}:${pad2(p.s)}`;
}

/** "11:01:22" или "11:01" */
export function fmtClock(ts, withSeconds = true) {
  const p = parts(ts);
  return withSeconds
    ? `${pad2(p.h)}:${pad2(p.mi)}:${pad2(p.s)}`
    : `${pad2(p.h)}:${pad2(p.mi)}`;
}

/** "2026-12-21 10:58:42" */
export function fmtIso(ts) {
  const p = parts(ts);
  return `${p.y}-${pad2(p.mo)}-${pad2(p.d)} ${pad2(p.h)}:${pad2(p.mi)}:${pad2(p.s)}`;
}

/** "10:58–12:08" (или с датами, если паллета перешла через полночь). */
export function fmtTimeSpan(startTs, endTs) {
  if (startTs == null || endTs == null) return "";
  const a = parts(startTs), b = parts(endTs);
  const sameDay = a.y === b.y && a.mo === b.mo && a.d === b.d;
  const end = `${pad2(b.h)}:${pad2(b.mi)}`;
  if (sameDay) return `${pad2(a.h)}:${pad2(a.mi)}–${end}`;
  return `${pad2(a.d)}.${pad2(a.mo)} ${pad2(a.h)}:${pad2(a.mi)}–${pad2(b.d)}.${pad2(b.mo)} ${end}`;
}

/** Длительность как в Просмотр11: "1 ч 2 мин 3 сек". */
export function fmtDuration(sec) {
  sec = Math.round(sec);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  if (h) return `${h} ч ${mm} мин ${s} сек`;
  if (m) return `${m} мин ${s} сек`;
  return `${s} сек`;
}

/** Общее время работы паллеты: "1 ч 05 мин", "45 мин" или "42 сек". */
export function fmtWorkTime(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h) return `${h} ч ${pad2(m)} мин`;
  if (m) return `${m} мин`;
  return `${sec} сек`;
}

export function fmtTickValue(v) {
  if (Math.abs(v - Math.round(v)) < 1e-6) return String(Math.round(v));
  if (Math.abs(v * 10 - Math.round(v * 10)) < 1e-6) return v.toFixed(1);
  return v.toFixed(2);
}

// ---------- расчёт ----------

/**
 * Название продукта из имени файла:
 * "Масло_традиционное_82.5%_2026_12_21_082226.db" -> "Масло_традиционное_82.5%".
 * Суффикс _ГГГГ_ММ_ДД_ЧЧММСС (дата и время) отрезается; если его нет —
 * возвращается имя файла без расширения .db.
 */
export function productNameFromFile(fileName) {
  let s = String(fileName == null ? "" : fileName).trim();
  s = s.replace(/\.db$/i, "");
  const m = /^(.*)_\d{4}_\d{2}_\d{2}_\d{6}$/.exec(s);
  if (m && m[1]) return m[1];
  return s || "Без названия";
}

/**
 * Сводит строки из всех .db-файлов в единый набор коробок и считает такты.
 *
 * fileRows — массив массивов строк [pallet_code, box_code, min_scan_time, max_scan_time]
 * (по одному массиву на файл). Одинаковые pallet_code + box_code из разных файлов
 * объединяются по MIN(первое сканирование) / MAX(последнее сканирование).
 * fileNames (необязательно) — имена файлов, параллельно fileRows: по ним
 * определяется название продукта для каждой паллеты.
 *
 * Такт коробки — от первого сканирования этой коробки до первого сканирования
 * следующей коробки той же паллеты; у последней коробки паллеты — до последнего
 * сканирования паллеты. Сумма тактов всех коробок паллеты равна времени
 * формирования паллеты из отчёта.
 */
export function computePerformance(fileRows, fileNames) {
  let excluded = 0;
  const byKey = new Map();
  // Название продукта для каждой паллеты: из первого файла (в порядке fileRows),
  // в котором эта паллета встречается.
  const palletNames = {};
  if (Array.isArray(fileNames)) {
    for (let i = 0; i < fileRows.length; i++) {
      const rows = fileRows[i];
      const fn = fileNames[i];
      if (!rows || !fn) continue;
      let pname = null;
      for (const row of rows) {
        const pallet = row && row[0] != null ? String(row[0]) : "";
        if (!pallet) continue;
        if (Object.prototype.hasOwnProperty.call(palletNames, pallet)) continue;
        if (pname === null) pname = productNameFromFile(fn);
        palletNames[pallet] = pname;
      }
    }
  }

  for (const rows of fileRows) {
    if (!rows) continue;
    for (const row of rows) {
      const pallet = row[0] == null ? "" : String(row[0]);
      const box = row[1] == null ? "" : String(row[1]);
      const first = parseTimestamp(row[2]);
      const last = parseTimestamp(row[3]);
      if (first === null || last === null) {
        excluded++;
        continue;
      }
      const key = pallet + "\u0000" + box;
      const cur = byKey.get(key);
      if (!cur) {
        byKey.set(key, { pallet, box, first, last });
      } else {
        if (first < cur.first) cur.first = first;
        if (last > cur.last) cur.last = last;
      }
    }
  }

  const byPallet = new Map();
  for (const it of byKey.values()) {
    let arr = byPallet.get(it.pallet);
    if (!arr) {
      arr = [];
      byPallet.set(it.pallet, arr);
    }
    arr.push(it);
  }

  // порядок паллет — по времени первого сканирования (устойчивая сортировка)
  const palletFirst = new Map();
  for (const [p, arr] of byPallet) {
    let m = Infinity;
    for (const it of arr) if (it.first < m) m = it.first;
    palletFirst.set(p, m);
  }
  const order = Array.from(byPallet.keys()).sort(
    (a, b) => palletFirst.get(a) - palletFirst.get(b)
  );

  const items = [];
  for (const p of order) {
    const arr = byPallet.get(p).slice().sort(
      (a, b) => (a.first - b.first) || (a.last - b.last)
    );
    let palletLast = -Infinity;
    for (const it of arr) if (it.last > palletLast) palletLast = it.last;

    for (let i = 0; i < arr.length; i++) {
      const it = arr[i];
      const isLast = (i + 1 === arr.length);
      const tEnd = isLast ? palletLast : arr[i + 1].first;
      const cycle = tEnd - it.first;
      if (cycle <= 0) {
        excluded++;
        continue;
      }
      const mid = it.first + (tEnd - it.first) / 2;
      items.push({
        pallet: it.pallet,
        box: it.box,
        first: it.first,
        last: it.last,
        cycleEnd: tEnd,
        isLast,
        x: mid,
        dur: cycle,
        speed: 3600.0 / cycle,
        ma: null,
      });
    }
  }

  const palletNumbers = new Map();
  const colorMap = new Map();
  const palletStartTs = new Map();
  order.forEach((p, i) => {
    palletNumbers.set(p, i + 1);
    colorMap.set(p, PERF_PALETTE[i % PERF_PALETTE.length]);
    palletStartTs.set(p, palletFirst.get(p));
    if (!palletNames[p]) palletNames[p] = "Без названия";
  });

  return { items, order, colorMap, palletNumbers, palletStartTs, palletNames, excluded };
}

/**
 * Скользящее среднее внутри паллеты: k коробок * 3600 / сумма их тактов.
 * При окне не меньше числа коробок в паллете совпадает со средней скоростью
 * формирования коробок из отчёта. Мутирует items[i].ma и возвращает items.
 */
export function computeMA(items, n) {
  n = normalizeWindow(n, PERF_DEFAULT_WINDOW);
  const groups = new Map();
  for (const it of items) {
    let arr = groups.get(it.pallet);
    if (!arr) {
      arr = [];
      groups.set(it.pallet, arr);
    }
    arr.push(it);
  }
  for (const arr of groups.values()) {
    const pref = new Array(arr.length + 1);
    pref[0] = 0;
    for (let i = 0; i < arr.length; i++) pref[i + 1] = pref[i] + arr[i].dur;
    for (let i = 0; i < arr.length; i++) {
      const lo = Math.max(0, i - n + 1);
      const total = pref[i + 1] - pref[lo];
      const k = i + 1 - lo;
      arr[i].ma = total > 0 ? (k * 3600.0 / total) : arr[i].speed;
    }
  }
  return items;
}

/** Статистика по паллетам для легенды и списка выбора. */
export function palletStats(data) {
  const groups = new Map();
  for (const it of data.items) {
    let arr = groups.get(it.pallet);
    if (!arr) {
      arr = [];
      groups.set(it.pallet, arr);
    }
    arr.push(it);
  }
  return data.order.map((p, idx) => {
    const arr = groups.get(p) || [];
    const total = arr.reduce((s, a) => s + a.dur, 0);
    const count = arr.length;
    const avg = (count && total > 0) ? (count * 3600.0 / total) : 0.0;
    let firstTs = data.palletStartTs.get(p);
    let endTs = null;
    for (const a of arr) {
      if (firstTs == null || a.first < firstTs) firstTs = a.first;
      if (endTs == null || a.last > endTs) endTs = a.last;
    }
    return {
      pallet: p,
      number: idx + 1,
      color: data.colorMap.get(p) || "#333333",
      count,
      total,
      // Общее время работы паллеты (сумма тактов = от первого скана до последнего).
      workTime: total,
      avg,
      firstTs,
      endTs,
    };
  });
}

/** Строки подсказки/карточки коробки — как в Просмотр11. */
export function tooltipLines(it, n, palletNumbers) {
  const pno = (palletNumbers && palletNumbers.get(it.pallet)) || 0;
  const endNote = it.isLast ? "конец паллеты" : "старт след. коробки";
  return [
    `Коробка:   ${it.box}`,
    `Паллета:   П${pno}  ${it.pallet}`,
    `Первое:    ${fmtDateTime(it.first)}`,
    `Последнее: ${fmtDateTime(it.last)}`,
    `Конец такта: ${fmtDayTime(it.cycleEnd)} (${endNote})`,
    `Время такта: ${fmtDuration(it.dur)}`,
    `Скорость: ${it.speed.toFixed(0)} кор/ч`,
    `Среднее (окно ${n}): ${(it.ma == null ? it.speed : it.ma).toFixed(0)} кор/ч`,
  ];
}
