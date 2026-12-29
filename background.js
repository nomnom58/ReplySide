// ReplySide - background.js (MV3 Service Worker)
// Handles:
// 1. Auto-enabling & auto-opening Side Panel on X (x.com / twitter.com) and Threads (threads.net / threads.com)
// 2. Dynamic Live Model Discovery (/v1beta/models) cached 30m in RAM + 4-Tier Anti-503 Fallback (Flash-Lite -> Flash -> Gemma-3 -> Pro)
// 3. Batch Reply Generation (GENERATE_BATCH_REPLIES: 1 API call for up to 10 posts) + Single Reroll (GENERATE_REPLY)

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

// Hardcoded 4-tier anti-503 fallback chain if live GET /v1beta/models ever fails
const FALLBACK_MODELS = [
  // Tier 1: flash-lite (highest RPM headroom, lowest 503 rate)
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash-lite',
  'gemini-flash-lite-latest',
  // Tier 2: flash
  'gemini-2.5-flash',
  'gemini-2.0-flash',
  'gemini-flash-latest',
  // Tier 3: gemma-3 open-weight TPU pool (immune to Gemini Flash 503 spikes)
  'gemma-3-27b-it',
  'gemma-3-12b-it',
  // Tier 4: pro fallback
  'gemini-2.5-pro',
  'gemini-pro-latest'
];

const EXCLUDED_MODEL_PATTERN =
  /tts|image|imagen|audio|live|embedding|aqa|veo|robotics|computer-use|learnlm|vision|bison|gecko/i;

const MODEL_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const BATCH_CHUNK_SIZE = 10;

// Ephemeral RAM caches (never persisted to disk)
const autoOpenedTabs = new Set();
const dismissedTabs = new Set();
const modelDiscoveryCache = new Map(); // cleanKey -> { models: string[], expiresAt: number }
const modelDiscoveryInFlight = new Map(); // cleanKey -> Promise<string[]>

const ANGLES = {
  A: {
    id: 'A',
    label: 'Angle A · Đùa nhẹ',
    instruction:
      'Angle A (Playful dry wit / Đùa nhẹ): Zoom in on ONE minor funny, ironic, or relatable side detail from the post or comments. Keep it dry and effortless, not try-hard.'
  },
  B: {
    id: 'B',
    label: 'Angle B · Thực tế nghề',
    instruction:
      'Angle B (Practical craft trade-off / Thực tế nghề): Point out ONE real-world production trade-off when building/shipping this (e.g. slick motion vs GPU/mobile lag, battery hit, maintenance pain, tricky edge case).'
  },
  C: {
    id: 'C',
    label: 'Angle C · Đồng tình cụt lủn',
    instruction:
      'Angle C (Blunt micro-agreement / Đồng tình cụt lủn): Validate ONE specific small point from the discussion and stop immediately. Do not explain or elaborate.'
  },
  D: {
    id: 'D',
    label: 'Angle D · Hỏi kỹ thuật thẳng',
    instruction:
      'Angle D (Direct technical question / Hỏi kỹ thuật thẳng): Ask strictly ONE concrete technical question about a parameter, easing curve, library, layout trick, or implementation detail. Zero small talk or praise before the question.'
  }
};

const ANGLE_KEYS = ['A', 'B', 'C', 'D'];

const FORBIDDEN_PATTERNS = [
  /\bgoodmotion\b/gi,
  /\bgreat post\b/gi,
  /\bawesome\b/gi,
  /\blove this\b/gi,
  /\btotally agree\b/gi,
  /\bcurated list\b/gi,
  /\bgame changer\b/gi,
  /\bspot on\b/gi,
  /\bso true\b/gi,
  /\bnice work\b/gi,
  /\bhowever\b/gi,
  /\badditionally\b/gi,
  /\bactually\b/gi,
  /\bdefinitely\b/gi,
  /\bfurthermore\b/gi,
  /\bmoreover\b/gi
];

const VI_DIACRITIC_REGEX =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

// ============================================================================
// Side Panel Lifecycle & Tab Routing
// ============================================================================

function detectPlatformFromUrl(urlStr) {
  if (!urlStr) return null;
  try {
    const { hostname } = new URL(urlStr);
    const host = hostname.toLowerCase();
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

async function syncAllOpenTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.all(
      (tabs || []).map((tab) => {
        if (!tab || typeof tab.id !== 'number') return Promise.resolve();
        return syncTabSidePanel(tab.id, tab.url || '', { attemptAutoOpen: false });
      })
    );
  } catch (err) {
    console.warn('[ReplySide] syncAllOpenTabs warning:', err);
  }
}

async function configureSidePanelBehavior() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    // Disable Side Panel globally by default; enable ONLY per-tab on X / Threads
    await chrome.sidePanel.setOptions({ enabled: false });
    await syncAllOpenTabs();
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

async function syncTabSidePanel(tabId, url, { attemptAutoOpen = true } = {}) {
  if (typeof tabId !== 'number') return;
  const supported = isSupportedUrl(url);

  try {
    if (supported) {
      await chrome.sidePanel.setOptions({
        tabId,
        path: 'sidepanel.html',
        enabled: true
      });
    } else {
      await chrome.sidePanel.setOptions({
        tabId,
        enabled: false
      });
      autoOpenedTabs.delete(tabId);
      dismissedTabs.delete(tabId);
      return;
    }
  } catch (_) {
    // Ignore transient tab close errors
  }

  if (
    attemptAutoOpen &&
    supported &&
    !dismissedTabs.has(tabId) &&
    !autoOpenedTabs.has(tabId)
  ) {
    try {
      // Attempt direct open (succeeds only when Chrome grants a user gesture)
      await chrome.sidePanel.open({ tabId });
      autoOpenedTabs.add(tabId);
    } catch (_) {
      // Chrome MV3 blocks sidePanel.open() without an extension user gesture.
    }
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === 'complete') {
    const url = changeInfo.url || (tab && tab.url) || '';
    syncTabSidePanel(tabId, url);
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    syncTabSidePanel(tabId, (tab && tab.url) || '');
  } catch (_) {
    syncTabSidePanel(tabId, '', { attemptAutoOpen: false });
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, windowId });
    if (activeTab && typeof activeTab.id === 'number') {
      syncTabSidePanel(activeTab.id, activeTab.url || '');
    }
  } catch (_) {}
});

chrome.tabs.onRemoved.addListener((tabId) => {
  autoOpenedTabs.delete(tabId);
  dismissedTabs.delete(tabId);
});

// ============================================================================
// Dynamic Live Model Discovery & 4-Tier Anti-503 Ranking
// ============================================================================

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function isFatalAuthError(status, errBody, errMsg) {
  if (status === 401 || status === 403) return true;
  if (status === 400) {
    const combined = `${errMsg || ''} ${JSON.stringify(errBody || {})}`;
    if (
      /API_KEY_INVALID|API[\s_-]*key\s+not\s+valid|API[\s_-]*key\s+expired/i.test(
        combined
      )
    ) {
      return true;
    }
  }
  return false;
}

function createFatalAuthError(errMsg) {
  const err = new Error(`API Key không hợp lệ hoặc bị từ chối (${errMsg})`);
  err.isFatalAuth = true;
  return err;
}

function extractGeminiVersion(name) {
  const match = name.match(/^gemini-(\d+(?:\.\d+)?)/i);
  return match ? parseFloat(match[1]) : 0;
}

function isPreviewOrExp(name) {
  return /preview|exp/i.test(name);
}

function isNumberedSnapshot(name) {
  return /-\d{3}$/.test(name) || /-\d{2}-\d{2}$/.test(name);
}

function sortAndTrimGeminiTier(names, latestAlias, maxStable = 3, maxPreview = 1) {
  const uniqueSet = new Set(names);
  // Drop redundant -001 snapshots if canonical base model already exists in this tier
  const filtered = [...uniqueSet].filter((name) => {
    if (/-\d{3}$/.test(name)) {
      const canonical = name.replace(/-\d{3}$/, '');
      if (uniqueSet.has(canonical)) return false;
    }
    return true;
  });

  const hasLatest = latestAlias && filtered.includes(latestAlias);
  const versioned = filtered.filter((n) => n !== latestAlias);

  const compareGemini = (a, b) => {
    // 1. Prefer non-8b over 8b
    const a8b = /-8b\b/i.test(a) ? 1 : 0;
    const b8b = /-8b\b/i.test(b) ? 1 : 0;
    if (a8b !== b8b) return a8b - b8b;

    // 2. Newer version numbers first (e.g. 2.5 > 2.0 > 1.5)
    const vDiff = extractGeminiVersion(b) - extractGeminiVersion(a);
    if (vDiff !== 0) return vDiff;

    // 3. Canonical name before dated/numbered snapshot
    const aSnap = isNumberedSnapshot(a) ? 1 : 0;
    const bSnap = isNumberedSnapshot(b) ? 1 : 0;
    if (aSnap !== bSnap) return aSnap - bSnap;

    return a.localeCompare(b);
  };

  const stable = versioned
    .filter((n) => !isPreviewOrExp(n))
    .sort(compareGemini)
    .slice(0, maxStable);

  const preview = versioned
    .filter((n) => isPreviewOrExp(n))
    .sort(compareGemini)
    .slice(0, maxPreview);

  const result = [...stable, ...preview];
  if (hasLatest) {
    result.push(latestAlias);
  }
  return result;
}

function rankDiscoveredModels(rawModels) {
  const eligibleNames = [];

  for (const m of rawModels) {
    if (!m || typeof m !== 'object') continue;
    const methods = m.supportedGenerationMethods;
    if (!Array.isArray(methods) || !methods.includes('generateContent')) {
      continue;
    }

    const cleanName = String(m.name || '')
      .replace(/^models\//i, '')
      .trim();
    if (!cleanName) continue;
    if (EXCLUDED_MODEL_PATTERN.test(cleanName)) continue;

    // Skip retired Gemini 1.0 text models
    if (/^gemini-1\.0/i.test(cleanName) || cleanName === 'gemini-pro') continue;

    eligibleNames.push(cleanName);
  }

  const tier1Raw = [];
  const tier2Raw = [];
  const tier3Set = new Set();
  const tier4Raw = [];

  for (const name of eligibleNames) {
    const lower = name.toLowerCase();
    if (/^gemini-.*flash-lite/i.test(lower)) {
      tier1Raw.push(lower);
    } else if (/^gemini-.*flash/i.test(lower)) {
      tier2Raw.push(lower);
    } else if (/^gemma-3-(27b|12b)-it$/i.test(lower)) {
      tier3Set.add(lower);
    } else if (/^gemini-.*pro/i.test(lower)) {
      tier4Raw.push(lower);
    }
  }

  // Tier 1 (flash-lite): stable gemini-*-flash-lite first (non-preview/non-exp over preview), then gemini-flash-lite-latest
  const tier1 = sortAndTrimGeminiTier(
    tier1Raw,
    'gemini-flash-lite-latest',
    3,
    1
  );

  // Tier 2 (flash): stable gemini-*-flash first (non-preview/non-exp over preview), then gemini-flash-latest
  const tier2 = sortAndTrimGeminiTier(tier2Raw, 'gemini-flash-latest', 3, 1);

  // Tier 3 (gemma-3 open-weight TPU pool): gemma-3-27b-it, then gemma-3-12b-it
  const tier3 = [];
  if (tier3Set.has('gemma-3-27b-it')) tier3.push('gemma-3-27b-it');
  if (tier3Set.has('gemma-3-12b-it')) tier3.push('gemma-3-12b-it');

  // Tier 4 (pro fallback): any gemini-*-pro if all Flash & Gemma models fail
  const tier4 = sortAndTrimGeminiTier(tier4Raw, 'gemini-pro-latest', 2, 1);

  const combined = [...tier1, ...tier2, ...tier3, ...tier4];
  return combined.length > 0 ? combined : [...FALLBACK_MODELS];
}

async function getRankedModels(cleanKey) {
  const now = Date.now();
  const cached = modelDiscoveryCache.get(cleanKey);
  if (cached && now < cached.expiresAt && cached.models.length > 0) {
    return cached.models;
  }

  if (modelDiscoveryInFlight.has(cleanKey)) {
    return modelDiscoveryInFlight.get(cleanKey);
  }

  const discoveryPromise = (async () => {
    const baseUrl = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(cleanKey)}`;
    try {
      const response = await fetchWithTimeout(
        baseUrl,
        { method: 'GET' },
        10000
      );

      if (!response.ok) {
        const errBody = await response.json().catch(() => ({}));
        const errMsg =
          (errBody && errBody.error && errBody.error.message) ||
          `HTTP ${response.status}`;

        if (isFatalAuthError(response.status, errBody, errMsg)) {
          throw createFatalAuthError(errMsg);
        }

        return [...FALLBACK_MODELS];
      }

      const firstPage = await response.json();
      const collected = Array.isArray(firstPage && firstPage.models)
        ? [...firstPage.models]
        : [];

      // Follow pagination if /v1beta/models spans multiple pages (>50 models)
      let nextPageToken = firstPage && firstPage.nextPageToken;
      let pageCount = 1;
      while (nextPageToken && pageCount < 4) {
        pageCount++;
        try {
          const pageResp = await fetchWithTimeout(
            `${baseUrl}&pageToken=${encodeURIComponent(nextPageToken)}`,
            { method: 'GET' },
            8000
          );
          if (!pageResp.ok) break;
          const pageData = await pageResp.json();
          if (Array.isArray(pageData && pageData.models)) {
            collected.push(...pageData.models);
          }
          nextPageToken = pageData && pageData.nextPageToken;
        } catch (_) {
          break;
        }
      }

      const ranked = rankDiscoveredModels(collected);
      modelDiscoveryCache.set(cleanKey, {
        models: ranked,
        expiresAt: Date.now() + MODEL_CACHE_TTL_MS
      });
      return ranked;
    } catch (err) {
      if (err && err.isFatalAuth) {
        throw err;
      }
      return [...FALLBACK_MODELS];
    } finally {
      modelDiscoveryInFlight.delete(cleanKey);
    }
  })();

  modelDiscoveryInFlight.set(cleanKey, discoveryPromise);
  return discoveryPromise;
}

// ============================================================================
// Model-Specific Payload Compatibility & Multi-Pass Jittered Retry Engine
// ============================================================================

function buildModelPayload(model, options, includeThinking) {
  const {
    systemInstruction,
    userContent,
    maxOutputTokens,
    temperature = 0.9,
    expectJson = false
  } = options;

  const isGemma = /^gemma-/i.test(model);

  // CRITICAL: Google AI Studio v1beta for Gemma rejects systemInstruction, thinkingConfig, and responseMimeType with HTTP 400
  if (isGemma) {
    return {
      usedThinkingConfig: false,
      payload: {
        contents: [
          {
            role: 'user',
            parts: [{ text: `${systemInstruction}\n\n---\n\n${userContent}` }]
          }
        ],
        generationConfig: {
          temperature,
          topP: 0.95,
          maxOutputTokens
        }
      }
    };
  }

  const generationConfig = {
    temperature,
    topP: 0.95,
    maxOutputTokens: includeThinking
      ? maxOutputTokens
      : Math.max(maxOutputTokens, expectJson ? 4096 : 1024)
  };

  if (expectJson) {
    generationConfig.responseMimeType = 'application/json';
  }

  let usedThinkingConfig = false;
  if (includeThinking) {
    if (/^gemini-2\.5/i.test(model)) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
      usedThinkingConfig = true;
    } else if (/^gemini-3/i.test(model)) {
      generationConfig.thinkingConfig = { thinkingLevel: 'MINIMAL' };
      usedThinkingConfig = true;
    }
  }

  return {
    usedThinkingConfig,
    payload: {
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
    }
  };
}

function extractTextFromResponseData(data) {
  const parts =
    data &&
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    data.candidates[0].content.parts;

  if (!Array.isArray(parts)) return '';

  // Exclude internal thought parts (part.thought === true) if returned by thinking models
  const textParts = parts.filter(
    (p) => p && !p.thought && typeof p.text === 'string'
  );
  const activeParts = textParts.length > 0 ? textParts : parts;

  return activeParts
    .map((p) => (p && typeof p.text === 'string' ? p.text : ''))
    .join('\n')
    .trim();
}

async function invokeModelGenerateContent(cleanKey, model, options) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cleanKey)}`;
  const timeoutMs = options.expectJson ? 10000 : 8000;

  for (let attempt = 0; attempt < 2; attempt++) {
    const includeThinking = attempt === 0;
    const { payload, usedThinkingConfig } = buildModelPayload(
      model,
      options,
      includeThinking
    );

    try {
      console.info(`[ReplySide AI] Trying model=${model} expectJson=${Boolean(options.expectJson)} attempt=${attempt + 1}`);
      const response = await fetchWithTimeout(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        },
        timeoutMs
      );

      if (!response.ok) {
        const errBody = await response.json().catch(() => ({}));
        const errMsg =
          (errBody && errBody.error && errBody.error.message) ||
          `HTTP ${response.status}`;
        console.warn(`[ReplySide AI] model=${model} failed HTTP ${response.status}: ${errMsg}`);

        // Fail fast ONLY on true auth errors (401, 403, or 400 mentioning API_KEY_INVALID / API key not valid)
        if (isFatalAuthError(response.status, errBody, errMsg)) {
          throw createFatalAuthError(errMsg);
        }

        // If any model returns HTTP 400 mentioning "thinking", immediately retry that model once without thinkingConfig
        const fullErrText = `${errMsg} ${JSON.stringify(errBody || {})}`;
        if (
          response.status === 400 &&
          usedThinkingConfig &&
          attempt === 0 &&
          /thinking/i.test(fullErrText)
        ) {
          continue;
        }

        const isTransient = [429, 500, 502, 503, 504].includes(
          response.status
        );
        return {
          ok: false,
          status: response.status,
          isTransient,
          error: new Error(errMsg)
        };
      }

      const data = await response.json();
      const rawText = extractTextFromResponseData(data);
      if (!rawText) {
        return {
          ok: false,
          status: 200,
          isTransient: true,
          error: new Error(`Model ${model} trả về nội dung rỗng.`)
        };
      }

      return { ok: true, rawText, modelUsed: model };
    } catch (err) {
      if (err && err.isFatalAuth) {
        throw err;
      }
      return {
        ok: false,
        status: 0,
        isTransient: true,
        error: err instanceof Error ? err : new Error(String(err))
      };
    }
  }

  return {
    ok: false,
    status: 400,
    isTransient: false,
    error: new Error(`Model ${model} không tương thích cấu hình.`)
  };
}

async function runWithModelFallback(cleanKey, requestOptions, parseAndValidate) {
  const rankedModels = (await getRankedModels(cleanKey)).slice(0, 6);
  let lastError = null;
  console.info('[ReplySide AI] Ranked models:', rankedModels);

  // Up to 2 fast passes across top 6 ranked models so MV3 service worker never times out
  for (let pass = 0; pass < 2; pass++) {
    if (pass === 1) {
      await sleep(600 + Math.floor(Math.random() * 300));
    }

    let sawTransientError = false;

    for (const model of rankedModels) {
      const res = await invokeModelGenerateContent(
        cleanKey,
        model,
        requestOptions
      );

      if (!res.ok) {
        lastError = res.error;
        if (res.isTransient) {
          sawTransientError = true;
        }
        // Immediately hop to next ranked model on 503, 429, 500, 502, 504, 404, or schema diff
        continue;
      }

      const validated = parseAndValidate(res.rawText, res.modelUsed);
      if (!validated.ok) {
        lastError = validated.error || new Error('Dữ liệu trả về không hợp lệ.');
        continue;
      }

      return validated.value;
    }

    if (!sawTransientError) {
      break;
    }
  }

  throw (
    lastError ||
    new Error('Hệ thống AI đang quá tải tạm thời. Bấm ↻ để thử lại.')
  );
}

// ============================================================================
// Angle Rotation, Prompt Builders & Output Sanitization
// ============================================================================

function pickAngle(excludeAngle) {
  const pool = excludeAngle
    ? ANGLE_KEYS.filter((k) => k !== excludeAngle)
    : ANGLE_KEYS;
  const idx = Math.floor(Math.random() * pool.length);
  return ANGLES[pool[idx]] || ANGLES.A;
}

function shuffleArray(items) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

// Shuffles A/B/C/D across a batch so consecutive cards NEVER share the same Angle
function assignVariedAngles(count) {
  const assigned = [];
  while (assigned.length < count) {
    const block = shuffleArray(ANGLE_KEYS);
    if (assigned.length > 0 && block[0] === assigned[assigned.length - 1].id) {
      // Swap first element so boundary cards never repeat the same angle
      const swapIdx = 1 + Math.floor(Math.random() * (block.length - 1));
      const tmp = block[0];
      block[0] = block[swapIdx];
      block[swapIdx] = tmp;
    }
    for (const key of block) {
      if (assigned.length >= count) break;
      assigned.push(ANGLES[key]);
    }
  }
  return assigned;
}

function resolvePostLanguage(post) {
  if (post && post.language === 'vi') return 'vi';
  if (post && post.language === 'en') {
    // Double-check obvious Vietnamese diacritics just in case
    if (VI_DIACRITIC_REGEX.test(String(post.text || ''))) return 'vi';
    return 'en';
  }
  return VI_DIACRITIC_REGEX.test(String((post && post.text) || ''))
    ? 'vi'
    : 'en';
}

function sanitizeGeneratedReply(rawText, angleId) {
  if (!rawText) return '';

  const lines = String(rawText)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Skip meta lead-in line if an open-weight model prefixed "Here is your reply:"
  let text =
    lines.length > 1 && /^(?:here|sure|reply|output)\b.*:$/i.test(lines[0])
      ? lines[1]
      : lines[0] || '';

  text = text.replace(/^(?:reply|draft|output)\s*:\s*/i, '').trim();

  // Remove wrapping quotes or markdown backticks
  text = text.replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '').trim();

  // All lowercase letters
  text = text.toLowerCase();

  // Strip em-dashes, en-dashes, and semicolons -> comma
  text = text.replace(/\s*[—–;]\s*/g, ', ');

  // Strip URLs, @mentions, and #hashtags
  text = text
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/@[\w.]+/g, '')
    .replace(/#[\w]+/g, '');

  // Strip forbidden filler words / cliches / self-promo if model slipped
  for (const pattern of FORBIDDEN_PATTERNS) {
    text = text.replace(pattern, '');
  }

  // Collapse stray commas and whitespace
  text = text
    .replace(/\s+,/g, ',')
    .replace(/,{2,}/g, ',')
    .replace(/^[,:\s]+|[,:\s]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // Strip trailing periods or exclamation marks (keep '?' ONLY for Angle D)
  if (angleId === 'D') {
    text = text.replace(/[.!]+$/g, '').trim();
  } else {
    text = text.replace(/[.!?]+$/g, '').trim();
  }

  // Enforce word limit ceiling (~14 words hard cap -> trim cleanly to 12)
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length > 14) {
    text = words.slice(0, 12).join(' ').replace(/[,:;]+$/g, '');
    if (angleId === 'D' && !text.endsWith('?')) {
      text += '?';
    }
  }

  return text.trim();
}

function buildSinglePrompt(post, angleObj) {
  const comments = Array.isArray(post.topComments)
    ? post.topComments.filter(Boolean).slice(0, 10)
    : [];
  const platformName = post.platform === 'threads' ? 'Threads' : 'X (Twitter)';
  const lang = resolvePostLanguage(post);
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
    lang === 'vi'
      ? 'LANGUAGE: Write in natural casual Vietnamese phone-text matching the post language.'
      : 'LANGUAGE: Write in natural casual English phone-text (use casual shorthand like "tbh", "tho", "fr" ONLY if it fits effortlessly, never force them).';

  const systemInstruction = `You write ultra-short, human-sounding phone-text replies for a product designer / motion & UI engineer browsing ${platformName} (building GoodMotion, NEVER mention GoodMotion or promote anything).

${synthesisRule}

MANDATORY ANGLE FOR THIS REPLY:
${angleObj.instruction}

${languageRule}

STRICT NEGATIVE CONSTRAINTS (CRITICAL):
- Length: MAXIMUM 8 to 12 words total. Strictly ONE short sentence.
- Do NOT summarize or restate the original post.
- Phone texting style: ALL LOWERCASE letters only. NO period at the end of the sentence.
- Question mark (?) is ONLY allowed if using Angle D, otherwise no trailing punctuation.
- ABSOLUTELY FORBIDDEN: em-dash (—), en-dash (–), semicolon (;), hashtags (#), @mentions (@user), URLs/links, and mentioning GoodMotion.
- ABSOLUTELY FORBIDDEN formal connectors: "however", "additionally", "actually", "definitely", "furthermore", "moreover".
- ABSOLUTELY FORBIDDEN hollow praise/cliches: "great post", "awesome", "love this", "totally agree", "curated list", "game changer", "spot on", "so true", "nice work".
- Output ONLY the final reply text itself — no quotes, no labels, no explanation.`;

  let userContent = `ORIGINAL POST (${platformName}):\n"""\n${String(post.text || '').trim()}\n"""\n`;
  if (comments.length > 0) {
    userContent += `\nTOP EXISTING COMMENTS (${comments.length}):\n`;
    comments.forEach((c, idx) => {
      userContent += `${idx + 1}. ${String(c).trim()}\n`;
    });
  } else {
    userContent += `\nTOP EXISTING COMMENTS: (none yet)\n`;
  }

  if (post.previousReply) {
    userContent += `\nPREVIOUS DRAFT TO AVOID (write something completely different in angle & wording):\n"${post.previousReply}"\n`;
  }

  return { systemInstruction, userContent };
}

function buildBatchPrompt(items) {
  const systemInstruction = `You write ultra-short, human-sounding phone-text replies for a product designer / motion & UI engineer browsing X (Twitter) and Threads (building GoodMotion, NEVER mention GoodMotion or promote anything).

You will receive ${items.length} social posts. Write strictly ONE reply for EACH post, obeying its exact "id", "language", comment context, and mandatory "assignedAngle".

CONTEXT & COMMENT SYNTHESIS RULES (APPLY PER POST):
- If topComments has 3+ comments: identify the single most repeated theme or friction point across the comments, combine it with ONE concrete detail from the original post (or a secondary comment), and write ONE fresh, sharp observation. NEVER copy or paraphrase any single existing comment.
- If topComments has 1-2 early comments: note the angle in the early comments, combine it with ONE specific UI/UX/motion/craft detail in the original post, and write ONE fresh, concise observation without repeating the existing comment.
- If topComments has 0 comments: write ONE sharp UI/UX/motion/layout/performance/craft observation directly anchored to a concrete detail in the original post.

THE 4 ANGLES (OBEY EACH POST'S assignedAngle STRICTLY):
- A: ${ANGLES.A.instruction}
- B: ${ANGLES.B.instruction}
- C: ${ANGLES.C.instruction}
- D: ${ANGLES.D.instruction}

LANGUAGE RULE (APPLY PER POST):
- language "vi" -> natural casual Vietnamese phone-text.
- language "en" -> natural casual English phone-text (use casual shorthand like "tbh", "tho", "fr" ONLY when effortless, never force them).

STRICT NEGATIVE CONSTRAINTS FOR EVERY REPLY (CRITICAL):
- Length: MAXIMUM 8 to 12 words total. Strictly ONE short sentence.
- ALL LOWERCASE letters only.
- NO trailing period or exclamation mark. Keep question mark (?) ONLY for Angle D (no trailing punctuation for A, B, C).
- Do NOT summarize or restate the original post.
- ABSOLUTELY FORBIDDEN: em-dash (—), en-dash (–), semicolon (;), hashtags (#), @mentions (@user), URLs/links, and mentioning GoodMotion.
- ABSOLUTELY FORBIDDEN formal connectors: "however", "additionally", "actually", "definitely", "furthermore", "moreover".
- ABSOLUTELY FORBIDDEN hollow praise/cliches: "great post", "awesome", "love this", "totally agree", "curated list", "game changer", "spot on", "so true", "nice work".

STRICT OUTPUT FORMAT (CRITICAL):
Return ONLY a raw, valid JSON array of objects — NO markdown code fences, NO extra text before or after:
[{"id": "<exact post id>", "reply": "<your reply text>"}]`;

  const blocks = items.map((item, idx) => {
    const { post, angleObj } = item;
    const idStr = String(post.id);
    const platformName = post.platform === 'threads' ? 'Threads' : 'X';
    const lang = resolvePostLanguage(post);
    const comments = Array.isArray(post.topComments)
      ? post.topComments
          .filter(Boolean)
          .slice(0, 8)
          .map((c) => String(c).trim())
      : [];
    const commentsBlock =
      comments.length > 0
        ? comments.map((c, i) => `  ${i + 1}. ${c}`).join('\n')
        : '  (0 comments)';

    return [
      `POST #${idx + 1}:`,
      `- id: ${JSON.stringify(idStr)}`,
      `- platform: ${platformName}`,
      `- language: "${lang}"`,
      `- assignedAngle: "${angleObj.id}"`,
      `- text: ${JSON.stringify(String(post.text || '').trim())}`,
      `- topComments (${comments.length}):\n${commentsBlock}`
    ].join('\n');
  });

  const userContent = `${blocks.join('\n\n')}\n\nReturn ONLY the JSON array [{"id": "...", "reply": "..."}] for all ${items.length} posts:`;
  return { systemInstruction, userContent };
}

function parseBatchJsonReplies(rawOutput) {
  if (!rawOutput || typeof rawOutput !== 'string') return null;

  const cleaned = rawOutput
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const candidates = [cleaned];
  const firstBracket = cleaned.indexOf('[');
  const lastBracket = cleaned.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    const sliced = cleaned.slice(firstBracket, lastBracket + 1);
    candidates.push(sliced);
    candidates.push(sliced.replace(/,\s*([\]}])/g, '$1'));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && Array.isArray(parsed.replies)
        ? parsed.replies
        : parsed && Array.isArray(parsed.results)
        ? parsed.results
        : null;

      if (list) {
        const replyMap = new Map();
        for (const item of list) {
          if (item && item.id != null && typeof item.reply === 'string') {
            replyMap.set(String(item.id), item.reply);
          }
        }
        if (replyMap.size > 0) {
          return replyMap;
        }
      }
    } catch (_) {
      // Continue trying extracted JSON slice
    }
  }

  return null;
}

// ============================================================================
// Single & Batch Generation Entrypoints
// ============================================================================

async function callGeminiSingle(apiKey, post, options = {}) {
  const cleanKey = (apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('MISSING_API_KEY');
  }
  if (!post || typeof post !== 'object') {
    throw new Error('Thiếu dữ liệu bài viết.');
  }

  const angleObj = options.forcedAngle || pickAngle(options.excludeAngle || null);
  const { systemInstruction, userContent } = buildSinglePrompt(post, angleObj);

  return runWithModelFallback(
    cleanKey,
    {
      systemInstruction,
      userContent,
      maxOutputTokens: 120,
      temperature: 0.9,
      expectJson: false
    },
    (rawText, modelUsed) => {
      const sanitized = sanitizeGeneratedReply(rawText, angleObj.id);
      if (!sanitized) {
        return {
          ok: false,
          error: new Error(`Model ${modelUsed} trả về nội dung rỗng sau lọc.`)
        };
      }
      return {
        ok: true,
        value: {
          reply: sanitized,
          angleId: angleObj.id,
          angleLabel: angleObj.label,
          modelUsed
        }
      };
    }
  );
}

async function callGeminiBatchChunk(cleanKey, items) {
  const { systemInstruction, userContent } = buildBatchPrompt(items);

  const batchResult = await runWithModelFallback(
    cleanKey,
    {
      systemInstruction,
      userContent,
      maxOutputTokens: 1024,
      temperature: 0.88,
      expectJson: true
    },
    (rawText, modelUsed) => {
      const parsedMap = parseBatchJsonReplies(rawText);
      if (!parsedMap || parsedMap.size === 0) {
        return {
          ok: false,
          error: new Error(`Model ${modelUsed} trả về JSON không hợp lệ.`)
        };
      }

      const partialResults = {};
      let validCount = 0;

      for (const { post, angleObj } of items) {
        const postId = String(post.id);
        const rawReply = parsedMap.get(postId);
        if (typeof rawReply === 'string') {
          const sanitized = sanitizeGeneratedReply(rawReply, angleObj.id);
          if (sanitized) {
            partialResults[postId] = {
              reply: sanitized,
              angleId: angleObj.id,
              angleLabel: angleObj.label,
              modelUsed
            };
            validCount++;
          }
        }
      }

      if (validCount === 0) {
        return {
          ok: false,
          error: new Error(`Model ${modelUsed} không khớp ID bài viết nào.`)
        };
      }

      return {
        ok: true,
        value: {
          modelUsed,
          partialResults
        }
      };
    }
  );

  const results = { ...batchResult.partialResults };
  const primaryModelUsed = batchResult.modelUsed;

  // Single-post fallback for any post ID missed in the parsed JSON array
  for (const { post, angleObj } of items) {
    const postId = String(post.id);
    if (!results[postId]) {
      const singleFallback = await callGeminiSingle(cleanKey, post, {
        forcedAngle: angleObj
      });
      results[postId] = singleFallback;
    }
  }

  return {
    modelUsed: primaryModelUsed,
    results
  };
}

async function callGeminiBatch(apiKey, posts) {
  const cleanKey = (apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('MISSING_API_KEY');
  }

  const validPosts = Array.isArray(posts)
    ? posts.filter((p) => p && p.id != null)
    : [];

  if (validPosts.length === 0) {
    return { modelUsed: '', results: {} };
  }

  const assignedAngles = assignVariedAngles(validPosts.length);
  const items = validPosts.map((post, idx) => ({
    post,
    angleObj: assignedAngles[idx]
  }));

  const mergedResults = {};
  let lastModelUsed = '';

  for (let i = 0; i < items.length; i += BATCH_CHUNK_SIZE) {
    const chunk = items.slice(i, i + BATCH_CHUNK_SIZE);
    const chunkRes = await callGeminiBatchChunk(cleanKey, chunk);
    lastModelUsed = chunkRes.modelUsed || lastModelUsed;
    Object.assign(mergedResults, chunkRes.results);
  }

  return {
    modelUsed: lastModelUsed,
    results: mergedResults
  };
}

// ============================================================================
// Runtime Message Router
// ============================================================================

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
      chrome.sidePanel
        .setOptions({ tabId, enabled: false })
        .then(() => {
          setTimeout(async () => {
            try {
              const tab = await chrome.tabs.get(tabId);
              if (tab && isSupportedUrl(tab.url || '')) {
                await chrome.sidePanel.setOptions({
                  tabId,
                  path: 'sidepanel.html',
                  enabled: true
                });
              }
            } catch (_) {}
          }, 120);
        })
        .catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  // 5. Batch reply generation (1 API call for up to 10 posts)
  if (message.type === 'GENERATE_BATCH_REPLIES') {
    (async () => {
      try {
        const stored = await chrome.storage.local.get(['geminiApiKey']);
        const apiKey = (stored.geminiApiKey || '').trim();
        if (!apiKey) {
          sendResponse({ ok: false, error: 'MISSING_API_KEY' });
          return;
        }

        const posts = Array.isArray(message.posts) ? message.posts : [];
        if (posts.length === 0) {
          sendResponse({ ok: true, results: {}, modelUsed: '' });
          return;
        }

        const batchOut = await callGeminiBatch(apiKey, posts);
        sendResponse({
          ok: true,
          modelUsed: batchOut.modelUsed,
          results: batchOut.results
        });
      } catch (err) {
        sendResponse({
          ok: false,
          error:
            err && err.message ? err.message : 'Lỗi gọi Gemini Batch API'
        });
      }
    })();
    return true;
  }

  // 6. Single-card reply generation & reroll (↻)
  if (message.type === 'GENERATE_REPLY') {
    (async () => {
      try {
        const stored = await chrome.storage.local.get(['geminiApiKey']);
        const apiKey = (stored.geminiApiKey || '').trim();
        if (!apiKey) {
          sendResponse({ ok: false, error: 'MISSING_API_KEY' });
          return;
        }

        const result = await callGeminiSingle(apiKey, message.post, {
          excludeAngle: message.excludeAngle || null
        });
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
