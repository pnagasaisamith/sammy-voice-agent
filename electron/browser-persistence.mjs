import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

const SESSION_LIMIT = 30;
const DOWNLOAD_LIMIT = 30;
const DOWNLOAD_STATES = new Set(['progressing', 'completed', 'interrupted', 'cancelled']);

export function isPersistableUrl(value) {
  if (typeof value !== 'string' || !/^https?:/i.test(value)) return false;
  try {
    return !/\/newtab\.html$/.test(new URL(value).pathname);
  } catch {
    return false;
  }
}

export function serializeSession(tabs, activeIndex, limit = SESSION_LIMIT) {
  const selected = tabs.slice(0, limit);
  const entries = selected.flatMap((tab, index) => isPersistableUrl(tab.url) ? [{ url: tab.url, index }] : []);
  const urls = entries.map(({ url }) => url);
  let savedActive = entries.findIndex(({ index }) => index === activeIndex);

  if (savedActive < 0 && urls.length) {
    const activeTab = Math.min(Math.max(activeIndex, 0), selected.length - 1);
    let nearest = Infinity;
    entries.forEach(({ index }, savedIndex) => {
      const distance = Math.abs(index - activeTab);
      if (distance < nearest) {
        nearest = distance;
        savedActive = savedIndex;
      }
    });
  }

  const index = savedActive < 0 ? 0 : savedActive;
  return { urls, active: index, activeTabIndex: index };
}

export function restoreSession(value, limit = SESSION_LIMIT) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.urls)) {
    return { urls: [], activeTabIndex: 0 };
  }
  const source = value.urls.slice(0, limit);
  const urls = source.filter(isPersistableUrl);
  if (!urls.length) return { urls, activeTabIndex: 0 };

  const rawIndex = Number.isInteger(value.activeTabIndex)
    ? value.activeTabIndex
    : Number.isInteger(value.active) ? value.active : 0;
  const activeTabIndex = Math.min(Math.max(rawIndex, 0), urls.length - 1);
  return { urls, activeTabIndex };
}

function cleanDownloads(value, limit, interruptedOnLoad) {
  if (!Array.isArray(value)) return [];
  return value.slice(-limit).flatMap((record) => {
    if (!record || typeof record !== 'object') return [];
    const { id, name, url, path, received, total, state } = record;
    if (!['string', 'number'].includes(typeof id)
      || typeof name !== 'string' || typeof url !== 'string'
      || typeof path !== 'string' || !DOWNLOAD_STATES.has(state)) return [];
    return [{
      id,
      name: name.slice(0, 512),
      url: url.slice(0, 4096),
      path: path.slice(0, 4096),
      received: Number.isFinite(received) && received >= 0 ? received : 0,
      total: Number.isFinite(total) && total >= 0 ? total : 0,
      state: interruptedOnLoad && state === 'progressing' ? 'interrupted' : state,
    }];
  });
}

export function normalizeDownloads(value, limit = DOWNLOAD_LIMIT) {
  return cleanDownloads(value, limit, true);
}

export function serializeDownloads(downloads, limit = DOWNLOAD_LIMIT) {
  return cleanDownloads(downloads, limit, false);
}

export function readDownloadRecords(filePath) {
  return normalizeDownloads(JSON.parse(readFileSync(filePath, 'utf8')));
}

export function writeDownloadRecordsAtomic(filePath, downloads) {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, JSON.stringify(serializeDownloads(downloads)), { flag: 'wx' });
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        throw new AggregateError([error, cleanupError], 'Download history write and temporary-file cleanup both failed');
      }
    }
    throw error;
  }
}

export function createVisitTracker(onVisit, onTitle) {
  const documents = new WeakMap();

  function record(tab, url, title) {
    if (!isPersistableUrl(url)) return false;
    let document = documents.get(tab);
    if (!document) {
      document = { visited: new Set() };
      documents.set(tab, document);
    }
    if (document.visited.has(url)) return false;
    document.visited.add(url);
    onVisit(url, title);
    return true;
  }

  return {
    didNavigate(tab, url, title) {
      documents.set(tab, { visited: new Set() });
      return record(tab, url, title);
    },
    didNavigateInPage(tab, url, title) {
      return record(tab, url, title);
    },
    titleUpdated(tab, url, title) {
      if (documents.get(tab)?.visited.has(url) && isPersistableUrl(url)) onTitle(url, title);
    },
  };
}
