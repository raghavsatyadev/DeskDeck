// Mobile Back closes the open sheet or exits reorder mode instead of leaving the page.
export function initBackClose() {
  const sheets = [...document.querySelectorAll('.sheet-backdrop')];
  const reorderBar = document.getElementById('reorder-bar');
  const openSheets = () => sheets.filter((el) => !el.hidden && !el.classList.contains('is-closing'));
  const isReorderOpen = () => Boolean(reorderBar && !reorderBar.hidden);
  const hasOverlay = () => openSheets().length > 0 || isReorderOpen();
  let pushed = Boolean(window.history.state?.deskdeckSheet);
  let unwinding = false;

  function sync() {
    if (unwinding) return;
    const open = hasOverlay();
    if (open && !pushed) {
      window.history.pushState({ deskdeckSheet: true }, '');
      pushed = true;
    } else if (!open && pushed) {
      pushed = false;
      unwinding = true;
      window.history.back();
    }
  }

  window.addEventListener('popstate', (e) => {
    if (unwinding) {
      unwinding = false;
      e.stopImmediatePropagation();
      sync();
      return;
    }
    if (!pushed) return;
    pushed = false;
    e.stopImmediatePropagation();
    const open = openSheets();
    if (open.length > 0) {
      open.forEach((el) => el.click());
    } else if (isReorderOpen()) {
      document.getElementById('reorder-cancel-btn')?.click();
    }
  });

  const observer = new MutationObserver(sync);
  sheets.forEach((el) => observer.observe(el, { attributes: true, attributeFilter: ['hidden', 'class'] }));
  if (reorderBar) observer.observe(reorderBar, { attributes: true, attributeFilter: ['hidden'] });
}
