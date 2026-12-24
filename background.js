// ReplySide - background.js (MV3 Service Worker)
// Handles:
// 1. Auto-enabling & auto-opening Side Panel on X (x.com / twitter.com) and Threads (threads.net / threads.com)
// 2. Calling Gemini Flash API with 4-Angle rotation & comment-synthesis rules (zero swipe-file / zero few-shot)

const SUPPORTED_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'twitter.com',
  'www.twitter.com',
  'threads.net',
  'www.threads.net',
  'threads.com',
  'www.threads.com'
]);

// Gemini Flash fallback chain (ordered by stability & low latency; auto-fallbacks on 503/429/500/404)
const GEMINI_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-flash-latest',
  'gemini-flash-lite-latest'
];

// Ephemeral RAM state (never persisted to disk)
const autoOpenedTabs = new Set();
const dismissedTabs = new Set();

const ANGLES = {
  A: {
    id: 'A',
    label: 'Angle A · Đùa nhẹ',
    instruction:
      'Angle A (Playful dry wit): Zoom in on ONE minor funny, ironic, or relatable side detail from the post or comments. Keep it dry and effortless, not try-hard.'
  },
  B: {
    id: 'B',
    label: 'Angle B · Thực tế nghề',
    instruction:
      'Angle B (Practical craft trade-off): Point out ONE real-world production trade-off when building/shipping this (e.g. slick motion vs GPU/mobile lag, battery hit, maintenance pain, tricky edge case).'
  },
  C: {
    id: 'C',
    label: 'Angle C · Đồng tình cụt lủn',
    instruction:
      'Angle C (Blunt micro-agreement): Validate ONE specific small point from the discussion and stop immediately. Do not explain or elaborate.'
  },
  D: {
    id: 'D',
    label: 'Angle D · Hỏi kỹ thuật thẳng',
    instruction:
      'Angle D (Direct technical question): Ask strictly ONE concrete technical question about a parameter, easing curve, library, layout trick, or implementation detail. Zero small talk or praise before the question.'
  }
};

const ANGLE_KEYS = Object.keys(ANGLES);

const FORBIDDEN_PATTERNS = [
  /\bgreat post\b/gi,
  /\bawesome\b/gi,
  /\blove this\b/gi,
  /\btotally agree\b/gi,
  /\bcurated list\b/gi,
  /\bhowever\b/gi,
  /\badditionally\b/gi,
  /\bactually\b/gi,
  /\bdefinitely\b/gi,
  /\bfurthermore\b/gi,
  /\bmoreover\b/gi
];

function detectPlatformFromUrl(urlStr) {
  if (!urlStr) return null;
  try {
    const { hostname } = new URL(urlStr);
    const host = hostname.toLowerCase();
    if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) {
      return 'x';
    }
    if (host === 'threads.net' || host.endsWith('.threads.net') || host === 'threads.com' || host.endsWith('.threads.com')) {
      return 'threads';
    }
    return null;
  } catch (_) {
    return null;
  }
}

function isSupportedUrl(urlStr) {
  if (!urlStr) return false;
  try {
    const { hostname } = new URL(urlStr);
    const host = hostname.toLowerCase();
    if (SUPPORTED_HOSTS.has(host)) return true;
    return detectPlatformFromUrl(urlStr) !== null;
  } catch (_) {
    return false;
  }
}

async function configureSidePanelBehavior() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (err) {
    console.warn('[ReplySide] setPanelBehavior warning:', err);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  configureSidePanelBehavior();
});

chrome.runtime.onStartup.addListener(() => {
  configureSidePanelBehavior();
});

configureSidePanelBehavior();

async function syncTabSidePanel(tabId, url) {
  if (!tabId || !url) return;
  const supported = isSupportedUrl(url);

  try {
    await chrome.sidePanel.setOptions({
      tabId,
      path: 'sidepanel.html',
      enabled: true
    });
  } catch (_) {
    // Ignore transient tab close errors
  }

  if (supported && !dismissedTabs.has(tabId) && !autoOpenedTabs.has(tabId)) {
    try {
      // Attempt direct open (succeeds if browser context carries user gesture)
      await chrome.sidePanel.open({ tabId });
      autoOpenedTabs.add(tabId);
    } catch (_) {
      // Chrome MV3 requires a user gesture for sidePanel.open();
      // content.js will send CONTENT_USER_GESTURE_OPEN on first click on X/Threads.
    }
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || (tab && tab.url);
  if (!url) return;

  // If user navigated from a non-supported domain into X/Threads on the same tab, allow auto-open
  if (changeInfo.url && isSupportedUrl(changeInfo.url)) {
    syncTabSidePanel(tabId, changeInfo.url);
  } else if (changeInfo.status === 'complete' && isSupportedUrl(url)) {
    syncTabSidePanel(tabId, url);
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && tab.url) {
      syncTabSidePanel(tabId, tab.url);
    }
  } catch (_) {}
});

chrome.tabs.onRemoved.addListener((tabId) => {
  autoOpenedTabs.delete(tabId);
  dismissedTabs.delete(tabId);
});

function pickAngle(excludeAngle) {
  const pool = excludeAngle
    ? ANGLE_KEYS.filter((k) => k !== excludeAngle)
    : ANGLE_KEYS;
  const idx = Math.floor(Math.random() * pool.length);
  return ANGLES[pool[idx]] || ANGLES.A;
}

function buildGeminiPrompt(post, angleObj) {
  const comments = Array.isArray(post.topComments)
    ? post.topComments.filter(Boolean).slice(0, 10)
    : [];
  const platformName = post.platform === 'threads' ? 'Threads' : 'X (Twitter)';
  const hasEnoughComments = comments.length >= 3;

  const synthesisRule =
    comments.length > 0
      ? hasEnoughComments
        ? `COMMENT SYNTHESIS FORMULA (post has ${comments.length} comments):
1. Identify the single most repeated theme or friction point across the existing comments.
2. Combine that recurring theme with ONE concrete detail from the original post (or a secondary comment).
3. Write ONE fresh, sharp observation that hits what the community is debating right now. NEVER paraphrase or copy any single existing comment.`
        : `COMMENT SYNTHESIS FORMULA (post has ${comments.length} early comments):
1. Note the angle in the early comments and combine it with ONE specific UI/UX/motion/craft detail in the original post.
2. Write ONE fresh, concise observation without repeating the existing comment.`
      : `NO-COMMENT FORMULA (post has 0 visible comments):
Write ONE sharp craft observation directly anchored to the original post — point out a specific notable detail about UI, UX, motion, layout, performance, or product craft.`;

  const languageRule =
    post.language === 'vi'
      ? 'LANGUAGE: Write in natural casual phone-text Vietnamese matching the post language.'
      : 'LANGUAGE: Write in natural casual English (phone-text style for X/Threads; use casual shorthand like "tbh", "tho", "fr" ONLY if it fits effortlessly, never force all of them).';

  const systemInstruction = `You write ultra-short, human-sounding phone-text replies for a product designer / motion & UI engineer browsing ${platformName} (building GoodMotion, NEVER mention GoodMotion or promote anything).

${synthesisRule}

MANDATORY ANGLE FOR THIS REPLY:
${angleObj.instruction}

STRICT NEGATIVE CONSTRAINTS (CRITICAL):
- Length: MAXIMUM 8 to 12 words total. Strictly ONE short sentence.
- Do NOT summarize or restate the original post.
- Phone texting style: ALL LOWERCASE letters only. NO period at the end of the sentence.
- Question mark (?) is ONLY allowed if using Angle D, otherwise no trailing punctuation.
- ABSOLUTELY FORBIDDEN: em-dash (—), en-dash (–), semicolon (;), hashtags (#), @mentions (@user), URLs/links.
- ABSOLUTELY FORBIDDEN formal connectors: "however", "additionally", "actually", "definitely", "furthermore", "moreover".
- ABSOLUTELY FORBIDDEN hollow praise/cliches: "great post", "awesome", "love this", "totally agree", "curated list", "game changer", "spot on", "so true", "nice work".
- Output ONLY the final reply text itself — no quotes, no labels, no explanation.`;

  let userContent = `ORIGINAL POST (${platformName}):\n"""\n${(post.text || '').trim()}\n"""\n`;
  if (comments.length > 0) {
    userContent += `\nTOP EXISTING COMMENTS (${comments.length}):\n`;
    comments.forEach((c, idx) => {
      userContent += `${idx + 1}. ${c.trim()}\n`;
    });
  } else {
    userContent += `\nTOP EXISTING COMMENTS: (none yet)\n`;
  }

  if (post.previousReply) {
    userContent += `\nPREVIOUS DRAFT TO AVOID (write something completely different in angle & wording):\n"${post.previousReply}"\n`;
  }

  return { systemInstruction, userContent };
}

function sanitizeGeneratedReply(rawText, angleId) {
  if (!rawText) return '';

  let text = String(rawText).trim();

  // Take first non-empty line only
  text = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] || '';

  // Remove wrapping quotes or markdown backticks
  text = text.replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '').trim();

  // Lowercase everything
  text = text.toLowerCase();

  // Strip em-dashes / en-dashes -> comma or space
  text = text.replace(/\s*[—–]\s*/g, ', ');

  // Strip hashtags, @mentions, and URLs
  text = text
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/@[\w.]+/g, '')
    .replace(/#[\w]+/g, '');

  // Strip forbidden filler words if model slipped
  for (const pattern of FORBIDDEN_PATTERNS) {
    text = text.replace(pattern, '');
  }

  // Collapse multiple spaces / stray punctuation
  text = text
    .replace(/\s+,/g, ',')
    .replace(/,{2,}/g, ',')
    .replace(/^,\s*|\s*,$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // Remove trailing periods or exclamation marks (keep '?' only for Angle D if present)
  if (angleId === 'D') {
    text = text.replace(/[.!]+$/g, '').trim();
  } else {
    text = text.replace(/[.!?]+$/g, '').trim();
  }

  // Enforce word limit ceiling (~14 words hard cap if model ran slightly over 12)
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length > 14) {
    text = words.slice(0, 12).join(' ').replace(/[,:;]+$/g, '');
    if (angleId === 'D' && !text.endsWith('?')) {
      text += '?';
    }
  }

  return text.trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callGeminiFlash(apiKey, post, excludeAngle) {
  const cleanKey = (apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('MISSING_API_KEY');
  }

  const angleObj = pickAngle(excludeAngle);
  const { systemInstruction, userContent } = buildGeminiPrompt(post, angleObj);

  let lastError = null;

  // Up to 2 passes across the Flash model pool in case of transient 503 traffic spikes
  for (let pass = 0; pass < 2; pass++) {
    if (pass > 0) {
      await sleep(700);
    }

    for (const model of GEMINI_MODELS) {
      const generationConfig = {
        temperature: 0.9,
        topP: 0.95,
        maxOutputTokens: 120
      };

      // Disable thinking overhead on Gemini 2.5 Flash models for ~350ms latency & zero token waste
      if (model.startsWith('gemini-2.5')) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }

      const payload = {
        systemInstruction: {
          parts: [{ text: systemInstruction }]
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: userContent }]
          }
        ],
        generationConfig
      };

      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(cleanKey)}`;

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });

        if (!response.ok) {
          const errBody = await response.json().catch(() => ({}));
          const errMsg =
            (errBody && errBody.error && errBody.error.message) ||
            `HTTP ${response.status}`;

          // Auth / invalid key errors: fail fast so user knows to check API key
          if (
            response.status === 401 ||
            response.status === 403 ||
            (response.status === 400 && /api[\s_-]*key/i.test(errMsg))
          ) {
            throw new Error(`API Key không hợp lệ hoặc bị từ chối (${errMsg})`);
          }

          // Transient overload (503 "high demand"), rate-limit (429), 404, 400 schema diff, or 5xx:
          // immediately hop to the next Flash / Flash-Lite model in GEMINI_MODELS!
          lastError = new Error(errMsg);
          continue;
        }

        const data = await response.json();
        const parts =
          data &&
          data.candidates &&
          data.candidates[0] &&
          data.candidates[0].content &&
          data.candidates[0].content.parts;

        const rawReply = Array.isArray(parts)
          ? parts.map((p) => p.text || '').join(' ').trim()
          : '';

        const sanitized = sanitizeGeneratedReply(rawReply, angleObj.id);
        if (!sanitized) {
          lastError = new Error('Gemini trả về nội dung rỗng.');
          continue;
        }

        return {
          reply: sanitized,
          angleId: angleObj.id,
          angleLabel: angleObj.label,
          modelUsed: model
        };
      } catch (err) {
        lastError = err;
        if (String(err && err.message || '').includes('API Key không hợp lệ')) {
          throw err;
        }
        // Network blip or transient failure -> continue to next fallback model
      }
    }
  }

  throw lastError || new Error('Gemini đang quá tải tạm thời. Bấm ↻ để thử lại.');
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  // 1. Auto-open Side Panel triggered by first user gesture on X / Threads
  if (message.type === 'CONTENT_USER_GESTURE_OPEN') {
    const tabId = sender && sender.tab && sender.tab.id;
    const tabUrl = sender && sender.tab && sender.tab.url;

    if (!tabId || !isSupportedUrl(tabUrl)) {
      sendResponse({ opened: false });
      return false;
    }

    if (dismissedTabs.has(tabId) || autoOpenedTabs.has(tabId)) {
      sendResponse({ opened: false, alreadyHandled: true });
      return false;
    }

    chrome.sidePanel
      .open({ tabId })
      .then(() => {
        autoOpenedTabs.add(tabId);
        sendResponse({ opened: true });
      })
      .catch((err) => {
        sendResponse({ opened: false, error: String(err && err.message) });
      });

    return true;
  }

  // 2. Check whether content.js should still listen for auto-open gesture on this tab
  if (message.type === 'SHOULD_ARM_AUTO_OPEN') {
    const tabId = sender && sender.tab && sender.tab.id;
    const shouldArm = Boolean(
      tabId && !dismissedTabs.has(tabId) && !autoOpenedTabs.has(tabId)
    );
    sendResponse({ shouldArm });
    return false;
  }

  // 3. Side Panel notified that it is now open
  if (message.type === 'SIDEPANEL_MOUNTED') {
    if (message.tabId) {
      autoOpenedTabs.add(message.tabId);
    }
    sendResponse({ ok: true });
    return false;
  }

  // 4. User clicked the X button in Side Panel header to close it for casual browsing
  if (message.type === 'DISMISS_SIDEPANEL') {
    const tabId = message.tabId;
    if (tabId) {
      dismissedTabs.add(tabId);
      autoOpenedTabs.add(tabId);
      // Fallback force-close via setOptions toggle while preserving toolbar action re-open
      chrome.sidePanel
        .setOptions({ tabId, enabled: false })
        .then(() => {
          setTimeout(() => {
            chrome.sidePanel
              .setOptions({ tabId, path: 'sidepanel.html', enabled: true })
              .catch(() => {});
          }, 120);
        })
        .catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  // 5. Generate reply via Gemini Flash (single post or reroll)
  if (message.type === 'GENERATE_REPLY') {
    (async () => {
      try {
        const stored = await chrome.storage.local.get(['geminiApiKey']);
        const apiKey = stored.geminiApiKey || '';
        const result = await callGeminiFlash(
          apiKey,
          message.post,
          message.excludeAngle || null
        );
        sendResponse({ ok: true, ...result });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err && err.message ? err.message : 'Lỗi gọi Gemini API'
        });
      }
    })();
    return true;
  }

  return false;
});
