(() => {
  const EXT_KEY = 'context_cost_bar';
  const LOG_STORE_KEY = 'ccb_usage_logs_v1';

  const DEFAULT_SETTINGS = {
    inputRate: 0.50,      // $ per 1M uncached input tokens
    cachedRate: 0.05,     // $ per 1M cached input tokens
    outputRate: 1.50,     // $ per 1M output tokens
    contextOverride: 0,   // 0 = auto-detect from SillyTavern maxContext
    warnPct: 75,
    dangerPct: 90,
  };

  let lastPromptMessages = [];
  let pendingTurn = null;
  let usageLogs = [];

  function getCtx() {
    return SillyTavern.getContext();
  }

  function getSettings() {
    const ctx = getCtx();
    if (!ctx.extensionSettings[EXT_KEY]) {
      ctx.extensionSettings[EXT_KEY] = { ...DEFAULT_SETTINGS };
    }
    return Object.assign(DEFAULT_SETTINGS, ctx.extensionSettings[EXT_KEY]);
  }

  function saveSettings() {
    const ctx = getCtx();
    ctx.extensionSettings[EXT_KEY] = { ...getSettings() };
    ctx.saveSettingsDebounced?.();
  }

  function getLocalForage() {
    return SillyTavern.libs?.localforage || null;
  }

  async function loadLogs() {
    const lf = getLocalForage();
    if (lf) {
      const saved = await lf.getItem(LOG_STORE_KEY);
      usageLogs = Array.isArray(saved) ? saved : [];
    } else {
      try {
        usageLogs = JSON.parse(localStorage.getItem(LOG_STORE_KEY) || '[]');
      } catch {
        usageLogs = [];
      }
    }
  }

  async function persistLogs() {
    // Keep the most recent 2,000 turns to stay fast on mobile
    if (usageLogs.length > 2000) {
      usageLogs = usageLogs.slice(-2000);
    }
    const lf = getLocalForage();
    if (lf) {
      await lf.setItem(LOG_STORE_KEY, usageLogs);
    } else {
      localStorage.setItem(LOG_STORE_KEY, JSON.stringify(usageLogs));
    }
  }

  function flattenContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map(p => (typeof p === 'string' ? p : p?.text || '')).join('\n');
    }
    return content ? String(content) : '';
  }

  async function countTokensSafe(text) {
    if (!text) return 0;
    const ctx = getCtx();
    try {
      if (typeof ctx.getTokenCountAsync === 'function') {
        return await ctx.getTokenCountAsync(text);
      }
    } catch {
      // Fallback below
    }
    return Math.ceil(text.length / 3.8);
  }

  function getMaxContext() {
    const s = getSettings();
    if (Number(s.contextOverride) > 0) return Number(s.contextOverride);
    const ctx = getCtx();
    return (
      Number(ctx.maxContext) ||
      Number(ctx.chatCompletionSettings?.openai_max_context) ||
      32768
    );
  }

  function getTodayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function formatK(num) {
    if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
    return String(num);
  }

  function formatCost(val) {
    if (val < 0.01 && val > 0) return `$${val.toFixed(4)}`;
    return `$${val.toFixed(3)}`;
  }

  function calcCost(uncachedIn, cachedIn, outTokens) {
    const s = getSettings();
    return (
      (uncachedIn / 1_000_000) * Number(s.inputRate || 0) +
      (cachedIn / 1_000_000) * Number(s.cachedRate || 0) +
      (outTokens / 1_000_000) * Number(s.outputRate || 0)
    );
  }

  function mountUI() {
    if (document.getElementById('ccb-wrapper')) return;

    const anchor = document.getElementById('send_form') || document.getElementById('form_sheld');
    if (!anchor) return;

    const s = getSettings();
    const wrapper = document.createElement('div');
    wrapper.id = 'ccb-wrapper';
    wrapper.innerHTML = `
      <div id="ccb-drawer">
        <div class="ccb-grid">
          <div class="ccb-stat">
            <div class="ccb-stat-label">Last Turn</div>
            <div class="ccb-stat-val" id="ccb-stat-last">$0.000</div>
            <div class="ccb-stat-sub" id="ccb-stat-last-tok">0 in / 0 out</div>
          </div>
          <div class="ccb-stat">
            <div class="ccb-stat-label">This Chat</div>
            <div class="ccb-stat-val" id="ccb-stat-chat">$0.000</div>
            <div class="ccb-stat-sub" id="ccb-stat-chat-turns">0 turns</div>
          </div>
          <div class="ccb-stat">
            <div class="ccb-stat-label">Today</div>
            <div class="ccb-stat-val" id="ccb-stat-today">$0.000</div>
            <div class="ccb-stat-sub" id="ccb-stat-cache-rate">Cache: —</div>
          </div>
        </div>

        <div class="ccb-rates">
          <div class="ccb-field">
            <label>Input ($ / 1M)</label>
            <input type="number" step="0.01" min="0" id="ccb-in-rate" value="${s.inputRate}">
          </div>
          <div class="ccb-field">
            <label>Cached In ($ / 1M)</label>
            <input type="number" step="0.01" min="0" id="ccb-cache-rate" value="${s.cachedRate}">
          </div>
          <div class="ccb-field">
            <label>Output ($ / 1M)</label>
            <input type="number" step="0.01" min="0" id="ccb-out-rate" value="${s.outputRate}">
          </div>
          <div class="ccb-field">
            <label>Context Limit (0 = auto)</label>
            <input type="number" step="1000" min="0" id="ccb-ctx-override" value="${s.contextOverride}">
          </div>
        </div>

        <div class="ccb-actions">
          <button type="button" class="ccb-btn" id="ccb-export-btn">Export JSON</button>
          <button type="button" class="ccb-btn danger" id="ccb-clear-today-btn">Reset Today</button>
        </div>
      </div>

      <div id="ccb-bar-trigger" title="Tap to toggle Cost & Cache Tracker">
        <div id="ccb-meta-row">
          <div class="ccb-meta-left">
            <span id="ccb-ctx-text">0 / 0 (0%)</span>
            <span id="ccb-cache-badge" class="ccb-badge idle">CACHE —</span>
          </div>
          <div class="ccb-meta-right">
            <span id="ccb-cost-text">Today: $0.000</span>
          </div>
        </div>
        <div id="ccb-track">
          <div id="ccb-fill"></div>
        </div>
      </div>
    `;

    anchor.parentNode.insertBefore(wrapper, anchor);

    document.getElementById('ccb-bar-trigger').addEventListener('click', () => {
      document.getElementById('ccb-drawer').classList.toggle('open');
      renderStats();
    });

    const bindInput = (id, key) => {
      document.getElementById(id).addEventListener('change', (e) => {
        const settings = getSettings();
        settings[key] = parseFloat(e.target.value) || 0;
        saveSettings();
        updateContextBar();
        renderStats();
      });
    };

    bindInput('ccb-in-rate', 'inputRate');
    bindInput('ccb-cache-rate', 'cachedRate');
    bindInput('ccb-out-rate', 'outputRate');
    bindInput('ccb-ctx-override', 'contextOverride');

    document.getElementById('ccb-clear-today-btn').addEventListener('click', async () => {
      const today = getTodayStr();
      usageLogs = usageLogs.filter(l => l.date !== today);
      await persistLogs();
      renderStats();
    });

    document.getElementById('ccb-export-btn').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(usageLogs, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `st-cost-logs-${getTodayStr()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  function updateContextBar(overrideTokens = null) {
    const fill = document.getElementById('ccb-fill');
    const txt = document.getElementById('ccb-ctx-text');
    if (!fill || !txt) return;

    const maxCtx = getMaxContext();
    let used = overrideTokens;

    if (used === null) {
      // Quick estimate from current chat messages when idle
      const ctx = getCtx();
      const chat = ctx.chat || [];
      used = chat.reduce((sum, m) => {
        if (m.extra?.token_count) return sum + Number(m.extra.token_count);
        return sum + Math.ceil((m.mes || '').length / 3.8);
      }, 0);
    }

    const pct = Math.min(100, Math.round((used / maxCtx) * 100));
    const s = getSettings();

    fill.style.width = `${pct}%`;
    fill.classList.remove('warn', 'danger');
    if (pct >= s.dangerPct) fill.classList.add('danger');
    else if (pct >= s.warnPct) fill.classList.add('warn');

    txt.textContent = `${formatK(used)} / ${formatK(maxCtx)} (${pct}%)`;
  }

  function setCacheBadge(status, pct = 0) {
    const badge = document.getElementById('ccb-cache-badge');
    if (!badge) return;
    badge.classList.remove('hit', 'miss', 'idle');

    if (status === 'hit') {
      badge.classList.add('hit');
      badge.textContent = `CACHE ${pct}%`;
    } else if (status === 'miss') {
      badge.classList.add('miss');
      badge.textContent = 'CACHE MISS';
    } else {
      badge.classList.add('idle');
      badge.textContent = 'CACHE —';
    }
  }

  function renderStats() {
    const ctx = getCtx();
    const chatId = ctx.getCurrentChatId?.() || 'unknown';
    const today = getTodayStr();

    const todayLogs = usageLogs.filter(l => l.date === today);
    const chatLogs = usageLogs.filter(l => l.chatId === chatId);
    const lastLog = usageLogs[usageLogs.length - 1];

    const sumCost = arr => arr.reduce((a, b) => a + (b.cost || 0), 0);
    const todayCost = sumCost(todayLogs);
    const chatCost = sumCost(chatLogs);

    const totalInToday = todayLogs.reduce((a, b) => a + (b.inputTokens || 0), 0);
    const totalCachedToday = todayLogs.reduce((a, b) => a + (b.cachedTokens || 0), 0);
    const avgCachePct = totalInToday > 0 ? Math.round((totalCachedToday / totalInToday) * 100) : 0;

    const costText = document.getElementById('ccb-cost-text');
    if (costText) costText.textContent = `Today: ${formatCost(todayCost)}`;

    const elLast = document.getElementById('ccb-stat-last');
    if (elLast) {
      elLast.textContent = lastLog ? formatCost(lastLog.cost) : '$0.000';
      document.getElementById('ccb-stat-last-tok').textContent = lastLog
        ? `${formatK(lastLog.inputTokens)} in / ${formatK(lastLog.outputTokens)} out`
        : '0 in / 0 out';
      document.getElementById('ccb-stat-chat').textContent = formatCost(chatCost);
      document.getElementById('ccb-stat-chat-turns').textContent = `${chatLogs.length} turns`;
      document.getElementById('ccb-stat-today').textContent = formatCost(todayCost);
      document.getElementById('ccb-stat-cache-rate').textContent =
        totalInToday > 0 ? `Avg cache: ${avgCachePct}%` : 'Cache: —';
    }
  }

  // Hook 1: Exact prompt assembly before API request (ignores dry runs)
  async function onPromptReady(eventData) {
    if (!eventData || eventData.dryRun || !Array.isArray(eventData.chat)) return;

    const currentMsgs = eventData.chat.map(m => `${m.role}:${flattenContent(m.content)}`);

    // Match longest unchanged message prefix against the previous turn
    let matchedCount = 0;
    const minLen = Math.min(lastPromptMessages.length, currentMsgs.length);
    while (matchedCount < minLen && lastPromptMessages[matchedCount] === currentMsgs[matchedCount]) {
      matchedCount++;
    }

    const fullText = currentMsgs.join('\n');
    const cachedText = currentMsgs.slice(0, matchedCount).join('\n');

    const [inputTokens, cachedTokens] = await Promise.all([
      countTokensSafe(fullText),
      countTokensSafe(cachedText),
    ]);

    const cachePct = inputTokens > 0 ? Math.round((cachedTokens / inputTokens) * 100) : 0;
    const isHit = lastPromptMessages.length > 0 && cachedTokens > 500;

    setCacheBadge(lastPromptMessages.length === 0 ? 'idle' : isHit ? 'hit' : 'miss', cachePct);
    updateContextBar(inputTokens);

    lastPromptMessages = currentMsgs;
    pendingTurn = {
      timestamp: Date.now(),
      date: getTodayStr(),
      chatId: getCtx().getCurrentChatId?.() || 'unknown',
      inputTokens,
      cachedTokens: isHit ? cachedTokens : 0,
      uncachedTokens: isHit ? Math.max(0, inputTokens - cachedTokens) : inputTokens,
    };
  }

  // Hook 2: AI reply received -> count output tokens & log spend
  async function onMessageReceived(messageIndex) {
    const ctx = getCtx();
    const msg = ctx.chat?.[messageIndex];
    if (!msg || msg.is_user) return;

    const outputTokens = msg.extra?.token_count
      ? Number(msg.extra.token_count)
      : await countTokensSafe(msg.mes || '');

    if (pendingTurn) {
      const cost = calcCost(pendingTurn.uncachedTokens, pendingTurn.cachedTokens, outputTokens);
      usageLogs.push({
        ...pendingTurn,
        outputTokens,
        cost,
      });
      pendingTurn = null;
      await persistLogs();
    }

    renderStats();
    updateContextBar();
  }

  async function init() {
    await loadLogs();
    mountUI();
    updateContextBar();
    renderStats();

    const ctx = getCtx();
    const { eventSource } = ctx;
    const events = ctx.eventTypes || ctx.event_types;

    if (!eventSource || !events) return;

    eventSource.on(events.CHAT_COMPLETION_PROMPT_READY, onPromptReady);
    eventSource.on(events.MESSAGE_RECEIVED, onMessageReceived);

    eventSource.on(events.CHAT_CHANGED, () => {
      lastPromptMessages = [];
      pendingTurn = null;
      setCacheBadge('idle');
      updateContextBar();
      renderStats();
    });

    eventSource.on(events.MESSAGE_DELETED, () => updateContextBar());
    eventSource.on(events.MESSAGE_EDITED, () => updateContextBar());
  }

  jQuery(() => {
    // Wait briefly so SillyTavern's main UI finishes mounting
    setTimeout(init, 600);
  });
})();
