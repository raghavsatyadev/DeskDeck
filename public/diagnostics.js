// Local-only opt-in diagnostics & GitHub issue reporting for DeskDeck PWA.

const REPO = 'raghavsatyadev/DeskDeck';
const MAX_ENCODED_BODY = 4800;

function buildIssueUrl({ kind, title, description, env, crash, logs, includeEnv, includeCrash, includeLogs }) {
  const lines = ['## Summary', (description || '').trim() || '_Describe what happened._'];
  if (includeEnv && env) {
    lines.push('', '## Environment', `- **App:** DeskDeck ${env.appVersion || ''}`, `- **Server:** ${env.platform || ''}`, `- **Client:** ${navigator.userAgent}`);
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

export function initDiagnosticsUi({ showToast, openSheet, closeSheet }) {
  const sheet = document.getElementById('diagnostics-sheet');
  const openBtn = document.getElementById('open-diagnostics-btn');
  const closeBtn = document.getElementById('diagnostics-close-btn');
  const optInToggle = document.getElementById('diag-optin-toggle');
  const optInStatus = document.getElementById('diag-optin-status');
  const clearBtn = document.getElementById('diag-clear-btn');
  const crashBanner = document.getElementById('diag-crash-banner');
  const crashSummary = document.getElementById('diag-crash-summary');
  const kindSelect = document.getElementById('diag-kind');
  const titleInput = document.getElementById('diag-title');
  const descInput = document.getElementById('diag-desc');
  const incEnv = document.getElementById('diag-inc-env');
  const incLogs = document.getElementById('diag-inc-logs');
  const previewBox = document.getElementById('diag-preview');
  const copyBtn = document.getElementById('diag-copy-btn');
  const submitBtn = document.getElementById('diag-submit-btn');

  if (!sheet || !openBtn) return;

  let diagState = null;
  let recentLogs = [];

  async function refresh() {
    try {
      const res = await fetch('/api/diagnostics/state', { credentials: 'same-origin' });
      if (!res.ok) return;
      diagState = await res.json();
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
        const lRes = await fetch('/api/diagnostics/logs', { credentials: 'same-origin' });
        if (lRes.ok) {
          const data = await lRes.json();
          recentLogs = data.logs || [];
        }
      } else {
        recentLogs = [];
      }
      updatePreview();
    } catch {}
  }

  function currentPayload() {
    return buildIssueUrl({
      kind: kindSelect.value,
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

  openBtn.addEventListener('click', async () => {
    await refresh();
    openSheet(sheet);
  });
  closeBtn?.addEventListener('click', () => closeSheet(sheet));
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) closeSheet(sheet);
  });

  optInToggle.addEventListener('change', async () => {
    await fetch('/api/diagnostics/consent', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: optInToggle.checked }),
    });
    await refresh();
    showToast(optInToggle.checked ? 'Local diagnostics enabled.' : 'Local diagnostics disabled and cleared.');
  });

  clearBtn.addEventListener('click', async () => {
    await fetch('/api/diagnostics/clear', { method: 'POST', credentials: 'same-origin' });
    await refresh();
    showToast('Local diagnostic logs cleared.');
  });

  [kindSelect, titleInput, descInput, incEnv, incLogs].forEach((el) => el?.addEventListener('input', updatePreview));

  copyBtn?.addEventListener('click', async () => {
    const payload = currentPayload();
    await navigator.clipboard?.writeText(payload.fullMarkdown);
    showToast('Redacted report copied to clipboard.');
  });

  submitBtn?.addEventListener('click', async () => {
    const payload = currentPayload();
    if (payload.wasTruncated) {
      try { await navigator.clipboard?.writeText(payload.fullMarkdown); } catch {}
      showToast('Full redacted logs copied to clipboard — paste into GitHub.');
    }
    window.open(payload.url, '_blank', 'noopener,noreferrer');
    if (diagState?.pendingCrash) {
      await fetch('/api/diagnostics/crash/dismiss', { method: 'POST', credentials: 'same-origin' });
    }
    closeSheet(sheet);
  });

  refresh();
}
