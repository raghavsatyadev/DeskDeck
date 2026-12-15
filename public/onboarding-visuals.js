function esc(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Animated Phone <-> Wi-Fi <-> Windows PC pairing graphic.
 * Displays live LAN address and ping status inside an expressive motion stage.
 */
export function renderPairingHeroSvg({ wifiInfo, latencyMs, paused = false }) {
  const hostText = wifiInfo?.address ? `${wifiInfo.address}:${wifiInfo.port}` : 'Local Wi-Fi LAN';
  const secureLabel = wifiInfo?.isHttps ? 'HTTPS Trusted' : 'LAN Wi-Fi';
  const pingLabel = typeof latencyMs === 'number' ? `${latencyMs} ms` : 'Live';
  const pausedClass = paused ? ' is-paused' : '';

  return `
    <div class="onb-stage${pausedClass}" data-stage="pairing">
      <svg class="onb-svg" viewBox="0 0 360 156" role="img" aria-label="Phone connected to Windows PC over home Wi-Fi">
        <defs>
          <linearGradient id="onb-beam" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="var(--primary)" stop-opacity="0.2" />
            <stop offset="50%" stop-color="var(--live-dot)" stop-opacity="0.95" />
            <stop offset="100%" stop-color="var(--primary)" stop-opacity="0.2" />
          </linearGradient>
        </defs>

        <!-- Ambient stage rings -->
        <circle cx="180" cy="78" r="56" fill="none" stroke="var(--primary)" stroke-opacity="0.14" stroke-width="1.5" stroke-dasharray="4 6" class="onb-orbit" />
        <circle cx="180" cy="78" r="34" fill="var(--primary-container)" fill-opacity="0.32" class="onb-pulse" />

        <!-- Wi-Fi signal beam -->
        <line x1="108" y1="78" x2="246" y2="78" stroke="url(#onb-beam)" stroke-width="3" stroke-linecap="round" stroke-dasharray="10 8" class="onb-flow" />
        <circle cx="180" cy="78" r="6" fill="var(--live-dot)" class="onb-packet" />

        <!-- Phone node (left) -->
        <g transform="translate(36, 30)">
          <rect x="0" y="0" width="66" height="96" rx="16" fill="var(--surface)" stroke="var(--primary)" stroke-width="2" />
          <rect x="22" y="7" width="22" height="4" rx="2" fill="var(--ink-muted)" fill-opacity="0.45" />
          <rect x="10" y="20" width="20" height="20" rx="6" fill="var(--primary-container)" />
          <rect x="36" y="20" width="20" height="20" rx="6" fill="var(--live-container)" class="onb-tile-blink" />
          <rect x="10" y="46" width="20" height="20" rx="6" fill="var(--surface-high)" />
          <rect x="36" y="46" width="20" height="20" rx="6" fill="var(--surface-high)" />
          <circle cx="46" cy="30" r="3.5" fill="var(--live-dot)" />
          <rect x="14" y="75" width="38" height="8" rx="4" fill="var(--primary)" fill-opacity="0.85" />
        </g>

        <!-- Center Wi-Fi emblem -->
        <g transform="translate(180, 78)" fill="none" stroke="var(--primary)" stroke-width="2.4" stroke-linecap="round">
          <path d="M-16 -6a23 23 0 0 1 32 0" class="onb-wave-3" />
          <path d="M-10 0a14 14 0 0 1 20 0" class="onb-wave-2" />
          <circle cx="0" cy="7" r="3" fill="var(--live-dot)" stroke="none" />
        </g>

        <!-- PC monitor node (right) -->
        <g transform="translate(248, 34)">
          <rect x="0" y="0" width="84" height="62" rx="12" fill="var(--surface)" stroke="var(--ink-muted)" stroke-opacity="0.45" stroke-width="2" />
          <rect x="8" y="8" width="68" height="42" rx="6" fill="var(--surface-lowest)" />
          <rect x="14" y="15" width="26" height="18" rx="4" fill="var(--live-container)" class="onb-tile-blink" />
          <rect x="44" y="15" width="26" height="10" rx="3" fill="var(--primary-container)" />
          <rect x="44" y="29" width="20" height="6" rx="3" fill="var(--surface-high)" />
          <path d="M30 62 L24 78 H60 L54 62 Z" fill="var(--surface-high)" />
          <rect x="18" y="78" width="48" height="6" rx="3" fill="var(--ink-muted)" fill-opacity="0.35" />
        </g>
      </svg>

      <div class="onb-stage-bar">
        <span class="onb-live-chip">
          <span class="onb-live-dot"></span>
          <span>${esc(secureLabel)} · ${esc(hostText)} · ${esc(pingLabel)}</span>
        </span>
        <button type="button" class="onb-stage-toggle" data-onb-action="toggle-motion" aria-pressed="${paused ? 'true' : 'false'}">
          ${paused ? 'Play' : 'Pause'}
        </button>
      </div>
    </div>
  `;
}

/**
 * Interactive goal-specific motion showcase.
 * Supports an optional video asset slot with seamless animated SVG fallback.
 */
export function renderGoalShowcase({ goal, apps = [], pinnedIds = [], quickPowerAction = 'sleep', paused = false }) {
  const pausedClass = paused ? ' is-paused' : '';
  const sampleApps = (pinnedIds.length
    ? apps.filter((a) => pinnedIds.includes(a.id))
    : apps
  ).slice(0, 4);

  const captions = {
    apps: 'Tap any tile on your phone to launch or focus it instantly on Windows.',
    media: 'Lean-back media deck: launch your player or browser, then sleep your PC in one tap.',
    power: 'Remote PC power: detect lock state, send your Windows PIN, or lock & sleep safely.',
    setup: 'One-time LAN trust unlocks Face/Fingerprint passkeys and a standalone home-screen app.',
  };

  let graphicSvg = '';

  if (goal === 'media') {
    graphicSvg = `
      <svg class="onb-svg" viewBox="0 0 360 148" role="img" aria-label="Couch media remote preview">
        <rect x="24" y="20" width="136" height="108" rx="20" fill="var(--surface)" stroke="var(--primary)" stroke-opacity="0.4" stroke-width="1.5" />
        <rect x="38" y="34" width="48" height="44" rx="12" fill="var(--cat-media-bg)" class="onb-tile-blink" />
        <polygon points="57,48 73,56 57,64" fill="var(--cat-media-fg)" />
        <rect x="96" y="34" width="50" height="44" rx="12" fill="var(--cat-browser-bg)" />
        <circle cx="121" cy="56" r="10" fill="none" stroke="var(--cat-browser-fg)" stroke-width="2" />
        <rect x="38" y="88" width="108" height="26" rx="13" fill="var(--primary-container)" />
        <text x="92" y="105" text-anchor="middle" fill="var(--on-primary-container)" font-size="11" font-weight="650" font-family="var(--font-sans)">
          ${esc(quickPowerAction === 'lock' ? 'Lock PC after watching' : 'Sleep PC from couch')}
        </text>

        <!-- Sound / media waves -->
        <g transform="translate(248, 74)">
          <rect x="-56" y="-42" width="112" height="68" rx="14" fill="var(--surface-lowest)" stroke="var(--ink-muted)" stroke-opacity="0.35" stroke-width="2" />
          <g class="onb-eq">
            <rect x="-34" y="-14" width="10" height="28" rx="5" fill="var(--primary)" class="onb-bar-1" />
            <rect x="-16" y="-24" width="10" height="38" rx="5" fill="var(--live-dot)" class="onb-bar-2" />
            <rect x="2" y="-18" width="10" height="32" rx="5" fill="var(--primary)" class="onb-bar-3" />
            <rect x="20" y="-10" width="10" height="24" rx="5" fill="var(--cat-media-fg)" class="onb-bar-1" />
          </g>
          <rect x="-24" y="32" width="48" height="6" rx="3" fill="var(--surface-high)" />
        </g>
      </svg>
    `;
  } else if (goal === 'power') {
    graphicSvg = `
      <svg class="onb-svg" viewBox="0 0 360 148" role="img" aria-label="Remote PC lock and PIN unlock preview">
        <g transform="translate(40, 22)">
          <rect x="0" y="0" width="112" height="104" rx="22" fill="var(--primary-container)" />
          <g transform="translate(56, 44)" fill="none" stroke="var(--on-primary-container)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
            <rect x="-14" y="-2" width="28" height="22" rx="6" />
            <path d="M-8 -2 V-10 a8 8 0 0 1 16 0" class="onb-shackle" />
            <circle cx="0" cy="9" r="2.5" fill="var(--on-primary-container)" />
          </g>
          <text x="56" y="88" text-anchor="middle" fill="var(--on-primary-container)" font-size="11" font-weight="650" font-family="var(--font-sans)">1-Tap Unlock</text>
        </g>

        <line x1="164" y1="74" x2="212" y2="74" stroke="var(--live-dot)" stroke-width="2.5" stroke-dasharray="6 6" class="onb-flow" />

        <g transform="translate(222, 22)">
          <rect x="0" y="0" width="102" height="46" rx="16" fill="var(--surface)" />
          <text x="51" y="28" text-anchor="middle" fill="var(--ink)" font-size="11.5" font-weight="640" font-family="var(--font-sans)">Lock / Sleep</text>
          <rect x="0" y="56" width="102" height="46" rx="16" fill="var(--danger-container)" />
          <text x="51" y="84" text-anchor="middle" fill="var(--on-danger-container)" font-size="11" font-weight="640" font-family="var(--font-sans)">2-Step Restart</text>
        </g>
      </svg>
    `;
  } else if (goal === 'setup') {
    graphicSvg = `
      <svg class="onb-svg" viewBox="0 0 360 148" role="img" aria-label="Trusted HTTPS and Passkey setup diagram">
        <g transform="translate(26, 26)">
          <rect x="0" y="0" width="90" height="96" rx="18" fill="var(--surface)" />
          <circle cx="45" cy="38" r="18" fill="var(--live-container)" class="onb-pulse" />
          <path d="M37 38 l5 5 l11 -11" fill="none" stroke="var(--live-dot)" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" />
          <text x="45" y="76" text-anchor="middle" fill="var(--ink)" font-size="11" font-weight="640" font-family="var(--font-sans)">1. Wi-Fi LAN</text>
        </g>
        <g transform="translate(135, 26)">
          <rect x="0" y="0" width="90" height="96" rx="18" fill="var(--surface)" />
          <circle cx="45" cy="38" r="18" fill="var(--primary-container)" />
          <path d="M45 27 l10 4 v7 c0 6-4 11-10 13 c-6-2-10-7-10-13 v-7 z" fill="none" stroke="var(--on-primary-container)" stroke-width="2.2" />
          <text x="45" y="76" text-anchor="middle" fill="var(--ink)" font-size="11" font-weight="640" font-family="var(--font-sans)">2. HTTPS CA</text>
        </g>
        <g transform="translate(244, 26)">
          <rect x="0" y="0" width="90" height="96" rx="18" fill="var(--surface)" />
          <circle cx="45" cy="38" r="18" fill="var(--cat-browser-bg)" class="onb-tile-blink" />
          <rect x="38" y="29" width="14" height="18" rx="3" fill="none" stroke="var(--cat-browser-fg)" stroke-width="2.2" />
          <text x="45" y="76" text-anchor="middle" fill="var(--ink)" font-size="11" font-weight="640" font-family="var(--font-sans)">3. PWA + Bio</text>
        </g>
      </svg>
    `;
  } else {
    const names = sampleApps.length
      ? sampleApps.map((a) => a.name.slice(0, 10))
      : ['Chrome', 'Terminal', 'Spotify', 'VS Code'];
    graphicSvg = `
      <svg class="onb-svg" viewBox="0 0 360 148" role="img" aria-label="Focused app switchboard preview">
        ${names.slice(0, 4).map((name, idx) => {
          const x = 18 + (idx % 2) * 168;
          const y = 16 + Math.floor(idx / 2) * 62;
          const active = idx === 0;
          return `
            <g transform="translate(${x}, ${y})">
              <rect x="0" y="0" width="156" height="50" rx="16" fill="${active ? 'var(--live-container)' : 'var(--surface)'}" class="${active ? 'onb-tile-blink' : ''}" />
              <circle cx="24" cy="25" r="11" fill="${active ? 'var(--live-dot)' : 'var(--primary-container)'}" fill-opacity="${active ? '0.28' : '1'}" />
              <circle cx="24" cy="25" r="4.5" fill="${active ? 'var(--live-dot)' : 'var(--primary)'}" />
              <text x="46" y="29" fill="${active ? 'var(--on-live-container)' : 'var(--ink)'}" font-size="12" font-weight="640" font-family="var(--font-sans)">${esc(name)}</text>
              <rect x="116" y="16" width="28" height="18" rx="9" fill="${active ? 'var(--live-dot)' : 'var(--surface-high)'}" fill-opacity="${active ? '0.25' : '1'}" />
            </g>
          `;
        }).join('')}
      </svg>
    `;
  }

  return `
    <div class="onb-stage${pausedClass}" data-stage="goal">
      <div class="onb-media-wrap">
        <video class="onb-demo-video" muted loop playsinline preload="none" aria-hidden="true" hidden></video>
        ${graphicSvg}
      </div>
      <div class="onb-stage-bar">
        <span class="onb-stage-caption">${esc(captions[goal] || captions.apps)}</span>
        <button type="button" class="onb-stage-toggle" data-onb-action="toggle-motion" aria-pressed="${paused ? 'true' : 'false'}">
          ${paused ? 'Play' : 'Pause'}
        </button>
      </div>
    </div>
  `;
}

export function renderReadySvg(goal) {
  return `
    <div class="onb-ready-emblem" aria-hidden="true">
      <svg viewBox="0 0 120 120" width="92" height="92">
        <circle cx="60" cy="60" r="52" fill="var(--live-container)" class="onb-pulse" />
        <circle cx="60" cy="60" r="38" fill="var(--primary-container)" />
        <path d="M43 61 l11 11 l24 -25" fill="none" stroke="var(--live-dot)" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" class="onb-check-draw" />
      </svg>
      <span class="onb-ready-tag">${esc(goal.toUpperCase())} READY</span>
    </div>
  `;
}
