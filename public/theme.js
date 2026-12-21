// Dark/light theme toggle, shared by dashboard and login.
// Default: dark. Choice persists in localStorage.
(function () {
    var KEY = 'wa-theme';
    function apply(theme) {
        document.documentElement.dataset.theme = theme;
        var btn = document.getElementById('theme-toggle');
        if (btn) btn.setAttribute('aria-label', theme === 'dark' ? 'Tema terang' : 'Tema gelap');
    }
    var saved = null;
    try { saved = localStorage.getItem(KEY); } catch (_) {}
    apply(saved === 'light' ? 'light' : 'dark');
    document.addEventListener('DOMContentLoaded', function () {
        apply(document.documentElement.dataset.theme || 'dark');
        var btn = document.getElementById('theme-toggle');
        if (!btn) return;
        btn.addEventListener('click', function () {
            var next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
            apply(next);
            try { localStorage.setItem(KEY, next); } catch (_) {}
        });
    });
})();
