import { GOAL_META } from '/prefs.js';
import { renderGoalShowcase, renderPairingHeroSvg, renderReadySvg } from '/onboarding-visuals.js';
import { renderQrSvg } from '/qr-svg.js';

export function getLanConnectUrl(wifiInfo) {
  if (!wifiInfo?.address) return '';
  if (wifiInfo.isHttps && wifiInfo.httpsUrl) return wifiInfo.httpsUrl;
  const proto = wifiInfo.isHttps ? 'https' : 'http';
  return `${proto}://${wifiInfo.address}:${wifiInfo.port || 8420}`;
}

function isDesktopOrLocalhostView() {
  if (typeof window === 'undefined') return false;
  const host = (window.location.hostname || '').toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  const isMobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  const isDesktop = window.matchMedia?.('(pointer: fine)')?.matches && window.matchMedia?.('(min-width: 640px)')?.matches;
  return isLocal || (!isMobileUa && isDesktop);
}

function esc(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function renderGoalStep({ state, draft, latencyMs, motionPaused, canPower }) {
  const goals = [
    { id: 'apps', icon: '⊞', ...GOAL_META.apps },
    { id: 'media', icon: '▶', ...GOAL_META.media },
    {
      id: 'power',
      icon: '⏻',
      ...GOAL_META.power,
      badge: canPower ? (state.system?.locked ? 'PC Locked' : 'Ready') : 'View only',
    },
    {
      id: 'setup',
      icon: '✦',
      ...GOAL_META.setup,
      badge: state.wifiInfo?.isHttps ? 'HTTPS ✓' : 'Recommended',
    },
  ];

  return `
    <div class="onb-head">
      <span class="onb-eyebrow">Step 1 of 4</span>
      <h1 class="onb-title">What’s your #1 use for DeskDeck?</h1>
      <p class="onb-copy">Your setup steps and home screen will adapt to what you pick.</p>
    </div>
    ${renderPairingHeroSvg({ wifiInfo: state.wifiInfo, latencyMs, paused: motionPaused })}
    <div class="onb-goal-grid" role="radiogroup" aria-label="Primary DeskDeck goal">
      ${goals.map((g) => {
        const selected = draft.goal === g.id;
        return `
          <button type="button" class="onb-goal-card${selected ? ' is-selected' : ''}" data-onb-goal="${g.id}" role="radio" aria-checked="${selected}">
            <span class="onb-goal-top">
              <span class="onb-goal-icon" aria-hidden="true">${g.icon}</span>
              ${g.badge ? `<span class="onb-badge">${esc(g.badge)}</span>` : ''}
            </span>
            <span class="onb-goal-label">${esc(g.label)}</span>
            <span class="onb-goal-desc">${esc(g.tagline)}</span>
          </button>
        `;
      }).join('')}
    </div>
  `;
}

function renderAppPicker(apps, pinnedAppIds, title, subtitle) {
  if (!apps || apps.length === 0) {
    return `
      <div class="onb-card">
        <div class="onb-card-title">${esc(title)}</div>
        <p class="onb-card-copy">No apps configured yet in <code>config.json</code>. Run <code>npm run apps</code> on your PC to add apps anytime.</p>
      </div>
    `;
  }
  const pins = new Set(pinnedAppIds);
  return `
    <div class="onb-card">
      <div class="onb-card-head">
        <div>
          <div class="onb-card-title">${esc(title)}</div>
          <p class="onb-card-copy">${esc(subtitle)}</p>
        </div>
        <span class="onb-count-pill">${pins.size} pinned</span>
      </div>
      <div class="onb-chip-grid">
        ${apps.map((app) => {
          const on = pins.has(app.id);
          return `
            <button type="button" class="onb-app-chip${on ? ' is-selected' : ''}" data-onb-pin="${esc(app.id)}" aria-pressed="${on}">
              <span class="onb-app-dot${app.running ? ' is-live' : ''}"></span>
              <span>${esc(app.name)}</span>
            </button>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

export function renderBranchStep({ state, draft, latencyMs, pingBusy, motionPaused, enrolled }) {
  const goal = draft.goal;
  const showcase = renderGoalShowcase({
    goal,
    apps: state.apps,
    pinnedIds: draft.pinnedAppIds,
    quickPowerAction: draft.quickPowerAction,
    paused: motionPaused,
  });

  if (goal === 'media') {
    return `
      <div class="onb-head">
        <span class="onb-eyebrow">Step 2 of 4 · Couch Media</span>
        <h1 class="onb-title">Build your couch remote</h1>
        <p class="onb-copy">Pin your streaming, music, or browser apps and pick a one-tap bedtime action.</p>
      </div>
      ${showcase}
      ${renderAppPicker(state.apps, draft.pinnedAppIds, 'Couch starter apps', 'Shown front and center when you open DeskDeck.')}
      <div class="onb-card">
        <div class="onb-card-title">Bedtime quick action</div>
        <div class="onb-seg-row">
          <button type="button" class="onb-seg-btn${draft.quickPowerAction === 'sleep' ? ' is-selected' : ''}" data-onb-power="sleep">Sleep PC</button>
          <button type="button" class="onb-seg-btn${draft.quickPowerAction === 'lock' ? ' is-selected' : ''}" data-onb-power="lock">Lock PC</button>
        </div>
      </div>
    `;
  }

  if (goal === 'power') {
    const lockedText = state.system?.locked ? 'Windows is currently locked' : 'Windows desktop is unlocked';
    return `
      <div class="onb-head">
        <span class="onb-eyebrow">Step 2 of 4 · PC Control</span>
        <h1 class="onb-title">Configure your PC remote</h1>
        <p class="onb-copy">DeskDeck detects Windows lock state live over Wi-Fi so you can unlock or sleep fast.</p>
      </div>
      ${showcase}
      <div class="onb-card">
        <div class="onb-card-head">
          <div>
            <div class="onb-card-title">Live PC Status</div>
            <p class="onb-card-copy">${esc(lockedText)}${latencyMs ? ` · ${latencyMs} ms` : ''}</p>
          </div>
          <button type="button" class="onb-pill-btn" data-onb-action="ping" ${pingBusy ? 'disabled' : ''}>
            ${pingBusy ? 'Checking…' : 'Ping PC'}
          </button>
        </div>
      </div>
      <div class="onb-card">
        <div class="onb-card-title">Default hero button</div>
        <div class="onb-seg-row">
          <button type="button" class="onb-seg-btn${draft.quickPowerAction === 'unlock' ? ' is-selected' : ''}" data-onb-power="unlock">Unlock PIN</button>
          <button type="button" class="onb-seg-btn${draft.quickPowerAction === 'lock' ? ' is-selected' : ''}" data-onb-power="lock">Lock PC</button>
          <button type="button" class="onb-seg-btn${draft.quickPowerAction === 'sleep' ? ' is-selected' : ''}" data-onb-power="sleep">Sleep PC</button>
        </div>
      </div>
    `;
  }

  if (goal === 'setup') {
    const wifi = state.wifiInfo || {};
    const canHttps = Boolean(wifi.isHttps);
    const hasHttpsUpgrade = Boolean(!canHttps && wifi.httpsUrl);
    const lanUrl = getLanConnectUrl(wifi);
    const showDesktopQr = Boolean(lanUrl && isDesktopOrLocalhostView());
    const qrCardHtml = showDesktopQr
      ? `
        <div class="onb-card onb-qr-card">
          <div class="onb-qr-frame">${renderQrSvg(lanUrl, { label: `Scan ${lanUrl} on your phone`, sizePx: 132 })}</div>
          <div class="onb-qr-meta">
            <div class="onb-card-title">Scan from your phone</div>
            <p class="onb-card-copy">Open your phone camera on the same Wi-Fi to launch DeskDeck immediately.</p>
            <div class="onb-qr-url-row">
              <code class="onb-qr-url">${esc(lanUrl)}</code>
              <button type="button" class="onb-pill-btn is-primary" data-onb-action="copy-lan-url">Copy URL</button>
            </div>
          </div>
        </div>
      `
      : '';
    return `
      <div class="onb-head">
        <span class="onb-eyebrow">Step 2 of 4 · Phone ↔ PC Trust</span>
        <h1 class="onb-title">Verify connection &amp; security</h1>
        <p class="onb-copy">Complete these once for instant biometric unlock and standalone app install.</p>
      </div>
      ${showcase}
      ${qrCardHtml}
      <div class="onb-card onb-checklist">
        <div class="onb-check-row">
          <div>
            <div class="onb-card-title">1. Home Wi-Fi LAN</div>
            <p class="onb-card-copy">${esc(wifi.address ? `${wifi.address}:${wifi.port}` : 'Connected')}${latencyMs ? ` · ${latencyMs} ms` : ''}</p>
          </div>
          <button type="button" class="onb-pill-btn" data-onb-action="ping" ${pingBusy ? 'disabled' : ''}>
            ${pingBusy ? 'Testing…' : 'Test'}
          </button>
        </div>
        <div class="onb-check-row">
          <div>
            <div class="onb-card-title">2. Trusted HTTPS Certificate</div>
            <p class="onb-card-copy">${canHttps ? 'Encrypted & trusted on this device.' : 'Required for Passkeys & full PWA install.'}</p>
          </div>
          ${canHttps
            ? '<span class="onb-status-ok">Active ✓</span>'
            : hasHttpsUpgrade
              ? '<button type="button" class="onb-pill-btn is-primary" data-onb-action="open-https">Install Cert</button>'
              : '<span class="onb-badge">HTTP LAN</span>'}
        </div>
        <div class="onb-check-row">
          <div>
            <div class="onb-card-title">3. Face / Fingerprint Passkey</div>
            <p class="onb-card-copy">${enrolled ? 'Enrolled for one-tap unlock.' : 'Skip typing your password on this phone.'}</p>
          </div>
          ${enrolled
            ? '<span class="onb-status-ok">Enabled ✓</span>'
            : state.webauthn.available
              ? '<button type="button" class="onb-pill-btn is-primary" data-onb-action="enroll-bio">Enable</button>'
              : '<span class="onb-badge">Needs HTTPS</span>'}
        </div>
      </div>
    `;
  }

  return `
    <div class="onb-head">
      <span class="onb-eyebrow">Step 2 of 4 · Quick App Deck</span>
      <h1 class="onb-title">Pin your starter apps</h1>
      <p class="onb-copy">Pick the apps you launch most. Everything else stays one tap away under All Apps.</p>
    </div>
    ${showcase}
    ${renderAppPicker(state.apps, draft.pinnedAppIds, 'Starter deck apps', 'Tap to pin or unpin from your focused home screen.')}
  `;
}

export function renderEssentialsStep({ state, draft, device, enrolled }) {
  const installed = device.isStandalonePwa();
  const canInstall = device.canPromptInstall();
  const wakeSupported = device.isWakeLockSupported();
  const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';

  return `
    <div class="onb-head">
      <span class="onb-eyebrow">Step 3 of 4 · Phone Ergonomics</span>
      <h1 class="onb-title">Dial in your handheld feel</h1>
      <p class="onb-copy">Set up one-tap access, screen behavior, and tactile feedback.</p>
    </div>
    <div class="onb-card onb-checklist">
      <div class="onb-check-row">
        <div>
          <div class="onb-card-title">Install as standalone app</div>
          <p class="onb-card-copy">${installed ? 'Running in full-screen app mode.' : canInstall ? 'Add DeskDeck to your home screen.' : 'In browser menu, tap Add to Home screen.'}</p>
        </div>
        ${installed
          ? '<span class="onb-status-ok">Installed ✓</span>'
          : canInstall
            ? '<button type="button" class="onb-pill-btn is-primary" data-onb-action="install-pwa">Install</button>'
            : '<span class="onb-badge">Browser menu</span>'}
      </div>

      <div class="onb-check-row">
        <div>
          <div class="onb-card-title">Face / Fingerprint unlock</div>
          <p class="onb-card-copy">${enrolled ? 'Enabled on this device.' : state.webauthn.available ? 'Unlock DeskDeck with biometrics.' : 'Switch to Trusted HTTPS to enable.'}</p>
        </div>
        ${enrolled
          ? '<span class="onb-status-ok">Enabled ✓</span>'
          : state.webauthn.available
            ? '<button type="button" class="onb-pill-btn" data-onb-action="enroll-bio">Enable</button>'
            : state.wifiInfo?.httpsUrl
              ? '<button type="button" class="onb-pill-btn" data-onb-action="open-https">HTTPS Setup</button>'
              : '<span class="onb-badge">HTTPS only</span>'}
      </div>

      <label class="onb-toggle-row">
        <div>
          <div class="onb-card-title">Keep screen awake</div>
          <p class="onb-card-copy">${wakeSupported ? 'Prevents phone sleep while DeskDeck is open.' : 'Not supported in this browser.'}</p>
        </div>
        <input type="checkbox" class="onb-switch" data-onb-toggle="keepAwake" ${draft.keepAwake ? 'checked' : ''} ${wakeSupported ? '' : 'disabled'} />
      </label>

      <label class="onb-toggle-row">
        <div>
          <div class="onb-card-title">Tactile haptics</div>
          <p class="onb-card-copy">Subtle vibration when opening apps or triggering power controls.</p>
        </div>
        <input type="checkbox" class="onb-switch" data-onb-toggle="hapticsEnabled" ${draft.hapticsEnabled ? 'checked' : ''} />
      </label>

      <div class="onb-check-row">
        <div>
          <div class="onb-card-title">Theme</div>
          <p class="onb-card-copy">Currently ${theme === 'dark' ? 'Dark' : 'Light'} mode.</p>
        </div>
        <button type="button" class="onb-pill-btn" data-onb-action="toggle-theme">
          Switch to ${theme === 'dark' ? 'Light' : 'Dark'}
        </button>
      </div>
    </div>
  `;
}

export function renderReadyStep({ state, draft }) {
  const meta = GOAL_META[draft.goal] || GOAL_META.apps;
  const pinnedCount = draft.pinnedAppIds.length || Math.min((state.apps || []).length, 4);
  const pills = [
    `Home: ${meta.label}`,
    draft.goal === 'power' ? `Quick action: ${draft.quickPowerAction}` : `${pinnedCount} focused apps`,
    draft.keepAwake ? 'Screen awake on' : 'Standard screen sleep',
    draft.hapticsEnabled ? 'Haptics on' : 'Haptics off',
  ];
  return `
    <div class="onb-ready-wrap">
      ${renderReadySvg(meta.shortLabel)}
      <h1 class="onb-title">Your deck is ready</h1>
      <p class="onb-copy">DeskDeck opens straight to <strong>${esc(meta.label)}</strong>. Switch modes anytime or re-run this guide from Settings.</p>
      <div class="onb-summary-pills">
        ${pills.map((p) => `<span class="onb-summary-pill">${esc(p)}</span>`).join('')}
      </div>
    </div>
  `;
}
