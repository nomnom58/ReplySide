// ReplySide - sidepanel.js
// Manages:
// 1. Ephemeral RAM-only seenPostIds Set, visitedTags Set, and customKeywords array
// 2. Reading/saving ONLY geminiApiKey in chrome.storage.local
// 3. Dual-platform workflow:
//    - Mode A (X): Instant 10 posts replace scan + batch AI generation
//    - Mode B (Threads): Topic & Keyword Bar + Accumulate Basket ("Gom Giỏ Cộng Dồn")
// 4. Single-card Reroll (GENERATE_REPLY), Copy & Open Post, Dismiss card, Close Panel (X)

(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  // Ephemeral RAM-only session state (NEVER persisted to chrome.storage)
  const seenPostIds = new Set();
  const visitedTags = new Set();
  const customKeywords = [];

  const COMMUNITY_TOPICS = [
    { key: 'tag:Design Threads', label: 'Design Threads', query: 'Design Threads', group: 'community' },
    { key: 'tag:Tech Threads', label: 'Tech Threads', query: 'Tech Threads', group: 'community' },
    { key: 'tag:AI Threads', label: 'AI Threads', query: 'AI Threads', group: 'community' },
    { key: 'tag:Art Threads', label: 'Art Threads', query: 'Art Threads', group: 'community' },
    { key: 'tag:Build in Public', label: 'Build in Public', query: 'Build in Public', group: 'community' }
  ];

  const DEFAULT_KEYWORDS = [
    { key: 'kw:figma', label: 'figma', query: 'figma', group: 'keyword' },
    { key: 'kw:Framer', label: 'Framer', query: 'Framer', group: 'keyword' },
    { key: 'kw:motion', label: 'motion', query: 'motion', group: 'keyword' },
    { key: 'kw:UI/UX', label: 'UI/UX', query: 'UI/UX', group: 'keyword' }
  ];

  let currentCards = [];
  let currentPlatform = null;
  let activeTagKey = null;
  let activeTopicLabel = '';
  let isScanning = false;
  let hasAutoScannedOnOpen = false;

  // DOM Elements
  const btnClosePanel = document.getElementById('btnClosePanel');
  const btnOpenSettings = document.getElementById('btnOpenSettings');
  const platformBadge = document.getElementById('platformBadge');

  const threadsTopicBar = document.getElementById('threadsTopicBar');
  const communityChips = document.getElementById('communityChips');
  const keywordChips = document.getElementById('keywordChips');
  const customKeywordForm = document.getElementById('customKeywordForm');
  const inputCustomKeyword = document.getElementById('inputCustomKeyword');
  const btnConfirmCustomKeyword = document.getElementById('btnConfirmCustomKeyword');
  const basketSummaryBar = document.getElementById('basketSummaryBar');
  const basketCountText = document.getElementById('basketCountText');
  const btnClearBasket = document.getElementById('btnClearBasket');

  const statusBar = document.getElementById('statusBar');
  const statusSpinner = document.getElementById('statusSpinner');
  const statusText = document.getElementById('statusText');

  const cardsContainer = document.getElementById('cardsContainer');
  const emptyState = document.getElementById('emptyState');
  const emptyTitle = document.getElementById('emptyTitle');
  const emptyDesc = document.getElementById('emptyDesc');

  const btnScanMore = document.getElementById('btnScanMore');
  const btnScanLabel = document.getElementById('btnScanLabel');

  const settingsModal = document.getElementById('settingsModal');
  const btnCloseModal = document.getElementById('btnCloseModal');
  const inputApiKey = document.getElementById('inputApiKey');
  const btnSaveApiKey = document.getElementById('btnSaveApiKey');

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // =========================================================================
  // 1. ACTIVE TAB & PLATFORM DETECTION
  // =========================================================================

  function detectPlatformFromUrl(urlStr) {
    if (!urlStr) return null;
    try {
      const host = new URL(urlStr).hostname.toLowerCase();
      if (
        host === 'x.com' ||
        host.endsWith('.x.com') ||
        host === 'twitter.com' ||
        host.endsWith('.twitter.com')
      ) {
        return 'x';
      }
      if (
        host === 'threads.net' ||
        host.endsWith('.threads.net') ||
        host === 'threads.com' ||
        host.endsWith('.threads.com')
      ) {
        return 'threads';
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  function getThreadsHostFromUrl(urlStr) {
    try {
      const parsed = new URL(urlStr);
      const host = parsed.hostname.toLowerCase();
      if (
        host === 'threads.net' ||
        host.endsWith('.threads.net') ||
        host === 'threads.com' ||
        host.endsWith('.threads.com')
      ) {
        return parsed.host;
      }
    } catch (_) {}
    return 'www.threads.com';
  }

  async function getActiveTab() {
    const currentTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (currentTabs && currentTabs[0] && detectPlatformFromUrl(currentTabs[0].url)) {
      return currentTabs[0];
    }
    // Fallback if Side Panel is undocked / focused in a separate window
    const allActiveTabs = await chrome.tabs.query({ active: true });
    const supportedTab = (allActiveTabs || []).find((t) => detectPlatformFromUrl(t.url));
    if (supportedTab) return supportedTab;

    const allSupported = await chrome.tabs.query({
      url: [
        'https://x.com/*',
        'https://*.x.com/*',
        'https://twitter.com/*',
        'https://*.twitter.com/*',
        'https://threads.net/*',
        'https://*.threads.net/*',
        'https://threads.com/*',
        'https://*.threads.com/*'
      ]
    });
    if (allSupported && allSupported.length > 0) {
      return allSupported.find((t) => t.active) || allSupported[0];
    }
    return currentTabs && currentTabs[0] ? currentTabs[0] : null;
  }

  function updateEmptyStateCopy(platform) {
    if (platform === 'x') {
      emptyTitle.textContent = 'Quét nhanh 10 bài mới trên X';
      emptyDesc.textContent =
        'Mở Feed hoặc List trên x.com rồi bấm "Quét 10 bài mới" để lọc bài tiềm năng và nhận gợi ý bình luận tức thì.';
    } else if (platform === 'threads') {
      emptyTitle.textContent = 'Gom Giỏ Cộng Dồn trên Threads';
      emptyDesc.textContent =
        'Bấm các chủ đề Cộng đồng hoặc Từ khóa phía trên để tự mở trang tìm kiếm và gom cộng dồn bài mới vào giỏ.';
    } else {
      emptyTitle.textContent = 'Sẵn sàng quét bài tiềm năng';
      emptyDesc.textContent =
        'Chuyển sang tab x.com (quét nhanh 10 bài) hoặc threads.net / threads.com (gom giỏ cộng dồn theo chủ đề).';
    }
  }

  function updateBasketSummaryUI() {
    const showBasket = currentPlatform === 'threads' && currentCards.length > 0;
    basketSummaryBar.classList.toggle('hidden', !showBasket);
    if (showBasket) {
      basketCountText.textContent = `Đã gom: ${currentCards.length} bài`;
    }
  }

  function updateBottomButtonLabel(platform) {
    if (isScanning) return;
    if (platform === 'threads') {
      btnScanLabel.textContent = 'Quét thêm trang đang mở';
    } else {
      btnScanLabel.textContent = 'Quét 10 bài mới';
    }
  }

  function updatePlatformUI(platform) {
    currentPlatform = platform;
    platformBadge.classList.remove('platform-x', 'platform-threads', 'platform-idle');
    if (platform === 'x') {
      platformBadge.textContent = 'X · 10 bài';
      platformBadge.classList.add('platform-x');
    } else if (platform === 'threads') {
      platformBadge.textContent = 'Threads · Gom giỏ';
      platformBadge.classList.add('platform-threads');
    } else {
      platformBadge.textContent = 'Chờ X / Threads';
      platformBadge.classList.add('platform-idle');
    }

    threadsTopicBar.classList.toggle('hidden', platform !== 'threads');
    updateBasketSummaryUI();
    updateEmptyStateCopy(platform);
    updateBottomButtonLabel(platform);
  }

  async function refreshActivePlatform() {
    const tab = await getActiveTab();
    const platform = tab ? detectPlatformFromUrl(tab.url) : null;
    updatePlatformUI(platform);
    return { tab, platform };
  }

  // Inject ALL 3 content script files in order when tab was opened prior to extension load
  async function ensureContentScriptReady(tabId) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: 'PING_ADAPTER' });
      if (res && res.ok) return true;
    } catch (_) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['adapters/x-adapter.js', 'adapters/threads-adapter.js', 'content.js']
        });
        return true;
      } catch (injectErr) {
        console.warn('[ReplySide] Cannot inject content scripts:', injectErr);
        return false;
      }
    }
    return false;
  }

  function waitForTabComplete(tabId, timeoutMs = 12000) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        clearTimeout(timer);
        resolve();
      };
      const onUpdated = (updatedTabId, changeInfo) => {
        if (updatedTabId === tabId && changeInfo.status === 'complete') {
          finish();
        }
      };
      const timer = setTimeout(finish, timeoutMs);
      chrome.tabs.onUpdated.addListener(onUpdated);
    });
  }

  // =========================================================================
  // 2. STATUS BAR & SETTINGS (chrome.storage.local -> geminiApiKey ONLY)
  // =========================================================================

  function setStatus(message, { loading = false, error = false, hidden = false } = {}) {
    if (hidden || !message) {
      statusBar.classList.add('hidden');
      return;
    }
    statusBar.classList.remove('hidden');
    statusBar.classList.toggle('is-error', Boolean(error));
    statusSpinner.classList.toggle('hidden', !loading);
    statusText.textContent = message;
  }

  async function getStoredApiKey() {
    const data = await chrome.storage.local.get(['geminiApiKey']);
    return (data && data.geminiApiKey ? String(data.geminiApiKey) : '').trim();
  }

  async function updateSettingsIconState() {
    const key = await getStoredApiKey();
    btnOpenSettings.classList.toggle('has-key-missing', !key);
    return key;
  }

  async function openSettingsModal() {
    const key = await getStoredApiKey();
    inputApiKey.value = key;
    settingsModal.classList.remove('hidden');
    setTimeout(() => inputApiKey.focus(), 40);
  }

  function closeSettingsModal() {
    settingsModal.classList.add('hidden');
  }

  async function saveApiKey() {
    const newKey = inputApiKey.value.trim();
    await chrome.storage.local.set({ geminiApiKey: newKey });
    await updateSettingsIconState();
    closeSettingsModal();

    if (newKey) {
      setStatus('Đã lưu Gemini API Key.', { loading: false, error: false });
      setTimeout(() => {
        if (!isScanning) setStatus('', { hidden: true });
      }, 2000);

      const pendingCards = currentCards.filter((card) => !card.reply || card.error);
      if (pendingCards.length > 0) {
        pendingCards.forEach((c) => {
          c.loading = true;
          c.error = null;
        });
        renderCards();
        await generateBatchRepliesForPosts(pendingCards);
      } else if (!hasAutoScannedOnOpen) {
        const { tab, platform } = await refreshActivePlatform();
        if (platform === 'x' && tab && tab.url && !/\/status\/\d+/.test(tab.url)) {
          hasAutoScannedOnOpen = true;
          runXBatchScan();
        }
      }
    }
  }

  // =========================================================================
  // 3. THREADS TOPIC BAR & CUSTOM KEYWORD CHIPS
  // =========================================================================

  function createCheckmarkSvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');

    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M20 6L9 17l-5-5');
    svg.appendChild(path);
    return svg;
  }

  function createTopicChipElement(item) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isVisited = visitedTags.has(item.key);
    const isActive = activeTagKey === item.key;

    btn.className = `topic-chip${isVisited ? ' is-visited' : ''}${isActive ? ' is-active' : ''}`;
    btn.disabled = isScanning;

    if (isVisited) {
      const checkWrap = document.createElement('span');
      checkWrap.className = 'topic-chip-check';
      checkWrap.appendChild(createCheckmarkSvg());
      btn.appendChild(checkWrap);
    }

    const labelSpan = document.createElement('span');
    labelSpan.textContent = item.label;
    btn.appendChild(labelSpan);

    btn.addEventListener('click', () => {
      handleThreadsTopicClick(item);
    });

    return btn;
  }

  function renderThreadsTopicChips() {
    communityChips.textContent = '';
    COMMUNITY_TOPICS.forEach((item) => {
      communityChips.appendChild(createTopicChipElement(item));
    });

    keywordChips.textContent = '';
    const allKeywords = [...DEFAULT_KEYWORDS, ...customKeywords];
    allKeywords.forEach((item) => {
      keywordChips.appendChild(createTopicChipElement(item));
    });

    // '+' toggle button for adding session custom keywords
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'topic-chip topic-chip-add';
    addBtn.disabled = isScanning;
    addBtn.title = 'Thêm từ khóa tùy chỉnh trong phiên này';
    addBtn.setAttribute('aria-label', 'Thêm từ khóa mới');
    addBtn.textContent = '+';
    addBtn.addEventListener('click', () => {
      const willShow = customKeywordForm.classList.contains('hidden');
      customKeywordForm.classList.toggle('hidden', !willShow);
      if (willShow) {
        setTimeout(() => inputCustomKeyword.focus(), 30);
      }
    });
    keywordChips.appendChild(addBtn);
  }

  function handleAddCustomKeyword() {
    const kw = inputCustomKeyword.value.trim();
    if (!kw) return;

    const key = `kw:${kw.toLowerCase()}`;
    const existsInDefault = DEFAULT_KEYWORDS.some((k) => k.key.toLowerCase() === key);
    const existsInCustom = customKeywords.some((k) => k.key.toLowerCase() === key);

    let targetItem =
      DEFAULT_KEYWORDS.find((k) => k.key.toLowerCase() === key) ||
      customKeywords.find((k) => k.key.toLowerCase() === key);

    if (!existsInDefault && !existsInCustom) {
      targetItem = {
        key: `kw:${kw}`,
        label: kw,
        query: kw,
        group: 'keyword'
      };
      customKeywords.push(targetItem);
    }

    inputCustomKeyword.value = '';
    customKeywordForm.classList.add('hidden');
    renderThreadsTopicChips();

    if (targetItem && !isScanning) {
      handleThreadsTopicClick(targetItem);
    }
  }

  function clearThreadsBasket() {
    if (isScanning) return;
    currentCards = [];
    visitedTags.clear();
    activeTagKey = null;
    activeTopicLabel = '';
    cardsContainer.scrollTop = 0;
    renderThreadsTopicChips();
    renderCards({ resetScroll: true });
    setStatus('Đã xóa giỏ. Hãy chọn chủ đề hoặc từ khóa để gom đợt mới.', {
      loading: false,
      error: false
    });
    setTimeout(() => {
      if (!isScanning) setStatus('', { hidden: true });
    }, 2400);
  }

  // =========================================================================
  // 4. SVG ICONS & CARD RENDERING (Heart & Chat strictly BELOW body text)
  // =========================================================================

  function createCommentIconSvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '17');
    svg.setAttribute('height', '17');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.85');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');

    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute(
      'd',
      'M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z'
    );
    svg.appendChild(path);
    return svg;
  }

  function createHeartIconSvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '17');
    svg.setAttribute('height', '17');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.85');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');

    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute(
      'd',
      'M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z'
    );
    svg.appendChild(path);
    return svg;
  }

  function createCloseCardSvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');

    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M18 6L6 18M6 6l12 12');
    svg.appendChild(path);
    return svg;
  }

  function formatCompactNumber(num) {
    const n = Number(num) || 0;
    if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
    return String(n);
  }

  function getInitialLetter(name, handle) {
    const src = (name || handle || '?').replace(/^@/, '').trim();
    return (src[0] || '?').toUpperCase();
  }

  function dismissCard(postId) {
    currentCards = currentCards.filter((c) => c.id !== postId);
    renderCards();
  }

  function renderCards({ resetScroll = false } = {}) {
    const prevScrollTop = resetScroll ? 0 : cardsContainer.scrollTop;

    Array.from(cardsContainer.querySelectorAll('.post-card')).forEach((el) => el.remove());
    updateBasketSummaryUI();

    if (currentCards.length === 0) {
      emptyState.classList.remove('hidden');
      return;
    }

    emptyState.classList.add('hidden');

    currentCards.forEach((card) => {
      const cardEl = document.createElement('article');
      cardEl.className = `post-card${card.copied ? ' is-copied' : ''}`;
      cardEl.dataset.postId = card.id;

      // 1. Card Header: Avatar + Author Name & @handle + optional topic badge + subtle × dismiss
      const topEl = document.createElement('div');
      topEl.className = 'card-top';

      const authorRow = document.createElement('div');
      authorRow.className = 'author-row';

      const avatarWrap = document.createElement('div');
      avatarWrap.className = 'avatar-wrap';
      const fallbackLetter = getInitialLetter(card.authorName, card.authorHandle);

      if (card.avatarUrl) {
        const img = document.createElement('img');
        img.className = 'avatar-img';
        img.src = card.avatarUrl;
        img.alt = card.authorName || 'avatar';
        img.referrerPolicy = 'no-referrer';
        img.addEventListener('error', () => {
          img.remove();
          avatarWrap.textContent = fallbackLetter;
        });
        avatarWrap.appendChild(img);
      } else {
        avatarWrap.textContent = fallbackLetter;
      }

      const authorMeta = document.createElement('div');
      authorMeta.className = 'author-meta';

      const nameEl = document.createElement('span');
      nameEl.className = 'author-name';
      nameEl.textContent = card.authorName || card.authorHandle || 'Author';

      const rawHandle = card.authorHandle || (card.platform === 'x' ? '@x' : '@threads');
      const handleEl = document.createElement('span');
      handleEl.className = 'author-handle';
      handleEl.textContent = rawHandle.startsWith('@') ? rawHandle : `@${rawHandle}`;

      authorMeta.appendChild(nameEl);
      authorMeta.appendChild(handleEl);
      authorRow.appendChild(avatarWrap);
      authorRow.appendChild(authorMeta);

      const headerRight = document.createElement('div');
      headerRight.className = 'card-header-right';

      if (card.topicLabel) {
        const topicBadge = document.createElement('span');
        topicBadge.className = 'card-topic-badge';
        topicBadge.textContent = card.topicLabel;
        topicBadge.title = `Nguồn chủ đề: ${card.topicLabel}`;
        headerRight.appendChild(topicBadge);
      }

      const btnDismiss = document.createElement('button');
      btnDismiss.type = 'button';
      btnDismiss.className = 'btn-dismiss-card';
      btnDismiss.title = 'Bỏ bài này khỏi danh sách';
      btnDismiss.setAttribute('aria-label', 'Bỏ bài này');
      btnDismiss.appendChild(createCloseCardSvg());
      btnDismiss.addEventListener('click', () => dismissCard(card.id));
      headerRight.appendChild(btnDismiss);

      topEl.appendChild(authorRow);
      topEl.appendChild(headerRight);

      // 2. Body Text (.post-excerpt, 16px, 3 lines)
      const excerptEl = document.createElement('p');
      excerptEl.className = 'post-excerpt';
      excerptEl.textContent = (card.text || '').replace(/\s+/g, ' ').trim();
      excerptEl.title = card.text || '';

      // 3. Metrics Row BELOW Body Text (.metrics-under-body, 15px, crisp inline SVGs)
      const metricsRow = document.createElement('div');
      metricsRow.className = 'metrics-under-body';

      const cmtItem = document.createElement('span');
      cmtItem.className = `metric-item${card.isSweetSpot ? ' is-sweet' : ''}`;
      cmtItem.title = 'Số lượng bình luận';
      cmtItem.appendChild(createCommentIconSvg());
      const cmtCountSpan = document.createElement('span');
      cmtCountSpan.textContent = formatCompactNumber(card.commentCount);
      cmtItem.appendChild(cmtCountSpan);

      const likeItem = document.createElement('span');
      likeItem.className = 'metric-item';
      likeItem.title = 'Số lượt thích';
      likeItem.appendChild(createHeartIconSvg());
      const likeCountSpan = document.createElement('span');
      likeCountSpan.textContent = formatCompactNumber(card.likeCount);
      likeItem.appendChild(likeCountSpan);

      metricsRow.appendChild(cmtItem);
      metricsRow.appendChild(likeItem);

      // 4. Suggested Comment Box (.reply-box)
      const replyBox = document.createElement('div');
      replyBox.className = 'reply-box';

      const replyMeta = document.createElement('div');
      replyMeta.className = 'reply-meta';

      const angleSpan = document.createElement('span');
      angleSpan.textContent = card.loading
        ? 'Gemini Flash đang viết...'
        : card.angleLabel || 'Gợi ý bình luận';

      const wordCountSpan = document.createElement('span');
      if (card.reply && !card.loading) {
        const wc = card.reply.split(/\s+/).filter(Boolean).length;
        wordCountSpan.textContent = `${wc} từ`;
      }

      replyMeta.appendChild(angleSpan);
      replyMeta.appendChild(wordCountSpan);

      const replyText = document.createElement('div');
      replyText.className = 'reply-text';
      if (card.loading) {
        replyText.classList.add('is-loading');
        replyText.textContent = 'đang phối góc nhìn tự nhiên...';
      } else if (card.error) {
        replyText.classList.add('is-error');
        replyText.textContent = card.error;
      } else {
        replyText.textContent = card.reply || '';
      }

      replyBox.appendChild(replyMeta);
      replyBox.appendChild(replyText);

      // 5. Card Actions: Copy & Mở bài + ↻ Reroll
      const actionsRow = document.createElement('div');
      actionsRow.className = 'card-actions';

      const btnCopyOpen = document.createElement('button');
      btnCopyOpen.type = 'button';
      btnCopyOpen.className = `btn-copy-open${card.justCopied ? ' copied-feedback' : ''}`;
      btnCopyOpen.disabled = Boolean(card.loading || !card.reply);
      btnCopyOpen.textContent = card.justCopied
        ? '✓ Đã Copy · Tự Ctrl+V nhé!'
        : 'Copy & Mở bài';

      btnCopyOpen.addEventListener('click', () => handleCopyAndOpen(card.id));

      const btnReroll = document.createElement('button');
      btnReroll.type = 'button';
      btnReroll.className = `btn-reroll${card.loading ? ' spinning' : ''}`;
      btnReroll.title = 'Đổi câu khác với Angle khác';
      btnReroll.setAttribute('aria-label', 'Đổi câu gợi ý khác');
      btnReroll.disabled = Boolean(card.loading);
      btnReroll.textContent = '↻';

      btnReroll.addEventListener('click', () => generateSingleReplyForCard(card.id, true));

      actionsRow.appendChild(btnCopyOpen);
      actionsRow.appendChild(btnReroll);

      cardEl.appendChild(topEl);
      cardEl.appendChild(excerptEl);
      cardEl.appendChild(metricsRow);
      cardEl.appendChild(replyBox);
      cardEl.appendChild(actionsRow);

      cardsContainer.appendChild(cardEl);
    });

    cardsContainer.scrollTop = prevScrollTop;
  }

  // =========================================================================
  // 5. AI GENERATION: BATCH (GENERATE_BATCH_REPLIES) & REROLL (GENERATE_REPLY)
  // =========================================================================

  async function generateBatchRepliesForPosts(newPosts) {
    if (!Array.isArray(newPosts) || newPosts.length === 0) return;

    try {
      console.info('[ReplySide SidePanel] Sending GENERATE_BATCH_REPLIES for', newPosts.length, 'posts');
      const response = await chrome.runtime.sendMessage({
        type: 'GENERATE_BATCH_REPLIES',
        posts: newPosts.map((p) => ({
          id: p.id,
          platform: p.platform,
          text: p.text,
          language: p.language,
          topComments: p.topComments || []
        }))
      });
      console.info('[ReplySide SidePanel] GENERATE_BATCH_REPLIES response:', response);

      if (!response || !response.ok) {
        const rawErr =
          (response && response.error) ||
          'Background service worker không phản hồi (hãy Reload extension và mở link "service worker" tại chrome://extensions để xem log).';
        if (rawErr === 'MISSING_API_KEY') {
          openSettingsModal();
        }
        const displayErr =
          rawErr === 'MISSING_API_KEY'
            ? 'Hãy nhập Gemini API Key trong phần Cài đặt (⚙).'
            : rawErr;

        newPosts.forEach((p) => {
          const card = currentCards.find((c) => c.id === p.id);
          if (card) {
            card.loading = false;
            card.error = displayErr;
          }
        });
        renderCards();
        return;
      }

      const results = response.results || {};
      newPosts.forEach((p) => {
        const card = currentCards.find((c) => c.id === p.id);
        if (!card) return;

        const item = results[card.id];
        if (item && item.reply) {
          card.reply = item.reply;
          card.angleId = item.angleId || null;
          card.angleLabel = item.angleLabel || 'Gợi ý bình luận';
          card.error = null;
        } else if (item && item.error) {
          card.error =
            item.error === 'MISSING_API_KEY'
              ? 'Hãy nhập Gemini API Key trong phần Cài đặt (⚙).'
              : item.error;
        } else {
          card.error = 'Chưa tạo được câu gợi ý. Bấm ↻ để tạo lại.';
        }
        card.loading = false;
      });
    } catch (err) {
      const msg = err && err.message ? err.message : 'Lỗi gọi Gemini Flash';
      newPosts.forEach((p) => {
        const card = currentCards.find((c) => c.id === p.id);
        if (card) {
          card.loading = false;
          card.error = msg;
        }
      });
    } finally {
      renderCards();
    }
  }

  // Single-card GENERATE_REPLY preserved exclusively for individual card Reroll (↻)
  async function generateSingleReplyForCard(postId, isReroll = true) {
    const card = currentCards.find((c) => c.id === postId);
    if (!card) return;

    const apiKey = await getStoredApiKey();
    if (!apiKey) {
      card.loading = false;
      card.error = 'Chưa có Gemini API Key. Bấm icon ⚙ góc phải để dán key.';
      renderCards();
      openSettingsModal();
      return;
    }

    const excludeAngle = isReroll ? card.angleId || null : null;
    const previousReply = isReroll ? card.reply || '' : '';

    card.loading = true;
    card.error = null;
    card.justCopied = false;
    renderCards();

    try {
      const response = await chrome.runtime.sendMessage({
        type: 'GENERATE_REPLY',
        excludeAngle,
        post: {
          id: card.id,
          platform: card.platform,
          text: card.text,
          language: card.language,
          topComments: card.topComments || [],
          previousReply
        }
      });

      if (!response || !response.ok) {
        const errMsg = (response && response.error) || 'Không tạo được câu gợi ý.';
        if (errMsg === 'MISSING_API_KEY') {
          openSettingsModal();
          throw new Error('Hãy nhập Gemini API Key trong phần Cài đặt (⚙).');
        }
        throw new Error(errMsg);
      }

      card.reply = response.reply;
      card.angleId = response.angleId;
      card.angleLabel = response.angleLabel;
      card.error = null;
    } catch (err) {
      card.error = err && err.message ? err.message : 'Lỗi gọi Gemini Flash';
    } finally {
      card.loading = false;
      renderCards();
    }
  }

  // Human-in-the-loop Copy & Open Post
  async function handleCopyAndOpen(postId) {
    const card = currentCards.find((c) => c.id === postId);
    if (!card || !card.reply) return;

    try {
      await navigator.clipboard.writeText(card.reply);
    } catch (_) {
      setStatus('Không copy được vào clipboard. Hãy bôi đen câu gợi ý để copy.', {
        error: true
      });
      return;
    }

    card.copied = true;
    card.justCopied = true;
    renderCards();

    setTimeout(() => {
      const target = currentCards.find((c) => c.id === postId);
      if (target) {
        target.justCopied = false;
        renderCards();
      }
    }, 2400);

    const tab = await getActiveTab();
    if (!tab || !tab.id) return;

    let sameUrl = false;
    try {
      const curPath = new URL(tab.url || '').pathname.replace(/\/+$/, '');
      const targetPath = new URL(card.url).pathname.replace(/\/+$/, '');
      sameUrl = curPath === targetPath;
    } catch (_) {}

    if (sameUrl) {
      chrome.tabs.sendMessage(tab.id, { type: 'HIGHLIGHT_POST', url: card.url }, () => {
        void chrome.runtime.lastError;
      });
    } else {
      await chrome.tabs.update(tab.id, { url: card.url });
      const onUpdatedHighlight = (updatedTabId, info) => {
        if (updatedTabId === tab.id && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(onUpdatedHighlight);
          setTimeout(() => {
            chrome.tabs.sendMessage(
              tab.id,
              { type: 'HIGHLIGHT_POST', url: card.url },
              () => void chrome.runtime.lastError
            );
          }, 700);
        }
      };
      chrome.tabs.onUpdated.addListener(onUpdatedHighlight);
    }
  }

  // =========================================================================
  // 6. DUAL-PLATFORM SCANNING WORKFLOWS
  // =========================================================================

  function setScanningLock(locked, buttonText) {
    isScanning = locked;
    btnScanMore.disabled = locked;
    if (buttonText) {
      btnScanLabel.textContent = buttonText;
    } else {
      updateBottomButtonLabel(currentPlatform);
    }
    renderThreadsTopicChips();
  }

  function toCardModel(post, fallbackTopicLabel = '') {
    return {
      ...post,
      topicLabel: post.topicLabel || fallbackTopicLabel || '',
      reply: '',
      angleId: null,
      angleLabel: '',
      loading: true,
      error: null,
      copied: false,
      justCopied: false
    };
  }

  // MODE A: X Instant 10 Posts (Replace mode)
  async function runXBatchScan() {
    if (isScanning) return;

    const apiKey = await getStoredApiKey();
    if (!apiKey) {
      openSettingsModal();
      setStatus('Dán Gemini API Key trước khi quét bài.', { error: true });
      return;
    }

    const { tab, platform } = await refreshActivePlatform();
    if (!tab || !tab.id || platform !== 'x') {
      setStatus('Hãy mở tab x.com để quét 10 bài mới.', { error: true });
      return;
    }

    const ready = await ensureContentScriptReady(tab.id);
    if (!ready) {
      setStatus('Không kết nối được với trang X. Hãy F5 lại tab x.com.', { error: true });
      return;
    }

    setScanningLock(true, 'Đang quét 10 bài...');
    setStatus('Đang quét nhanh tối đa 10 bài tiềm năng trên X...', {
      loading: true,
      error: false
    });

    try {
      // Poll briefly if X's React feed is still mounting initial tweets right after page load/F5
      let result = null;
      for (let attempt = 0; attempt < 8; attempt++) {
        if (attempt > 0) {
          await sleep(450);
          await ensureContentScriptReady(tab.id);
        }
        result = await chrome.tabs.sendMessage(tab.id, {
          type: 'SCAN_POSTS',
          seenPostIds: Array.from(seenPostIds),
          limit: 10
        });
        if (
          result &&
          result.ok &&
          ((Array.isArray(result.posts) && result.posts.length > 0) ||
            (result.inspectedCount && result.inspectedCount > 0) ||
            (result.alreadySeenCount && result.alreadySeenCount > 0))
        ) {
          break;
        }
      }

      if (!result || !result.ok) {
        throw new Error((result && result.error) || 'Không quét được bài viết trên X.');
      }

      const posts = Array.isArray(result.posts) ? result.posts.slice(0, 10) : [];
      if (posts.length === 0) {
        const inspectedCount = Number(result.inspectedCount) || 0;
        const diagParts = [];

        if (inspectedCount === 0 && result.domArticleCount !== undefined && result.domArticleCount !== null) {
          diagParts.push(`article DOM: ${result.domArticleCount}`);
        }

        if (result.rejectReasons && typeof result.rejectReasons === 'object') {
          const nonZeroReasons = Object.entries(result.rejectReasons)
            .filter(([, count]) => Number(count) > 0)
            .map(([reason, count]) => `${reason}: ${count}`);
          if (nonZeroReasons.length > 0) {
            diagParts.push(`lý do lọc: ${nonZeroReasons.join(', ')}`);
          }
        }

        const diagSuffix = diagParts.length > 0 ? ` (${diagParts.join(' · ')})` : '';
        const msg =
          result.alreadySeenCount > 0 && inspectedCount === 0
            ? `Các bài đang hiển thị (${result.alreadySeenCount} bài) đã lấy ở lượt trước${diagSuffix}. Hãy lăn chuột xuống thêm rồi bấm Quét 10 bài mới.`
            : `Đã duyệt ${inspectedCount} bài trên màn hình nhưng chưa có bài mới đạt chuẩn${diagSuffix}. Hãy lăn chuột xuống thêm.`;
        setStatus(msg, { loading: false, error: false });
        return;
      }

      posts.forEach((p) => seenPostIds.add(p.id));
      currentCards = posts.map((p) => toCardModel(p, ''));
      renderCards({ resetScroll: true });

      setStatus(`Đã lấy ${posts.length} bài trên X. Gemini đang viết gợi ý hàng loạt...`, {
        loading: true
      });

      await generateBatchRepliesForPosts(posts);

      setStatus(`Hoàn tất ${posts.length} gợi ý trên X.`, { loading: false });
      setTimeout(() => {
        if (!isScanning) setStatus('', { hidden: true });
      }, 3000);
    } catch (err) {
      setStatus(
        err && err.message
          ? err.message
          : 'Mất kết nối khi quét trang X. Hãy thử bấm quét lại.',
        { loading: false, error: true }
      );
    } finally {
      setScanningLock(false);
    }
  }

  // Helper to append newly discovered Threads posts into currentCards without touching existing cards
  async function appendThreadsPostsAndGenerate(rawPosts, topicLabel = '') {
    const existingIds = new Set(currentCards.map((c) => c.id));
    const freshPosts = [];

    rawPosts.forEach((p) => {
      if (!p || !p.id) return;
      if (seenPostIds.has(p.id) || existingIds.has(p.id)) return;
      seenPostIds.add(p.id);
      existingIds.add(p.id);
      freshPosts.push(p);
    });

    if (freshPosts.length === 0) {
      return 0;
    }

    const wasEmpty = currentCards.length === 0;
    const newCards = freshPosts.map((p) => toCardModel(p, topicLabel));
    currentCards = [...currentCards, ...newCards];
    renderCards({ resetScroll: wasEmpty });

    setStatus(
      `Đã gom thêm ${freshPosts.length} bài${topicLabel ? ` từ [${topicLabel}]` : ''} (Tổng giỏ: ${currentCards.length} bài). Đang tạo gợi ý...`,
      { loading: true, error: false }
    );

    await generateBatchRepliesForPosts(freshPosts);

    setStatus(`Đã gom tổng cộng ${currentCards.length} bài trong giỏ.`, {
      loading: false,
      error: false
    });
    setTimeout(() => {
      if (!isScanning) setStatus('', { hidden: true });
    }, 3200);

    return freshPosts.length;
  }

  // MODE B (Action 1): Click Threads Topic / Keyword Chip -> Navigate + Poll 650ms x7 + Append
  async function handleThreadsTopicClick(item) {
    if (isScanning) return;

    const apiKey = await getStoredApiKey();
    if (!apiKey) {
      openSettingsModal();
      setStatus('Dán Gemini API Key trước khi gom bài trên Threads.', { error: true });
      return;
    }

    const { tab, platform } = await refreshActivePlatform();
    if (!tab || !tab.id || platform !== 'threads') {
      setStatus('Hãy mở tab threads.net hoặc threads.com để gom giỏ theo chủ đề.', {
        error: true
      });
      return;
    }

    // 1. Visually mark tag as visited & active
    visitedTags.add(item.key);
    activeTagKey = item.key;
    activeTopicLabel = item.label;

    const threadsHost = getThreadsHostFromUrl(tab.url);
    const targetSearchUrl =
      item.group === 'community'
        ? `https://${threadsHost}/search?q=${encodeURIComponent(item.query)}&serp_type=tags`
        : `https://${threadsHost}/search?q=${encodeURIComponent(item.query)}`;

    setScanningLock(true, `Đang gom [${item.label}]...`);
    setStatus(`Đang mở [${item.label}] trên Threads...`, { loading: true, error: false });

    try {
      // 2. Navigate active Threads tab and wait for status === 'complete'
      const navDonePromise = waitForTabComplete(tab.id, 12000);
      await chrome.tabs.update(tab.id, { url: targetSearchUrl });
      await navDonePromise;

      // 3. Poll SCAN_POSTS every 650ms up to 7 attempts (~4.5s) while React SPA mounts search results
      let foundPosts = [];
      const maxAttempts = 7;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        await sleep(650);
        setStatus(`Đang lấy bài mới ở [${item.label}] (${attempt}/${maxAttempts})...`, {
          loading: true,
          error: false
        });

        const ready = await ensureContentScriptReady(tab.id);
        if (!ready) continue;

        try {
          const result = await chrome.tabs.sendMessage(tab.id, {
            type: 'SCAN_POSTS',
            seenPostIds: Array.from(seenPostIds),
            limit: 10,
            topicLabel: item.label
          });

          if (result && result.ok && Array.isArray(result.posts) && result.posts.length > 0) {
            foundPosts = result.posts.slice(0, 10);
            break;
          }
        } catch (_) {
          // Document may still be settling during SPA transition; continue polling
        }
      }

      // 4. Append without wiping existing currentCards, or inform if 0 new posts
      if (foundPosts.length === 0) {
        setStatus(`Chưa có bài mới ở [${item.label}], hãy bấm tiếp tag khác.`, {
          loading: false,
          error: false
        });
        return;
      }

      const appendedCount = await appendThreadsPostsAndGenerate(foundPosts, item.label);
      if (appendedCount === 0) {
        setStatus(`Chưa có bài mới ở [${item.label}], hãy bấm tiếp tag khác.`, {
          loading: false,
          error: false
        });
      }
    } catch (err) {
      setStatus(
        err && err.message
          ? err.message
          : `Lỗi khi quét chủ đề [${item.label}]. Hãy thử bấm lại.`,
        { loading: false, error: true }
      );
    } finally {
      setScanningLock(false);
    }
  }

  // MODE B (Action 2): Bottom button on Threads -> Scan currently open page & APPEND to basket
  async function runThreadsCurrentPageAppendScan() {
    if (isScanning) return;

    const apiKey = await getStoredApiKey();
    if (!apiKey) {
      openSettingsModal();
      setStatus('Dán Gemini API Key trước khi quét bài.', { error: true });
      return;
    }

    const { tab, platform } = await refreshActivePlatform();
    if (!tab || !tab.id || platform !== 'threads') {
      setStatus('Hãy chuyển sang tab threads.net / threads.com.', { error: true });
      return;
    }

    const ready = await ensureContentScriptReady(tab.id);
    if (!ready) {
      setStatus('Không kết nối được với trang Threads. Hãy F5 lại tab.', { error: true });
      return;
    }

    let inferredTopic = activeTopicLabel || '';
    try {
      const parsed = new URL(tab.url || '');
      const q = (parsed.searchParams.get('q') || '').trim();
      if (q) inferredTopic = q;
      else if (!parsed.pathname.startsWith('/search')) inferredTopic = '';
    } catch (_) {}

    setScanningLock(true, 'Đang quét cộng dồn...');
    setStatus('Đang quét thêm bài mới trên trang Threads đang mở...', {
      loading: true,
      error: false
    });

    try {
      const result = await chrome.tabs.sendMessage(tab.id, {
        type: 'SCAN_POSTS',
        seenPostIds: Array.from(seenPostIds),
        limit: 10,
        topicLabel: inferredTopic
      });

      if (!result || !result.ok) {
        throw new Error((result && result.error) || 'Không quét được trang Threads hiện tại.');
      }

      const posts = Array.isArray(result.posts) ? result.posts.slice(0, 10) : [];
      if (posts.length === 0) {
        setStatus(
          'Chưa thấy thêm bài mới trên trang này. Hãy cuộn xuống thêm hoặc bấm sang tag khác.',
          { loading: false, error: false }
        );
        return;
      }

      const appendedCount = await appendThreadsPostsAndGenerate(posts, inferredTopic);
      if (appendedCount === 0) {
        setStatus(
          'Các bài trên vùng này đã có trong giỏ. Hãy chọn thêm tag khác hoặc cuộn xuống.',
          { loading: false, error: false }
        );
      }
    } catch (err) {
      setStatus(
        err && err.message
          ? err.message
          : 'Mất kết nối khi quét trang Threads. Thử bấm quét lại.',
        { loading: false, error: true }
      );
    } finally {
      setScanningLock(false);
    }
  }

  async function handleBottomScanButtonClick() {
    const { platform } = await refreshActivePlatform();
    if (platform === 'x') {
      await runXBatchScan();
    } else if (platform === 'threads') {
      await runThreadsCurrentPageAppendScan();
    } else {
      setStatus('Hãy chuyển sang tab x.com hoặc threads.net / threads.com để quét bài.', {
        error: true
      });
    }
  }

  // =========================================================================
  // 7. EVENT LISTENERS & SESSION INITIALIZATION
  // =========================================================================

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== 'SCAN_PROGRESS' || !isScanning) return;
    if (message.platform) updatePlatformUI(message.platform);
    if (message.platform === 'threads' && !message.foundCount && !message.inspectedCount) {
      return;
    }
    setStatus(
      `Đang lọc bài: ${message.foundCount}/${message.targetCount} bài (đã duyệt ${message.inspectedCount}/${message.maxInspected})`,
      { loading: true, error: false }
    );
  });

  chrome.tabs.onActivated.addListener(() => {
    refreshActivePlatform();
  });

  chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (changeInfo.url || changeInfo.status === 'complete') {
      refreshActivePlatform().then(({ platform }) => {
        // Auto-scan when X feed finishes loading/F5 and panel currently has 0 cards
        if (
          changeInfo.status === 'complete' &&
          platform === 'x' &&
          currentCards.length === 0 &&
          !isScanning &&
          tab &&
          tab.url &&
          !/\/status\/\d+/.test(tab.url)
        ) {
          getStoredApiKey().then((k) => {
            if (k) runXBatchScan();
          });
        }
      });
    }
  });

  // Top-left Close X button: abort scan, notify background, close side panel
  btnClosePanel.addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (tab && tab.id) {
      chrome.tabs.sendMessage(tab.id, { type: 'ABORT_SCAN' }, () => {
        void chrome.runtime.lastError;
      });
      chrome.runtime.sendMessage({ type: 'DISMISS_SIDEPANEL', tabId: tab.id }, () => {
        void chrome.runtime.lastError;
      });
    }
    window.close();
  });

  // Settings Modal handlers
  btnOpenSettings.addEventListener('click', openSettingsModal);
  btnCloseModal.addEventListener('click', closeSettingsModal);
  settingsModal.addEventListener('click', (e) => {
    if (e.target === settingsModal) closeSettingsModal();
  });
  btnSaveApiKey.addEventListener('click', saveApiKey);
  inputApiKey.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveApiKey();
    if (e.key === 'Escape') closeSettingsModal();
  });

  // Custom Keyword handlers
  btnConfirmCustomKeyword.addEventListener('click', handleAddCustomKeyword);
  inputCustomKeyword.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleAddCustomKeyword();
    }
    if (e.key === 'Escape') {
      customKeywordForm.classList.add('hidden');
    }
  });

  // Basket Clear handler
  btnClearBasket.addEventListener('click', clearThreadsBasket);

  // Bottom CTA handler
  btnScanMore.addEventListener('click', handleBottomScanButtonClick);

  // Initialize Side Panel session
  (async function initSession() {
    renderThreadsTopicChips();

    const { tab, platform } = await refreshActivePlatform();
    if (tab && tab.id) {
      chrome.runtime.sendMessage({ type: 'SIDEPANEL_MOUNTED', tabId: tab.id }, () => {
        void chrome.runtime.lastError;
      });
    }

    const key = await updateSettingsIconState();
    if (!key) {
      openSettingsModal();
      return;
    }

    // Mode A: Auto-scan immediately when Side Panel opens on X (if geminiApiKey is set)
    if (platform === 'x' && tab && tab.url && !hasAutoScannedOnOpen) {
      const isSinglePost = /\/status\/\d+/.test(tab.url);
      if (!isSinglePost) {
        hasAutoScannedOnOpen = true;
        runXBatchScan();
      }
    }
  })();
})();
