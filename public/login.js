const params = new URLSearchParams(window.location.search);
const error = params.get('error');
if (error) {
    const box = document.getElementById('login-error');
    box.textContent = error;
    box.style.display = 'block';
}
