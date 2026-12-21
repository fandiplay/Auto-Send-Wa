const form = document.getElementById('pair-form');
const phone = document.getElementById('phone');
const pairButton = document.getElementById('pair-button');
const disconnectButton = document.getElementById('disconnect-button');
const statusText = document.getElementById('status-text');
const statusDot = document.getElementById('status-dot');
const codePanel = document.getElementById('pair-code');
const codeValue = document.getElementById('code-value');
const errorBox = document.getElementById('error');
const groupList = document.getElementById('group-list');
const groupCount = document.getElementById('group-count');
const refreshGroupsButton = document.getElementById('refresh-groups');
const autoMessage = document.getElementById('auto-message');
const autoInterval = document.getElementById('auto-interval');
const autoStatus = document.getElementById('auto-status');
const autoHistory = document.getElementById('auto-history');
const selectedGroups = new Set();
// Group-loading state is declared before refresh()/render() can run, so
// status polling can never hit uninitialized variables.
let groupsLoaded = false;
let groupsLoading = false;
let lastGroupAttemptAt = 0;
let lastKnownStatus = null;
const GROUP_RETRY_MS = 5000;
const MAX_SELECTED_GROUPS = 5;

function resetGroups(message = 'Hubungkan WhatsApp untuk memuat grup.') {
    groupsLoaded = false;
    lastGroupAttemptAt = 0;
    selectedGroups.clear();
    groupList.removeAttribute?.('aria-busy');
    groupList.textContent = message;
    if (groupCount) groupCount.textContent = '(maks. 5)';
}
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
    if (data.status === 'connected') {
        errorBox.textContent = '';
        // Fresh connection (including re-pairing a different account):
        // drop any stale throttle/state so groups load immediately.
        if (lastKnownStatus !== 'connected') lastGroupAttemptAt = 0;
    } else if (lastKnownStatus === 'connected' && !groupsLoading) {
        // Connection dropped: the previous account's groups must not stay
        // selectable, and the next connection must reload from scratch.
        resetGroups();
    }
    lastKnownStatus = data.status;
}
async function request(url, options = {}) {
    const response = await fetch(url, { credentials: 'same-origin', ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Permintaan gagal (HTTP ' + response.status + ').');
    return data;
}
async function refresh() {
    try {
        const data = await request('/api/status');
        render(data);
        if (data.status === 'connected' && !groupsLoaded && !groupsLoading && Date.now() - lastGroupAttemptAt >= GROUP_RETRY_MS) loadGroups();
    }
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
        resetGroups();
        phone.value = '';
    } catch (error) {
        errorBox.textContent = error.message;
    } finally {
        disconnectButton.disabled = false;
    }
});
function selectedGroupIds() {
    return [...groupList.querySelectorAll('input[type="checkbox"]:checked')].map((input) => input.value);
}
function renderGroups(groups) {
    const selected = new Set(selectedGroupIds().length ? selectedGroupIds() : selectedGroups);
    groupList.replaceChildren();
    if (groupCount) groupCount.textContent = '(' + groups.length + ' grup ditemukan, maks. 5 dipilih)';
    if (!groups.length) {
        groupList.textContent = 'Grup belum ditemukan. Akun WhatsApp ini belum tergabung dalam grup mana pun.';
        return;
    }
    for (const group of groups) {
        const label = document.createElement('label');
        label.className = 'group-option';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = group.id;
        checkbox.checked = selected.has(group.id);
        checkbox.addEventListener('change', () => {
            if (selectedGroupIds().length > MAX_SELECTED_GROUPS) {
                checkbox.checked = false;
                errorBox.textContent = 'Maksimal 5 grup dapat dipilih.';
            } else {
                errorBox.textContent = '';
                if (checkbox.checked) selectedGroups.add(group.id);
                else selectedGroups.delete(group.id);
            }
        });
        const name = document.createElement('span');
        name.textContent = group.name + ' (' + group.participants + ' anggota)';
        label.append(checkbox, name);
        groupList.append(label);
    }
}
async function loadGroups(force = false) {
    if (groupsLoading) return;
    if (!force && Date.now() - lastGroupAttemptAt < GROUP_RETRY_MS) return;
    groupsLoading = true;
    lastGroupAttemptAt = Date.now();
    refreshGroupsButton.disabled = true;
    groupList.setAttribute?.('aria-busy', 'true');
    groupList.textContent = 'Memuat daftar grup WhatsApp…';
    try {
        const data = await request('/api/groups');
        if (!Array.isArray(data.groups)) throw new Error('Respons daftar grup tidak valid.');
        groupsLoaded = true;
        renderGroups(data.groups);
    } catch (error) {
        groupsLoaded = false;
        groupList.textContent = 'Gagal memuat grup: ' + error.message + ' Tekan Muat ulang grup untuk mencoba lagi.';
    } finally {
        groupsLoading = false;
        refreshGroupsButton.disabled = false;
        groupList.removeAttribute?.('aria-busy');
    }
}
function renderJob(job) {
    if (!job) {
        autoStatus.textContent = 'Belum ada jadwal tersimpan.';
        autoHistory.replaceChildren();
        return;
    }
    selectedGroups.clear();
    for (const id of job.groupIds || []) selectedGroups.add(id);
    for (const checkbox of groupList.querySelectorAll('input[type="checkbox"]')) checkbox.checked = selectedGroups.has(checkbox.value);
    autoMessage.value = job.text || '';
    autoInterval.value = String(job.intervalMs);
    const names = (job.groups || []).map((group) => group.name).join(', ');
    autoStatus.textContent = 'Status: ' + job.status + ' · Grup: ' + names +
        ' · Jeda: ' + formatDuration(job.intervalMs) +
        (job.nextRunAt ? ' · Siklus berikutnya: ' + new Date(job.nextRunAt).toLocaleString('id-ID') : '');
    autoHistory.replaceChildren();
    for (const item of [...(job.history || [])].reverse()) {
        const line = document.createElement('div');
        const group = (job.groups || []).find((entry) => entry.id === item.groupId);
        line.textContent = new Date(item.at).toLocaleString('id-ID') + ' — ' +
            (group?.name || item.groupId) + ': ' + (item.status === 'sent' ? 'terkirim' : 'gagal ' + (item.error || ''));
        autoHistory.append(line);
    }
}
function formatDuration(ms) {
    if (ms % 86400000 === 0) return (ms / 86400000) + ' hari';
    if (ms % 3600000 === 0) return (ms / 3600000) + ' jam';
    if (ms % 60000 === 0) return (ms / 60000) + ' menit';
    return Math.round(ms / 60000) + ' menit';
}
async function loadJob() {
    try { renderJob((await request('/api/auto-send')).job); } catch (error) { autoStatus.textContent = error.message; }
}
async function autoAction(url, body = {}) {
    errorBox.textContent = '';
    try {
        const data = await request(url, { method: 'POST', body: JSON.stringify(body) });
        renderJob(data.job);
    } catch (error) { errorBox.textContent = error.message; }
}
refreshGroupsButton.addEventListener('click', () => loadGroups(true));
document.getElementById('save-auto').addEventListener('click', async () => {
    await autoAction('/api/auto-send', {
        groupIds: selectedGroupIds(),
        text: autoMessage.value,
        intervalMs: Number(autoInterval.value),
    });
});
document.getElementById('start-auto').addEventListener('click', () => autoAction('/api/auto-send/start'));
document.getElementById('pause-auto').addEventListener('click', () => autoAction('/api/auto-send/pause'));
document.getElementById('stop-auto').addEventListener('click', () => autoAction('/api/auto-send/stop'));
loadJob();


// Start polling only after all UI state and group-loading handlers are initialized.
refresh();
setInterval(refresh, 2500);
