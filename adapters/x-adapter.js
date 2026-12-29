// ReplySide - adapters/x-adapter.js
// Strictly read-only X (x.com / twitter.com) instant DOM feed scanner,
// passive RAM feed buffer, and hard safety/topic filter.
//
// ACCOUNT SAFETY GUARANTEES:
// - ZERO auto-scrolling (never calls window.scrollBy or window.scrollTo).
// - ZERO automated clicks (never calls .click() on any element).
// - ZERO text injection or synthetic InputEvent / KeyboardEvent dispatch.
// - ZERO calls to internal X / Twitter APIs.

(() => {
  window.__REPLYSIDE_ADAPTERS__ = window.__REPLYSIDE_ADAPTERS__ || {};
  if (window.__REPLYSIDE_ADAPTERS__.x) {
    return;
  }

  // =========================================================================
  // 1. CONSTANTS & PRE-COMPILED HARD FILTERS
  // =========================================================================

  const PASSIVE_BUFFER_MAX = 80;
  const OBSERVER_DEBOUNCE_MS = 220;
  const MIN_CLEAN_TEXT_LENGTH = 10;
  const MIN_CLEAN_WORD_COUNT = 2;

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // Builds a single pre-compiled Unicode-boundary regex from exact terms/phrases.
  // Flexible whitespace (\s+) is allowed inside multi-word phrases.
  function buildBoundaryRegex(terms) {
    const patterns = terms
      .map((t) => t.trim())
      .filter(Boolean)
      .map((t) => escapeRegex(t).replace(/\s+/g, '\\s+'));
    return new RegExp(`(?<![\\p{L}\\p{N}])(?:${patterns.join('|')})(?![\\p{L}\\p{N}])`, 'iu');
  }

  // 1) Sex / 18+ / NSFW (note: "18+" is checked via NSFW_18PLUS_REGEX below so "18+ years/features" isn't false-flagged)
  const NSFW_TERMS = [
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
    'nudity',
    'hentai',
    'sex tape',
    'have sex',
    'anal sex',
    'oral sex',
    'boobs',
    'tits',
    'pussy',
    'dick pic',
    'blowjob',
    'handjob',
    'gangbang',
    'milf',
    'bdsm',
    'fetish',
    'camgirl',
    'camgirls',
    'hookup',
    'hookups',
    'adult content',
    'adult video',
    'leaked nudes',
    'leaked tape',
    'jav',
    'cumshot',
    'orgasm',
    'masturbate',
    'masturbation',
    'stripper',
    'escort service',
    'horny',
    'slut',
    'chịch',
    'khỏa thân',
    'khoả thân',
    'phim sex',
    'ảnh sex',
    'clip sex',
    'ảnh nóng',
    'lộ clip',
    'khoe hàng',
    'gái gọi',
    'khiêu dâm',
    'mại dâm',
    'loạn luân',
    'ấu dâm'
  ];

  // Matches "18+" in NSFW contexts while allowing normal quantities like "18+ years", "18+ months", "18+ features"
  const NSFW_18PLUS_REGEX =
    /(?<![\p{L}\p{N}])18\+(?![\p{L}\p{N}])(?!\s*(?:years?|yrs?|months?|mos?|weeks?|days?|hours?|hrs?|mins?|minutes?|seconds?|features?|countries|languages?|users?|clients?|customers?|projects?|products?|companies|teams?|members?|people|pages?|tools?|apps?|agents?|models?|repos?|commits?|stars?|episodes?|chapters?|books?|courses?|steps?|tips?|%)\b)/iu;

  // 2) Religion (Tôn giáo) — word-bounded so casual "god" doesn't false-trigger,
  //    while religious preaching phrases ("pray to god", "word of god", etc.) do.
  const RELIGION_TERMS = [
    'allah',
    'quran',
    'koran',
    'islam',
    'islamic',
    'muslim',
    'muslims',
    'prophet muhammad',
    'jesus christ',
    'lord jesus',
    'christians',
    'christianity',
    'bible verse',
    'holy bible',
    'holy scripture',
    'gospel',
    'church',
    'mosque',
    'synagogue',
    'catholic',
    'catholicism',
    'vatican',
    'hindu',
    'hinduism',
    'buddhism',
    'buddhist',
    'zionist',
    'zionists',
    'zionism',
    'jewish',
    'judaism',
    'torah',
    'talmud',
    'pray to god',
    'word of god',
    'kingdom of god',
    'servant of god',
    'children of god',
    'fear of god',
    'faith in god',
    'praise the lord',
    'lord and savior',
    'holy spirit',
    'amen',
    'alhamdulillah',
    'inshallah',
    'subhanallah',
    'mashallah',
    'haram',
    'sharia',
    'jihad',
    'tôn giáo',
    'chúa giêsu',
    'chúa trời',
    'đức chúa',
    'kinh thánh',
    'công giáo',
    'đạo tin lành',
    'hội thánh tin lành',
    'phật giáo',
    'đức phật',
    'kinh phật',
    'hồi giáo',
    'thánh allah'
  ];

  // 3) Politics & War / Gore / Violence
  const POLITICS_VIOLENCE_TERMS = [
    'trump',
    'biden',
    'kamala',
    'maga',
    'democrat',
    'democrats',
    'republican',
    'republicans',
    'election',
    'election fraud',
    'senate',
    'senator',
    'congress',
    'parliament',
    'leftist',
    'leftists',
    'left-wing',
    'right-wing',
    'far-right',
    'far-left',
    'antifa',
    'fascist',
    'fascism',
    'communist',
    'communism',
    'israel',
    'palestine',
    'palestinian',
    'palestinians',
    'gaza',
    'hamas',
    'hezbollah',
    'idf',
    'netanyahu',
    'ukraine',
    'putin',
    'zelensky',
    'genocide',
    'ethnic cleansing',
    'war crime',
    'war crimes',
    'airstrike',
    'missile strike',
    'terrorist',
    'terrorists',
    'terrorism',
    'isis',
    'taliban',
    'mass shooting',
    'gunmen',
    'assassination',
    'murder',
    'murdered',
    'homicide',
    'gore',
    'beheading',
    'beheaded',
    'decapitated',
    'dismembered',
    'dead body',
    'corpse',
    'suicide',
    'self-harm',
    'kill yourself',
    'hiếp dâm',
    'chính trị',
    'bầu cử',
    'quốc hội',
    'biểu tình',
    'bạo động',
    'khủng bố',
    'chiến tranh',
    'thảm sát',
    'giết người',
    'tự tử',
    'chặt đầu',
    'máu me'
  ];

  // Vietnamese political "đảng" excluding non-political compounds like "quang đảng" (sunny) / "phóng đảng"
  const VN_PARTY_REGEX = /(?<![\p{L}\p{N}])(?<!quang\s|phóng\s)đảng(?![\p{L}\p{N}])/iu;

  // 4) Crypto / Airdrop / Giveaway spam
  const CRYPTO_SPAM_TERMS = [
    'airdrop',
    'airdrops',
    'presale',
    'whitelist',
    'allowlist',
    'memecoin',
    'memecoins',
    'meme coin',
    'shitcoin',
    'seed phrase',
    'token launch',
    'fair launch',
    '100x gem',
    '1000x gem',
    'pump.fun',
    'dexscreener',
    'dextools',
    'raydium',
    'pancakeswap',
    'uniswap',
    '$sol',
    '$btc',
    '$eth',
    '$bnb',
    '$xrp',
    '$doge',
    '$pepe',
    '$shib',
    '$sui',
    '$ton',
    'free giveaway',
    'crypto giveaway',
    'nft giveaway',
    'giveaway alert',
    'free mint',
    'claim airdrop',
    'auto dm'
  ];

  const NSFW_REGEX = buildBoundaryRegex(NSFW_TERMS);
  const RELIGION_REGEX = buildBoundaryRegex(RELIGION_TERMS);
  const POLITICS_VIOLENCE_REGEX = buildBoundaryRegex(POLITICS_VIOLENCE_TERMS);
  const CRYPTO_SPAM_REGEX = buildBoundaryRegex(CRYPTO_SPAM_TERMS);

  // Crypto multi-cashtag spam (3+ cashtags in one tweet, e.g. "$SOL $BONK $WIF") or contract addresses
  const CRYPTO_PATTERN_REGEXES = [
    /\$[A-Za-z]{2,10}\b[\s\S]{0,60}\$[A-Za-z]{2,10}\b[\s\S]{0,60}\$[A-Za-z]{2,10}\b/,
    /\b0x[a-fA-F0-9]{40}\b/,
    /\b[1-9A-HJ-NP-Za-km-z]{32,44}pump\b/
  ];

  // Engagement-bait giveaway patterns & spam shortlinks / Telegram links
  const ENGAGEMENT_BAIT_PATTERNS = [
    /\b(?:comment|reply)\s+["'“”‘’]?[\w!+$#-]{1,20}["'“”‘’]?\s+(?:and\s+i'?ll\s+(?:dm|send)|to\s+get\s+(?:the|my|your|access|free|it|a)\b|for\s+(?:free\s+)?access\b|so\s+i\s+can\s+(?:dm|send))/i,
    /\b(?:comment|reply)\b[^.\n]{0,45}\band\s+i'?ll\s+(?:dm|send)\b/i,
    /\bdrop\s+(?:a|an)\s+["'“”🔥👋🚀💯⚡✨]?[\w!+-]*["'“”]?\s*(?:in\s+the\s+comments|below)\s+(?:and\s+i'?ll|to\s+get)\b/i,
    /\b(?:like\s*[+&]\s*(?:rt|repost)|(?:rt|repost)\s*[+&]\s*follow|must\s+be\s+following\s+so\s+i\s+can\s+dm)\b/i,
    /\bi'?ll\s+dm\s+(?:you|everyone)\s+(?:the\s+)?(?:link|template|guide|notion|pdf|playbook|prompt|access)\b/i,
    /(?:^|[\s(])(?:https?:\/\/)?(?:t\.me\/|bit\.ly\/|tinyurl\.com\/|onlyfans\.com\/|fansly\.com\/|pump\.fun\/|dexscreener\.com\/)/i
  ];

  // Blocked external card preview domains (catches link-card spam even when tweet text hides URL)
  const BLOCKED_CARD_DOMAIN_REGEX =
    /\b(?:onlyfans\.com|fansly\.com|pornhub\.com|t\.me|bit\.ly|pump\.fun|dexscreener\.com)\b/i;

  // Non-Latin foreign script LETTERS (Cyrillic, Hebrew, Arabic, Devanagari/Indic, Thai/Lao,
  // Burmese, Georgian, Hangul/Korean, Hiragana, Katakana letters excluding middle-dot bullet \u30FB, CJK).
  // Note: Greek (\u0370-\u03FF) is checked separately by ratio so tech units like "50μs", "Δ", "β", "λ" pass!
  const FOREIGN_SCRIPT_LETTER_REGEX =
    /[\u0400-\u052F\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\u0900-\u0D7F\u0E00-\u0EFF\u1000-\u109F\u10A0-\u10FF\u1100-\u11FF\u3041-\u3096\u30A1-\u30FA\u3130-\u318F\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/g;

  const GREEK_LETTER_REGEX = /[\u0370-\u03FF]/g;

  // Vietnamese diacritics check (Unicode-aware case-insensitive so ALL-CAPS Vietnamese matches too)
  const VIETNAMESE_CHAR_REGEX =
    /[ăâđêôơưáàảãạắằẳẵặấầẩẫậéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/iu;

  // Strictly non-English Latin stopwords (removed English collisions like "pour", "para", "las", "como", "yang")
  const OTHER_LATIN_STOPWORDS =
    /\b(que|pero|est[aá]n|una|los|muy|más|tamb[ií]én|porque|cuando|tiene|você|não|uma|mais|avec|dans|c'est|sont|nous|vous|même|était|tidak|untuk|dengan|için|değil|und|nicht|oder|aber|wir|sono|della|questo|niet|voor|naar)\b/gi;

  const CORE_ENGLISH_WORDS =
    /\b(the|and|for|that|with|this|have|from|your|are|was|but|not|you|what|how|why|when|just|into|about|they|will|can|our|more|out|who)\b/gi;

  // =========================================================================
  // 2. HELPERS: HOST, COUNTS, LANGUAGE & HARD FILTER
  // =========================================================================

  function createEmptyRejectReasons() {
    return {
      noStatusLink: 0,
      noHandle: 0,
      noText: 0,
      tooShort: 0,
      nsfw: 0,
      religion: 0,
      politics: 0,
      crypto: 0,
      spam: 0,
      blockedCard: 0,
      lang: 0
    };
  }

  function isXHost() {
    const host = (window.location.hostname || '').toLowerCase();
    return (
      host === 'x.com' ||
      host.endsWith('.x.com') ||
      host === 'twitter.com' ||
      host.endsWith('.twitter.com')
    );
  }

  function isDetailView() {
    return /\/status(?:es)?\/\d+/.test(window.location.pathname || '');
  }

  function hashString36(input) {
    let h = 2166136261;
    const s = String(input || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function parseCompactCount(raw) {
    if (raw === null || raw === undefined) return 0;
    let str = String(raw).trim();
    if (!str) return 0;

    // Handle decimal comma before compact unit (e.g. "1,2 N" or "1,5K") vs thousands comma ("1,203")
    if (/^\d+,\d{1,2}\s*(?:[kKmMbB]|nghìn|triệu)\b/i.test(str)) {
      str = str.replace(',', '.');
    } else {
      str = str.replace(/,/g, '');
    }

    const match = str.match(/(\d+(?:\.\d+)?)\s*([kKmMbB]|nghìn|triệu)?/i);
    if (!match) return 0;

    let num = parseFloat(match[1]);
    if (Number.isNaN(num)) return 0;

    const unit = (match[2] || '').toLowerCase();
    if (unit === 'k' || unit === 'nghìn') num *= 1000;
    else if (unit === 'm' || unit === 'triệu') num *= 1000000;
    else if (unit === 'b') num *= 1000000000;

    return Math.round(num);
  }

  function parseCountFromButton(btn) {
    if (!btn) return 0;
    const aria = btn.getAttribute('aria-label');
    if (aria) {
      const m = String(aria).match(/(\d[\d,.]*\s*(?:[kKmMbB]|nghìn|triệu)?)/i);
      if (m) {
        const parsed = parseCompactCount(m[1]);
        if (parsed > 0) return parsed;
      }
    }
    return parseCompactCount(btn.innerText || btn.textContent || '');
  }

  function stripUrls(text) {
    return String(text || '')
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/\b(?:pic\.twitter\.com|x\.com|twitter\.com)\/\S+/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function hasDisallowedForeignScript(text) {
    if (!text) return false;
    // Strip common ASCII/kaomoji shrug ¯\_(ツ)_/¯ so ツ doesn't count as Japanese
    const cleaned = String(text)
      .normalize('NFKC')
      .replace(/¯\\_\(ツ\)_\/¯/g, ' ');

    const foreignLetters = cleaned.match(FOREIGN_SCRIPT_LETTER_REGEX);
    if (foreignLetters) {
      const allLetters = cleaned.match(/\p{L}/gu) || [];
      if (foreignLetters.length >= 2) return true;
      if (foreignLetters.length === 1 && allLetters.length < 15) return true;
    }

    const greekLetters = cleaned.match(GREEK_LETTER_REGEX);
    if (greekLetters && greekLetters.length >= 4) {
      const allLetters = cleaned.match(/\p{L}/gu) || [];
      if (allLetters.length > 0 && greekLetters.length / allLetters.length > 0.25) {
        return true;
      }
    }

    return false;
  }

  function classifyLanguage(textWithoutUrls) {
    if (!textWithoutUrls) return 'other';

    // Normalize fancy Unicode bold/italic styling (e.g. "𝗛𝗲𝗮𝗹𝘁𝗵 𝗧𝗲𝗰𝗵" -> "Health Tech")
    const normalized = String(textWithoutUrls).normalize('NFKC');

    if (hasDisallowedForeignScript(normalized)) {
      return 'other';
    }

    const strippedHandlesTags = normalized
      .replace(/[@#$][A-Za-z0-9_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    // If tweet is mostly hashtags/mentions around words, fall back to normalized text without @/# symbols
    const basis =
      strippedHandlesTags && /\p{L}/u.test(strippedHandlesTags)
        ? strippedHandlesTags
        : normalized.replace(/[@#$]/g, ' ').trim();

    if (!basis) return 'other';

    if (VIETNAMESE_CHAR_REGEX.test(basis)) {
      return 'vi';
    }

    const allLetters = basis.match(/\p{L}/gu) || [];
    if (allLetters.length === 0) return 'other';

    const foreignStopMatches = basis.match(OTHER_LATIN_STOPWORDS) || [];
    const englishWordMatches = basis.match(CORE_ENGLISH_WORDS) || [];
    if (foreignStopMatches.length >= 2 && foreignStopMatches.length > englishWordMatches.length) {
      return 'other';
    }

    // Check non-Vietnamese Latin accented characters (e.g. Spanish/French/Turkish/Polish: À-ÖØ-öø-ž)
    // rather than penalizing stylized Unicode small-caps English.
    const nonViAccented = basis.match(/[À-ÖØ-öø-ž]/g) || [];
    if (nonViAccented.length >= 3 && nonViAccented.length / allLetters.length > 0.15) {
      return 'other';
    }

    return 'en';
  }

  // All content/language/spam/keyword filters DISABLED per user request:
  // Grab the top 10 posts directly from the X feed as-is.
  function evaluateHardFilter(rawPost) {
    if (!rawPost || !rawPost.id || !rawPost.url) {
      return { ok: false, reason: 'noStatusLink', detail: 'missing id or url' };
    }

    const rawText = (rawPost.text || '').trim();
    if (!rawText) {
      return { ok: false, reason: 'noText', detail: 'empty text' };
    }

    const lang = VIETNAMESE_CHAR_REGEX.test(rawText) ? 'vi' : 'en';
    rawPost.language = lang;
    return { ok: true, language: lang };
  }

  function XHardFilter(rawPost) {
    return evaluateHardFilter(rawPost).ok;
  }

  // =========================================================================
  // 3. DOM EXTRACTION FOR X ARTICLES
  // =========================================================================

  const RESERVED_PATH_SEGMENTS = new Set([
    'i',
    'web',
    'home',
    'explore',
    'notifications',
    'messages',
    'search',
    'settings',
    'compose',
    'hashtag',
    'intent',
    'communities',
    'lists',
    'bookmarks',
    'jobs',
    'grok'
  ]);

  // Weak reference map from generated post URL -> live DOM article (supports highlighting ad cards without /status/ links)
  const recentArticleByUrl = new Map();

  function rememberArticleForUrl(url, article) {
    if (!url || !article) return;
    if (recentArticleByUrl.size >= 120) {
      const firstKey = recentArticleByUrl.keys().next().value;
      if (firstKey !== undefined) recentArticleByUrl.delete(firstKey);
    }
    recentArticleByUrl.set(
      url,
      typeof WeakRef === 'function' ? new WeakRef(article) : article
    );
  }

  // A nested Quote Tweet card on X is a <div role="link"> inside the article that has its own
  // quoted author header ([data-testid="User-Name"] or avatar) and does NOT wrap the outer tweet's reply/like bar.
  function isInsideQuoteCard(node, article) {
    if (!node || !article) return false;
    let curr = node.parentElement;
    while (curr && curr !== article) {
      if (curr.tagName === 'DIV' && curr.getAttribute('role') === 'link') {
        const hasOwnAuthor = Boolean(
          curr.querySelector('[data-testid="User-Name"], [data-testid="Tweet-User-Avatar"]')
        );
        const wrapsMainActions = Boolean(
          curr.querySelector('[data-testid="reply"], [data-testid="like"], [data-testid="unlike"]')
        );
        if (hasOwnAuthor && !wrapsMainActions) {
          return true;
        }
      }
      curr = curr.parentElement;
    }
    return false;
  }

  function extractHandleFromAnchors(root, article) {
    if (!root) return '';
    const anchors = root.querySelectorAll('a[href]');
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i];
      if (article && isInsideQuoteCard(a, article)) continue;
      if (a.closest('[data-testid="socialContext"]')) continue;
      if (a.closest('[data-testid="tweetText"]')) continue;
      try {
        const u = new URL(a.href, window.location.origin);
        const m = u.pathname.match(/^\/([A-Za-z0-9_]{1,20})$/);
        if (m && !RESERVED_PATH_SEGMENTS.has(m[1].toLowerCase())) {
          return m[1];
        }
      } catch (_) {}
    }
    return '';
  }

  function extractTweetTextFromArticle(article) {
    const primaryCandidates = Array.from(
      article.querySelectorAll(
        '[data-testid="tweetText"], [data-testid="twitter-article-title"], [data-testid="longformRichTextComponent"]'
      )
    );

    const outerPrimary = primaryCandidates.filter(
      (el) =>
        !isInsideQuoteCard(el, article) &&
        !primaryCandidates.some((other) => other !== el && other.contains(el))
    );

    const textBlocks = [];
    const primaryElementsUsed = [];

    for (let i = 0; i < outerPrimary.length; i++) {
      const t = (outerPrimary[i].innerText || outerPrimary[i].textContent || '').trim();
      if (t && !textBlocks.includes(t)) {
        textBlocks.push(t);
        primaryElementsUsed.push(outerPrimary[i]);
      }
    }

    // Fallback 1: div[lang] blocks (X React Native Web tags every post text node with lang="...")
    if (textBlocks.length === 0) {
      const langNodes = Array.from(article.querySelectorAll('[lang]'));
      for (let i = 0; i < langNodes.length; i++) {
        const el = langNodes[i];
        if (isInsideQuoteCard(el, article)) continue;
        if (el.closest('[data-testid="User-Name"], [data-testid="socialContext"], [role="group"]')) {
          continue;
        }
        if (langNodes.some((other) => other !== el && other.contains(el))) continue;
        const t = (el.innerText || el.textContent || '').trim();
        if (t && !textBlocks.includes(t)) {
          textBlocks.push(t);
          primaryElementsUsed.push(el);
        }
      }
    }

    // Fallback 2: X Article / Link Preview Card title+description when tweet has no separate body text
    if (textBlocks.length === 0) {
      const cardWrapper = article.querySelector('[data-testid="card.wrapper"]');
      if (cardWrapper && !isInsideQuoteCard(cardWrapper, article)) {
        const cardLines = (cardWrapper.innerText || cardWrapper.textContent || '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => s.length >= 12 && !/^(?:https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}$/i.test(s));
        if (cardLines.length > 0) {
          textBlocks.push(cardLines.join(' — '));
          primaryElementsUsed.push(cardWrapper);
        }
      }
    }

    return {
      text: textBlocks.join('\n').trim(),
      textElements: primaryElementsUsed
    };
  }

  function extractRawPostWithDiagnostics(article, allArticles) {
    if (!article) {
      return { post: null, rejectReason: 'noStatusLink', snippet: '', detail: 'null article' };
    }

    const userNameBox = article.querySelector('[data-testid="User-Name"]');

    // 1. Extract display name & @handle from User-Name header (plus profile link fallback for narrow viewports)
    let authorName = '';
    let handleFromHeader = '';
    if (userNameBox) {
      const rawHeader = (userNameBox.innerText || userNameBox.textContent || '').trim();
      const handleMatch = rawHeader.match(/@([A-Za-z0-9_]{1,20})/);
      if (handleMatch) {
        handleFromHeader = handleMatch[1];
      }
      const lines = rawHeader
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.startsWith('@') && line !== '·' && line !== '•') {
          const cleanedName = line.split('@')[0].split('·')[0].trim();
          if (cleanedName) {
            authorName = cleanedName;
            break;
          }
        }
      }
      if (!handleFromHeader) {
        handleFromHeader = extractHandleFromAnchors(userNameBox, article);
      }
    }

    if (!handleFromHeader) {
      handleFromHeader = extractHandleFromAnchors(article, article);
    }

    // 2. Locate primary status link belonging to the outer tweet (supports /user/status/ID, /i/web/status/ID, /i/communities/.../status/ID)
    let statusLink = null;
    if (userNameBox) {
      const headerTime = userNameBox.querySelector(
        'a[href*="/status/"] time, a[href*="/statuses/"] time'
      );
      if (headerTime) {
        statusLink = headerTime.closest('a[href]');
      }
    }

    if (!statusLink) {
      const timeEls = article.querySelectorAll(
        'a[href*="/status/"] time, a[href*="/statuses/"] time'
      );
      for (let i = 0; i < timeEls.length; i++) {
        if (!isInsideQuoteCard(timeEls[i], article)) {
          statusLink = timeEls[i].closest('a[href]');
          break;
        }
      }
    }

    if (!statusLink) {
      const anchors = article.querySelectorAll('a[href*="/status/"], a[href*="/statuses/"]');
      for (let i = 0; i < anchors.length; i++) {
        const a = anchors[i];
        if (isInsideQuoteCard(a, article)) continue;
        try {
          const u = new URL(a.href, window.location.origin);
          if (/\/status(?:es)?\/\d+/.test(u.pathname)) {
            statusLink = a;
            break;
          }
        } catch (_) {}
      }
    }

    if (!statusLink) {
      statusLink = article.querySelector('a[href*="/status/"], a[href*="/statuses/"]');
    }

    let tweetId = '';
    let urlHandle = '';

    if (statusLink) {
      try {
        const u = new URL(statusLink.href, window.location.origin);
        const idMatch = u.pathname.match(/\/status(?:es)?\/(\d+)/);
        if (idMatch) {
          tweetId = idMatch[1];
        }
        const handleMatch = u.pathname.match(/^\/([^/]+)\/status(?:es)?\/\d+/);
        if (handleMatch && !RESERVED_PATH_SEGMENTS.has(handleMatch[1].toLowerCase())) {
          urlHandle = handleMatch[1];
        }
      } catch (_) {}
    } else if (isDetailView() && allArticles && allArticles[0] === article) {
      const pathStr = window.location.pathname || '';
      const idMatch = pathStr.match(/\/status(?:es)?\/(\d+)/);
      if (idMatch) tweetId = idMatch[1];
      const handleMatch = pathStr.match(/^\/([^/]+)\/status(?:es)?\/\d+/);
      if (handleMatch && !RESERVED_PATH_SEGMENTS.has(handleMatch[1].toLowerCase())) {
        urlHandle = handleMatch[1];
      }
    }

    // 3. Extract outer tweet text early so we also have snippet diagnostics & ad-card fallback ID support
    const { text, textElements } = extractTweetTextFromArticle(article);

    const cleanUrlHandle = urlHandle.replace(/^@/, '');
    const handle = cleanUrlHandle || handleFromHeader;

    if (!handle) {
      return {
        post: null,
        rejectReason: 'noHandle',
        snippet: text.slice(0, 40),
        detail: 'missing author handle'
      };
    }

    // Promoted / dark-post ad cards on X often omit <time> and /status/<id> anchors completely.
    // If the article has a valid author handle, tweet text, and tweet action bar, synthesize a stable ID.
    let postUrl = '';
    if (tweetId) {
      postUrl = `${window.location.origin}/${handle}/status/${tweetId}`;
    } else {
      const hasActionBar = Boolean(
        article.querySelector('[data-testid="reply"], [data-testid="like"], [data-testid="unlike"]')
      );
      if (text && hasActionBar) {
        tweetId = `promo_${hashString36(`${handle}:${text.slice(0, 160)}`)}`;
        postUrl = `${window.location.origin}/${handle}`;
      } else {
        return {
          post: null,
          rejectReason: 'noStatusLink',
          snippet: text.slice(0, 40),
          detail: `handle=@${handle}`
        };
      }
    }

    if (!authorName) {
      authorName = handle;
    }

    // 4. Collect ONLY external URL/domain hints inside tweetText (do NOT duplicate @mentions, #hashtags, or $cashtags!)
    let linkHints = '';
    if (textElements.length > 0) {
      const parts = [];
      for (let e = 0; e < textElements.length; e++) {
        const links = textElements[e].querySelectorAll('a[href]');
        for (let i = 0; i < links.length; i++) {
          const lt = (links[i].textContent || '').trim();
          const lh = (links[i].getAttribute('href') || '').trim();
          if (lt && !lt.startsWith('@') && !lt.startsWith('#') && !lt.startsWith('$') && lt.includes('.')) {
            parts.push(lt);
          }
          if (lh && !lh.startsWith('/') && !lh.includes('//t.co/')) {
            parts.push(lh);
          }
        }
      }
      linkHints = parts.join(' ');
    }

    let hasBlockedCard = false;
    const cardWrapper = article.querySelector('[data-testid="card.wrapper"]');
    if (cardWrapper) {
      const cardText = (cardWrapper.innerText || cardWrapper.textContent || '').trim();
      if (cardText && BLOCKED_CARD_DOMAIN_REGEX.test(cardText)) {
        hasBlockedCard = true;
      }
    }

    // 5. Avatar & metrics
    const avatarImg =
      article.querySelector('[data-testid="Tweet-User-Avatar"] img') ||
      article.querySelector('img[src*="profile_images"]');
    const avatarUrl = avatarImg ? avatarImg.src : '';

    const replyBtn = article.querySelector('[data-testid="reply"]');
    const likeBtn =
      article.querySelector('[data-testid="like"]') ||
      article.querySelector('[data-testid="unlike"]');

    const commentCount = parseCountFromButton(replyBtn);
    const likeCount = parseCountFromButton(likeBtn);

    // 6. Collect up to 8 visible replies when viewing a /status/<id> detail thread
    const topComments = [];
    if (isDetailView() && allArticles && allArticles.length > 1) {
      const detailMatch = (window.location.pathname || '').match(/\/status(?:es)?\/(\d+)/);
      const isFocalTweet =
        (detailMatch && detailMatch[1] === tweetId) || allArticles[0] === article;

      if (isFocalTweet) {
        for (let i = 0; i < allArticles.length && topComments.length < 8; i++) {
          const candidate = allArticles[i];
          if (candidate === article) continue;
          const extractedReply = extractTweetTextFromArticle(candidate);
          const replyTxt = extractedReply.text;
          if (replyTxt && replyTxt.length >= 4 && replyTxt !== text && !topComments.includes(replyTxt)) {
            topComments.push(replyTxt);
          }
        }
      }
    }

    rememberArticleForUrl(postUrl, article);

    return {
      post: {
        id: `x_${tweetId}`,
        platform: 'x',
        url: postUrl,
        authorName,
        authorHandle: `@${handle}`,
        avatarUrl,
        text,
        commentCount,
        likeCount,
        language: 'en',
        topComments,
        topicLabel: '',
        _hasBlockedCard: hasBlockedCard,
        _linkHints: linkHints
      },
      rejectReason: null,
      snippet: '',
      detail: ''
    };
  }

  function extractRawPostFromArticle(article, allArticles) {
    return extractRawPostWithDiagnostics(article, allArticles).post;
  }

  function toCleanPostSchema(rawPost, topicLabel) {
    return {
      id: rawPost.id,
      platform: 'x',
      url: rawPost.url,
      authorName: rawPost.authorName,
      authorHandle: rawPost.authorHandle,
      avatarUrl: rawPost.avatarUrl,
      text: rawPost.text,
      commentCount: rawPost.commentCount,
      likeCount: rawPost.likeCount,
      language: rawPost.language,
      topComments: Array.isArray(rawPost.topComments) ? rawPost.topComments.slice(0, 8) : [],
      topicLabel: topicLabel || ''
    };
  }

  // Order live DOM articles top-to-bottom prioritizing elements in or below viewport (rect.bottom >= 40)
  // first, followed by elements scrolled slightly above viewport.
  function getOrderedLiveArticles() {
    const rawArticles = Array.from(
      document.querySelectorAll(
        'article[data-testid="tweet"], div[data-testid="tweet"], [data-testid="cellInnerDiv"] article'
      )
    );
    if (rawArticles.length <= 1) {
      return { rawArticles, orderedArticles: rawArticles };
    }

    const inOrBelowViewport = [];
    const aboveViewport = [];

    for (let i = 0; i < rawArticles.length; i++) {
      const el = rawArticles[i];
      const rect = el.getBoundingClientRect();
      const item = { el, top: rect.top, bottom: rect.bottom, domIdx: i };
      if (rect.bottom >= 40) {
        inOrBelowViewport.push(item);
      } else {
        aboveViewport.push(item);
      }
    }

    inOrBelowViewport.sort((a, b) => (a.top !== b.top ? a.top - b.top : a.domIdx - b.domIdx));
    aboveViewport.sort((a, b) => (a.top !== b.top ? a.top - b.top : a.domIdx - b.domIdx));

    const orderedArticles = inOrBelowViewport
      .concat(aboveViewport)
      .map((entry) => entry.el);

    return { rawArticles, orderedArticles };
  }

  // =========================================================================
  // 4. PASSIVE RAM FEED BUFFER & MUTATION OBSERVER
  // =========================================================================

  const passiveBuffer = new Map();
  let initialized = false;
  let observer = null;
  let debounceTimer = null;
  let activePathname = window.location.pathname || '';

  function syncPathnameAndClearIfChanged() {
    const currentPath = window.location.pathname || '';
    if (currentPath !== activePathname) {
      activePathname = currentPath;
      passiveBuffer.clear();
    }
  }

  function upsertIntoPassiveBuffer(cleanPost) {
    if (!cleanPost || !cleanPost.id) return;

    if (passiveBuffer.has(cleanPost.id)) {
      const existing = passiveBuffer.get(cleanPost.id);
      existing.commentCount = cleanPost.commentCount;
      existing.likeCount = cleanPost.likeCount;
      if (cleanPost.topComments && cleanPost.topComments.length > 0) {
        existing.topComments = cleanPost.topComments.slice(0, 8);
      }
      return;
    }

    if (passiveBuffer.size >= PASSIVE_BUFFER_MAX) {
      const oldestKey = passiveBuffer.keys().next().value;
      if (oldestKey !== undefined) {
        passiveBuffer.delete(oldestKey);
      }
    }

    passiveBuffer.set(cleanPost.id, toCleanPostSchema(cleanPost, ''));
  }

  function harvestMountedArticlesToBuffer() {
    if (!isXHost()) return;
    syncPathnameAndClearIfChanged();

    const { rawArticles, orderedArticles } = getOrderedLiveArticles();
    for (let i = 0; i < orderedArticles.length; i++) {
      const rawPost = extractRawPostFromArticle(orderedArticles[i], rawArticles);
      if (!rawPost) continue;
      if (XHardFilter(rawPost)) {
        upsertIntoPassiveBuffer(rawPost);
      }
    }
  }

  function schedulePassiveHarvest() {
    if (debounceTimer !== null) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      harvestMountedArticlesToBuffer();
    }, OBSERVER_DEBOUNCE_MS);
  }

  function startObserverWhenBodyReady() {
    if (!document.body) {
      window.addEventListener(
        'DOMContentLoaded',
        () => {
          startObserverWhenBodyReady();
        },
        { once: true }
      );
      return;
    }

    if (observer) return;

    harvestMountedArticlesToBuffer();

    observer = new MutationObserver(() => {
      schedulePassiveHarvest();
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true
    });

    window.addEventListener('popstate', () => {
      syncPathnameAndClearIfChanged();
      schedulePassiveHarvest();
    });
  }

  // =========================================================================
  // 5. PUBLIC X ADAPTER INTERFACE
  // =========================================================================

  const XAdapter = {
    platform: 'x',

    init() {
      if (!isXHost()) return;
      if (initialized) return;
      initialized = true;
      activePathname = window.location.pathname || '';
      startObserverWhenBodyReady();
    },

    async scanPosts({ seenPostIds = [], limit = 10, topicLabel = '' } = {}) {
      const rejectReasons = createEmptyRejectReasons();

      if (!isXHost()) {
        return {
          ok: false,
          platform: 'x',
          posts: [],
          inspectedCount: 0,
          rejectReasons,
          error: 'Tab hiện tại không phải x.com hoặc twitter.com.'
        };
      }

      if (!initialized) {
        this.init();
      }

      syncPathnameAndClearIfChanged();

      const targetLimit = Math.max(1, Number(limit) || 10);
      const seenSet = new Set(Array.isArray(seenPostIds) ? seenPostIds : []);
      const seenCountedIds = new Set();
      const collectedIds = new Set();
      const inspectedIds = new Set();
      const rejectedSamples = [];
      const collected = [];

      // Step 1: Instant live DOM inspection (zero scroll, zero sleep)
      const { rawArticles, orderedArticles } = getOrderedLiveArticles();

      for (let i = 0; i < orderedArticles.length; i++) {
        const article = orderedArticles[i];
        const extracted = extractRawPostWithDiagnostics(article, rawArticles);
        if (!extracted.post) {
          const r = extracted.rejectReason || 'noStatusLink';
          if (Object.prototype.hasOwnProperty.call(rejectReasons, r)) {
            rejectReasons[r] += 1;
          }
          if (rejectedSamples.length < 3) {
            rejectedSamples.push({
              reason: r,
              detail: extracted.detail,
              text: extracted.snippet
            });
          }
          continue;
        }

        const rawPost = extracted.post;

        if (seenSet.has(rawPost.id)) {
          seenCountedIds.add(rawPost.id);
          continue;
        }
        if (inspectedIds.has(rawPost.id)) {
          continue;
        }

        inspectedIds.add(rawPost.id);

        const verdict = evaluateHardFilter(rawPost);
        if (verdict.ok) {
          upsertIntoPassiveBuffer(rawPost);
          if (collected.length < targetLimit && !collectedIds.has(rawPost.id)) {
            collectedIds.add(rawPost.id);
            collected.push(toCleanPostSchema(rawPost, topicLabel));
          }
        } else {
          const r = verdict.reason || 'tooShort';
          if (Object.prototype.hasOwnProperty.call(rejectReasons, r)) {
            rejectReasons[r] += 1;
          }
          if (rejectedSamples.length < 3) {
            rejectedSamples.push({
              id: rawPost.id,
              reason: r,
              detail: verdict.detail,
              text: (rawPost.text || '').replace(/\s+/g, ' ').trim().slice(0, 40)
            });
          }
        }
      }

      // Step 2: Fill any remaining slots up to `limit` from passiveBuffer (in feed order)
      if (collected.length < targetLimit && passiveBuffer.size > 0) {
        for (const bufferedPost of passiveBuffer.values()) {
          if (collected.length >= targetLimit) break;
          if (!bufferedPost || !bufferedPost.id) continue;
          if (seenSet.has(bufferedPost.id)) {
            seenCountedIds.add(bufferedPost.id);
            continue;
          }
          if (collectedIds.has(bufferedPost.id)) {
            continue;
          }

          inspectedIds.add(bufferedPost.id);
          collectedIds.add(bufferedPost.id);
          collected.push(toCleanPostSchema(bufferedPost, topicLabel));
        }
      }

      const alreadySeenCount = seenCountedIds.size;

      if (collected.length === 0) {
        console.info('[ReplySide X] scan summary (0 collected)', {
          pathname: window.location.pathname,
          domArticleCount: rawArticles.length,
          inspectedCount: inspectedIds.size,
          alreadySeenCount,
          passiveBufferSize: passiveBuffer.size,
          rejectReasons,
          sampleRejected: rejectedSamples[0] || null,
          samples: rejectedSamples
        });
      }

      return {
        ok: true,
        platform: 'x',
        posts: collected.slice(0, targetLimit),
        inspectedCount: inspectedIds.size,
        alreadySeenCount,
        domArticleCount: rawArticles.length,
        rejectReasons
      };
    },

    highlightPost(targetUrl) {
      if (!targetUrl) return false;

      let card = null;

      // 1. Check WeakRef map first (handles dark-post/promoted cards without /status/ anchors)
      const remembered = recentArticleByUrl.get(targetUrl);
      if (remembered) {
        const candidate = typeof remembered.deref === 'function' ? remembered.deref() : remembered;
        if (candidate && document.body && document.body.contains(candidate)) {
          card = candidate;
        }
      }

      let pathname = '';
      let targetTweetId = '';
      try {
        pathname = new URL(targetUrl, window.location.origin).pathname;
        const m = pathname.match(/\/status(?:es)?\/(\d+)/);
        if (m) targetTweetId = m[1];
      } catch (_) {
        if (!card) return false;
      }

      if (!card) {
        const anchors = Array.from(
          document.querySelectorAll(
            'article[data-testid="tweet"] a[href*="/status/"], div[data-testid="tweet"] a[href*="/status/"], [data-testid="cellInnerDiv"] article a[href*="/status/"]'
          )
        );
        let matchedAnchor = anchors.find((a) => {
          try {
            return new URL(a.href, window.location.origin).pathname === pathname;
          } catch (_) {
            return false;
          }
        });

        if (!matchedAnchor && targetTweetId) {
          matchedAnchor = anchors.find((a) => {
            const href = a.getAttribute('href') || '';
            return new RegExp(`/status(?:es)?/${targetTweetId}(?:$|[/?#])`).test(href);
          });
        }

        card = matchedAnchor
          ? matchedAnchor.closest('article[data-testid="tweet"], div[data-testid="tweet"], article')
          : null;
      }

      // Fallback on detail view if focal tweet timestamp has no anchor wrapper
      if (!card && targetTweetId && isDetailView()) {
        const currentMatch = (window.location.pathname || '').match(/\/status(?:es)?\/(\d+)/);
        if (currentMatch && currentMatch[1] === targetTweetId) {
          card = document.querySelector(
            'article[data-testid="tweet"], div[data-testid="tweet"], [data-testid="cellInnerDiv"] article'
          );
        }
      }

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

  window.__REPLYSIDE_ADAPTERS__.x = XAdapter;

  // Auto-initialize passive RAM feed buffer when loaded on X / Twitter
  if (isXHost()) {
    XAdapter.init();
  }
})();
