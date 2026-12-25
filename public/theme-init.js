try {
  if (localStorage.getItem('deskdeck_theme') === 'light') {
    document.documentElement.dataset.theme = 'light';
    var m = document.getElementById('meta-theme-color');
    if (m) m.setAttribute('content', '#FAF8F5');
  }
} catch (e) {}
