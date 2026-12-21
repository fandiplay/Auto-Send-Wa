// Dark/light theme toggle, shared by dashboard and login.
// Default: light. Choice persists in localStorage.
(function () {
    var KEY = 'wa-theme';
    function apply(theme) {
        document.documentElement.dataset.theme = theme;
        var btn = document.getElementById('theme-toggle');
        if (btn) {
            btn.innerHTML = '<svg class="fa-icon" aria-hidden="true"><use href="/icons.svg#fa-' + (theme === 'dark' ? 'sun' : 'moon') + '"/></svg>';
            btn.setAttribute('aria-label', theme === 'dark' ? 'Mode terang' : 'Mode gelap');
        }
    }
    var saved = null;
    try { saved = localStorage.getItem(KEY); } catch (_) {}
    apply(saved === 'dark' ? 'dark' : 'light');
    document.addEventListener('DOMContentLoaded', function () {
        apply(document.documentElement.dataset.theme || 'light');
        var btn = document.getElementById('theme-toggle');
        if (!btn) return;
        btn.addEventListener('click', function () {
            var next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
            apply(next);
            try { localStorage.setItem(KEY, next); } catch (_) {}
        });
    });
})();
