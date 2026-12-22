// Кэш на устройстве (IndexedDB): последний снимок графика и байты .db-файлов.
// Любая ошибка кэша не должна ломать приложение — все методы «мягкие».

const DB_NAME = "perf_web_cache";
const DB_VERSION = 1;
const STORE_KV = "kv";
const STORE_FILES = "files";
const SNAPSHOT_KEY = "snapshot";

let dbPromise = null;

function openDb() {
  if (!("indexedDB" in window)) return Promise.reject(new Error("IndexedDB недоступен"));
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      let req;
      try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { reject(e); return; }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_KV)) db.createObjectStore(STORE_KV);
        if (!db.objectStoreNames.contains(STORE_FILES)) db.createObjectStore(STORE_FILES, { keyPath: "key" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("Не удалось открыть кэш"));
      req.onblocked = () => reject(new Error("Кэш занят другой вкладкой"));
    }).catch((e) => {
      dbPromise = null;
      throw e;
    });
  }
  return dbPromise;
}

function reqResult(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Ошибка IndexedDB"));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Ошибка транзакции IndexedDB"));
    tx.onabort = () => reject(tx.error || new Error("Транзакция IndexedDB прервана"));
  });
}

async function withStore(storeName, mode, fn) {
  const db = await openDb();
  const tx = db.transaction(storeName, mode);
  const store = tx.objectStore(storeName);
  const p = fn(store);
  await txDone(tx);
  return p;
}

export async function getSnapshot() {
  try {
    const val = await withStore(STORE_KV, "readonly", (s) => reqResult(s.get(SNAPSHOT_KEY)));
    return val || null;
  } catch (e) {
    return null;
  }
}

export async function putSnapshot(snapshot) {
  try {
    await withStore(STORE_KV, "readwrite", (s) => reqResult(s.put(snapshot, SNAPSHOT_KEY)));
    return true;
  } catch (e) {
    return false;
  }
}

export async function clearSnapshot() {
  try {
    await withStore(STORE_KV, "readwrite", (s) => reqResult(s.delete(SNAPSHOT_KEY)));
    return true;
  } catch (e) {
    return false;
  }
}

function fileKey(folder, name) {
  return folder + "\u0000" + name;
}

export async function getFile(folder, name) {
  try {
    const rec = await withStore(STORE_FILES, "readonly", (s) => reqResult(s.get(fileKey(folder, name))));
    if (rec && rec.buffer && rec.metaKey) return rec;
    return null;
  } catch (e) {
    return null;
  }
}

export async function putFile(folder, name, metaKey, buffer) {
  try {
    await withStore(STORE_FILES, "readwrite", (s) =>
      reqResult(s.put({
        key: fileKey(folder, name),
        folder,
        name,
        metaKey,
        buffer,
        savedAt: Date.now(),
      }))
    );
    return true;
  } catch (e) {
    return false;
  }
}

/** Удаляет из кэша файлы папок, которых нет в keepFolders. */
export async function pruneFolders(keepFolders) {
  try {
    const keep = new Set(keepFolders || []);
    const db = await openDb();
    const tx = db.transaction(STORE_FILES, "readwrite");
    const store = tx.objectStore(STORE_FILES);
    await new Promise((resolve, reject) => {
      const req = store.openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) { resolve(); return; }
        if (cur.value && !keep.has(cur.value.folder)) cur.delete();
        cur.continue();
      };
      req.onerror = () => reject(req.error);
    });
    await txDone(tx);
    return true;
  } catch (e) {
    return false;
  }
}

/** Полная очистка кэша (при выходе из аккаунта). */
export async function clearAll() {
  try {
    const db = await openDb();
    const tx = db.transaction([STORE_KV, STORE_FILES], "readwrite");
    tx.objectStore(STORE_KV).clear();
    tx.objectStore(STORE_FILES).clear();
    await txDone(tx);
    return true;
  } catch (e) {
    return false;
  }
}
