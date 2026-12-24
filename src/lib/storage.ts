import type { AppSettings, TransferHistoryItem, UserProfile } from '../types';
import { blobToDataUrl, dataUrlToBlob } from './image';

const DB_NAME = 'nexadrop-db';
const DB_VERSION = 1;
const STORE_PROFILE = 'profile';
const PROFILE_KEY = 'current';
const LS_PROFILE_KEY = 'nexadrop_profile_v1';
const LS_SETTINGS_KEY = 'nexadrop_settings_v1';
const LS_HISTORY_KEY = 'nexadrop_history_v1';

export const DEFAULT_SETTINGS: AppSettings = {
  alwaysAsk: true, // Strictly ON by default!
  soundEnabled: true,
  notificationsEnabled: true,
  compressVideos: false // Off by default so large videos start sending instantly!
};

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PROFILE)) {
        db.createObjectStore(STORE_PROFILE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}

async function idbGetProfile(): Promise<(Partial<UserProfile> & { photoBlob?: Blob | null }) | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_PROFILE, 'readonly');
      const store = tx.objectStore(STORE_PROFILE);
      const req = store.get(PROFILE_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSetProfile(profile: UserProfile): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const photoBlob = profile.photo ? dataUrlToBlob(profile.photo) : null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_PROFILE, 'readwrite');
      const store = tx.objectStore(STORE_PROFILE);
      store.put({ ...profile, photoBlob }, PROFILE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function detectDeviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android Phone';
  if (/Windows/i.test(ua)) return window.nexaElectron ? 'Windows PC' : 'Chrome on Windows';
  if (/Macintosh/i.test(ua)) return window.nexaElectron ? 'Mac' : 'Chrome on Mac';
  if (/Linux/i.test(ua)) return window.nexaElectron ? 'Linux PC' : 'Chrome on Linux';
  return window.nexaElectron ? 'NexaDrop Desktop' : 'Web Browser';
}

function createDefaultProfile(): UserProfile {
  const id =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `nd-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const deviceName = detectDeviceName();
  return {
    id,
    name: window.nexaElectron ? deviceName : 'Guest User',
    phone: '',
    photo: '',
    deviceName,
    deviceType: window.nexaElectron ? 'desktop' : 'web',
    platform: navigator.platform || 'Web',
    syncedDeviceIds: []
  };
}

/**
 * Synchronous write to localStorage so mobile Safari/Chrome saves immediately
 * without waiting on async IndexedDB transactions.
 */
export function saveProfileSyncToLocalStorage(profile: UserProfile): void {
  try {
    localStorage.setItem(LS_PROFILE_KEY, JSON.stringify(profile));
  } catch {
    try {
      localStorage.setItem(
        LS_PROFILE_KEY,
        JSON.stringify({ ...profile, photo: '' })
      );
    } catch {}
  }
}

/**
 * Synchronous read from localStorage so initial WebSocket discovery sends
 * name, phone, and photo in 0ms with zero async IndexedDB delay.
 */
export function loadProfileSyncFromLocalStorage(): UserProfile {
  let saved: Partial<UserProfile> | null = null;
  try {
    const raw = localStorage.getItem(LS_PROFILE_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch {}

  const defaults = createDefaultProfile();
  const merged: UserProfile = {
    id: saved?.id || defaults.id,
    name: saved?.name?.trim() || defaults.name,
    phone: saved?.phone?.trim() || '',
    photo: saved?.photo || '',
    deviceName: saved?.deviceName || defaults.deviceName,
    deviceType: window.nexaElectron ? 'desktop' : 'web',
    platform: defaults.platform,
    syncedDeviceIds: Array.isArray(saved?.syncedDeviceIds) ? saved!.syncedDeviceIds : []
  };

  if (!saved?.id) {
    saveProfileSyncToLocalStorage(merged);
  }
  return merged;
}

/**
 * Loads the persisted profile across Electron userData, localStorage (fast synchronous),
 * and IndexedDB (reliable blob fallback).
 */
export async function loadPersistedProfile(): Promise<UserProfile> {
  let saved: Partial<UserProfile> | null = null;

  // 1. Electron native userData takes priority inside the Desktop app
  if (window.nexaElectron?.loadProfile) {
    try {
      saved = await window.nexaElectron.loadProfile();
    } catch {}
  }

  // 2. localStorage (instant, reliable on iOS Safari & Chrome with 180x180 JPEG ~15-25 KB)
  if (!saved) {
    try {
      const raw = localStorage.getItem(LS_PROFILE_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch {}
  }

  // 3. IndexedDB (also used to restore photo if localStorage missed it)
  const idb = await idbGetProfile();
  if (!saved && idb) {
    let photo = idb.photo || '';
    if (!photo && idb.photoBlob) {
      try {
        photo = await blobToDataUrl(idb.photoBlob);
      } catch {}
    }
    saved = { ...idb, photo };
  } else if (saved && !saved.photo && idb) {
    if (idb.photo) {
      saved.photo = idb.photo;
    } else if (idb.photoBlob) {
      try {
        saved.photo = await blobToDataUrl(idb.photoBlob);
      } catch {}
    }
  }

  const defaults = createDefaultProfile();
  const merged: UserProfile = {
    id: saved?.id || defaults.id,
    name: saved?.name?.trim() || defaults.name,
    phone: saved?.phone?.trim() || '',
    photo: saved?.photo || '',
    deviceName: saved?.deviceName || defaults.deviceName,
    deviceType: window.nexaElectron ? 'desktop' : 'web',
    platform: defaults.platform,
    syncedDeviceIds: Array.isArray(saved?.syncedDeviceIds) ? saved!.syncedDeviceIds : []
  };

  // Keep localStorage + IndexedDB + Electron in sync
  saveProfileSyncToLocalStorage(merged);
  idbSetProfile(merged).catch(() => {});
  return merged;
}

/**
 * Persists profile synchronously to localStorage first, then asynchronously to IndexedDB
 * and Electron userData.
 */
export async function persistProfile(profile: UserProfile): Promise<void> {
  // 1. Synchronous localStorage write (guarantees instant persistence on phone)
  saveProfileSyncToLocalStorage(profile);

  // 2. IndexedDB write (stores both data URL and Blob)
  await idbSetProfile(profile);

  // 3. Electron userData write
  if (window.nexaElectron?.saveProfile) {
    try {
      await window.nexaElectron.saveProfile(profile);
    } catch {}
  }
}

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(LS_SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        alwaysAsk: typeof parsed.alwaysAsk === 'boolean' ? parsed.alwaysAsk : true,
        soundEnabled: typeof parsed.soundEnabled === 'boolean' ? parsed.soundEnabled : true,
        notificationsEnabled: typeof parsed.notificationsEnabled === 'boolean' ? parsed.notificationsEnabled : true,
        compressVideos: typeof parsed.compressVideos === 'boolean' ? parsed.compressVideos : false
      };
    }
  } catch {}
  return { ...DEFAULT_SETTINGS };
}

export function saveSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(LS_SETTINGS_KEY, JSON.stringify(settings));
  } catch {}
}

export function loadHistory(): TransferHistoryItem[] {
  try {
    const raw = localStorage.getItem(LS_HISTORY_KEY);
    if (raw) return JSON.parse(raw).slice(0, 40);
  } catch {}
  return [];
}

export function saveHistory(items: TransferHistoryItem[]): void {
  try {
    localStorage.setItem(LS_HISTORY_KEY, JSON.stringify(items.slice(0, 40)));
  } catch {}
}
