// Local-only opt-in diagnostics & GitHub issue reporting for DeskDeck PWA.

const REPO = 'raghavsatyadev/DeskDeck';
const MAX_ENCODED_BODY = 4800;

function buildIssueUrl({ kind, title, description, env, crash, logs, includeEnv, includeCrash, includeLogs }) {
  const lines = ['## Summary', (description || '').trim() || '_Describe what happened._'];
  if (includeEnv) {
    lines.push('', '## Environment');
    if (env?.appVersion) lines.push(`- **App:** DeskDeck ${env.appVersion}`);
    if (env?.platform) lines.push(`- **Server:** ${env.platform}`);
    lines.push(`- **Client:** ${navigator.userAgent}`);
  }
  if (includeCrash && crash) {
    lines.push('', '## Crash Details', `- **Time:** ${crash.timestamp}`, `- **Error:** \`${crash.summary}\``, '', '<details><summary>Stack trace</summary>', '', '```text', crash.stackTrace || '', '```', '</details>');
  }
  if (includeLogs && logs && logs.length > 0) {
    lines.push('', `<details><summary>Recent local logs (${logs.length} lines, redacted)</summary>`, '', '```text', logs.join('\n'), '```', '</details>');
  }
  const fullMarkdown = lines.join('\n');
  let bodyParam = encodeURIComponent(fullMarkdown);
  let wasTruncated = false;
  if (bodyParam.length > MAX_ENCODED_BODY) {
    wasTruncated = true;
    const shortBody = [
      '## Summary',
      (description || '').trim() || '_Describe what happened._',
      '',
      '> Full redacted diagnostics were copied to your clipboard (too long for a URL). Paste them here.',
    ].join('\n');
    bodyParam = encodeURIComponent(shortBody);
  }
  const labels = kind === 'crash' ? 'bug,crash' : kind === 'feedback' ? 'enhancement' : 'bug';
  const cleanTitle = (title || '').trim() || (kind === 'crash' ? `[Crash] ${crash?.summary || 'Server crash'}` : `[${kind === 'feedback' ? 'Feedback' : 'Bug'}] `);
  return {
    url: `https://github.com/${REPO}/issues/new?labels=${encodeURIComponent(labels)}&title=${encodeURIComponent(cleanTitle)}&body=${bodyParam}`,
    fullMarkdown,
    wasTruncated,
  };
}

export function initDiagnosticsUi({ showToast, openSheet, closeSheet, canManageServerLogs = () => true }) {
  const sheet = document.getElementById('diagnostics-sheet');
  const openBtn = document.getElementById('open-diagnostics-btn');
  const closeBtn = document.getElementById('diagnostics-close-btn');
  const optInRow = document.getElementById('diag-optin-row');
  const optInToggle = document.getElementById('diag-optin-toggle');
  const optInStatus = document.getElementById('diag-optin-status');
  const clearBtn = document.getElementById('diag-clear-btn');
  const crashBanner = document.getElementById('diag-crash-banner');
  const crashSummary = document.getElementById('diag-crash-summary');
  const kindSelect = document.getElementById('diag-kind');
  const titleInput = document.getElementById('diag-title');
  const descInput = document.getElementById('diag-desc');
  const incEnv = document.getElementById('diag-inc-env');
  const incLogsRow = document.getElementById('diag-inc-logs-row');
  const incLogs = document.getElementById('diag-inc-logs');
  const previewBox = document.getElementById('diag-preview');
  const copyBtn = document.getElementById('diag-copy-btn');
  const submitBtn = document.getElementById('diag-submit-btn');

  if (!sheet || !openBtn) return;

  let diagState = null;
  let recentLogs = [];

  // Error bodies are read too, so a 401/403 doesn't leave the request open.
  async function getJson(url) {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (res.ok) return res.json();
    await res.text();
    return null;
  }

  async function post(url, body) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      await res.text();
      return res.ok;
    } catch {
      return false;
    }
  }

  async function refresh() {
    const isAdmin = Boolean(canManageServerLogs());
    if (!isAdmin) {
      diagState = null;
      recentLogs = [];
      optInStatus.hidden = true;
      if (optInRow) optInRow.hidden = true;
      optInToggle.checked = false;
      optInToggle.disabled = true;
      if (incLogsRow) incLogsRow.hidden = true;
      incLogs.checked = false;
      incLogs.disabled = true;
      clearBtn.hidden = true;
      crashBanner.hidden = true;
      updatePreview();
      return;
    }

    optInStatus.hidden = false;
    if (optInRow) optInRow.hidden = false;
    optInToggle.disabled = false;
    if (incLogsRow) incLogsRow.hidden = false;

    try {
      const nextState = await getJson('/api/diagnostics/state');
      if (!nextState) {
        updatePreview();
        return;
      }
      diagState = nextState;
      optInToggle.checked = Boolean(diagState.isEnabled);
      optInStatus.textContent = diagState.isEnabled
        ? `Local logs enabled (${Math.round((diagState.localLogBytes || 0) / 1024)} KB on PC). Never uploaded automatically.`
        : 'Off. Nothing is captured locally until you enable this.';
      incLogs.disabled = !diagState.isEnabled;
      if (!diagState.isEnabled) incLogs.checked = false;
      clearBtn.hidden = !diagState.isEnabled || !diagState.localLogBytes;

      if (diagState.pendingCrash) {
        crashBanner.hidden = false;
        crashSummary.textContent = diagState.pendingCrash.summary || 'Previous server crash detected';
      } else {
        crashBanner.hidden = true;
      }

      if (diagState.isEnabled) {
        const data = await getJson('/api/diagnostics/logs');
        if (data) recentLogs = data.logs || [];
      } else {
        recentLogs = [];
      }
    } catch {}
    updatePreview();
  }

  function currentPayload() {
    return buildIssueUrl({
      kind: kindSelect.querySelector('input:checked').value,
      title: titleInput.value,
      description: descInput.value,
      env: diagState,
      crash: diagState?.pendingCrash || null,
      logs: recentLogs,
      includeEnv: incEnv.checked,
      includeCrash: Boolean(diagState?.pendingCrash),
      includeLogs: incLogs.checked && Boolean(diagState?.isEnabled),
    });
  }

  function updatePreview() {
    previewBox.textContent = currentPayload().fullMarkdown;
  }

  openBtn.addEventListener('click', () => {
    openSheet(sheet);
    refresh();
  });
  // Backdrop and Escape are handled by the shared sheet controller.
  closeBtn?.addEventListener('click', () => closeSheet(sheet));

  optInToggle.addEventListener('change', async () => {
    const enabled = optInToggle.checked;
    if (!(await post('/api/diagnostics/consent', { enabled }))) {
      optInToggle.checked = !enabled;
      showToast('Could not change the diagnostics setting.', true);
      return;
    }
    await refresh();
    showToast(enabled ? 'Local diagnostics enabled.' : 'Local diagnostics disabled and cleared.');
  });

  clearBtn.addEventListener('click', async () => {
    if (!(await post('/api/diagnostics/clear'))) {
      showToast('Could not clear the logs.', true);
      return;
    }
    await refresh();
    showToast('Local diagnostic logs cleared.');
  });

  [titleInput, descInput].forEach((el) => el?.addEventListener('input', updatePreview));
  [kindSelect, incEnv, incLogs].forEach((el) => el?.addEventListener('change', updatePreview));

  async function copyText(text) {
    try {
      if (navigator.clipboard?.writeText && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  copyBtn?.addEventListener('click', async () => {
    const copied = await copyText(currentPayload().fullMarkdown);
    showToast(
      copied ? 'Redacted report copied to clipboard.' : 'Could not copy automatically — select the preview text manually.',
      !copied
    );
  });

  submitBtn?.addEventListener('click', async () => {
    const payload = currentPayload();
    if (payload.wasTruncated) {
      const copied = await copyText(payload.fullMarkdown);
      if (!copied) {
        showToast('Could not copy full logs — copy from Preview before submitting.', true);
        return;
      }
      showToast('Full redacted logs copied to clipboard — paste into GitHub.');
    }
    window.open(payload.url, '_blank', 'noopener,noreferrer');
    if (diagState?.pendingCrash) {
      await post('/api/diagnostics/crash/dismiss');
    }
    closeSheet(sheet);
  });
}
