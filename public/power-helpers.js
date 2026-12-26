export const CONFIRM_COPY = {
  sleep: {
    doubleConfirm: false, danger: false,
    title: 'Put PC to sleep?',
    copy: 'Your PC will enter sleep mode and DeskDeck will disconnect until it wakes.',
    label: 'Sleep',
  },
  restart: {
    doubleConfirm: true, danger: true,
    title: 'Restart PC?',
    copy: 'Windows will reboot. DeskDeck will come back automatically on the lock screen.',
    label: 'Continue',
    title2: 'Confirm restart (2/2)',
    copy2: 'Any unsaved work on the PC may be lost. Tap again to restart right now.',
    label2: 'Yes, Restart Now',
  },
  shutdown: {
    doubleConfirm: true, danger: true,
    title: 'Shut down PC?',
    copy: 'Your PC will power off completely and cannot be woken from DeskDeck.',
    label: 'Continue',
    title2: 'Confirm shut down (2/2)',
    copy2: 'Are you sure you want to completely power off the PC now?',
    label2: 'Yes, Shut Down Now',
  },
  'reset-bio': {
    doubleConfirm: false, danger: true,
    title: 'Reset saved passkeys?',
    copy: 'Removes all enrolled Face / Fingerprint passkeys for this host so you can re-enroll.',
    label: 'Reset',
  },
  signout: {
    doubleConfirm: false, danger: false,
    title: 'Sign out of DeskDeck?',
    copy: 'You will need Face / Fingerprint or your ID and password to unlock DeskDeck again.',
    label: 'Sign out',
  },
};

// Everything behind an open sheet: the views, plus the skip link that sits outside them.
export function setBackgroundInert(isInert) {
  for (const el of document.querySelectorAll('.skip-link, #unreachable-view, #login-view, #onboarding-view, #deck-view')) {
    el.inert = isInert;
  }
}

/** Keeps Tab and Shift+Tab inside the open sheet. */
export function wrapSheetTab(e) {
  if (e.key !== 'Tab') return;
  const card = document.querySelector('.sheet-backdrop:not([hidden]):not(.is-closing) .sheet-card');
  if (!card) return;
  const items = [...card.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]')]
    .filter((el) => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length > 0);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (document.activeElement === (e.shiftKey ? first : last) || !card.contains(document.activeElement)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  }
}

export function copyPlainText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text);
  }
  return new Promise((resolve, reject) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) resolve();
    else reject(new Error('Copy not supported'));
  });
}

export function detectCaHintHtml() {
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) {
    return 'Allow the profile download, install it under <strong>Settings → Profile Downloaded</strong>, then enable trust under <strong>Settings → General → About → Certificate Trust Settings</strong>.';
  }
  if (/Pixel/i.test(ua)) {
    return 'Tap <strong>Keep</strong> if Chrome prompts, then open <strong>Settings → Security &amp; privacy → More security &amp; privacy → Encryption &amp; credentials → Install a certificate → CA certificate → Install anyway</strong> and pick <code>deskdeck-ca.crt</code>.';
  }
  if (/SM-|Samsung/i.test(ua)) {
    return 'Tap <strong>Keep</strong> if Chrome prompts, then open <strong>Settings → Security and privacy → Other security settings → Install from device storage → CA certificate → Install anyway</strong> and pick <code>deskdeck-ca.crt</code>.';
  }
  if (/Xiaomi|Redmi|POCO|M20\d\d|22\d{4}|23\d{4}|24\d{4}/i.test(ua)) {
    return 'Tap <strong>Keep</strong> if Chrome prompts, then open <strong>Settings → Passwords &amp; security → Privacy → Encryption &amp; credentials → Install a certificate → CA certificate</strong> (or search <strong>CA certificate</strong> in Settings) and pick <code>deskdeck-ca.crt</code>.';
  }
  return 'Android 11+ blocks one-tap browser CA installs for security. Tap <strong>Keep</strong> if Chrome prompts, open <strong>Settings</strong>, search <strong>CA certificate</strong>, tap <strong>Install anyway</strong>, and pick <code>deskdeck-ca.crt</code>. Using Vivo, OPPO, or another brand? <a href="https://github.com/raghavsatyadev/DeskDeck/issues/new?title=Add+CA+cert+install+steps+for+%3CDevice%2FOS%3E" target="_blank" rel="noopener noreferrer">Share your exact steps</a> so we can add your device.';
}
