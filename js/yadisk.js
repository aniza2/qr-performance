// Работа с Яндекс Диском REST API (только чтение).
// Авторизация: заголовок "Authorization: OAuth <token>" (не Bearer!).

const API_BASE = "https://cloud-api.yandex.net/v1/disk";

export class DiskError extends Error {
  constructor(message, status = 0, code = "", kind = "api") {
    super(message);
    this.name = "DiskError";
    this.status = status;
    this.code = code;
    this.kind = kind;
  }
}

export class AuthError extends DiskError {
  constructor(message, status = 401, code = "unauthorized", kind = "auth") {
    super(message, status, code, kind);
    this.name = "AuthError";
  }
}

export class DiskNotFoundError extends DiskError {
  constructor(message, status = 404, code = "DiskNotFoundError", kind = "notfound") {
    super(message, status, code, kind);
    this.name = "DiskNotFoundError";
  }
}

export class NoDataError extends Error {
  constructor(message) {
    super(message);
    this.name = "NoDataError";
  }
}

/** "/Данные/" -> "/Данные"; "" -> "" */
export function normalizeRootPath(raw) {
  let p = String(raw == null ? "" : raw).trim().replace(/\\/g, "/");
  if (!p) return "";
  if (p.toLowerCase().startsWith("disk:")) p = p.slice(5);
  if (!p.startsWith("/")) p = "/" + p;
  p = p.replace(/\/+/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}

function joinPath(dir, name) {
  if (dir === "/") return "/" + name;
  return dir.replace(/\/+$/, "") + "/" + name;
}

export class YaDisk {
  constructor(token) {
    this.token = token;
  }

  async _get(apiPath, params) {
    const url = new URL(API_BASE + apiPath);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }
    let res;
    try {
      res = await fetch(url.toString(), {
        headers: { Authorization: "OAuth " + this.token },
      });
    } catch (e) {
      throw new DiskError("Нет связи с Яндекс Диском. Проверьте интернет и повторите.", 0, "network", "network");
    }
    if (res.status === 401) {
      throw new AuthError("Доступ к Яндекс Диску недействителен. Войдите через Яндекс ещё раз.");
    }
    if (!res.ok) {
      let j = null;
      try { j = await res.json(); } catch (e) { j = null; }
      const code = j && j.error ? String(j.error) : "";
      const desc = j && (j.description || j.message) ? String(j.description || j.message) : "";
      if (res.status === 404 || code === "DiskNotFoundError") {
        throw new DiskNotFoundError(desc || "Ресурс не найден на Яндекс Диске.", res.status, code, "notfound");
      }
      if (res.status === 429) {
        throw new DiskError("Слишком много запросов к Яндексу. Повторите чуть позже.", res.status, code, "rate");
      }
      if (res.status === 403) {
        throw new DiskError(desc || "Яндекс Диск запретил доступ к ресурсу (проверьте права приложения).", res.status, code, "forbidden");
      }
      throw new DiskError(desc || `Ошибка Яндекс Диска (${res.status}).`, res.status, code, "api");
    }
    try {
      return await res.json();
    } catch (e) {
      throw new DiskError("Яндекс Диск вернул неожиданный ответ.", res.status, "", "api");
    }
  }

  /** Все элементы папки (с постраничной загрузкой). */
  async listFolder(path) {
    const items = [];
    const limit = 1000;
    let offset = 0;
    for (let guard = 0; guard < 100; guard++) {
      const j = await this._get("/resources", { path, limit, offset, sort: "name" });
      const emb = (j && j._embedded) || {};
      const page = Array.isArray(emb.items) ? emb.items : [];
      for (const it of page) items.push(it);
      const total = typeof emb.total === "number" ? emb.total : items.length;
      offset += page.length;
      if (page.length === 0 || offset >= total) break;
    }
    return items;
  }

  /** Временная ссылка на скачивание файла (живёт недолго). */
  async getDownloadHref(path) {
    const j = await this._get("/resources/download", { path });
    if (!j || !j.href) {
      throw new DiskError("Яндекс не выдал ссылку на скачивание файла.", 0, "", "api");
    }
    return j.href;
  }

  /**
   * Скачивание по выданной ссылке с прогрессом.
   * По документации Яндекс Диска файл по ссылке href скачивается с тем же
   * OAuth-токеном, что и исходный запрос (заголовок Authorization: OAuth <token>).
   * При редиректе на *.storage.yandex.net браузер сам убирает Authorization
   * при смене origin — подписанная ссылка на хранилище работает без него.
   * referrerPolicy: "no-referrer" обязателен: downloader.disk.yandex.ru
   * отклоняет запросы с чужим Referer (403 без CORS-заголовков).
   */
  async download(href, onProgress) {
    let res;
    try {
      res = await fetch(href, {
        headers: { Authorization: "OAuth " + this.token },
        referrerPolicy: "no-referrer",
      });
    } catch (e) {
      throw new DiskError("Не удалось скачать файл с Диска (нет связи или запрос заблокирован браузером).", 0, "network", "network");
    }
    if (res.status === 401) {
      throw new AuthError("Ссылка на скачивание отклонена Яндексом. Войдите заново.");
    }
    if (res.status === 403) {
      // Ссылка на скачивание живёт ограниченное время — не разлогиниваем,
      // а даём повторить попытку со свежей ссылкой.
      throw new DiskError("Яндекс Диск отклонил скачивание файла (403).", res.status, "", "download");
    }
    if (!res.ok) {
      throw new DiskError(`Не удалось скачать файл (${res.status}).`, res.status, "", "download");
    }
    const total = Number(res.headers.get("Content-Length")) || 0;
    if (!res.body || typeof res.body.getReader !== "function") {
      const buf = await res.arrayBuffer();
      if (onProgress) onProgress(buf.byteLength, buf.byteLength || total);
      return buf;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length) {
        chunks.push(value);
        loaded += value.length;
        if (onProgress) onProgress(loaded, total);
      }
    }
    const out = new Uint8Array(loaded);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out.buffer;
  }

  /**
   * Все папки с датами (ГГГГ_ММ_ДД) внутри rootPath — от новых к старым.
   * Возвращает [{ name, path }].
   */
  async listDayFolders(rootPath) {
    const root = normalizeRootPath(rootPath || "/");
    if (!root) throw new NoDataError("Не указана папка на Яндекс Диске.");
    const items = await this.listFolder(root);
    const dayRe = /^(\d{4})_(\d{2})_(\d{2})$/;
    const dayFolders = items.filter((it) => {
      if (!it || it.type !== "dir") return false;
      const m = dayRe.exec(String(it.name || ""));
      if (!m) return false;
      const y = +m[1], mo = +m[2], d = +m[3];
      const dt = new Date(Date.UTC(y, mo - 1, d));
      return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
    });
    dayFolders.sort((a, b) => String(b.name).localeCompare(String(a.name)));
    return dayFolders.map((dir) => ({
      name: String(dir.name),
      path: dir.path || joinPath(root, String(dir.name)),
    }));
  }

  /**
   * Все .db-файлы выбранной папки с датой (файлы лежат прямо в ней).
   * Возвращает { folder, folderPath, files }.
   */
  async listDayFolder(dir) {
    const folder = String((dir && dir.name) || "");
    const dirPath = (dir && dir.path) || joinPath("/", folder);
    const children = await this.listFolder(dirPath);
    const files = children
      .filter((it) => it && it.type === "file" && /\.db$/i.test(String(it.name || "")))
      .map((it) => ({
        name: String(it.name),
        path: it.path || joinPath(dirPath, String(it.name)),
        size: Number(it.size) || 0,
        modified: it.modified ? String(it.modified) : "",
        md5: it.md5 ? String(it.md5) : "",
      }));
    files.sort((a, b) => a.name.localeCompare(b.name));
    return { folder, folderPath: dirPath, files };
  }

  /**
   * Ищет самую свежую папку с датой (ГГГГ_ММ_ДД) внутри rootPath,
   * в которой прямо лежат файлы .db. Возвращает все .db-файлы этой папки.
   */
  async findLatestDayFolder(rootPath) {
    const root = normalizeRootPath(rootPath || "/");
    const folders = await this.listDayFolders(root);
    if (!folders.length) {
      throw new NoDataError(`В папке «${root}» нет папок с датами вида ГГГГ_ММ_ДД (например, 2026_12_22).`);
    }
    for (const dir of folders) {
      const res = await this.listDayFolder(dir);
      if (res.files.length) return res;
    }
    const names = folders.slice(0, 3).map((d) => d.name).join(", ");
    throw new NoDataError(
      `В папках с датами (${names}${folders.length > 3 ? ", …" : ""}) нет файлов .db.`
    );
  }
}
