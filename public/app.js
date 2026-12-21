const form = document.getElementById('pair-form');
const phone = document.getElementById('phone');
const pairButton = document.getElementById('pair-button');
const disconnectButton = document.getElementById('disconnect-button');
const statusText = document.getElementById('status-text');
const statusDot = document.getElementById('status-dot');
const codePanel = document.getElementById('pair-code');
const codeValue = document.getElementById('code-value');
const errorBox = document.getElementById('error');

let polling = false;
function render(data) {
    const labels = {
        not_connected: 'Belum terhubung',
        connecting: 'Menghubungkan ke WhatsApp…',
        waiting_pairing: 'Menunggu konfirmasi pairing',
        connected: 'WhatsApp bot aktif',
        reconnecting: 'Koneksi terputus, mencoba menyambungkan kembali…',
        disconnected: 'Terputus',
    };
    statusText.textContent = labels[data.status] || 'Status tidak diketahui';
    statusDot.className = 'dot' + (data.status === 'connected' ? ' ok' : ['connecting','waiting_pairing','reconnecting'].includes(data.status) ? ' wait' : '');
    codePanel.style.display = data.pairingCode ? 'block' : 'none';
    codeValue.textContent = data.pairingCode || '--------';
    if (data.phone && !phone.value) phone.value = data.phone;
    if (data.lastError && data.status === 'disconnected') errorBox.textContent = data.lastError;
    if (data.status === 'connected') errorBox.textContent = '';
}
async function request(url, options = {}) {
    const response = await fetch(url, { credentials: 'same-origin', ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Permintaan gagal.');
    return data;
}
async function refresh() {
    try { render(await request('/api/status')); }
    catch (error) { errorBox.textContent = error.message; }
}
form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorBox.textContent = '';
    pairButton.disabled = true;
    try {
        render(await request('/api/pair', { method: 'POST', body: JSON.stringify({ phone: phone.value }) }));
        await refresh();
    } catch (error) {
        errorBox.textContent = error.message;
    } finally {
        pairButton.disabled = false;
    }
});
disconnectButton.addEventListener('click', async () => {
    disconnectButton.disabled = true;
    errorBox.textContent = '';
    try {
        render(await request('/api/disconnect', { method: 'POST', body: '{}' }));
        phone.value = '';
    } catch (error) {
        errorBox.textContent = error.message;
    } finally {
        disconnectButton.disabled = false;
    }
});
refresh();
setInterval(refresh, 2500);
