// ReplySide - content.js
// Thin Platform Router & One-Time Auto-Open Gesture Relay.
// Delegates strictly read-only DOM scanning & highlighting to platform adapters
// registered on window.__REPLYSIDE_ADAPTERS__ ('x' | 'threads').

(() => {
  if (window.__REPLYSIDE_ROUTER_LOADED__) return;
  window.__REPLYSIDE_ROUTER_LOADED__ = true;

  function detectPlatform() {
    const host = (window.location.hostname || '').toLowerCase();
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
  }

  const platform = detectPlatform();

  function getActiveAdapter() {
    if (!platform) return null;
    const registry = window.__REPLYSIDE_ADAPTERS__;
    return (registry && registry[platform]) || null;
  }

  // Initialize active platform adapter if already loaded
  const initialAdapter = getActiveAdapter();
  if (initialAdapter && typeof initialAdapter.init === 'function') {
    initialAdapter.init();
  }

  // Relay first user interaction on X/Threads once so background.js can call chrome.sidePanel.open()
  // with a valid user gesture if Chrome blocked non-gesture auto-open on initial navigation.
  function armOneTimeAutoOpen() {
    if (!platform) return;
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

  // Route runtime messages from background.js / sidepanel.js to active platform adapter
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;

    if (message.type === 'PING_ADAPTER') {
      sendResponse({
        ok: true,
        platform,
        hostname: window.location.hostname,
        url: window.location.href
      });
      return false;
    }

    if (message.type === 'ABORT_SCAN') {
      const adapter = getActiveAdapter();
      if (adapter && typeof adapter.abortScan === 'function') {
        adapter.abortScan();
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'SCAN_POSTS') {
      const adapter = getActiveAdapter();
      if (!adapter || typeof adapter.scanPosts !== 'function') {
        sendResponse({
          ok: false,
          platform,
          error: 'Hãy mở hoặc tải lại tab x.com / threads.com để quét bài.'
        });
        return false;
      }

      Promise.resolve(
        adapter.scanPosts({
          seenPostIds: message.seenPostIds || [],
          limit: message.limit || 10,
          topicLabel: message.topicLabel || '',
          allowHomeFeed: Boolean(message.allowHomeFeed)
        })
      )
        .then((res) => sendResponse(res))
        .catch((err) =>
          sendResponse({
            ok: false,
            platform,
            error: err && err.message ? err.message : 'Lỗi khi quét DOM'
          })
        );
      return true;
    }

    if (message.type === 'HIGHLIGHT_POST') {
      const adapter = getActiveAdapter();
      if (!adapter || typeof adapter.highlightPost !== 'function') {
        sendResponse({ ok: false });
        return false;
      }

      const res = adapter.highlightPost(message.url);
      if (res && typeof res.then === 'function') {
        res
          .then((val) => {
            const ok = val && typeof val === 'object' && 'ok' in val ? Boolean(val.ok) : Boolean(val);
            sendResponse({ ok });
          })
          .catch(() => sendResponse({ ok: false }));
        return true;
      }

      const ok = res && typeof res === 'object' && 'ok' in res ? Boolean(res.ok) : Boolean(res);
      sendResponse({ ok });
      return false;
    }

    return false;
  });
})();
