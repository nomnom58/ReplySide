// ReplySide - adapters/threads-adapter.js
// Strictly read-only Threads Topic/Search DOM scanner.
// ACCOUNT SAFETY GUARANTEES:
// - ZERO auto-scroll: NEVER calls window.scrollBy or window.scrollTo.
// - ZERO synthetic actions: NEVER calls .click(), NEVER injects text or dispatches InputEvent.
// - ZERO private APIs: NEVER calls internal Meta / Threads GraphQL endpoints.

(() => {
  window.__REPLYSIDE_ADAPTERS__ = window.__REPLYSIDE_ADAPTERS__ || {};

  // =========================================================================
  // 1. THREADS-SPECIFIC HARD FILTER LISTS & REGEXES
  // =========================================================================

  const MIN_CLEAN_TEXT_LENGTH = 20;
  const MIN_CLEAN_WORD_COUNT = 4;

  // Non-Latin scripts to reject (Cyrillic, Hebrew, Arabic, Devanagari/Hindi, Bengali, Thai, Hangul, Kana, CJK, Greek)
  const NON_LATIN_SCRIPT_REGEX =
    /[\u0370-\u03FF\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0900-\u097F\u0980-\u09FF\u0E00-\u0E7F\u1100-\u11FF\u3040-\u30FF\u3130-\u318F\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/;

  // Vietnamese diacritics check
  const VIETNAMESE_CHAR_REGEX =
    /[ăâđêôơưáàảãạắằẳẵặấầẩẫậéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/i;

  // Non-English Latin stopwords (Spanish, Portuguese, French, Indonesian, Turkish, German)
  const OTHER_FOREIGN_STOPWORDS =
    /\b(que|para|como|pero|est[aá]n|una|los|las|por|avec|dans|pour|c'est|tidak|yang|untuk|dengan|bir|için|und|nicht|oder)\b/gi;

  const THREADS_BLACKLIST_KEYWORDS = [
    // 1. Sex / 18+ / NSFW / Thirst-trap spam
    '18+',
    'nsfw',
    'onlyfans',
    'fansly',
    'porn',
    'pornhub',
    'xvideos',
    'xnxx',
    'xxx',
    'nude',
    'nudes',
    'sex',
    'hentai',
    'jav',
    'fwb',
    'ons',
    'sugar baby',
    'sugar daddy',
    'sgbb',
    'sgdd',
    'khoe thân',
    'nhạy cảm',
    'chịch',
    'xoạc',
    'clip nóng',
    'lộ clip',
    'link full',
    'telegram kín',
    'nhóm kín',
    'gái gọi',
    'kích dục',
    'thủ dâm',

    // 2. Religion (Tôn giáo)
    'allah',
    'quran',
    'islam',
    'islamic',
    'muslim',
    'muslims',
    'jesus christ',
    'bible',
    'christianity',
    'buddhism',
    'buddhist',
    'hindu',
    'hinduism',
    'tôn giáo',
    'chúa giêsu',
    'kinh thánh',
    'phật pháp',
    'phật giáo',
    'công giáo',
    'hồi giáo',
    'đi lễ chùa',
    'nghiệp quả',
    'nhân quả báo ứng',
    'truyền đạo',

    // 3. Politics & War / Violence / Gore
    'trump',
    'biden',
    'kamala',
    'maga',
    'election',
    'israel',
    'palestine',
    'gaza',
    'hamas',
    'idf',
    'hezbollah',
    'ukraine',
    'genocide',
    'war crime',
    'terrorist',
    'terrorism',
    'gore',
    'beheading',
    'mass shooting',
    'suicide',
    'murder',
    'murdered',
    'chính trị',
    'phản động',
    'bầu cử',
    'chiến tranh',
    'khủng bố',
    'tự tử',
    'giết người',
    'thảm sát',

    // 4. Threads-specific Scam / Course-shilling / Gambling / Drama Bait
    'tuyển cộng tác viên',
    'tuyển ctv',
    'việc nhẹ lương cao',
    'kiếm tiền tại nhà',
    'tài xỉu',
    'cá độ',
    'cá cược',
    'nhà cái',
    'nổ hũ',
    'xóc đĩa',
    'lô đề',
    'vay tiền',
    'bốc bát họ',
    'giải ngân',
    'bóc phốt',
    'ngoại tình',
    'tiểu tam',
    'trà xanh',
    'đánh ghen',
    'pass đồ',
    'thanh lý gấp',
    'inbox nhận giá',
    'ib nhận giá',
    'airdrop',
    'presale',
    'memecoin',
    'seed phrase',
    'pump.fun',
    '100x gem',
    'khóa học làm giàu'
  ];

  const THREADS_BLACKLIST_PATTERNS = THREADS_BLACKLIST_KEYWORDS.map((kw) => {
    const escaped = kw.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu');
  });

  const THREADS_SPAM_LINK_PATTERNS = [
    /(?:^|[\s(])(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\//i,
    /\b(?:comment|reply|cmt)\s+["'“”]?[\w!+-]{1,20}["'“”]?\s+(?:and\s+i'?ll|to\s+get|để\s+nhận|mình\s+gửi)/i
  ];

  const UI_CHROME_LINE_REGEX =
    /^(Translate|Dịch|See translation|Xem bản dịch|Translated|Đã dịch|View activity|Xem hoạt động|Pinned|Đã ghim|Follow|Following|Theo dõi|Đang theo dõi|Author|Tác giả|Reposted|Đã đăng lại|Original audio|Âm thanh gốc|Edited|Đã chỉnh sửa)$/i;

  const RELATIVE_TIME_REGEX =
    /^\d+\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|w|wk|wks|y|yr|giây|phút|giờ|ngày|tuần|tháng|năm)$/i;

  const DATE_STAMP_REGEX =
    /^(?:\d{1,4}[/.-]\d{1,2}(?:[/.-]\d{1,4})?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:,?\s+\d{2,4})?|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?(?:,?\s+\d{2,4})?|\d{1,2}\s+thg\s+\d{1,2}(?:,?\s+\d{2,4})?|Yesterday|Hôm qua|Just now|Vừa xong)$/i;

  const STANDALONE_COUNTER_REGEX =
    /^\d[\d,.]*\s*(?:[kKmMbB]|nghìn|triệu)?(?:\s+(?:likes?|replies|comments?|reposts?|views?|lượt thích|trả lời|bình luận|lượt xem|bài đăng lại))?$/i;

  const BREADCRUMB_ARROW_REGEX = /^[>›»•·|/\\-]+$/;

  // =========================================================================
  // 2. HELPERS
  // =========================================================================

  function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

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

  function getAnchorPathname(anchor) {
    if (!anchor) return '';
    const rawHref = anchor.getAttribute('href') || '';
    if (!rawHref) return '';
    if (rawHref.startsWith('/')) {
      return rawHref.split('?')[0].split('#')[0];
    }
    try {
      const parsed = new URL(rawHref, window.location.origin);
      if (parsed.origin !== window.location.origin) return '';
      return parsed.pathname;
    } catch (_) {
      return '';
    }
  }

  function isNoisyHomeFeed() {
    const rawPath = window.location.pathname || '/';
    const normalizedPath = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath;
    const params = new URLSearchParams(window.location.search || '');
    const hasSearchQuery = Boolean((params.get('q') || '').trim());

    if (hasSearchQuery) return false;
    return normalizedPath === '/' || normalizedPath === '/for_you';
  }

  function classifyLanguage(text) {
    const cleaned = text
      .replace(/https?:\/\/\S+/gi, '')
      .replace(/[@#][\w.]+/g, '')
      .trim();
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

    const letters = cleaned.match(/[A-Za-zÀ-ÿ]/g) || [];
    const asciiLetters = cleaned.match(/[A-Za-z]/g) || [];
    if (letters.length === 0) return 'unknown';
    if (asciiLetters.length / letters.length < 0.9) {
      return 'other';
    }

    return 'en';
  }

  function passesThreadsHardFilter(post) {
    if (!post || !post.id || !post.url) return false;

    const rawText = (post.text || '').trim();
    const textWithoutUrls = rawText.replace(/https?:\/\/\S+/gi, '').trim();

    if (textWithoutUrls.length < MIN_CLEAN_TEXT_LENGTH) return false;

    const words = textWithoutUrls.split(/\s+/).filter(Boolean);
    if (words.length < MIN_CLEAN_WORD_COUNT) return false;

    for (const rx of THREADS_BLACKLIST_PATTERNS) {
      if (rx.test(rawText)) return false;
    }

    for (const rx of THREADS_SPAM_LINK_PATTERNS) {
      if (rx.test(rawText)) return false;
    }

    const lang = classifyLanguage(textWithoutUrls);
    if (lang !== 'en' && lang !== 'vi') {
      return false;
    }

    post.language = lang;
    return true;
  }

  function hasDirectOwnedText(dirEl) {
    const walker = document.createTreeWalker(dirEl, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      if ((node.nodeValue || '').trim().length > 0) {
        const owner = node.parentElement && node.parentElement.closest('[dir="auto"]');
        if (owner === dirEl) return true;
      }
      node = walker.nextNode();
    }
    return false;
  }

  function findLowestCommonAncestor(elA, elB, boundary) {
    if (!elA || !elB) return null;
    const ancestorsA = new Set();
    let curr = elA;
    while (curr && curr !== document.body) {
      ancestorsA.add(curr);
      if (curr === boundary) break;
      curr = curr.parentElement;
    }
    curr = elB;
    while (curr && curr !== document.body) {
      if (ancestorsA.has(curr)) return curr;
      if (curr === boundary) break;
      curr = curr.parentElement;
    }
    return null;
  }

  function orderElementsFromViewport(elements) {
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 800;
    const inViewport = [];
    const belowViewport = [];
    const aboveViewport = [];

    for (const el of elements) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom >= 40 && rect.top < viewportHeight) {
        inViewport.push({ el, top: rect.top });
      } else if (rect.top >= viewportHeight) {
        belowViewport.push({ el, top: rect.top });
      } else {
        aboveViewport.push({ el, top: rect.top });
      }
    }

    inViewport.sort((a, b) => a.top - b.top);
    belowViewport.sort((a, b) => a.top - b.top);
    aboveViewport.sort((a, b) => a.top - b.top);

    return inViewport
      .concat(belowViewport, aboveViewport)
      .map((item) => item.el);
  }

  // =========================================================================
  // 3. THREADS ADAPTER
  // =========================================================================

  const ThreadsAdapter = {
    platform: 'threads',
    _initialized: false,

    init() {
      this._initialized = true;
    },

    isNoisyHomeFeed,

    isDetailView() {
      return /^\/@?[^/]+\/post\/[A-Za-z0-9_-]+/.test(window.location.pathname || '');
    },

    findPostContainer(postAnchor) {
      if (!postAnchor) return null;
      const pathname = getAnchorPathname(postAnchor);
      const codeMatch = pathname.match(/^\/@?[^/]+\/post\/([A-Za-z0-9_-]+)/);
      if (!codeMatch) return null;

      // Prefer innermost pressable card container if it does not wrap sibling pressable cards
      const pressable = postAnchor.closest('[data-pressable-container="true"]');
      if (
        pressable &&
        pressable.querySelectorAll('[data-pressable-container="true"]').length === 0
      ) {
        return pressable;
      }

      let curr = postAnchor.parentElement;
      let best = curr;

      for (let depth = 0; depth < 10 && curr && curr !== document.body; depth++) {
        const postLinks = Array.from(curr.querySelectorAll('a[href*="/post/"]'));
        const distinctCodes = new Set();
        for (const a of postLinks) {
          const p = getAnchorPathname(a);
          const m = p.match(/^\/@?[^/]+\/post\/([A-Za-z0-9_-]+)/);
          if (m) distinctCodes.add(m[1]);
        }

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
      const seenContainers = new Set();
      const containers = [];

      for (const a of anchors) {
        const pathname = getAnchorPathname(a);
        const m = pathname.match(/^\/@?([^/]+)\/post\/([A-Za-z0-9_-]+)/);
        if (!m) continue;

        const handle = m[1];
        const code = m[2];
        if (seenCodes.has(code)) continue;

        const container = this.findPostContainer(a);
        if (!container || seenContainers.has(container)) continue;

        seenCodes.add(code);
        seenContainers.add(container);
        container.__threadsMeta = {
          handle,
          code,
          anchor: a
        };
        containers.push(container);
      }

      return containers;
    },

    isInsideQuotedPost(el, container, ownCode) {
      let curr = el;
      while (curr && curr !== container && curr !== document.body) {
        if (curr.tagName === 'DIV' || curr.tagName === 'ARTICLE' || curr.tagName === 'BLOCKQUOTE') {
          const innerLinks = curr.querySelectorAll('a[href*="/post/"]');
          if (innerLinks.length > 0) {
            let hasForeignPost = false;
            let hasOwnPost = false;
            for (const link of innerLinks) {
              const p = getAnchorPathname(link);
              const m = p.match(/^\/@?[^/]+\/post\/([A-Za-z0-9_-]+)/);
              if (!m) continue;
              if (m[1] === ownCode) hasOwnPost = true;
              else hasForeignPost = true;
            }
            if (hasForeignPost && !hasOwnPost) {
              return true;
            }
          }
        }
        curr = curr.parentElement;
      }
      return false;
    },

    extractMetricNearSvg(container, ownCode, labelPatterns) {
      const svgs = Array.from(container.querySelectorAll('svg[aria-label]'));
      for (const svg of svgs) {
        if (this.isInsideQuotedPost(svg, container, ownCode)) continue;
        const label = (svg.getAttribute('aria-label') || '').trim();
        if (!labelPatterns.some((rx) => rx.test(label))) continue;

        const btn = svg.closest('[role="button"], button, a') || svg.parentElement;
        if (btn) {
          const ariaTxt = btn.getAttribute('aria-label') || '';
          if (/\d/.test(ariaTxt)) {
            return parseCompactCount(ariaTxt);
          }

          const rawTxt = (btn.innerText || btn.textContent || '').trim();
          if (/\d/.test(rawTxt)) {
            return parseCompactCount(rawTxt);
          }

          const next = btn.nextElementSibling;
          if (
            next &&
            /^\d[\d,.]*\s*(?:[kKmMbB]|nghìn|triệu)?$/.test((next.textContent || '').trim())
          ) {
            return parseCompactCount(next.textContent);
          }
        }
      }
      return 0;
    },

    extractCleanText(container, cleanHandle, code, anchor, topicLabel) {
      // Identify compact header row (username > TopicName 06/15/26) if isolated from body
      const authorAnchors = Array.from(container.querySelectorAll('a[href]')).filter((a) => {
        const p = getAnchorPathname(a).replace(/\/+$/, '');
        return p === `/@${cleanHandle}` || p === `/${cleanHandle}`;
      });
      const headerAuthorAnchor = authorAnchors[0] || null;
      const headerTimeEl =
        Array.from(container.querySelectorAll('time')).find(
          (t) => !this.isInsideQuotedPost(t, container, code)
        ) || anchor;

      let compactHeaderRow = null;
      if (headerAuthorAnchor && headerTimeEl) {
        const lca = findLowestCommonAncestor(headerAuthorAnchor, headerTimeEl, container);
        if (lca && lca !== container) {
          const lcaText = (lca.innerText || lca.textContent || '').trim();
          if (lcaText.length > 0 && lcaText.length <= 130) {
            compactHeaderRow = lca;
          }
        }
      }

      const combinedHeaderRegex = new RegExp(
        `^@?${escapeRegex(cleanHandle)}\\s*[>›»•·]\\s*.+$`,
        'i'
      );
      const normalizedTopic = (topicLabel || '').trim().toLowerCase();

      const dirBlocks = Array.from(container.querySelectorAll('[dir="auto"]'));
      const consumedElements = new Set();
      const textParts = [];
      const seenText = new Set();
      let justSawBreadcrumbArrow = false;

      for (const el of dirBlocks) {
        if (consumedElements.has(el)) continue;

        // If element contains descendant [dir="auto"], only take it as one paragraph
        // when it directly owns paragraph text around inline links/hashtags/mentions.
        const subDirNodes = el.querySelectorAll('[dir="auto"]');
        if (subDirNodes.length > 0) {
          if (!hasDirectOwnedText(el)) {
            continue;
          }
          for (const sub of subDirNodes) {
            consumedElements.add(sub);
          }
        }

        if (compactHeaderRow && compactHeaderRow.contains(el)) continue;
        if (this.isInsideQuotedPost(el, container, code)) continue;
        if (el.closest('time')) continue;

        // Skip permalink timestamp anchors
        const postLink = el.closest('a[href*="/post/"]');
        if (postLink) {
          const linkText = (postLink.innerText || postLink.textContent || '').trim();
          if (
            postLink.querySelector('time') ||
            linkText.length <= 24 ||
            RELATIVE_TIME_REGEX.test(linkText) ||
            DATE_STAMP_REGEX.test(linkText)
          ) {
            continue;
          }
        }

        // Skip interactive action buttons (Like, Reply, Translate, Follow, etc.)
        const buttonAncestor = el.closest('button, [role="button"]');
        if (buttonAncestor && buttonAncestor !== container) {
          const btnText = (buttonAncestor.innerText || buttonAncestor.textContent || '').trim();
          if (
            buttonAncestor.querySelector('svg[aria-label]') ||
            UI_CHROME_LINE_REGEX.test(btnText)
          ) {
            continue;
          }
        }

        const rawBlock = (el.innerText || el.textContent || '').trim();
        if (!rawBlock) continue;

        if (BREADCRUMB_ARROW_REGEX.test(rawBlock)) {
          justSawBreadcrumbArrow = true;
          continue;
        }

        // Skip topic breadcrumb right after `>` or inside header topic anchor before timestamp
        const topicAnchor = el.closest(
          'a[href*="/search"], a[href*="/tag/"], a[href*="/custom_feed/"], a[href*="/communities/"]'
        );
        const precedesHeaderTime =
          headerTimeEl &&
          Boolean(el.compareDocumentPosition(headerTimeEl) & Node.DOCUMENT_POSITION_FOLLOWING);

        if (justSawBreadcrumbArrow && rawBlock.length <= 55 && !rawBlock.includes('\n')) {
          justSawBreadcrumbArrow = false;
          continue;
        }
        justSawBreadcrumbArrow = false;

        if (topicAnchor && precedesHeaderTime && rawBlock.length <= 55 && !rawBlock.includes('\n')) {
          continue;
        }

        // Clean line-by-line inside block to remove residual header/chrome lines
        const cleanedLines = [];
        const rawLines = rawBlock.split(/\r?\n/);

        for (const rawLine of rawLines) {
          const line = rawLine.trim();
          if (!line) continue;
          if (line === cleanHandle || line === `@${cleanHandle}`) continue;
          if (BREADCRUMB_ARROW_REGEX.test(line)) continue;
          if (combinedHeaderRegex.test(line) && line.length <= 90) continue;
          if (/^[>›»]\s*\S/.test(line) && textParts.length === 0 && line.length <= 55) continue;
          if (UI_CHROME_LINE_REGEX.test(line)) continue;
          if (RELATIVE_TIME_REGEX.test(line)) continue;
          if (DATE_STAMP_REGEX.test(line)) continue;
          if (STANDALONE_COUNTER_REGEX.test(line)) continue;
          if (
            normalizedTopic &&
            textParts.length === 0 &&
            cleanedLines.length === 0 &&
            precedesHeaderTime &&
            line.toLowerCase() === normalizedTopic
          ) {
            continue;
          }
          cleanedLines.push(line);
        }

        const cleanedBlock = cleanedLines.join('\n').trim();
        if (!cleanedBlock) continue;

        if (!seenText.has(cleanedBlock)) {
          seenText.add(cleanedBlock);
          textParts.push(cleanedBlock);
        }
      }

      return textParts.join('\n').trim();
    },

    extractPost(container, allContainers, topicLabel = '') {
      if (!container || !container.__threadsMeta) return null;
      const { handle, code, anchor } = container.__threadsMeta;

      const cleanHandle = handle.replace(/^@/, '');
      const postId = `threads_${code}`;
      const postUrl = `${window.location.origin}/@${cleanHandle}/post/${code}`;

      // Avatar extraction
      const imgs = Array.from(container.querySelectorAll('img')).filter(
        (img) => !this.isInsideQuotedPost(img, container, code)
      );
      const avatarImg =
        imgs.find((img) => {
          const alt = (img.alt || '').toLowerCase();
          return (
            alt.includes(cleanHandle.toLowerCase()) ||
            /profile|avatar|ảnh đại diện/i.test(alt)
          );
        }) ||
        container.querySelector(`a[href="/@${cleanHandle}"] img, a[href="/${cleanHandle}"] img`) ||
        imgs[0];
      const avatarUrl = avatarImg ? avatarImg.src : '';

      const text = this.extractCleanText(container, cleanHandle, code, anchor, topicLabel);

      let commentCount = this.extractMetricNearSvg(container, code, [
        /reply/i,
        /comment/i,
        /trả lời/i,
        /bình luận/i
      ]);

      let likeCount = this.extractMetricNearSvg(container, code, [
        /^like$/i,
        /^unlike$/i,
        /thích/i
      ]);

      // Fallback text counter check if SVG counter text wasn't rendered inside button
      if (commentCount === 0 || likeCount === 0) {
        const footerSpans = Array.from(container.querySelectorAll('span, a'));
        for (const node of footerSpans) {
          if (this.isInsideQuotedPost(node, container, code)) continue;
          const t = (node.textContent || '').trim();
          if (!t || t.length > 32) continue;
          if (commentCount === 0) {
            const cm = t.match(/^(\d[\d,.]*\s*(?:[kKmMbB]|nghìn|triệu)?)\s+(?:replies|reply|comments?|trả lời|bình luận)$/i);
            if (cm) commentCount = parseCompactCount(cm[1]);
          }
          if (likeCount === 0) {
            const lm = t.match(/^(\d[\d,.]*\s*(?:[kKmMbB]|nghìn|triệu)?)\s+(?:likes?|lượt thích)$/i);
            if (lm) likeCount = parseCompactCount(lm[1]);
          }
        }
      }

      // Visible top comments when on a /post/CODE detail view
      const topComments = [];
      if (this.isDetailView() && allContainers && allContainers[0] === container) {
        for (let i = 1; i < allContainers.length && topComments.length < 8; i++) {
          const sub = this.extractPost(allContainers[i], null, topicLabel);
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
        language: 'en',
        topComments,
        topicLabel: topicLabel || ''
      };
    },

    async scanPosts({
      seenPostIds = [],
      limit = 10,
      topicLabel = '',
      allowHomeFeed = false
    } = {}) {
      if (this.isNoisyHomeFeed() && !allowHomeFeed) {
        return {
          ok: true,
          platform: 'threads',
          posts: [],
          inspectedCount: 0,
          isHomeFeedBlocked: true
        };
      }

      const maxResults = Math.max(1, Number(limit) || 10);
      const seenSet = new Set(Array.isArray(seenPostIds) ? seenPostIds : []);
      const inspectedThisRun = new Set();
      const collected = [];

      const rawElements = this.getPostElements();
      const isDetail = this.isDetailView();
      const orderedElements = isDetail ? rawElements : orderElementsFromViewport(rawElements);

      for (let i = 0; i < orderedElements.length; i++) {
        const post = this.extractPost(orderedElements[i], rawElements, topicLabel);
        if (!post || !post.id) continue;

        if (seenSet.has(post.id) || inspectedThisRun.has(post.id)) {
          continue;
        }

        inspectedThisRun.add(post.id);

        if (passesThreadsHardFilter(post)) {
          collected.push(post);
          seenSet.add(post.id);

          if (collected.length >= maxResults) {
            break;
          }
        }
      }

      return {
        ok: true,
        platform: 'threads',
        posts: collected,
        inspectedCount: inspectedThisRun.size,
        isHomeFeedBlocked: false
      };
    },

    highlightPost(targetUrl) {
      if (!targetUrl) return false;

      let targetPath = '';
      let targetCode = '';
      try {
        targetPath = new URL(targetUrl, window.location.origin).pathname;
        const m = targetPath.match(/\/post\/([A-Za-z0-9_-]+)/);
        if (m) targetCode = m[1];
      } catch (_) {
        return false;
      }

      const anchors = Array.from(document.querySelectorAll('a[href*="/post/"]'));
      const matchedAnchor = anchors.find((a) => {
        const p = getAnchorPathname(a);
        if (!p) return false;
        if (p === targetPath) return true;
        if (targetCode) {
          const m = p.match(/^\/@?[^/]+\/post\/([A-Za-z0-9_-]+)/);
          return Boolean(m && m[1] === targetCode);
        }
        return false;
      });

      const card = matchedAnchor
        ? this.findPostContainer(matchedAnchor) ||
          matchedAnchor.closest('[data-pressable-container="true"]') ||
          matchedAnchor.parentElement
        : null;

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
      }, 2500);

      return true;
    }
  };

  window.__REPLYSIDE_ADAPTERS__.threads = ThreadsAdapter;
})();
