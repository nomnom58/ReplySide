// ReplySide - sidepanel.js
// Manages:
// 1. Ephemeral RAM-only seenPostIds Set (no 24h storage persistence)
// 2. Reading/saving single geminiApiKey in chrome.storage.local
// 3. Auto-detecting active tab platform (x.com / threads.net / threads.com)
// 4. Micro-batch scanning (max 3 cards), Copy & Open Post, Reroll ↻, and Close Panel (X)

(() => {
  // Ephemeral RAM-only seen set for the current Side Panel session
  const seenPostIds = new Set();

  // Current batch of up to 3 post items
  let currentCards = [];
  let isScanning = false;
  let hasAutoScannedOnOpen = false;

  // DOM Elements
  const btnClosePanel = document.getElementById('btnClosePanel');
  const btnOpenSettings = document.getElementById('btnOpenSettings');
  const platformBadge = document.getElementById('platformBadge');
  const statusBar = document.getElementById('statusBar');
  const statusSpinner = document.getElementById('statusSpinner');
  const statusText = document.getElementById('statusText');
  const cardsContainer = document.getElementById('cardsContainer');
  const emptyState = document.getElementById('emptyState');
  const btnScanMore = document.getElementById('btnScanMore');
  const btnScanLabel = document.getElementById('btnScanLabel');

  const settingsModal = document.getElementById('settingsModal');
  const btnCloseModal = document.getElementById('btnCloseModal');
  const inputApiKey = document.getElementById('inputApiKey');
  const btnSaveApiKey = document.getElementById('btnSaveApiKey');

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

  async function getActiveTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  }

  function updatePlatformBadge(platform) {
    platformBadge.classList.remove('platform-x', 'platform-threads', 'platform-idle');
    if (platform === 'x') {
      platformBadge.textContent = 'X Adapter';
      platformBadge.classList.add('platform-x');
    } else if (platform === 'threads') {
      platformBadge.textContent = 'Threads Adapter';
      platformBadge.classList.add('platform-threads');
    } else {
      platformBadge.textContent = 'Chờ X / Threads';
      platformBadge.classList.add('platform-idle');
    }
  }

  async function refreshActivePlatform() {
    const tab = await getActiveTab();
    const platform = tab ? detectPlatformFromUrl(tab.url) : null;
    updatePlatformBadge(platform);
    return { tab, platform };
  }

  // Ensure content.js is injected even if the X / Threads tab was opened BEFORE loading unpacked extension
  async function ensureContentScriptReady(tabId) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: 'PING_ADAPTER' });
      if (res && res.ok) return true;
    } catch (_) {
      // Inject content.js dynamically on already-open tabs
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['content.js']
        });
        return true;
      } catch (injectErr) {
        console.warn('[ReplySide] Cannot inject content.js:', injectErr);
        return false;
      }
    }
    return false;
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

      // If cards had missing-key errors, regenerate them automatically; or run initial scan
      if (currentCards.length > 0) {
        currentCards.forEach((card) => {
          if (!card.reply || card.error) {
            generateReplyForCard(card.id, false);
          }
        });
      } else if (!hasAutoScannedOnOpen) {
        const { platform } = await refreshActivePlatform();
        if (platform) {
          hasAutoScannedOnOpen = true;
          runBatchScan();
        }
      }
    }
  }

  // =========================================================================
  // 3. RENDERING CARDS & HUMAN-IN-THE-LOOP ACTIONS
  // =========================================================================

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

  function renderCards() {
    // Clear existing post cards while keeping emptyState reference safe
    Array.from(cardsContainer.querySelectorAll('.post-card')).forEach((el) => el.remove());

    if (currentCards.length === 0) {
      emptyState.classList.remove('hidden');
      return;
    }

    emptyState.classList.add('hidden');

    currentCards.forEach((card) => {
      const cardEl = document.createElement('article');
      cardEl.className = `post-card${card.copied ? ' is-copied' : ''}`;
      cardEl.dataset.postId = card.id;

      // Top Header Row (Avatar + Author + Comment/Like counts)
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

      const handleEl = document.createElement('span');
      handleEl.className = 'author-handle';
      handleEl.textContent = card.authorHandle || (card.platform === 'x' ? 'x.com' : 'threads');

      authorMeta.appendChild(nameEl);
      authorMeta.appendChild(handleEl);
      authorRow.appendChild(avatarWrap);
      authorRow.appendChild(authorMeta);

      const metricsRow = document.createElement('div');
      metricsRow.className = 'metrics-row';

      const cmtPill = document.createElement('span');
      cmtPill.className = `metric-pill${card.isSweetSpot ? ' is-sweet' : ''}`;
      cmtPill.title = 'Số lượng bình luận';
      cmtPill.textContent = `💬 ${formatCompactNumber(card.commentCount)}`;

      const likePill = document.createElement('span');
      likePill.className = 'metric-pill';
      likePill.title = 'Số lượt thích';
      likePill.textContent = `♥ ${formatCompactNumber(card.likeCount)}`;

      metricsRow.appendChild(cmtPill);
      metricsRow.appendChild(likePill);

      topEl.appendChild(authorRow);
      topEl.appendChild(metricsRow);

      // Original Post Excerpt (first 2 lines via CSS line-clamp)
      const excerptEl = document.createElement('p');
      excerptEl.className = 'post-excerpt';
      excerptEl.textContent = (card.text || '').replace(/\s+/g, ' ').trim();
      excerptEl.title = card.text || '';

      // Suggested Reply Box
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

      // Actions Row: Copy & Mở bài + ↻ Reroll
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

      btnReroll.addEventListener('click', () => generateReplyForCard(card.id, true));

      actionsRow.appendChild(btnCopyOpen);
      actionsRow.appendChild(btnReroll);

      cardEl.appendChild(topEl);
      cardEl.appendChild(excerptEl);
      cardEl.appendChild(replyBox);
      cardEl.appendChild(actionsRow);

      cardsContainer.appendChild(cardEl);
    });
  }

  async function generateReplyForCard(postId, isReroll = false) {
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

  // Strictly Human-in-the-loop:
  // 1. Copy reply to clipboard
  // 2. Navigate active tab to exact post URL (or scrollIntoView + highlight if already there)
  // User manually presses Ctrl+V and clicks native Send button.
  async function handleCopyAndOpen(postId) {
    const card = currentCards.find((c) => c.id === postId);
    if (!card || !card.reply) return;

    try {
      await navigator.clipboard.writeText(card.reply);
    } catch (clipErr) {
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
      // Once page finishes navigating, gently highlight the focal post card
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
  // 4. MICRO-BATCH SCANNING FLOW
  // =========================================================================

  async function runBatchScan() {
    if (isScanning) return;

    const apiKey = await getStoredApiKey();
    if (!apiKey) {
      openSettingsModal();
      setStatus('Dán Gemini API Key trước khi quét bài.', { error: true });
      return;
    }

    const { tab, platform } = await refreshActivePlatform();
    if (!tab || !tab.id || !platform) {
      setStatus('Hãy chuyển sang tab x.com hoặc threads.net / threads.com để quét.', {
        error: true
      });
      return;
    }

    const ready = await ensureContentScriptReady(tab.id);
    if (!ready) {
      setStatus('Không kết nối được với trang. Hãy F5 lại tab X/Threads.', {
        error: true
      });
      return;
    }

    isScanning = true;
    btnScanMore.disabled = true;
    btnScanLabel.textContent = 'Đang cuộn & lọc bài...';
    setStatus('Đang cuộn tự nhiên để gom tối đa 3 bài hợp lệ...', {
      loading: true,
      error: false
    });

    try {
      const result = await chrome.tabs.sendMessage(tab.id, {
        type: 'SCAN_POSTS',
        seenPostIds: Array.from(seenPostIds)
      });

      if (!result || !result.ok) {
        throw new Error((result && result.error) || 'Không quét được bài viết trên trang.');
      }

      const posts = Array.isArray(result.posts) ? result.posts.slice(0, 3) : [];

      if (posts.length === 0) {
        setStatus(
          `Đã duyệt ${result.inspectedCount || 0} bài nhưng chưa gặp bài đạt chuẩn (10–80 cmt, sạch spam). Bấm Quét thêm 3 bài để tìm tiếp.`,
          { loading: false, error: false }
        );
        return;
      }

      // Record post IDs in temporary RAM Set so they don't repeat in this session
      posts.forEach((p) => seenPostIds.add(p.id));

      currentCards = posts.map((p) => ({
        ...p,
        reply: '',
        angleId: null,
        angleLabel: '',
        loading: true,
        error: null,
        copied: false,
        justCopied: false
      }));

      renderCards();
      setStatus(`Đã lọc được ${posts.length} bài đẹp. Đang tạo câu gợi ý...`, {
        loading: true
      });

      // Stagger requests by 160ms to avoid free-tier burst rate limits while staying fast
      await Promise.all(
        posts.map(
          (p, i) =>
            new Promise((resolve) =>
              setTimeout(() => resolve(generateReplyForCard(p.id, false)), i * 160)
            )
        )
      );

      setStatus(`Hoàn tất ${posts.length} gợi ý (phiên này đã lọc qua ${seenPostIds.size} bài).`, {
        loading: false
      });
      setTimeout(() => {
        if (!isScanning) setStatus('', { hidden: true });
      }, 3200);
    } catch (err) {
      setStatus(
        err && err.message
          ? err.message
          : 'Mất kết nối khi quét (có thể trang vừa chuyển hướng). Thử bấm quét lại.',
        { loading: false, error: true }
      );
    } finally {
      isScanning = false;
      btnScanMore.disabled = false;
      btnScanLabel.textContent = 'Quét thêm 3 bài';
    }
  }

  // =========================================================================
  // 5. EVENT LISTENERS & SESSION INITIALIZATION
  // =========================================================================

  // Live progress updates from content.js during bounded human-like scroll
  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== 'SCAN_PROGRESS' || !isScanning) return;
    if (message.platform) updatePlatformBadge(message.platform);
    setStatus(
      `Đang cuộn tự nhiên: gom ${message.foundCount}/${message.targetCount} bài (đã duyệt ${message.inspectedCount}/${message.maxInspected})`,
      { loading: true, error: false }
    );
  });

  // Auto-switch platform badge when user switches tabs or navigates between X and Threads
  chrome.tabs.onActivated.addListener(() => {
    refreshActivePlatform();
  });

  chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (changeInfo.url || changeInfo.status === 'complete') {
      refreshActivePlatform();
    }
  });

  // Top-left Close X button: abort any running scroll, mark dismissed for casual browsing, close panel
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

  // Bottom CTA: Scan 3 more posts
  btnScanMore.addEventListener('click', runBatchScan);

  // Initialize Side Panel session
  (async function initSession() {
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

    // Auto-run first micro-batch scan on session open if user is on an X / Threads feed or list
    if (platform && tab && tab.url && !hasAutoScannedOnOpen) {
      const isSinglePost =
        /\/status\/\d+/.test(tab.url) || /\/post\/[A-Za-z0-9_-]+/.test(tab.url);
      if (!isSinglePost) {
        hasAutoScannedOnOpen = true;
        runBatchScan();
      }
    }
  })();
})();
