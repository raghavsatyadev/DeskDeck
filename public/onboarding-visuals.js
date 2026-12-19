/** A phone linked to a PC over Wi-Fi. Decorative and still. */
export function renderPairingSvg() {
  return `
    <div class="onb-stage">
      <svg class="onb-svg" viewBox="0 0 360 156" aria-hidden="true">
        <circle cx="180" cy="78" r="34" fill="var(--primary-container)" fill-opacity="0.32" />
        <path d="M112 78H138M222 78H244" fill="none" stroke="var(--primary)" stroke-width="3" stroke-linecap="round" stroke-dasharray="1 8" />
        <g transform="translate(36, 30)">
          <rect x="0" y="0" width="66" height="96" rx="16" fill="var(--surface)" stroke="var(--primary)" stroke-width="2" />
          <rect x="22" y="7" width="22" height="4" rx="2" fill="var(--ink-muted)" fill-opacity="0.45" />
          <rect x="10" y="20" width="20" height="20" rx="6" fill="var(--primary-container)" />
          <rect x="36" y="20" width="20" height="20" rx="6" fill="var(--live-container)" />
          <rect x="10" y="46" width="20" height="20" rx="6" fill="var(--surface-high)" />
          <rect x="36" y="46" width="20" height="20" rx="6" fill="var(--surface-high)" />
          <circle cx="46" cy="30" r="3.5" fill="var(--live-dot)" />
          <rect x="14" y="75" width="38" height="8" rx="4" fill="var(--primary)" fill-opacity="0.85" />
        </g>
        <g transform="translate(180, 78)" fill="none" stroke="var(--primary)" stroke-width="2.4" stroke-linecap="round">
          <path d="M-16 -6a23 23 0 0 1 32 0" />
          <path d="M-10 0a14 14 0 0 1 20 0" />
          <circle cx="0" cy="7" r="3" fill="var(--live-dot)" stroke="none" />
        </g>
        <g transform="translate(248, 34)">
          <rect x="0" y="0" width="84" height="62" rx="12" fill="var(--surface)" stroke="var(--ink-muted)" stroke-opacity="0.45" stroke-width="2" />
          <rect x="8" y="8" width="68" height="42" rx="6" fill="var(--surface-lowest)" />
          <rect x="14" y="15" width="26" height="18" rx="4" fill="var(--live-container)" />
          <rect x="44" y="15" width="26" height="10" rx="3" fill="var(--primary-container)" />
          <rect x="44" y="29" width="20" height="6" rx="3" fill="var(--surface-high)" />
          <path d="M30 62 L24 78 H60 L54 62 Z" fill="var(--surface-high)" />
          <rect x="18" y="78" width="48" height="6" rx="3" fill="var(--ink-muted)" fill-opacity="0.35" />
        </g>
      </svg>
    </div>
  `;
}
