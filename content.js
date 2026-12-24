// ReplySide - content.js
// Strictly read-only DOM inspection + bounded human-like window scroll.
// SAFETY GUARANTEES:
// - NEVER injects text or dispatches InputEvent/KeyboardEvent on inputs.
// - NEVER calls .click() on Like, Reply, or any page element.
// - NEVER calls internal X or Threads APIs.

(() => {
  if (window.__REPLYSIDE_CONTENT_LOADED__) return;
  window.__REPLYSIDE_CONTENT_LOADED__ = true;

  // =========================================================================
  // 1. CONFIG & BLACKLIST FILTERS
  // =========================================================================

  const SCAN_CONFIG = {
    TARGET_BATCH_SIZE: 3,
    MAX_POSTS_INSPECTED: 18,
    MAX_SCROLL_STEPS: 6,
    MIN_COMMENTS: 1,
    SWEET_COMMENTS_MIN: 5,
    SWEET_COMMENTS_MAX: 50,
    MAX_COMMENTS: 120,
    FRESH_MAX_COMMENTS: 0,
    FRESH_MAX_AGE_MINUTES: 720, // Allow 0-comment posts if posted within last 12h
    MIN_TEXT_LENGTH: 28,
    MIN_MEDIA_CAPTION_LENGTH: 52, // Skip short image-only captions like "A few shots of..."
    MIN_WORD_COUNT: 6,
    SCROLL_MIN_PX: 600,
    SCROLL_MAX_PX: 920,
    PAUSE_MIN_MS: 650,
    PAUSE_MAX_MS: 1150
  };

  // Blacklist keywords (18+, violence, politics, crypto/airdrop spam, direct competitors)
  // Add direct competitor names in the COMPETITORS group below as needed.
  const BLACKLIST_KEYWORDS = [
    // Crypto / Airdrop / Giveaway spam
    'airdrop',
    'presale',
    'whitelist',
    'memecoin',
    'seed phrase',
    'token launch',
    '100x gem',
    'pump.fun',
    'dexscreener',
    '$sol',
    '$btc',
    '$eth',
    'giveaway',
    'free giveaway',
    'auto dm',
    // 18+ / NSFW
    'nsfw',
    'onlyfans',
    '18+',
    'porn',
    'xxx',
    'nude',
    'hentai',
    'sex tape',
    // Violence / Gore
    'gore',
    'beheading',
    'mass shooting',
    'suicide',
    'murdered',
    'terrorist',
    // Politics / Polarizing war news
    'trump',
    'biden',
    'kamala',
    'maga',
    'election fraud',
    'genocide',
    'war crime',
    'hamas',
    'idf',
    // Direct competitors placeholder (customize freely)
    'competitor_brand_example'
  ];

  // Lead-magnet / engagement-bait giveaway patterns ("Comment X to get Y")
  const SPAM_PATTERNS = [
    /\bcomment\s+["'“”]?[\w!+-]{1,20}["'“”]?\s+(and\s+i'?ll|to\s+get|for\s+access|below\s+to)/i,
    /\breply\s+["'“”]?[\w!+-]{1,20}["'“”]?\s+(and\s+i'?ll|to\s+get|for\s+the)/i,
    /\bdrop\s+a\s+["'“”🔥👋🚀💯]?[\w!+-]*["'“”]?\s+(in\s+the\s+comments|below)\s+(and\s+i'?ll|to\s+get)/i,
    /\b(like\s*\+\s*rt|rt\s*\+\s*follow|must\s+be\s+following\s+so\s+i\s+can\s+dm)/i,
    /\bi'?ll\s+dm\s+you\s+the\s+(link|template|guide|notion|pdf)/i,
    /\b(t\.me\/|bit\.ly\/|tinyurl\.com\/|linktr\.ee\/|stan\.store\/)/i
  ];

  // Non-Latin scripts to reject immediately (CJK, Arabic, Cyrillic, Thai, Hebrew, Devanagari, Korean)
  const NON_LATIN_SCRIPT_REGEX =
    /[\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/;

  // Vietnamese diacritics check
  const VIETNAMESE_CHAR_REGEX =
    /[ăâđêôơưáàảãạắằẳẵặấầẩẫậéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/i;

  // Non-English Latin stopwords (Spanish, Portuguese, French, Turkish, Indonesian, German)
  const OTHER_FOREIGN_STOPWORDS =
    /\b(que|para|como|pero|est[aá]n|una|los|las|por|avec|dans|pour|c'est|tidak|yang|untuk|dengan|bir|için|und|nicht|oder)\b/gi;

  let activeScanAbort = false;

  // =========================================================================
  // 2. PLATFORM DETECTION & AUTO-OPEN GESTURE RELAY
  // =========================================================================

  function detectPlatform() {
    const host = window.location.hostname.toLowerCase();
    if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) {
      return 'x';
    }
    if (host === 'threads.net' || host.endsWith('.threads.net') || host === 'threads.com' || host.endsWith('.threads.com')) {
      return 'threads';
    }
    return null;
  }

  // Relay first user interaction on X/Threads once so background.js can call chrome.sidePanel.open()
  // with a valid user gesture if Chrome blocked non-gesture auto-open on initial navigation.
  function armOneTimeAutoOpen() {
    if (!detectPlatform()) return;
    chrome.runtime.sendMessage({ type: 'SHOULD_ARM_AUTO_OPEN' }, (res) => {
      if (chrome.runtime.lastError || !res || !res.shouldArm) return;

      const onFirstGesture = () => {
        window.removeEventListener('pointerdown', onFirstGesture, true);
        chrome.runtime.sendMessage({ type: 'CONTENT_USER_GESTURE_OPEN' }, () => {
          void chrome.runtime.lastError;
        });
      };

      window.addEventListener('pointerdown', onFirstGesture, { capture: true, once: true });
    });
  }

  armOneTimeAutoOpen();

  // =========================================================================
  // 3. PARSING & FILTER HELPERS
  // =========================================================================

  function parseCompactCount(raw) {
    if (raw === null || raw === undefined) return 0;
    const str = String(raw).trim().replace(/,/g, '');
    if (!str) return 0;

    const match = str.match(/(\d+(?:\.\d+)?)\s*([kKmMbB]|nghìn|triệu)?/);
    if (!match) return 0;

    let num = parseFloat(match[1]);
    if (Number.isNaN(num)) return 0;

    const unit = (match[2] || '').toLowerCase();
    if (unit === 'k' || unit === 'nghìn') num *= 1000;
    else if (unit === 'm' || unit === 'triệu') num *= 1000000;
    else if (unit === 'b') num *= 1000000000;

    return Math.round(num);
  }

  function parseCountFromAriaLabel(label) {
    if (!label) return null;
    // Match leading number e.g. "24 Replies. Reply" or "1,203 likes"
    const m = String(label).match(/(\d[\d,.]*\s*[kKmM]?)/);
    if (!m) return 0;
    return parseCompactCount(m[1]);
  }

  function computeAgeMinutes(isoDateStr) {
    if (!isoDateStr) return null;
    const ts = Date.parse(isoDateStr);
    if (Number.isNaN(ts)) return null;
    const diffMs = Date.now() - ts;
    if (diffMs < 0) return 0;
    return diffMs / 60000;
  }

  function classifyLanguage(text) {
    const cleaned = text.replace(/https?:\/\/\S+/g, '').replace(/[@#]\S+/g, '').trim();
    if (!cleaned) return 'unknown';

    if (NON_LATIN_SCRIPT_REGEX.test(cleaned)) {
      return 'other';
    }

    if (VIETNAMESE_CHAR_REGEX.test(cleaned)) {
      return 'vi';
    }

    const foreignMatches = cleaned.match(OTHER_FOREIGN_STOPWORDS);
    if (foreignMatches && foreignMatches.length >= 2) {
      return 'other';
    }

    // Check ASCII letter ratio for natural English
    const letters = cleaned.match(/[A-Za-zÀ-ÿ]/g) || [];
    const asciiLetters = cleaned.match(/[A-Za-z]/g) || [];
    if (letters.length === 0) return 'unknown';
    if (asciiLetters.length / letters.length < 0.92) {
      return 'other';
    }

    return 'en';
  }

  // Patterns for pure visual-showcase captions that lack discussion substance without seeing the image
  const LOW_SUBSTANCE_MEDIA_CAPTION =
    /^(a few shots|some shots|new shots|recent shots|some recent work|new work|recent explorations|ui explorations|visual explorations|quick wip|wip\b)/i;

  function passesHardFilter(post, platform, isDetailPageFocal = false) {
    if (!post || !post.id || !post.url) return false;

    const rawText = (post.text || '').trim();
    const textWithoutUrls = rawText.replace(/https?:\/\/\S+/gi, '').trim();

    // 1. Reject image-only / low-substance media labels
    const minLen = post.hasMedia
      ? SCAN_CONFIG.MIN_MEDIA_CAPTION_LENGTH
      : SCAN_CONFIG.MIN_TEXT_LENGTH;
    if (textWithoutUrls.length < minLen) return false;

    const words = textWithoutUrls.split(/\s+/).filter(Boolean);
    const minWords = post.hasMedia ? 9 : SCAN_CONFIG.MIN_WORD_COUNT;
    if (words.length < minWords) return false;

    if (post.hasMedia && textWithoutUrls.length < 85 && LOW_SUBSTANCE_MEDIA_CAPTION.test(textWithoutUrls)) {
      return false;
    }

    // 2. Reject blacklist keywords (18+, violence, politics, crypto/airdrop, competitors)
    const lowerText = rawText.toLowerCase();
    for (const kw of BLACKLIST_KEYWORDS) {
      if (!kw) continue;
      const needle = kw.toLowerCase().trim();
      if (!needle) continue;
      if (needle.length <= 4) {
        const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const rx = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i');
        if (rx.test(lowerText)) return false;
      } else if (lowerText.includes(needle)) {
        return false;
      }
    }

    // 3. Reject "Comment X to get Y" / engagement-bait / spam shortlinks (normal dev/design links are allowed!)
    for (const rx of SPAM_PATTERNS) {
      if (rx.test(rawText)) return false;
    }

    // 4. Language check: allow English & Vietnamese (reject CJK/Arabic/Cyrillic/Spanish/etc.)
    const lang = classifyLanguage(textWithoutUrls);
    post.language = lang;
    if (lang !== 'en' && lang !== 'vi') {
      return false;
    }

    // 5. Engagement threshold check (skip threshold only if user explicitly opened a single post page)
    if (!isDetailPageFocal) {
      const c = post.commentCount || 0;
      const inActiveRange =
        c >= SCAN_CONFIG.MIN_COMMENTS && c <= SCAN_CONFIG.MAX_COMMENTS;
      const isFreshZeroComment =
        c === 0 &&
        (post.ageMinutes === null || post.ageMinutes <= SCAN_CONFIG.FRESH_MAX_AGE_MINUTES);

      if (!inActiveRange && !isFreshZeroComment) {
        return false;
      }
    }

    return true;
  }

  // =========================================================================
  // 4. PLATFORM ADAPTERS (X & THREADS)
  // =========================================================================

  const XAdapter = {
    platform: 'x',

    isDetailView() {
      return /^\/[^/]+\/status\/\d+/.test(window.location.pathname);
    },

    getPostElements() {
      return Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
    },

    isPromoted(article) {
      if (article.querySelector('[data-testid="placementTracking"]')) return true;
      // Check trailing "Ad" badge in header
      const spans = article.querySelectorAll('div[dir="ltr"] > span');
      for (const s of spans) {
        const t = (s.textContent || '').trim();
        if (t === 'Ad' || t === 'Promoted' || t === 'Được quảng cáo') return true;
      }
      return false;
    },

    extractPost(article, allArticles) {
      if (!article || this.isPromoted(article)) return null;

      // Locate primary permalink via <time> parent anchor (avoids quoted-tweet links)
      let statusLink = null;
      let timeEl = null;

      const timeCandidates = article.querySelectorAll('a[href*="/status/"] time');
      if (timeCandidates.length > 0) {
        timeEl = timeCandidates[0];
        statusLink = timeEl.closest('a[href*="/status/"]');
      } else {
        const anchors = article.querySelectorAll('a[href*="/status/"]');
        for (const a of anchors) {
          try {
            const u = new URL(a.href, window.location.origin);
            if (/^\/[^/]+\/status\/\d+$/.test(u.pathname)) {
              statusLink = a;
              break;
            }
          } catch (_) {}
        }
      }

      let postUrl = '';
      let postId = '';

      if (statusLink) {
        const u = new URL(statusLink.href, window.location.origin);
        const m = u.pathname.match(/^\/([^/]+)\/status\/(\d+)/);
        if (m) {
          postId = `x_${m[2]}`;
          postUrl = `${window.location.origin}/${m[1]}/status/${m[2]}`;
        }
      } else if (this.isDetailView() && allArticles && allArticles[0] === article) {
        // Focal tweet on /status/<id> sometimes renders timestamp without status link wrapper
        const m = window.location.pathname.match(/^\/([^/]+)\/status\/(\d+)/);
        if (m) {
          postId = `x_${m[2]}`;
          postUrl = `${window.location.origin}/${m[1]}/status/${m[2]}`;
          timeEl = article.querySelector('time');
        }
      }

      if (!postId || !postUrl) return null;

      // Extract main tweet text (ignore nested quote-tweet text)
      const textNodes = Array.from(article.querySelectorAll('[data-testid="tweetText"]'));
      let mainTextEl = textNodes[0] || null;
      if (textNodes.length > 1) {
        // Pick the one not inside a nested quote container role="link"
        mainTextEl =
          textNodes.find((el) => !el.closest('[role="link"]')) || textNodes[0];
      }
      const text = mainTextEl ? (mainTextEl.innerText || '').trim() : '';

      // Detect whether post relies primarily on attached media (image/video)
      const hasMedia = Boolean(
        article.querySelector(
          '[data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="videoComponent"]'
        )
      );

      // Extract author display name & @handle
      let authorName = 'X User';
      let authorHandle = '';
      const userNameBox = article.querySelector('[data-testid="User-Name"]');
      if (userNameBox) {
        const lines = (userNameBox.innerText || '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (lines.length > 0) authorName = lines[0];
        const handleLine = lines.find((l) => l.startsWith('@'));
        if (handleLine) authorHandle = handleLine;
      }

      // Avatar
      const avatarImg =
        article.querySelector('[data-testid="Tweet-User-Avatar"] img') ||
        article.querySelector('img[src*="profile_images"]');
      const avatarUrl = avatarImg ? avatarImg.src : '';

      // Metrics: Reply count & Like count
      let commentCount = 0;
      const replyBtn = article.querySelector('[data-testid="reply"]');
      if (replyBtn) {
        const fromAria = parseCountFromAriaLabel(replyBtn.getAttribute('aria-label'));
        commentCount =
          fromAria !== null && fromAria > 0
            ? fromAria
            : parseCompactCount(replyBtn.innerText);
      }

      let likeCount = 0;
      const likeBtn =
        article.querySelector('[data-testid="like"]') ||
        article.querySelector('[data-testid="unlike"]');
      if (likeBtn) {
        const fromAria = parseCountFromAriaLabel(likeBtn.getAttribute('aria-label'));
        likeCount =
          fromAria !== null && fromAria > 0
            ? fromAria
            : parseCompactCount(likeBtn.innerText);
      }

      const isoTime = timeEl ? timeEl.getAttribute('datetime') : null;
      const ageMinutes = computeAgeMinutes(isoTime);

      // Collect up to 8 visible comments if on detail view (or visible thread replies below)
      const topComments = [];
      if (this.isDetailView() && allArticles && allArticles[0] === article) {
        for (let i = 1; i < allArticles.length && topComments.length < 8; i++) {
          const replyTextEl = allArticles[i].querySelector('[data-testid="tweetText"]');
          const replyTxt = replyTextEl ? (replyTextEl.innerText || '').trim() : '';
          if (replyTxt && replyTxt.length >= 4 && replyTxt !== text) {
            topComments.push(replyTxt);
          }
        }
      }

      return {
        id: postId,
        platform: 'x',
        url: postUrl,
        authorName,
        authorHandle,
        avatarUrl,
        text,
        commentCount,
        likeCount,
        ageMinutes,
        hasMedia,
        topComments,
        isSweetSpot:
          commentCount >= SCAN_CONFIG.SWEET_COMMENTS_MIN &&
          commentCount <= SCAN_CONFIG.SWEET_COMMENTS_MAX
      };
    }
  };

  const ThreadsAdapter = {
    platform: 'threads',

    isDetailView() {
      return /^\/@?[^/]+\/post\/[A-Za-z0-9_-]+/.test(window.location.pathname);
    },

    findPostContainer(postAnchor) {
      // Climb up from /post/CODE permalink until we find the pressable card container
      // without swallowing sibling posts that have different /post/ codes.
      const targetHref = postAnchor.getAttribute('href') || '';
      const codeMatch = targetHref.match(/\/post\/([A-Za-z0-9_-]+)/);
      const targetCode = codeMatch ? codeMatch[1] : null;
      if (!targetCode) return null;

      let curr = postAnchor.parentElement;
      let best = curr;

      for (let depth = 0; depth < 10 && curr && curr !== document.body; depth++) {
        const postLinks = Array.from(curr.querySelectorAll('a[href*="/post/"]'));
        const distinctCodes = new Set();
        for (const a of postLinks) {
          const m = (a.getAttribute('href') || '').match(/\/post\/([A-Za-z0-9_-]+)/);
          if (m) distinctCodes.add(m[1]);
        }

        // Stop before a wrapper that holds multiple distinct posts
        if (distinctCodes.size > 1) {
          break;
        }

        best = curr;
        if (curr.getAttribute('data-pressable-container') === 'true') {
          break;
        }
        curr = curr.parentElement;
      }

      return best;
    },

    getPostElements() {
      const anchors = Array.from(document.querySelectorAll('a[href*="/post/"]'));
      const seenCodes = new Set();
      const containers = [];

      for (const a of anchors) {
        const href = a.getAttribute('href') || '';
        const m = href.match(/^\/@?([^/]+)\/post\/([A-Za-z0-9_-]+)/);
        if (!m) continue;
        const code = m[2];
        if (seenCodes.has(code)) continue;

        const container = this.findPostContainer(a);
        if (container) {
          seenCodes.add(code);
          container.__threadsMeta = {
            handle: m[1],
            code,
            anchor: a
          };
          containers.push(container);
        }
      }

      return containers;
    },

    extractMetricNearSvg(container, labelPatterns) {
      const svgs = Array.from(container.querySelectorAll('svg[aria-label]'));
      for (const svg of svgs) {
        const label = (svg.getAttribute('aria-label') || '').trim();
        if (!labelPatterns.some((rx) => rx.test(label))) continue;

        // Check button / interactive wrapper around the SVG for numeric counter text
        const btn = svg.closest('[role="button"], button, a') || svg.parentElement;
        if (btn) {
          const rawTxt = (btn.innerText || btn.textContent || '').trim();
          if (/\d/.test(rawTxt)) {
            return parseCompactCount(rawTxt);
          }
          // Sometimes counter sits in the immediate next sibling span
          const next = btn.nextElementSibling;
          if (next && /^\d[\d,.]*\s*[kKmM]?$/.test((next.textContent || '').trim())) {
            return parseCompactCount(next.textContent);
          }
        }
      }
      return 0;
    },

    extractPost(container, allContainers) {
      if (!container || !container.__threadsMeta) return null;
      const { handle, code } = container.__threadsMeta;

      const cleanHandle = handle.replace(/^@/, '');
      const postId = `threads_${code}`;
      const postUrl = `${window.location.origin}/@${cleanHandle}/post/${code}`;

      const timeEl = container.querySelector('time[datetime]');
      const isoTime = timeEl ? timeEl.getAttribute('datetime') : null;
      const ageMinutes = computeAgeMinutes(isoTime);

      // Avatar image & attached media detection
      const imgs = Array.from(container.querySelectorAll('img'));
      const avatarImg =
        imgs.find((img) => /profile|avatar|ảnh đại diện/i.test(img.alt || '')) ||
        imgs[0];
      const avatarUrl = avatarImg ? avatarImg.src : '';
      const hasMedia = Boolean(
        container.querySelector('video') ||
          imgs.some((img) => img !== avatarImg && (img.width > 120 || img.naturalWidth > 120))
      );

      // Extract post body text from dir="auto" spans/divs while skipping username & timestamps
      const dirBlocks = Array.from(container.querySelectorAll('[dir="auto"]'));
      const textParts = [];
      const seenText = new Set();

      for (const el of dirBlocks) {
        // Skip nested dir="auto" parents to avoid duplicating child text
        if (el.querySelector('[dir="auto"]')) continue;
        // Skip links to profile header or post timestamp
        if (el.closest('time')) continue;

        const t = (el.innerText || el.textContent || '').trim();
        if (!t) continue;
        if (t === cleanHandle || t === `@${cleanHandle}`) continue;
        if (/^(Translate|Dịch|View activity|Xem hoạt động|Pinned|Đã ghim)$/i.test(t)) continue;
        if (/^\d+\s*(s|m|h|d|w|giây|phút|giờ|ngày|tuần)$/i.test(t)) continue;
        if (/^\d[\d,.]*\s*[kKmM]?$/.test(t)) continue;

        if (!seenText.has(t)) {
          seenText.add(t);
          textParts.push(t);
        }
      }

      // First item is occasionally display name if distinct from handle; strip if very short header
      if (
        textParts.length > 1 &&
        textParts[0].length <= 28 &&
        !textParts[0].includes(' ')
      ) {
        textParts.shift();
      }

      const text = textParts.join('\n').trim();

      const commentCount = this.extractMetricNearSvg(container, [
        /reply/i,
        /comment/i,
        /trả lời/i,
        /bình luận/i
      ]);

      const likeCount = this.extractMetricNearSvg(container, [
        /^like$/i,
        /^unlike$/i,
        /thích/i
      ]);

      // Visible top comments when on a /post/CODE detail view
      const topComments = [];
      if (this.isDetailView() && allContainers && allContainers[0] === container) {
        for (let i = 1; i < allContainers.length && topComments.length < 8; i++) {
          const sub = this.extractPost(allContainers[i], null);
          if (sub && sub.text && sub.text.length >= 4 && sub.text !== text) {
            topComments.push(sub.text);
          }
        }
      }

      return {
        id: postId,
        platform: 'threads',
        url: postUrl,
        authorName: cleanHandle,
        authorHandle: `@${cleanHandle}`,
        avatarUrl,
        text,
        commentCount,
        likeCount,
        ageMinutes,
        hasMedia,
        topComments,
        isSweetSpot:
          commentCount >= SCAN_CONFIG.SWEET_COMMENTS_MIN &&
          commentCount <= SCAN_CONFIG.SWEET_COMMENTS_MAX
      };
    }
  };

  function getActiveAdapter() {
    const platform = detectPlatform();
    if (platform === 'x') return XAdapter;
    if (platform === 'threads') return ThreadsAdapter;
    return null;
  }

  // =========================================================================
  // 5. BOUNDED HUMAN-LIKE AUTO-SCROLL & BATCH COLLECTION
  // =========================================================================

  function randomInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function notifyProgress(payload) {
    chrome.runtime.sendMessage({ type: 'SCAN_PROGRESS', ...payload }, () => {
      void chrome.runtime.lastError;
    });
  }

  async function performHumanScrollStep(hadNewPostsLastStep) {
    const deltaDown = randomInt(SCAN_CONFIG.SCROLL_MIN_PX, SCAN_CONFIG.SCROLL_MAX_PX);
    window.scrollBy({ top: deltaDown, behavior: 'smooth' });

    // If previous scroll didn't reveal new posts (e.g. tall image/video), wait briefly; otherwise quick skim pause
    const pauseMs = hadNewPostsLastStep
      ? randomInt(SCAN_CONFIG.PAUSE_MIN_MS, SCAN_CONFIG.PAUSE_MAX_MS)
      : randomInt(420, 650);

    await sleep(pauseMs);
  }

  function orderElementsFromViewport(elements) {
    // Prioritize posts currently visible on screen (or below), before virtualized posts already scrolled above
    const visibleOrBelow = [];
    const scrolledAbove = [];
    for (const el of elements) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom >= 48) {
        visibleOrBelow.push(el);
      } else {
        scrolledAbove.push(el);
      }
    }
    return visibleOrBelow.concat(scrolledAbove);
  }

  async function scanMicroBatch(seenIdsArray = []) {
    const adapter = getActiveAdapter();
    if (!adapter) {
      return {
        ok: false,
        error: 'Hãy mở tab x.com hoặc threads.net / threads.com để quét bài.'
      };
    }

    activeScanAbort = false;
    const seenSet = new Set(Array.isArray(seenIdsArray) ? seenIdsArray : []);
    const inspectedThisRun = new Set();
    const collected = [];
    const isDetail = adapter.isDetailView();

    for (let step = 0; step <= SCAN_CONFIG.MAX_SCROLL_STEPS; step++) {
      if (activeScanAbort) break;

      const rawElements = adapter.getPostElements();
      const orderedElements = isDetail ? rawElements : orderElementsFromViewport(rawElements);
      const beforeStepCount = inspectedThisRun.size;

      for (let idx = 0; idx < orderedElements.length; idx++) {
        if (activeScanAbort) break;

        const post = adapter.extractPost(orderedElements[idx], rawElements);
        if (!post || !post.id) continue;

        if (seenSet.has(post.id) || inspectedThisRun.has(post.id)) {
          continue;
        }

        inspectedThisRun.add(post.id);

        const isFocalDetailPost = isDetail && orderedElements[idx] === rawElements[0] && collected.length === 0;
        if (passesHardFilter(post, adapter.platform, isFocalDetailPost)) {
          collected.push(post);
          seenSet.add(post.id);
        }

        notifyProgress({
          platform: adapter.platform,
          foundCount: collected.length,
          targetCount: SCAN_CONFIG.TARGET_BATCH_SIZE,
          inspectedCount: inspectedThisRun.size,
          maxInspected: SCAN_CONFIG.MAX_POSTS_INSPECTED
        });

        if (
          collected.length >= SCAN_CONFIG.TARGET_BATCH_SIZE ||
          inspectedThisRun.size >= SCAN_CONFIG.MAX_POSTS_INSPECTED
        ) {
          return {
            ok: true,
            platform: adapter.platform,
            posts: collected,
            inspectedCount: inspectedThisRun.size
          };
        }
      }

      if (isDetail && collected.length >= 1) {
        break;
      }

      const hadNewPosts = inspectedThisRun.size > beforeStepCount;
      if (step < SCAN_CONFIG.MAX_SCROLL_STEPS && !activeScanAbort) {
        await performHumanScrollStep(hadNewPosts);
      }
    }

    return {
      ok: true,
      platform: adapter.platform,
      posts: collected,
      inspectedCount: inspectedThisRun.size
    };
  }

  // Visual-only highlight helper when user opens/focuses a post (ZERO clicks, ZERO input injection)
  function highlightPostInDom(targetUrl) {
    if (!targetUrl) return false;
    let pathname = '';
    try {
      pathname = new URL(targetUrl).pathname;
    } catch (_) {
      return false;
    }

    const anchors = Array.from(document.querySelectorAll('a[href]'));
    const matchedAnchor = anchors.find((a) => {
      try {
        return new URL(a.href, window.location.origin).pathname === pathname;
      } catch (_) {
        return false;
      }
    });

    const card = matchedAnchor
      ? matchedAnchor.closest('article[data-testid="tweet"], [data-pressable-container="true"]') ||
        matchedAnchor.parentElement
      : document.querySelector('article[data-testid="tweet"]');

    if (!card) return false;

    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const prevOutline = card.style.outline;
    const prevOffset = card.style.outlineOffset;
    const prevRadius = card.style.borderRadius;
    const prevTransition = card.style.transition;

    card.style.transition = 'outline-color 0.25s ease';
    card.style.outline = '2px solid #1d9bf0';
    card.style.outlineOffset = '-2px';
    card.style.borderRadius = '12px';

    setTimeout(() => {
      card.style.outline = prevOutline;
      card.style.outlineOffset = prevOffset;
      card.style.borderRadius = prevRadius;
      card.style.transition = prevTransition;
    }, 2600);

    return true;
  }

  // =========================================================================
  // 6. MESSAGE LISTENER
  // =========================================================================

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;

    if (message.type === 'PING_ADAPTER') {
      const platform = detectPlatform();
      sendResponse({
        ok: true,
        platform,
        hostname: window.location.hostname,
        url: window.location.href
      });
      return false;
    }

    if (message.type === 'ABORT_SCAN') {
      activeScanAbort = true;
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'SCAN_POSTS') {
      scanMicroBatch(message.seenPostIds || [])
        .then((res) => sendResponse(res))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err && err.message ? err.message : 'Lỗi khi quét DOM'
          })
        );
      return true;
    }

    if (message.type === 'HIGHLIGHT_POST') {
      const highlighted = highlightPostInDom(message.url);
      sendResponse({ ok: highlighted });
      return false;
    }

    return false;
  });
})();
