// Чтение SQLite-файлов .db прямо в браузере через sql.js (WebAssembly).
// Файлы никуда не отправляются: всё остаётся на устройстве.

let sqlPromise = null;

export function initSql() {
  if (!window.initSqlJs) {
    return Promise.reject(new Error("Библиотека sql.js не загружена (js/vendor/sql-wasm.js)."));
  }
  if (!sqlPromise) {
    const wasmUrl = new URL("./vendor/sql-wasm.wasm", import.meta.url).href;
    sqlPromise = window.initSqlJs({
      locateFile: (file) => (file.endsWith(".wasm") ? wasmUrl : file),
    }).catch((err) => {
      sqlPromise = null;
      throw new Error("Не удалось загрузить sql.js (js/vendor/sql-wasm.wasm): " + (err && err.message ? err.message : err));
    });
  }
  return sqlPromise;
}

// Тот же запрос, что и в Просмотр11.py.
export const BOXES_QUERY = `
  SELECT pallet_code, box_code, MIN(scan_time), MAX(scan_time)
  FROM boxes
  WHERE pack_code IS NOT NULL AND pack_code != ''
  GROUP BY pallet_code, box_code
`;

/**
 * Открывает один .db-файл и возвращает строки [pallet_code, box_code, min_scan_time, max_scan_time].
 * @param {ArrayBuffer|Uint8Array} buffer
 */
export async function readBoxRows(buffer) {
  const SQL = await initSql();
  let db = null;
  try {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    db = new SQL.Database(bytes);
    const res = db.exec(BOXES_QUERY);
    if (!res || !res.length) return [];
    const first = res[0];
    if (!first || !Array.isArray(first.values)) return [];
    return first.values;
  } catch (e) {
    const raw = e && e.message ? String(e.message) : String(e);
    if (/no such table:\s*boxes/i.test(raw)) {
      throw new Error("в файле нет таблицы boxes");
    }
    if (/not a database|malformed|file is encrypted|database disk image/i.test(raw)) {
      throw new Error("файл повреждён или ещё дописывается");
    }
    throw new Error(raw);
  } finally {
    if (db) {
      try { db.close(); } catch (e) { /* ignore */ }
    }
  }
}
