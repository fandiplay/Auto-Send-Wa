const params = new URLSearchParams(window.location.search);
const error = params.get('error');
if (error) {
    const box = document.getElementById('login-error');
    box.textContent = error;
    box.style.display = 'block';
}

// Self-heal a stale cached login page: if the session cookie is actually
// valid, go straight to the dashboard instead of asking to log in again.
fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' })
    .then((response) => {
        if (response.ok) window.location.replace('/?login=success');
    })
    .catch(() => {});
