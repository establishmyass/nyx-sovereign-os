// Runs before first paint (external script, strict CSP compliant) so colors & scale never flash.
(function applyInitialTheme() {
  var doc = document.documentElement;
  try {
    var theme = localStorage.getItem('nyx.theme');
    if (theme === 'dark' || theme === 'light') {
      doc.dataset.theme = theme;
    } else {
      delete doc.dataset.theme;
    }
    var size = localStorage.getItem('nyx.size');
    if (size === 'small' || size === 'large' || size === 'huge') {
      doc.dataset.size = size;
    } else {
      delete doc.dataset.size;
    }
    var accent = localStorage.getItem('nyx.accent');
    if (accent) {
      doc.dataset.accent = accent;
    } else {
      doc.dataset.accent = 'amber';
    }
    var isLight = theme === 'light' || (theme !== 'dark' && window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', isLight ? '#f4f3f0' : '#121214');
  } catch {
    // storage unavailable
  }
})();
