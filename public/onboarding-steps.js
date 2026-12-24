import { renderPairingSvg } from '/onboarding-visuals.js';
import { renderQrSvg } from '/qr-svg.js';

export function getLanConnectUrl(wifiInfo) {
  if (!wifiInfo?.address) return '';
  const httpPort = wifiInfo.httpPort || (wifiInfo.isHttps ? 8420 : (wifiInfo.port || 8420));
  if (wifiInfo.publicHttps && wifiInfo.httpsUrl) return wifiInfo.httpsUrl;
  if (wifiInfo.httpsUrl) return `http://${wifiInfo.address}:${httpPort}/setup`;
  const proto = wifiInfo.isHttps ? 'https' : 'http';
  return `${proto}://${wifiInfo.address}:${wifiInfo.port || 8420}`;
}

/** True when the guide runs on a computer, where the phone setup cannot be done in place. */
export function isComputerView() {
  if (typeof window === 'undefined') return false;
  const host = (window.location.hostname || '').toLowerCase();
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')) return false;
  // iPadOS Safari reports a Mac user agent.
  if (/Macintosh/i.test(navigator.userAgent || '') && navigator.maxTouchPoints > 1) return false;
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)
    || Boolean(window.matchMedia?.('(pointer: fine) and (min-width: 640px)')?.matches);
}

function esc(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

const head = (title, copy) => `
  <div class="onb-head">
    <h1 class="onb-title" tabindex="-1">${esc(title)}</h1>
    <p class="onb-copy">${esc(copy)}</p>
  </div>
`;

const statusOk = (label) => `<span class="onb-status-ok">${esc(label)}</span>`;

const actionBtn = (action, label, { primary = false, disabled = false } = {}) =>
  `<button type="button" class="onb-pill-btn${primary ? ' is-primary' : ''}" data-onb-action="${action}"${disabled ? ' disabled' : ''}>${esc(label)}</button>`;

const row = (title, copy, trailing = '') => `
  <div class="onb-check-row">
    <div>
      <div class="onb-card-title">${esc(title)}</div>
      <p class="onb-card-copy">${esc(copy)}</p>
    </div>
    ${trailing}
  </div>
`;

const toggleRow = (key, title, copy, checked) => `
  <label class="onb-toggle-row">
    <div>
      <div class="onb-card-title">${esc(title)}</div>
      <p class="onb-card-copy">${esc(copy)}</p>
    </div>
    <input type="checkbox" class="onb-switch" data-onb-toggle="${key}" ${checked ? 'checked' : ''} />
  </label>
`;

function powerCopy(permissions) {
  const allowed = new Set(permissions?.powerActions || []);
  const actions = [
    permissions?.unlock ? 'unlock' : null,
    ...['lock', 'sleep', 'restart'].filter((a) => allowed.has(a)),
    allowed.has('shutdown') ? 'shut down' : null,
  ].filter(Boolean);
  if (actions.length === 0) return '';
  const last = actions.pop();
  const list = actions.length ? `${actions.join(', ')} or ${last}` : last;
  return `${list[0].toUpperCase()}${list.slice(1)} Windows from here.`;
}

export function renderFeaturesStep({ state, computer }) {
  const power = powerCopy(state.permissions);
  return `
    ${head(
      'Run your PC from your phone',
      computer
        ? 'Next, open DeskDeck on your phone. It takes about a minute.'
        : 'The next pages set up this phone. You can skip any of it.',
    )}
    ${renderPairingSvg()}
    <div class="onb-card onb-checklist">
      ${row('Open and close apps', 'Tap an app to open it on the PC. Hold it to close it.')}
      ${power ? row('Control the PC', power) : ''}
      ${row('Stays on your Wi-Fi', 'The phone talks straight to the PC. Nothing goes through the internet.')}
    </div>
  `;
}

export function renderQrStep({ state }) {
  const url = getLanConnectUrl(state.wifiInfo);
  if (!url) {
    return head('Open DeskDeck on your phone', 'This PC has no Wi-Fi address yet. Connect it to Wi-Fi, then open this guide again from Settings.');
  }
  return `
    ${head('Open DeskDeck on your phone', 'Connect the phone to the same Wi-Fi, then scan this with its camera. The guide continues there. To see this code again, open the setup guide from Settings.')}
    <div class="onb-card onb-qr-card">
      <div class="onb-qr-frame">${renderQrSvg(url, { label: `QR code for ${url}`, sizePx: 168 })}</div>
      <div class="onb-qr-meta">
        <p class="onb-card-copy">Or type this address in the phone's browser:</p>
        <div class="onb-qr-url-row">
          <code class="onb-qr-url">${esc(url)}</code>
          ${actionBtn('copy-lan-url', 'Copy')}
        </div>
      </div>
    </div>
  `;
}

function certificateRow(wifi) {
  if (wifi.isHttps && wifi.publicHttps) return row('Secure address', 'Your connection to the PC is encrypted.', statusOk('On'));
  if (wifi.isHttps) return row('Certificate', 'This phone trusts your PC.', statusOk('Installed'));
  if (wifi.publicHttps) {
    return row('Secure address', 'Fingerprint sign-in and installing the app need it.', actionBtn('open-https', 'Open', { primary: true }));
  }
  if (wifi.httpsUrl) {
    return row(
      'Certificate',
      'Lets this phone trust your PC. Fingerprint sign-in and installing the app need it.',
      actionBtn('open-https', 'Install', { primary: true }),
    );
  }
  return row('Certificate', 'Not set up on the PC yet. Run "npm run setup:certs" there if you want fingerprint sign-in.');
}

function passkeyRow(state, enrolled) {
  const title = 'Face or fingerprint sign-in';
  if (enrolled) return row(title, 'You can sign in without your password.', statusOk('On'));
  if (state.webauthn?.available) {
    return row(title, 'Sign in without typing your password.', actionBtn('enroll-bio', 'Turn on', { primary: true }));
  }
  return row(title, 'Available after the certificate is installed.');
}

function installRow(device) {
  const title = 'Home screen app';
  if (device.isStandalonePwa()) return row(title, 'DeskDeck is open as an app.', statusOk('Installed'));
  if (device.canPromptInstall()) {
    return row(title, 'Opens DeskDeck in full screen.', actionBtn('install-pwa', 'Install'));
  }
  return row(title, 'In the browser menu, tap Add to Home screen.');
}

export function renderConnectStep({ state, connection, device, enrolled }) {
  const pc = {
    checking: row('Your PC', 'Checking the connection.'),
    ok: row('Your PC', `Connected at ${state.wifiInfo?.address || 'this address'}.`, statusOk('Connected')),
    failed: row('Your PC', 'No answer. Check that the phone is on the same Wi-Fi.', actionBtn('ping', 'Try again', { primary: true })),
  }[connection];
  return `
    ${head('Set up this phone', 'All optional. You can come back to this from Settings.')}
    <div class="onb-card onb-checklist">
      <div role="status" aria-live="polite">${pc}</div>
      ${certificateRow(state.wifiInfo || {})}
      ${passkeyRow(state, enrolled)}
      ${installRow(device)}
    </div>
  `;
}

export function renderPreferencesStep({ draft, device, canPower, canVibrate }) {
  const dark = document.documentElement.dataset.theme !== 'light';
  return `
    ${head('Make it comfortable', 'These are in Settings too.')}
    <div class="onb-card onb-checklist">
      ${toggleRow('darkTheme', 'Dark theme', 'Turn off for a light screen.', dark)}
      ${device.isWakeLockSupported()
        ? toggleRow('keepAwake', 'Keep screen awake', 'The phone stays on while DeskDeck is open.', draft.keepAwake)
        : ''}
      ${canVibrate ? toggleRow('hapticsEnabled', 'Vibration', 'A short buzz when you tap a control.', draft.hapticsEnabled) : ''}
      ${canPower
        ? toggleRow('startOnPower', 'Start on PC Control', 'Opens lock and sleep first instead of your apps.', draft.goal === 'pc_control')
        : ''}
    </div>
  `;
}

export function renderReadyStep({ state, connection, device, enrolled }) {
  const offline = connection === 'failed';
  const appCount = (state.apps || []).length;
  return `
    ${head(
      offline ? 'Your PC is not answering' : 'DeskDeck is set up',
      offline
        ? 'Turn the PC on and join the same Wi-Fi. DeskDeck connects by itself.'
        : 'Open this guide again from Settings whenever you need it.',
    )}
    <div class="onb-card onb-checklist">
      ${row('Apps', appCount === 0 ? 'None yet. Run "npm run apps" on the PC to add some.' : `${appCount} on your PC`)}
      ${row('Sign-in', enrolled ? 'Face or fingerprint' : 'ID and password')}
      ${row('Home screen app', device.isStandalonePwa() ? 'Installed' : 'Not installed')}
    </div>
  `;
}
