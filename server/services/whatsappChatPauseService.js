const PAUSE_MINUTES = 120;
const OUTGOING_MARK_TTL_MS = 60 * 1000;
const pausedChats = new Map();
const botOutgoingMessages = new Map();

function buildKey(chatId, empresaId) {
    const rawChat = String(chatId || '').trim().toLowerCase();
    const chat = /^\d+$/.test(rawChat) ? `${rawChat}@c.us` : rawChat;
    const tenant = Number(empresaId) || 0;
    return chat ? `${tenant}:${chat}` : '';
}

function normalizeText(text) {
    return String(text || '').trim().replace(/\s+/g, ' ');
}

function cleanup(now = Date.now()) {
    for (const [key, expiresAt] of pausedChats.entries()) {
        if (expiresAt <= now) pausedChats.delete(key);
    }
    for (const [key, items] of botOutgoingMessages.entries()) {
        const active = items.filter((item) => item.expiresAt > now);
        if (active.length) botOutgoingMessages.set(key, active);
        else botOutgoingMessages.delete(key);
    }
}

function pauseChat(chatId, empresaId, minutes = PAUSE_MINUTES) {
    cleanup();
    const key = buildKey(chatId, empresaId);
    if (!key) return;
    pausedChats.set(key, Date.now() + (Math.max(1, Number(minutes) || PAUSE_MINUTES) * 60 * 1000));
}

function resumeChat(chatId, empresaId) {
    pausedChats.delete(buildKey(chatId, empresaId));
}

function isPaused(chatId, empresaId) {
    cleanup();
    const key = buildKey(chatId, empresaId);
    const expiresAt = pausedChats.get(key);
    if (!expiresAt) return false;
    if (expiresAt <= Date.now()) {
        pausedChats.delete(key);
        return false;
    }
    return true;
}

function markBotOutgoingMessage(chatId, empresaId, text) {
    cleanup();
    const key = buildKey(chatId, empresaId);
    const body = normalizeText(text);
    if (!key || !body) return;
    const items = botOutgoingMessages.get(key) || [];
    items.push({ body, expiresAt: Date.now() + OUTGOING_MARK_TTL_MS });
    botOutgoingMessages.set(key, items);
}

function consumeBotOutgoingMessage(chatId, empresaId, text) {
    cleanup();
    const key = buildKey(chatId, empresaId);
    const body = normalizeText(text);
    const items = botOutgoingMessages.get(key) || [];
    const index = items.findIndex((item) => item.body === body);
    if (index < 0) return false;
    items.splice(index, 1);
    if (items.length) botOutgoingMessages.set(key, items);
    else botOutgoingMessages.delete(key);
    return true;
}

function clearForTests() {
    pausedChats.clear();
    botOutgoingMessages.clear();
}

module.exports = {
    pauseChat,
    resumeChat,
    isPaused,
    markBotOutgoingMessage,
    consumeBotOutgoingMessage,
    clearForTests,
};
