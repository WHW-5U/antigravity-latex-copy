(() => {
  'use strict';

  const STORAGE_KEY = 'ag_latex_copy_prefs_v1';
  const POLL_MS = 2500;

  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    (typeof window.location?.search === 'string' ? window.location.search : '');
  const initialParams = new URLSearchParams(rawSearch);

  const state = {
    payload: null,
    lastSignature: '',
    lastPolledConvId: '',
    activeTab: 'chat', // 'chat' | 'artifacts'
    selectedConvId: 'auto',
    copyFormat: 'raw', // 'raw' | 'auto' | 'inline' | 'block' | 'latex'
    filterType: 'all', // 'all' | 'display' | 'inline'
    showSource: false,
    newestFirst: true,
    includeUser: false,
    searchQuery: '',
    pollTimer: null,
    inFlight: false,
    toastTimer: null,
  };

  function loadPrefs() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (['raw', 'auto', 'inline', 'block', 'latex'].includes(saved.copyFormat)) {
        state.copyFormat = saved.copyFormat;
      }
      if (['all', 'display', 'inline'].includes(saved.filterType)) {
        state.filterType = saved.filterType;
      }
      if (typeof saved.showSource === 'boolean') state.showSource = saved.showSource;
      if (typeof saved.newestFirst === 'boolean') state.newestFirst = saved.newestFirst;
      if (typeof saved.includeUser === 'boolean') state.includeUser = saved.includeUser;
    } catch {
      // Sandboxed iframes may restrict localStorage
    }
  }

  function savePrefs() {
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          copyFormat: state.copyFormat,
          filterType: state.filterType,
          showSource: state.showSource,
          newestFirst: state.newestFirst,
          includeUser: state.includeUser,
        }),
      );
    } catch {
      // Ignore storage errors
    }
  }

  function getHostConversationId() {
    const fromSidecar =
      window.sidecar && typeof window.sidecar.conversationId === 'string'
        ? window.sidecar.conversationId.trim()
        : '';
    if (fromSidecar) return fromSidecar;
    return (
      initialParams.get('conversationId')?.trim() ||
      initialParams.get('conversation_id')?.trim() ||
      ''
    );
  }

  function buildRelativePath(pathname, params = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && String(v).length > 0) {
        qs.set(k, String(v));
      }
    }
    const queryStr = qs.toString();
    return queryStr ? `${pathname}?${queryStr}` : pathname;
  }

  async function sidecarGetJson(pathname, params = {}) {
    const relPath = buildRelativePath(pathname, params);
    const fetcher =
      window.sidecar && typeof window.sidecar.fetch === 'function'
        ? window.sidecar.fetch.bind(window.sidecar)
        : window.fetch.bind(window);
    const res = await fetcher(relPath, { method: 'GET' });
    if (!res.ok) {
      throw new Error(`${pathname} HTTP ${res.status}`);
    }
    return res.json();
  }

  function detectAndApplyTheme() {
    const root = document.documentElement;
    let nextTheme = '';
    if (root.classList.contains('dark') || document.body?.classList.contains('dark')) {
      nextTheme = 'dark';
    } else if (root.classList.contains('light') || document.body?.classList.contains('light')) {
      nextTheme = 'light';
    } else {
      try {
        const hostBg = getComputedStyle(root).getPropertyValue('--background').trim();
        const rgbMatch = hostBg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (rgbMatch) {
          const lum =
            0.299 * Number(rgbMatch[1]) +
            0.587 * Number(rgbMatch[2]) +
            0.114 * Number(rgbMatch[3]);
          nextTheme = lum < 128 ? 'dark' : 'light';
        }
      } catch {
        // ignore
      }
      if (!nextTheme) {
        const prefersDark =
          window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        nextTheme = prefersDark ? 'dark' : 'light';
      }
    }
    // Only mutate DOM attribute when value actually changes to avoid feedback loops
    if (root.getAttribute('data-theme') !== nextTheme) {
      root.setAttribute('data-theme', nextTheme);
    }
  }

  function formatLatexForCopy(formula, formatMode) {
    const clean = (formula.latex || '').trim();
    if (!clean) return '';

    switch (formatMode) {
      case 'raw':
        return clean;
      case 'inline':
        return `$${clean}$`;
      case 'block':
        return `$$\n${clean}\n$$`;
      case 'latex':
        return formula.display ? `\\[\n${clean}\n\\]` : `\\(${clean}\\)`;
      case 'auto':
      default:
        if (formula.delimiter === 'env') return clean;
        return formula.display ? `$$\n${clean}\n$$` : `$${clean}$`;
    }
  }

  async function copyToClipboard(text) {
    if (!text) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall through to execCommand fallback
    }

    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      textarea.style.top = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }

  function showToast(message) {
    const toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = message;
    toast.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 1800);
  }

  function setStatus(mode, label) {
    const pill = document.getElementById('live-status');
    if (!pill) return;
    pill.className = `status-pill status-${mode}`;
    const labelEl = pill.querySelector('.status-label');
    if (labelEl) labelEl.textContent = label;
  }

  function renderMathInto(container, latex, displayMode) {
    if (window.katex && typeof window.katex.render === 'function') {
      try {
        window.katex.render(latex, container, {
          displayMode: Boolean(displayMode),
          throwOnError: false,
          strict: false,
          trust: false,
        });
        return;
      } catch {
        // fallback below
      }
    }
    const pre = document.createElement('div');
    pre.className = 'formula-fallback';
    pre.textContent = latex;
    container.appendChild(pre);
  }

  function matchesFilters(formula) {
    if (state.activeTab === 'chat' && !state.includeUser && formula.role === 'user') {
      return false;
    }
    if (state.filterType === 'display' && !formula.display) return false;
    if (state.filterType === 'inline' && formula.display) return false;

    const q = state.searchQuery.trim().toLowerCase();
    if (q) {
      const hay = `${formula.latex || ''} ${formula.context || ''} ${formula.sourceFile || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function createFormulaCard(formula) {
    const card = document.createElement('div');
    card.className = 'formula-card';
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');
    card.setAttribute('aria-label', `点击复制公式：${formula.latex}`);

    const meta = document.createElement('div');
    meta.className = 'card-meta';

    const badges = document.createElement('div');
    badges.className = 'card-badges';

    const typeTag = document.createElement('span');
    typeTag.className = `tag ${formula.display ? 'tag-display' : ''}`;
    typeTag.textContent = formula.display ? '块级' : '行内';
    badges.appendChild(typeTag);

    if (formula.role === 'user') {
      const roleTag = document.createElement('span');
      roleTag.className = 'tag tag-user';
      roleTag.textContent = '提问';
      badges.appendChild(roleTag);
    }

    const hint = document.createElement('span');
    hint.className = 'copy-hint';
    hint.textContent = '点击复制';

    meta.appendChild(badges);
    meta.appendChild(hint);
    card.appendChild(meta);

    const renderBox = document.createElement('div');
    renderBox.className = 'formula-render';
    renderMathInto(renderBox, formula.latex, formula.display);
    card.appendChild(renderBox);

    if (state.showSource) {
      const src = document.createElement('div');
      src.className = 'formula-source';
      src.textContent = formatLatexForCopy(formula, state.copyFormat);
      card.appendChild(src);
    }

    if (formula.context) {
      const ctx = document.createElement('div');
      ctx.className = 'formula-context';
      ctx.textContent = formula.context;
      ctx.title = formula.context;
      card.appendChild(ctx);
    }

    const triggerCopy = async () => {
      const text = formatLatexForCopy(formula, state.copyFormat);
      const ok = await copyToClipboard(text);
      if (ok) {
        card.classList.add('copied');
        hint.textContent = '✓ 已复制';
        const preview = text.replace(/\s+/g, ' ');
        const short = preview.length > 44 ? `${preview.slice(0, 44)}…` : preview;
        showToast(`已复制：${short}`);
        setTimeout(() => {
          card.classList.remove('copied');
          hint.textContent = '点击复制';
        }, 1400);
      } else {
        showToast('复制失败，请检查剪贴板权限');
      }
    };

    card.addEventListener('click', triggerCopy);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        triggerCopy();
      }
    });

    return card;
  }

  function getVisibleFormulas() {
    if (!state.payload) return [];
    if (state.activeTab === 'artifacts') {
      const all = [];
      for (const art of state.payload.artifacts || []) {
        for (const f of art.formulas || []) {
          if (matchesFilters(f)) all.push(f);
        }
      }
      return all;
    }
    return (state.payload.formulas || []).filter(matchesFilters);
  }

  function updateConversationDropdown() {
    const select = document.getElementById('conv-select');
    if (!select || !state.payload) return;

    const hostConv = getHostConversationId();
    const list = state.payload.conversations || [];
    const currentValue = state.selectedConvId;

    select.innerHTML = '';

    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = hostConv
      ? `自动跟随当前对话 (${state.payload.title || hostConv.slice(0, 8)})`
      : `自动跟随最新对话 (${state.payload.title || '无'})`;
    select.appendChild(autoOpt);

    for (const c of list) {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = `${c.title} (${c.id.slice(0, 6)})`;
      select.appendChild(opt);
    }

    select.value = currentValue;
    if (select.value !== currentValue) {
      select.value = 'auto';
    }
  }

  function renderEmpty(container, titleText, descText) {
    container.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'empty-state';
    box.innerHTML = `<div class="empty-symbol">∑</div>`;
    const h = document.createElement('p');
    h.className = 'empty-title';
    h.textContent = titleText;
    const p = document.createElement('p');
    p.className = 'empty-desc';
    p.textContent = descText;
    box.appendChild(h);
    box.appendChild(p);
    container.appendChild(box);
  }

  function render() {
    const content = document.getElementById('content');
    const badgeChat = document.getElementById('badge-chat');
    const badgeArtifacts = document.getElementById('badge-artifacts');
    if (!content) return;

    const payload = state.payload;
    if (!payload) return;

    const chatCount = state.includeUser
      ? (payload.stats?.total ?? 0)
      : (payload.stats?.assistant ?? 0);
    if (badgeChat) badgeChat.textContent = String(chatCount);
    if (badgeArtifacts) badgeArtifacts.textContent = String(payload.stats?.artifacts ?? 0);

    updateConversationDropdown();
    content.innerHTML = '';

    if (state.activeTab === 'artifacts') {
      const artifacts = payload.artifacts || [];
      let renderedAny = false;

      for (const art of artifacts) {
        const filtered = (art.formulas || []).filter(matchesFilters);
        if (filtered.length === 0) continue;
        renderedAny = true;

        const group = document.createElement('section');
        group.className = 'turn-group';

        const header = document.createElement('div');
        header.className = 'turn-header';

        const title = document.createElement('div');
        title.className = 'turn-title';
        title.textContent = `📄 ${art.filename} (${filtered.length})`;
        title.title = art.filename;

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'turn-copy-btn';
        copyBtn.textContent = '复制本文件';
        copyBtn.addEventListener('click', async () => {
          const joined = filtered.map((f) => formatLatexForCopy(f, state.copyFormat)).join('\n\n');
          if (await copyToClipboard(joined)) {
            showToast(`已复制 ${art.filename} 中的 ${filtered.length} 个公式`);
          }
        });

        header.appendChild(title);
        header.appendChild(copyBtn);
        group.appendChild(header);

        const list = document.createElement('div');
        list.className = 'formula-list';
        for (const f of filtered) {
          list.appendChild(createFormulaCard(f));
        }
        group.appendChild(list);
        content.appendChild(group);
      }

      if (!renderedAny) {
        renderEmpty(content, '暂无 Markdown 文档公式', '当前对话中生成包含数学公式的 Markdown 文档后，会在这里自动显示。');
      }
      return;
    }

    // Chat tab
    const turns = [...(payload.turns || [])];
    if (state.newestFirst) turns.reverse();

    let renderedAny = false;
    for (const turn of turns) {
      const filtered = (turn.formulas || []).filter(matchesFilters);
      if (filtered.length === 0) continue;
      renderedAny = true;

      const group = document.createElement('section');
      group.className = 'turn-group';

      const header = document.createElement('div');
      header.className = 'turn-header';

      const title = document.createElement('div');
      const promptLabel = turn.prompt
        ? `#${turn.turnNumber} · ${turn.prompt.slice(0, 34)}${turn.prompt.length > 34 ? '…' : ''}`
        : `第 ${turn.turnNumber} 轮回复`;
      title.className = 'turn-title';
      title.textContent = `${promptLabel} (${filtered.length})`;
      title.title = turn.prompt || promptLabel;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'turn-copy-btn';
      copyBtn.textContent = '复制本轮';
      copyBtn.addEventListener('click', async () => {
        const joined = filtered.map((f) => formatLatexForCopy(f, state.copyFormat)).join('\n\n');
        if (await copyToClipboard(joined)) {
          showToast(`已复制第 ${turn.turnNumber} 轮的 ${filtered.length} 个公式`);
        }
      });

      header.appendChild(title);
      header.appendChild(copyBtn);
      group.appendChild(header);

      const list = document.createElement('div');
      list.className = 'formula-list';
      for (const f of filtered) {
        list.appendChild(createFormulaCard(f));
      }
      group.appendChild(list);
      content.appendChild(group);
    }

    if (!renderedAny) {
      const hasSearch = state.searchQuery.trim().length > 0 || state.filterType !== 'all';
      renderEmpty(
        content,
        hasSearch ? '没有匹配的公式' : '当前对话还没有数学公式',
        hasSearch
          ? '尝试清空搜索关键词或切换到「全部」类型筛选。'
          : '当助手在聊天中输出 LaTeX 公式（$...$、$$...$$、\\[...\\] 等）时，这里会自动实时同步，单击即可复制。',
      );
    }
  }

  function effectiveConvId() {
    if (state.selectedConvId && state.selectedConvId !== 'auto') {
      return state.selectedConvId;
    }
    return getHostConversationId() || 'auto';
  }

  async function poll(forceFull = false) {
    if (state.inFlight && !forceFull) return;
    state.inFlight = true;
    try {
      const convId = effectiveConvId();
      if (convId !== state.lastPolledConvId) {
        state.lastPolledConvId = convId;
        state.lastSignature = '';
      }
      const params = { conversationId: convId };
      if (!forceFull && state.lastSignature) {
        params.sinceSig = state.lastSignature;
      }
      const data = await sidecarGetJson('/api/formulas', params);
      setStatus('live', '实时同步');
      if (!data.unchanged) {
        state.payload = data;
        state.lastSignature = data.signature || '';
        render();
      }
    } catch (err) {
      setStatus('offline', '连接异常');
      console.error('[latex-copy] poll failed:', err);
      if (!state.payload) {
        const content = document.getElementById('content');
        if (content) {
          renderEmpty(content, '暂时无法读取对话公式', `错误信息：${err instanceof Error ? err.message : String(err)}（点击右上角 ↻ 重试）`);
        }
      }
    } finally {
      state.inFlight = false;
      scheduleNextPoll();
    }
  }

  function scheduleNextPoll() {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    if (document.hidden) return;
    state.pollTimer = setTimeout(() => poll(false), POLL_MS);
  }

  function syncControlUI() {
    document.querySelectorAll('#format-group .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.format === state.copyFormat);
    });
    document.querySelectorAll('#type-group .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.type === state.filterType);
    });

    const btnSource = document.getElementById('toggle-source');
    if (btnSource) {
      btnSource.classList.toggle('active', state.showSource);
      btnSource.setAttribute('aria-pressed', String(state.showSource));
    }
    const btnNewest = document.getElementById('toggle-newest');
    if (btnNewest) {
      btnNewest.classList.toggle('active', state.newestFirst);
      btnNewest.setAttribute('aria-pressed', String(state.newestFirst));
    }
    const btnUser = document.getElementById('toggle-user');
    if (btnUser) {
      btnUser.classList.toggle('active', state.includeUser);
      btnUser.setAttribute('aria-pressed', String(state.includeUser));
    }
  }

  function loadKatexAsync() {
    if (window.katex) return;
    try {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = 'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css';
      css.crossOrigin = 'anonymous';
      document.head.appendChild(css);

      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js';
      script.crossOrigin = 'anonymous';
      script.async = true;
      script.onload = () => {
        if (state.payload) render();
      };
      document.head.appendChild(script);
    } catch {
      // Offline / CSP-restricted environments fall back cleanly to styled source
    }
  }

  function bindEvents() {
    document.getElementById('format-group')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn || !btn.dataset.format) return;
      state.copyFormat = btn.dataset.format;
      savePrefs();
      syncControlUI();
      render();
    });

    document.getElementById('type-group')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn || !btn.dataset.type) return;
      state.filterType = btn.dataset.type;
      savePrefs();
      syncControlUI();
      render();
    });

    document.getElementById('toggle-source')?.addEventListener('click', () => {
      state.showSource = !state.showSource;
      savePrefs();
      syncControlUI();
      render();
    });

    document.getElementById('toggle-newest')?.addEventListener('click', () => {
      state.newestFirst = !state.newestFirst;
      savePrefs();
      syncControlUI();
      render();
    });

    document.getElementById('toggle-user')?.addEventListener('click', () => {
      state.includeUser = !state.includeUser;
      savePrefs();
      syncControlUI();
      render();
    });

    document.getElementById('search-input')?.addEventListener('input', (e) => {
      state.searchQuery = e.target.value || '';
      render();
    });

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.dataset.tab || 'chat';
        document.querySelectorAll('.tab-btn').forEach((b) => {
          const isAct = b === btn;
          b.classList.toggle('active', isAct);
          b.setAttribute('aria-selected', String(isAct));
        });
        render();
      });
    });

    document.getElementById('conv-select')?.addEventListener('change', (e) => {
      state.selectedConvId = e.target.value || 'auto';
      state.lastSignature = '';
      poll(true);
    });

    document.getElementById('btn-refresh')?.addEventListener('click', () => {
      state.lastSignature = '';
      poll(true);
      showToast('已刷新公式列表');
    });

    document.getElementById('btn-copy-all')?.addEventListener('click', async () => {
      const visible = getVisibleFormulas();
      if (visible.length === 0) {
        showToast('当前没有可复制的公式');
        return;
      }
      const joined = visible.map((f) => formatLatexForCopy(f, state.copyFormat)).join('\n\n');
      if (await copyToClipboard(joined)) {
        showToast(`已复制全部 ${visible.length} 个公式`);
      } else {
        showToast('复制失败，请检查剪贴板权限');
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        poll(false);
      } else if (state.pollTimer) {
        clearTimeout(state.pollTimer);
        state.pollTimer = null;
      }
    });

    let themeRaf = 0;
    const scheduleThemeSync = () => {
      if (themeRaf) return;
      themeRaf = requestAnimationFrame(() => {
        themeRaf = 0;
        detectAndApplyTheme();
      });
    };

    window.addEventListener('themechange', scheduleThemeSync);
    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', scheduleThemeSync);
    }
    // Never observe 'data-theme' itself since detectAndApplyTheme writes 'data-theme'
    const observer = new MutationObserver(scheduleThemeSync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
  }

  function init() {
    loadPrefs();
    detectAndApplyTheme();
    syncControlUI();
    bindEvents();
    loadKatexAsync();
    poll(true);
    window.__sidecarReady = true;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
