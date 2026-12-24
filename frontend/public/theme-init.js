(function () {
  try {
    var saved = window.localStorage.getItem('qg_theme');
    var root = document.documentElement;
    if (saved === 'dark') {
      root.setAttribute('data-theme', 'dark');
      root.classList.add('dark');
      root.style.colorScheme = 'dark';
    } else {
      root.setAttribute('data-theme', 'light');
      root.classList.remove('dark');
      root.style.colorScheme = 'light';
    }
  } catch (_err) {
    // Ignore storage errors in restricted or private browser contexts
  }
})();
