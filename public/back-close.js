// Mobile Back closes the open sheet instead of leaving the page.
// Watches every `.sheet-backdrop`, so sheet controllers need no history calls of their own.
export function initBackClose() {
  const sheets = [...document.querySelectorAll('.sheet-backdrop')];
  const openSheets = () => sheets.filter((el) => !el.hidden && !el.classList.contains('is-closing'));
  // A reload can land on the entry pushed for a sheet; reuse it rather than stacking another.
  let pushed = Boolean(window.history.state?.deskdeckSheet);
  let unwinding = false;

  function sync() {
    if (unwinding) return;
    const open = openSheets().length > 0;
    if (open && !pushed) {
      window.history.pushState({ deskdeckSheet: true }, '');
      pushed = true;
    } else if (!open && pushed) {
      // Closed from the UI: drop our entry. history.back() is async, so hold further pushes.
      pushed = false;
      unwinding = true;
      window.history.back();
    }
  }

  window.addEventListener('popstate', () => {
    if (unwinding) {
      unwinding = false;
      sync();
      return;
    }
    if (!pushed) return;
    pushed = false;
    // A backdrop click runs each sheet's own close path (focus, inert, timers).
    openSheets().forEach((el) => el.click());
  });

  const observer = new MutationObserver(sync);
  sheets.forEach((el) => observer.observe(el, { attributes: true, attributeFilter: ['hidden', 'class'] }));
}
