const PREFS_KEY = 'deskdeck_prefs_v1';

export const GOAL_META = {
  apps: {
    id: 'apps',
    label: 'Quick App Deck',
    shortLabel: 'Apps',
    tagline: 'Open & close favorite Windows apps in one tap',
    heroTitle: 'Quick launch',
  },
  media: {
    id: 'media',
    label: 'Couch Media',
    shortLabel: 'Couch',
    tagline: 'Launch media, browser & games from the couch',
    heroTitle: 'Couch deck',
  },
  power: {
    id: 'power',
    label: 'Remote PC Control',
    shortLabel: 'PC Control',
    tagline: 'Unlock Windows with PIN, lock, or sleep fast',
    heroTitle: 'PC remote',
  },
  setup: {
    id: 'setup',
    label: 'First-Time PC Setup',
    shortLabel: 'Apps',
    tagline: 'Verify Wi-Fi, trust HTTPS, biometrics & install PWA',
    heroTitle: 'Desk ready',
  },
};

export const DEFAULT_PREFS = {
  onboardingCompleted: false,
  goal: 'apps',
  pinnedAppIds: [],
  quickPowerAction: 'sleep',
  hapticsEnabled: true,
  keepAwake: false,
};

export function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    const goal = GOAL_META[parsed.goal] ? parsed.goal : 'apps';
    const quickPowerAction = ['sleep', 'lock', 'unlock'].includes(parsed.quickPowerAction)
      ? parsed.quickPowerAction
      : 'sleep';
    return {
      onboardingCompleted: Boolean(parsed.onboardingCompleted),
      goal,
      pinnedAppIds: Array.isArray(parsed.pinnedAppIds)
        ? parsed.pinnedAppIds.filter((id) => typeof id === 'string').slice(0, 8)
        : [],
      quickPowerAction,
      hapticsEnabled: parsed.hapticsEnabled !== false,
      keepAwake: Boolean(parsed.keepAwake),
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {}
}

export function isStandalonePwa() {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    window.navigator?.standalone === true
  );
}

export function createDeviceHelpers() {
  let deferredInstallPrompt = null;
  let wakeLockSentinel = null;
  let wakeLockWanted = false;
  const installListeners = new Set();

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      for (const fn of installListeners) fn();
    });
    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      for (const fn of installListeners) fn();
    });
  }

  async function acquireWakeLock() {
    if (!wakeLockWanted || document.visibilityState !== 'visible') return false;
    if (!('wakeLock' in navigator) || wakeLockSentinel) return Boolean(wakeLockSentinel);
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wakeLockSentinel.addEventListener('release', () => {
        wakeLockSentinel = null;
      });
      return true;
    } catch {
      return false;
    }
  }

  async function setWakeLockEnabled(enabled) {
    wakeLockWanted = Boolean(enabled);
    if (wakeLockWanted) {
      return acquireWakeLock();
    }
    if (wakeLockSentinel) {
      try { await wakeLockSentinel.release(); } catch {}
      wakeLockSentinel = null;
    }
    return false;
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && wakeLockWanted) {
        acquireWakeLock();
      }
    });
  }

  async function promptInstallPwa() {
    if (!deferredInstallPrompt) return { outcome: 'manual' };
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice;
    if (choice?.outcome === 'accepted') deferredInstallPrompt = null;
    for (const fn of installListeners) fn();
    return choice || { outcome: 'dismissed' };
  }

  return {
    isWakeLockSupported: () => typeof navigator !== 'undefined' && 'wakeLock' in navigator,
    setWakeLockEnabled,
    canPromptInstall: () => Boolean(deferredInstallPrompt),
    isStandalonePwa,
    promptInstallPwa,
    onInstallStateChange: (fn) => {
      installListeners.add(fn);
      return () => installListeners.delete(fn);
    },
  };
}
