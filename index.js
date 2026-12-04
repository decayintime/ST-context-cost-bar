(() => {
  const EXT_KEY = 'context_cost_bar';
  const LOG_STORE_KEY = 'ccb_usage_logs_v1';
  const OR_CACHE_KEY = 'ccb_openrouter_prices_v1';
  const OR_TTL_MS = 24 * 60 * 60 * 1000;

  // Fallback official list prices ($ per 1M tokens)
  const FALLBACK_RATES = {
    'glm-5.4': { input: 1.40, cached: 0.26, output: 4.40 },
    'glm-5.3-flash': { input: 0.15, cached: 0.03, output: 0.50 },
    'glm-5.3-flashx': { input: 0.37, cached: 0.075, output: 1.25 },
    'glm-5.3': { input: 1.40, cached: 0.26, output: 4.40 },
    'glm-5': { input: 1.00, cached: 0.20, output: 3.20 },
    'glm-4.7': { input: 0.60, cached: 0.11, output: 2.20 },
    'glm-4.5-air': { input: 0.20, cached: 0.03, output: 1.10 },
    'kimi-k3.1-pro': { input: 2.00, cached: 0.40, output: 10.00 },
    'deepseek-v4-flash': { input: 0.14, cached: 0.02, output: 0.28 },
    'deepseek-v4-pro': { input: 0.66, cached: 0.02, output: 1.98 },
    'claude-opus': { input: 5.00, cached: 0.50, output: 25.00 },
    'claude-sonnet': { input: 3.00, cached: 0.30, output: 15.00 },
    'gemini-3.8-flash': { input: 0.15, cached: 0.03, output: 0.60 },
  };

  const DEFAULT_SETTINGS = {
    inputRate: 1.40,
    cachedRate: 0.26,
    outputRate: 4.40,
    idrRate: 18420,
    contextOverride: 0,
    warnPct: 75,
    dangerPct: 90,
    customModelRates: {}, // { normalizedModelName: { input, cached, output } }
  };

  let lastPromptMessages = [];
  let lastKnownContextTokens = 0;
  let activeModelName = 'unknown';
  let activeRateSource = 'Default';
  let openRouterCatalog = {};
  let pendingTurn = null;
  let usageLogs = [];

  function getCtx() {
    return SillyTavern.getContext();
  }

  function getSettings() {
    const ctx = getCtx();
    if (!ctx.extensionSettings[EXT_KEY]) {
      ctx.extensionSettings[EXT_KEY] = { ...DEFAULT_SETTINGS, customModelRates: {} };
    }
    const merged = Object.assign({}, DEFAULT_SETTINGS, ctx.extensionSettings[EXT_KEY]);
    if (!merged.customModelRates) merged.customModelRates = {};
    return merged;
  }

  function saveSettings(updated) {
    const ctx = getCtx();
    ctx.extensionSettings[EXT_KEY] = { ...getSettings(), ...updated };
    ctx.saveSettingsDebounced?.();
  }

  function getLocalForage() {
    return SillyTavern.libs?.localforage || null;
  }

  async function storageGet(key, fallback) {
    const lf = getLocalForage();
    if (lf) {
      const val = await lf.getItem(key);
      return val ?? fallback;
    }
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  async function storageSet(key, val) {
    const lf = getLocalForage();
    if (lf) await lf.setItem(key, val);
    else localStorage.setItem(key, JSON.stringify(val));
  }

  async function loadLogs() {
    const saved = await storageGet(LOG_STORE_KEY, []);
    usageLogs = Array.isArray(saved) ? saved : [];
  }

  async function persistLogs() {
    if (usageLogs.length > 2000) usageLogs = usageLogs.slice(-2000);
    await storageSet(LOG_STORE_KEY, usageLogs);
  }

  // Normalize model strings like "z-ai/glm-5-4" or "Custom - glm-5-4" -> "glm-5.4"
  function normalizeModel(name) {
    if (!name) return '';
    return String(name)
      .toLowerCase()
      .replace(/^.*\//, '')              // strip provider prefix
      .replace(/^custom\s*-\s*/, '')     // strip "Custom - "
      .replace(/(\d)-(\d)/g, '$1.$2')    // glm-5-4 -> glm-5.4
      .trim();
  }

  function detectActiveModel() {
    const ctx = getCtx();
    const ccs = ctx.chatCompletionSettings || {};

    const candidates = [
      typeof ctx.getChatCompletionModel === 'function' ? ctx.getChatCompletionModel() : '',
      ccs.custom_model_id,
      ccs.openrouter_model,
      ccs.openai_model,
      ccs.claude_model,
      ccs.google_model,
      document.getElementById('custom_model_id')?.value,
      document.getElementById('model_custom_select')?.value,
    ];

    for (const c of candidates) {
      if (c && String(c).trim()) return String(c).trim();
    }
    return 'unknown';
  }

  async function loadOpenRouterPricing() {
    const cached = await storageGet(OR_CACHE_KEY, null);
    if (cached && cached.ts && Date.now() - cached.ts < OR_TTL_MS && cached.models) {
      openRouterCatalog = cached.models;
      return;
    }

    try {
      const res = await fetch('https://openrouter.ai/api/v1/models');
      if (!res.ok) return;
      const json = await res.json();
      const map = {};

      for (const m of json.data || []) {
        if (!m.id || !m.pricing) continue;
        const input = parseFloat(m.pricing.prompt) * 1_000_000;
        const output = parseFloat(m.pricing.completion) * 1_000_000;
        const cachedIn = m.pricing.input_cache_read
          ? parseFloat(m.pricing.input_cache_read) * 1_000_000
          : +(input * 0.2).toFixed(4);

        if (!Number.isNaN(input) && !Number.isNaN(output)) {
          const norm = normalizeModel(m.id);
          map[norm] = {
            input: +input.toFixed(4),
            cached: +cachedIn.toFixed(4),
            output: +output.toFixed(4),
          };
        }
      }

      openRouterCatalog = map;
      await storageSet(OR_CACHE_KEY, { ts: Date.now(), models: map });
    } catch {
      // Offline or blocked: silently rely on FALLBACK_RATES
    }
  }

  function lookupRatesForModel(rawModel) {
    const norm = normalizeModel(rawModel);
    const s = getSettings();

    // 1. User's custom saved rate for this model
    if (norm && s.customModelRates[norm]) {
      return { ...s.customModelRates[norm], source: 'Custom' };
    }

    // 2. Live OpenRouter catalog (exact or longest substring match)
    if (norm && openRouterCatalog[norm]) {
      return { ...openRouterCatalog[norm], source: 'Auto (OR)' };
    }
    if (norm) {
      const orKeys = Object.keys(openRouterCatalog).sort((a, b) => b.length - a.length);
      for (const k of orKeys) {
        if (norm.includes(k) || k.includes(norm)) {
          return { ...openRouterCatalog[k], source: 'Auto (OR)' };
        }
      }
    }

    // 3. Built-in fallback table
    if (norm) {
      const fbKeys = Object.keys(FALLBACK_RATES).sort((a, b) => b.length - a.length);
      for (const k of fbKeys) {
        if (norm.includes(k)) {
          return { ...FALLBACK_RATES[k], source: 'Auto' };
        }
      }
    }

    return {
      input: Number(s.inputRate || 0),
      cached: Number(s.cachedRate || 0),
      output: Number(s.outputRate || 0),
      source: 'Manual',
    };
  }

  function syncModelAndRates(forceModel = null) {
    const detected = forceModel || detectActiveModel();
    activeModelName = detected;
    const rate = lookupRatesForModel(detected);
    activeRateSource = rate.source;

    saveSettings({
      inputRate: rate.input,
      cachedRate: rate.cached,
      outputRate: rate.output,
    });

    const elIn = document.getElementById('ccb-in-rate');
    const elCache = document.getElementById('ccb-cache-rate');
    const elOut = document.getElementById('ccb-out-rate');
    const elModel = document.getElementById('ccb-model-label');

    if (elIn) elIn.value = rate.input;
    if (elCache) elCache.value = rate.cached;
    if (elOut) elOut.value = rate.output;
    if (elModel) elModel.textContent = `${detected} (${rate.source})`;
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
    const oaiCtx = Number(ctx.chatCompletionSettings?.openai_max_context);
    if (oaiCtx > 0) return oaiCtx;

    const domVal = Number(document.getElementById('openai_max_context')?.value);
    if (domVal > 0) return domVal;

    const ctxFnVal = typeof ctx.maxContext === 'function' ? Number(ctx.maxContext()) : Number(ctx.maxContext);
    return ctxFnVal > 0 ? ctxFnVal : 32768;
  }

  function getTodayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function formatK(num) {
    if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
    return String(num);
  }

  function formatUsd(val) {
    if (val > 0 && val < 0.01) return `$${val.toFixed(4)}`;
    return `$${val.toFixed(3)}`;
  }

  function formatIdr(usdVal) {
    const rate = Number(getSettings().idrRate || 18420);
    const rp = usdVal * rate;
    return `Rp${rp.toLocaleString('id-ID', { minimumFractionDigits: 0, maximumFractionDigits: rp < 1000 ? 2 : 0 })}`;
  }

  function formatDual(usdVal) {
    return `${formatUsd(usdVal)} · ${formatIdr(usdVal)}`;
  }

  function calcCostUsd(uncachedIn, cachedIn, outTokens) {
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
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-size:11px;color:#94a3b8;">
          <span id="ccb-model-label" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Model: —</span>
          <button type="button" class="ccb-btn" id="ccb-reset-model-btn" style="padding:2px 6px;font-size:10px;">Auto Rate</button>
        </div>

        <div class="ccb-grid">
          <div class="ccb-stat">
            <div class="ccb-stat-label">Last Turn</div>
            <div class="ccb-stat-val" id="ccb-stat-last" style="font-size:11px;">$0.000 · Rp0</div>
            <div class="ccb-stat-sub" id="ccb-stat-last-tok">0 in / 0 out</div>
          </div>
          <div class="ccb-stat">
            <div class="ccb-stat-label">This Chat</div>
            <div class="ccb-stat-val" id="ccb-stat-chat" style="font-size:11px;">$0.000 · Rp0</div>
            <div class="ccb-stat-sub" id="ccb-stat-chat-turns">0 turns</div>
          </div>
          <div class="ccb-stat">
            <div class="ccb-stat-label">Today</div>
            <div class="ccb-stat-val" id="ccb-stat-today" style="font-size:11px;">$0.000 · Rp0</div>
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
            <label>USD → IDR</label>
            <input type="number" step="100" min="1" id="ccb-idr-rate" value="${s.idrRate}">
          </div>
          <div class="ccb-field" style="grid-column: span 2;">
            <label>Context Limit (0 = auto from preset)</label>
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
            <span id="ccb-cost-text">$0.000 · Rp0</span>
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
      syncModelAndRates();
      updateContextBar();
      renderStats();
    });

    // Save custom override per-model when user edits any rate box
    const bindRateInput = (id, key) => {
      const el = document.getElementById(id);
      const handler = (e) => {
        const val = parseFloat(e.target.value) || 0;
        const curr = getSettings();
        const norm = normalizeModel(activeModelName);
        const updatedCustom = { ...curr.customModelRates };

        if (norm && norm !== 'unknown') {
          updatedCustom[norm] = {
            input: key === 'inputRate' ? val : Number(document.getElementById('ccb-in-rate').value || 0),
            cached: key === 'cachedRate' ? val : Number(document.getElementById('ccb-cache-rate').value || 0),
            output: key === 'outputRate' ? val : Number(document.getElementById('ccb-out-rate').value || 0),
          };
        }

        saveSettings({ [key]: val, customModelRates: updatedCustom });
        const elModel = document.getElementById('ccb-model-label');
        if (elModel) elModel.textContent = `${activeModelName} (Custom)`;
        renderStats();
      };
      el.addEventListener('input', handler);
      el.addEventListener('change', handler);
    };

    bindRateInput('ccb-in-rate', 'inputRate');
    bindRateInput('ccb-cache-rate', 'cachedRate');
    bindRateInput('ccb-out-rate', 'outputRate');

    const bindGeneralInput = (id, key) => {
      const el = document.getElementById(id);
      const handler = (e) => {
        saveSettings({ [key]: parseFloat(e.target.value) || 0 });
        updateContextBar();
        renderStats();
      };
      el.addEventListener('input', handler);
      el.addEventListener('change', handler);
    };

    bindGeneralInput('ccb-idr-rate', 'idrRate');
    bindGeneralInput('ccb-ctx-override', 'contextOverride');

    // Clear custom override for current model and re-pull auto rate
    document.getElementById('ccb-reset-model-btn').addEventListener('click', () => {
      const curr = getSettings();
      const norm = normalizeModel(activeModelName);
      const updatedCustom = { ...curr.customModelRates };
      delete updatedCustom[norm];
      saveSettings({ customModelRates: updatedCustom });
      syncModelAndRates();
      renderStats();
    });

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

    if (used !== null) {
      lastKnownContextTokens = used;
    } else if (lastKnownContextTokens > 0) {
      used = lastKnownContextTokens;
    } else {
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
    if (costText) costText.textContent = formatDual(todayCost);

    const elLast = document.getElementById('ccb-stat-last');
    if (elLast) {
      elLast.textContent = lastLog ? formatDual(lastLog.cost) : formatDual(0);
      document.getElementById('ccb-stat-last-tok').textContent = lastLog
        ? `${formatK(lastLog.inputTokens)} in / ${formatK(lastLog.outputTokens)} out`
        : '0 in / 0 out';
      document.getElementById('ccb-stat-chat').textContent = formatDual(chatCost);
      document.getElementById('ccb-stat-chat-turns').textContent = `${chatLogs.length} turns`;
      document.getElementById('ccb-stat-today').textContent = formatDual(todayCost);
      document.getElementById('ccb-stat-cache-rate').textContent =
        totalInToday > 0 ? `Avg cache: ${avgCachePct}%` : 'Cache: —';
    }
  }

  async function onPromptReady(eventData) {
    if (!eventData || eventData.dryRun || !Array.isArray(eventData.chat)) return;

    syncModelAndRates(eventData.model || null);

    const currentMsgs = eventData.chat.map(m => `${m.role}:${flattenContent(m.content)}`);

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
      model: activeModelName,
      inputTokens,
      cachedTokens: isHit ? cachedTokens : 0,
      uncachedTokens: isHit ? Math.max(0, inputTokens - cachedTokens) : inputTokens,
    };
  }

  async function onMessageReceived(messageIndex) {
    const ctx = getCtx();
    const msg = ctx.chat?.[messageIndex];
    if (!msg || msg.is_user) return;

    const outputTokens = msg.extra?.token_count
      ? Number(msg.extra.token_count)
      : await countTokensSafe(msg.mes || '');

    if (pendingTurn) {
      const cost = calcCostUsd(pendingTurn.uncachedTokens, pendingTurn.cachedTokens, outputTokens);
      const totalAfterReply = pendingTurn.inputTokens + outputTokens;

      usageLogs.push({
        ...pendingTurn,
        outputTokens,
        cost,
      });
      pendingTurn = null;
      await persistLogs();
      updateContextBar(totalAfterReply);
    }

    renderStats();
  }

  async function init() {
    await Promise.all([loadLogs(), loadOpenRouterPricing()]);
    mountUI();
    syncModelAndRates();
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
      lastKnownContextTokens = 0;
      pendingTurn = null;
      setCacheBadge('idle');
      syncModelAndRates();
      updateContextBar();
      renderStats();
    });

    eventSource.on(events.MESSAGE_DELETED, () => {
      lastKnownContextTokens = 0;
      updateContextBar();
    });

    eventSource.on(events.SETTINGS_UPDATED, () => {
      syncModelAndRates();
      updateContextBar();
    });
  }

  jQuery(() => {
    setTimeout(init, 600);
  });
})();
