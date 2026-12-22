// Right after Google login the browser lands on /?login=success, where
// Chrome may render the dashboard in desktop layout / with stale data.
// Immediately replace it with the clean root URL: a fresh navigation to
// / re-fetches everything with the new session cookie, and without the
// marker this can never loop.
if (typeof window !== 'undefined'
    && new URLSearchParams(window.location.search).get('login') === 'success') {
    window.location.replace('/');
}
// Separate pages: only one section visible at a time, chosen by hash.
function showPage() {
    const name = ['pairing', 'auto-send', 'admin'].includes(location.hash.slice(1))
        ? location.hash.slice(1) : 'pairing';
    document.querySelectorAll('.page').forEach((page) => {
        page.classList.toggle('active', page.id === 'page-' + name);
    });
    document.querySelectorAll('nav a[data-page]').forEach((link) => {
        link.classList.toggle('active', link.dataset.page === name);
    });
}
if (typeof window !== 'undefined' && document.querySelectorAll) {
    window.addEventListener('hashchange', showPage);
    showPage();
}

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
const groupSearch = document.getElementById('group-search');
const groupSearchEmpty = document.getElementById('group-search-empty');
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
    if (response.status === 401) {
        // Login session expired or was revoked: back to the login page.
        window.location.href = '/';
        throw new Error('Sesi login berakhir. Silakan login lagi.');
    }
    if (!response.ok) throw new Error(data.error || 'Permintaan gagal (HTTP ' + response.status + ').');
    return data;
}
async function loadUser() {
    try {
        const { user } = await request('/api/auth/me');
        const email = document.getElementById('user-email');
        const picture = document.getElementById('user-picture');
        if (email) email.textContent = user.email;
        if (picture && user.picture) {
            picture.src = user.picture;
            picture.style.display = 'block';
        }
    } catch (_) { /* request() already redirects to login on 401 */ }
}
document.getElementById('logout-button')?.addEventListener('click', async () => {
    try {
        await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    } finally {
        window.location.href = '/';
    }
});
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
let totalGroups = 0;
function filterGroups() {
    const query = (groupSearch?.value || '').trim().toLowerCase();
    let visible = 0;
    for (const option of groupList.querySelectorAll('.group-option')) {
        const name = option.dataset?.name || option.textContent.toLowerCase();
        const match = !query || name.includes(query);
        option.style.display = match ? '' : 'none';
        if (match) visible += 1;
    }
    if (groupSearchEmpty) {
        groupSearchEmpty.style.display = totalGroups && query && !visible ? 'block' : 'none';
    }
    if (groupCount && totalGroups) {
        const selected = selectedGroupIds().length;
        groupCount.textContent = query
            ? '(' + visible + ' dari ' + totalGroups + ' grup tampil, ' + selected + ' dipilih, maks. 5)'
            : '(' + totalGroups + ' grup ditemukan, ' + selected + ' dipilih, maks. 5)';
    }
}
groupSearch?.addEventListener('input', filterGroups);
function renderGroups(groups) {
    const selected = new Set(selectedGroupIds().length ? selectedGroupIds() : selectedGroups);
    totalGroups = groups.length;
    groupList.replaceChildren();
    if (!groups.length) {
        if (groupCount) groupCount.textContent = '(0 grup ditemukan, maks. 5 dipilih)';
        groupList.textContent = 'Grup belum ditemukan. Akun WhatsApp ini belum tergabung dalam grup mana pun.';
        return;
    }
    for (const group of groups) {
        const label = document.createElement('label');
        label.className = 'group-option';
        label.dataset = label.dataset || {};
        label.dataset.name = group.name.toLowerCase();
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
            filterGroups();
        });
        const name = document.createElement('span');
        name.textContent = group.name + ' (' + group.participants + ' anggota)';
        label.append(checkbox, name);
        groupList.append(label);
    }
    filterGroups();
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
function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function renderJob(job, feedback = '') {
    const startButton = document.getElementById('start-auto');
    const pauseButton = document.getElementById('pause-auto');
    if (!job) {
        autoStatus.innerHTML = '<strong>Belum ada jadwal.</strong> Pilih grup, isi pesan, lalu Simpan.';
        autoHistory.replaceChildren();
        if (startButton) startButton.disabled = true;
        if (pauseButton) pauseButton.disabled = true;
        return;
    }
    selectedGroups.clear();
    for (const id of job.groupIds || []) selectedGroups.add(id);
    for (const checkbox of groupList.querySelectorAll('input[type="checkbox"]')) checkbox.checked = selectedGroups.has(checkbox.value);
    filterGroups();
    autoMessage.value = job.text || '';
    autoInterval.value = String(job.intervalMs);
    const labels = {
        running: ['BERJALAN', 'status-running'],
        paused: ['PAUSED — tekan Start untuk jalan', 'status-paused'],
        stopped: ['BERHENTI', 'status-stopped'],
    };
    const [label, cls] = labels[job.status] || [String(job.status || '?').toUpperCase(), ''];
    const names = (job.groups || []).map((group) => escapeHtml(group.name)).join(', ');
    const lines = [
        '<span class="status-badge ' + cls + '">' + label + '</span>',
        '<div><b>Grup (' + (job.groupIds || []).length + '):</b> ' + names + '</div>',
        '<div><b>Jeda:</b> ' + formatDuration(job.intervalMs)
            + (job.nextRunAt ? ' · <b>Berikutnya:</b> ' + new Date(job.nextRunAt).toLocaleString('id-ID') : '')
            + (job.lastSentAt ? ' · <b>Terakhir kirim:</b> ' + new Date(job.lastSentAt).toLocaleString('id-ID') : '')
            + '</div>',
    ];
    if (feedback) lines.unshift('<div class="job-feedback">' + escapeHtml(feedback) + '</div>');
    autoStatus.innerHTML = lines.join('');
    if (startButton) startButton.disabled = job.status === 'running';
    if (pauseButton) pauseButton.disabled = job.status !== 'running';
    autoHistory.replaceChildren();
    for (const item of [...(job.history || [])].reverse().slice(0, 100)) {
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
async function autoAction(url, body = {}, feedback = '') {
    try {
        const data = await request(url, { method: 'POST', body: JSON.stringify(body) });
        renderJob(data.job, feedback);
    } catch (error) {
        // Errors must show on this page, not in the Pairing page error box.
        autoStatus.innerHTML = '<div class="job-feedback job-error">Gagal: ' + escapeHtml(error.message) + '</div>';
    }
}
const builtinList = document.getElementById('builtin-list');
const customList = document.getElementById('custom-list');
const commandsStatus = document.getElementById('commands-status');
const customTrigger = document.getElementById('custom-trigger');
const customDescription = document.getElementById('custom-description');
const customOutput = document.getElementById('custom-output');
const customEnabled = document.getElementById('custom-enabled');
const saveCustomButton = document.getElementById('save-custom');
const cancelCustomButton = document.getElementById('cancel-custom');
let editingCustomId = null;
let customCommands = [];

function renderBuiltins(builtins) {
    builtinList.replaceChildren();
    for (const command of builtins) {
        const label = document.createElement('label');
        label.className = 'group-option';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = command.name;
        checkbox.checked = command.enabled;
        const name = document.createElement('span');
        const badges = [command.adminOnly ? 'khusus admin' : '', command.groupOnly ? 'khusus grup' : '']
            .filter(Boolean).join(', ');
        name.textContent = '!' + command.name + ' — ' + (command.description || '')
            + (badges ? ' (' + badges + ')' : '');
        label.append(checkbox, name);
        builtinList.append(label);
    }
}
function resetCustomForm() {
    editingCustomId = null;
    customTrigger.value = '';
    customDescription.value = '';
    customOutput.value = '';
    customEnabled.checked = true;
    saveCustomButton.innerHTML = '<svg class="fa-icon" aria-hidden="true"><use href="/icons.svg#fa-plus"/></svg> Tambah';
    cancelCustomButton.style.display = 'none';
}
function renderCustomCommands(custom) {
    customCommands = custom;
    customList.replaceChildren();
    if (!custom.length) {
        customList.textContent = 'Belum ada custom command. Buat lewat form di bawah, contoh trigger !produk.';
        return;
    }
    for (const command of custom) {
        const row = document.createElement('div');
        row.className = 'custom-row';
        const info = document.createElement('span');
        info.className = 'grow';
        info.textContent = command.trigger + (command.enabled ? '' : ' (nonaktif)')
            + (command.description ? ' — ' + command.description : '');
        const editButton = document.createElement('button');
        editButton.type = 'button';
        editButton.className = 'secondary small-btn';
        editButton.innerHTML = '<svg class="fa-icon" aria-hidden="true"><use href="/icons.svg#fa-pen"/></svg> Edit';
        editButton.addEventListener('click', () => {
            editingCustomId = command.id;
            customTrigger.value = command.trigger;
            customDescription.value = command.description || '';
            customOutput.value = command.output;
            customEnabled.checked = command.enabled;
            saveCustomButton.innerHTML = '<svg class="fa-icon" aria-hidden="true"><use href="/icons.svg#fa-floppy-disk"/></svg> Simpan perubahan';
            cancelCustomButton.style.display = '';
            commandsStatus.textContent = 'Mengedit ' + command.trigger + '.';
        });
        const deleteButton = document.createElement('button');
        deleteButton.type = 'button';
        deleteButton.className = 'secondary small-btn';
        deleteButton.innerHTML = '<svg class="fa-icon" aria-hidden="true"><use href="/icons.svg#fa-trash"/></svg> Hapus';
        deleteButton.addEventListener('click', async () => {
            if (typeof confirm === 'function' && !confirm('Hapus custom command ' + command.trigger + '?')) return;
            try {
                await request('/api/commands/custom/' + encodeURIComponent(command.id), { method: 'DELETE' });
                if (editingCustomId === command.id) resetCustomForm();
                commandsStatus.textContent = 'Custom command ' + command.trigger + ' dihapus.';
                await loadCommands();
            } catch (error) { commandsStatus.textContent = error.message; }
        });
        row.append(info, editButton, deleteButton);
        customList.append(row);
    }
}
async function loadCommands() {
    try {
        const data = await request('/api/commands');
        renderBuiltins(data.builtins || []);
        renderCustomCommands(data.custom || []);
    } catch (error) {
        commandsStatus.textContent = 'Gagal memuat pengaturan command: ' + error.message;
    }
}
document.getElementById('save-builtins').addEventListener('click', async () => {
    const enabled = {};
    for (const checkbox of builtinList.querySelectorAll('input[type="checkbox"]')) {
        enabled[checkbox.value] = checkbox.checked;
    }
    try {
        const data = await request('/api/commands/builtins', {
            method: 'PUT',
            body: JSON.stringify({ enabled }),
        });
        renderBuiltins(data.builtins || []);
        commandsStatus.textContent = 'Filter command disimpan. Berlaku langsung untuk sesi WhatsApp-mu.';
    } catch (error) { commandsStatus.textContent = error.message; }
});
saveCustomButton.addEventListener('click', async () => {
    const body = {
        trigger: customTrigger.value.trim(),
        description: customDescription.value.trim(),
        output: customOutput.value.trim(),
        enabled: customEnabled.checked,
    };
    try {
        const data = editingCustomId
            ? await request('/api/commands/custom/' + encodeURIComponent(editingCustomId), {
                method: 'PUT', body: JSON.stringify(body),
            })
            : await request('/api/commands/custom', {
                method: 'POST', body: JSON.stringify(body),
            });
        commandsStatus.textContent = 'Custom command ' + data.command.trigger + ' disimpan.';
        resetCustomForm();
        await loadCommands();
    } catch (error) { commandsStatus.textContent = error.message; }
});
cancelCustomButton.addEventListener('click', () => {
    resetCustomForm();
    commandsStatus.textContent = '';
});
refreshGroupsButton.addEventListener('click', () => loadGroups(true));
document.getElementById('save-auto').addEventListener('click', async () => {
    await autoAction('/api/auto-send', {
        groupIds: selectedGroupIds(),
        text: autoMessage.value,
        intervalMs: Number(autoInterval.value),
    }, 'Tersimpan.');
});
document.getElementById('start-auto').addEventListener('click', () => autoAction('/api/auto-send/start', {}, 'Jadwal jalan. Pesan pertama dikirim sekarang.'));
document.getElementById('pause-auto').addEventListener('click', () => autoAction('/api/auto-send/pause', {}, 'Jadwal di-pause.'));
document.getElementById('stop-auto').addEventListener('click', () => autoAction('/api/auto-send/stop', {}, 'Jadwal berhenti.'));
loadUser();
loadJob();
loadCommands();


// Start polling only after all UI state and group-loading handlers are initialized.
refresh();
setInterval(refresh, 2500);
