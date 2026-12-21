(function () {
  'use strict';

  if (globalThis.__PTIT_SPEED_EXT__) {
    globalThis.__PTIT_SPEED_EXT__.refreshFromBackground();
    return;
  }

  const S = globalThis.LmsSpeedShared;
  if (!S) return;

  const SPEED_STEPS = [1, 2, 4, 8, 12, 16];
  const FULL_STEPS = [0.5, 1, 2, 4, 8, 12, 16];
  const MEDIA_EVENTS = [
    'play',
    'playing',
    'ratechange',
    'volumechange',
    'loadedmetadata',
    'loadeddata',
    'canplay',
    'canplaythrough',
    'durationchange',
    'waiting',
    'stalled',
    'progress',
    'emptied',
    'pause',
    'ended',
  ];

  let active = false;
  let config = S.sanitizeConfig();
  let hudDismissed = false;
  let observer = null;
  let sweepTimer = null;
  let debounceTimer = null;
  let listenersBound = false;
  let keydownBound = false;
  let hudHost = null;
  let hudEls = null;

  let chainStatus = '';
  let advancePollTimer = null;
  let pendingAdvanceLessonId = null;
  let slideRunTimer = null;
  let pendingSlideLessonId = null;
  let lastHandledEndedKey = '';
  let lastHandledEndedAt = 0;
  let kickTimers = [];

  let appliedQualityLabel = '';
  let qualityReopenTimer = null;

  const originalState = new WeakMap();
  const touchedMuteSet = new WeakSet();
  const userPausedSrc = new WeakMap();
  const autoPlayedSrc = new WeakMap();
  const lastAutoPlayAt = new WeakMap();
  const enforceBurst = new WeakMap();
  const boundRoots = new WeakSet();
  const adaptiveRateMap = new WeakMap();
  const lastStallAtMap = new WeakMap();
  const lastStepDownAtMap = new WeakMap();
  const progressWatchMap = new WeakMap();
  const lastQualityAttemptByContainer = new WeakMap();
  let h5pClickedToggle = new WeakSet();

  function safeSendMessage(payload) {
    return new Promise((resolve) => {
      try {
        if (!chrome?.runtime?.id) {
          resolve(null);
          return;
        }
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(response || null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  function collectMediaElements(rootDoc) {
    const result = [];
    const seenDocs = new WeakSet();
    const seenMedia = new WeakSet();

    function scanNode(root) {
      if (!root || seenDocs.has(root)) return;
      seenDocs.add(root);

      let nodes;
      try {
        nodes = root.querySelectorAll('video, audio, iframe, *');
      } catch {
        return;
      }

      for (const el of nodes) {
        if (el instanceof HTMLMediaElement) {
          if (!seenMedia.has(el)) {
            seenMedia.add(el);
            result.push(el);
          }
        }
        if (el.shadowRoot) {
          bindRootListeners(el.shadowRoot);
          scanNode(el.shadowRoot);
        }
        if (el.tagName === 'IFRAME') {
          try {
            const childDoc = el.contentDocument || el.contentWindow?.document;
            if (childDoc) {
              bindRootListeners(childDoc);
              scanNode(childDoc);
            }
          } catch {
            // Cross-origin iframe has its own content script instance.
          }
        }
      }
    }

    scanNode(rootDoc);
    return result;
  }

  function collectAccessibleDocs(rootDoc) {
    const docs = [];
    const seenDocs = new WeakSet();

    function walk(doc) {
      if (!doc || seenDocs.has(doc)) return;
      seenDocs.add(doc);
      docs.push(doc);

      let iframes;
      try {
        iframes = doc.querySelectorAll('iframe');
      } catch {
        return;
      }
      for (const f of iframes) {
        try {
          const childDoc = f.contentDocument || f.contentWindow?.document;
          if (childDoc) walk(childDoc);
        } catch {
          // Cross-origin frame handles itself.
        }
      }
    }

    walk(rootDoc);
    return docs;
  }

  function getBufferedAhead(el) {
    try {
      const buffered = el.buffered;
      if (!buffered || buffered.length === 0) return 0;
      const t = Number(el.currentTime) || 0;
      for (let i = 0; i < buffered.length; i += 1) {
        const start = buffered.start(i);
        const end = buffered.end(i);
        if (t >= start - 0.5 && t <= end + 0.5) {
          return Math.max(0, end - t);
        }
      }
    } catch {
      // Ignore invalid buffered range.
    }
    return 0;
  }

  function snapshotOnce(el) {
    if (originalState.has(el)) return;
    originalState.set(el, {
      muted: Boolean(el.muted),
      defaultMuted: Boolean(el.defaultMuted),
      volume: Number.isFinite(el.volume) ? el.volume : 1,
      preservesPitch: el.preservesPitch !== undefined ? Boolean(el.preservesPitch) : true,
      webkitPreservesPitch:
        'webkitPreservesPitch' in el ? Boolean(el.webkitPreservesPitch) : undefined,
    });
  }

  function restoreMediaMute(el) {
    const orig = originalState.get(el);
    if (!orig || !touchedMuteSet.has(el)) return;
    try {
      el.muted = orig.muted;
      el.defaultMuted = orig.defaultMuted;
      el.volume = orig.volume;
      el.preservesPitch = orig.preservesPitch;
      if ('webkitPreservesPitch' in el && orig.webkitPreservesPitch !== undefined) {
        el.webkitPreservesPitch = orig.webkitPreservesPitch;
      }
    } catch {
      // Ignore read-only/detached element errors.
    }
    touchedMuteSet.delete(el);
  }

  function getEffectiveTargetRate(el) {
    const desired = S.clampRate(config.playbackRate);
    if (!config.antiStutter) {
      adaptiveRateMap.set(el, desired);
      return desired;
    }
    const now = Date.now();
    const bufferAhead = getBufferedAhead(el);
    const dur = Number(el.duration);
    const curT = Number(el.currentTime) || 0;
    const remainingTime = Number.isFinite(dur) && dur > 0 ? Math.max(0, dur - curT) : Infinity;
    const stalledRecently = now - (lastStallAtMap.get(el) || 0) < 2000;
    const prevAdaptive = adaptiveRateMap.get(el);
    const currentVal = prevAdaptive !== undefined ? prevAdaptive : desired;
    const allowStepDown = now - (lastStepDownAtMap.get(el) || 0) >= 1500;

    const nextRate = S.computeAdaptiveRate({
      desiredRate: desired,
      currentAdaptiveRate: currentVal,
      bufferAhead,
      remainingTime,
      readyState: el.seeking ? 4 : el.readyState,
      stalledRecently,
      allowStepDown,
      antiStutter: true,
    });
    if (nextRate < currentVal - 0.05) {
      lastStepDownAtMap.set(el, now);
    }
    adaptiveRateMap.set(el, nextRate);
    return nextRate;
  }

  function applyToMedia(el) {
    if (!active || !config.enabled || !(el instanceof HTMLMediaElement)) return;
    snapshotOnce(el);

    try {
      if (el.preload !== 'auto') {
        el.preload = 'auto';
      }
    } catch {
      // Ignore read-only preload.
    }

    const targetRate = getEffectiveTargetRate(el);
    if (
      Math.abs((Number(el.playbackRate) || 1) - targetRate) > 0.05 ||
      Math.abs((Number(el.defaultPlaybackRate) || 1) - targetRate) > 0.05
    ) {
      S.applyPlaybackRateSafe(el, targetRate);
    }

    if (config.muteVideo) {
      try {
        if (!el.muted) el.muted = true;
        if (!el.defaultMuted) el.defaultMuted = true;
        if (el.volume !== 0) el.volume = 0;
        if (el.preservesPitch !== false) el.preservesPitch = false;
        if ('webkitPreservesPitch' in el && el.webkitPreservesPitch !== false) {
          el.webkitPreservesPitch = false;
        }
        touchedMuteSet.add(el);
      } catch {
        // Ignore restricted media properties.
      }
    } else {
      restoreMediaMute(el);
    }

    const srcKey = el.currentSrc || el.src || '__inline__';
    if (config.autoPlay && config.muteVideo && el.paused && !el.ended && el.readyState >= 1) {
      const pausedSet = userPausedSrc.get(el);
      const playedSet = autoPlayedSrc.get(el);
      if (!pausedSet?.has(srcKey) && !playedSet?.has(srcKey)) {
        const nextPlayed = playedSet || new Set();
        nextPlayed.add(srcKey);
        autoPlayedSrc.set(el, nextPlayed);
        lastAutoPlayAt.set(el, Date.now());
        try {
          const p = el.play();
          if (p && typeof p.catch === 'function') {
            p.catch(() => {});
          }
        } catch {
          // Ignore autoplay restriction errors.
        }
      }
    }
  }

  function selectLowestInContainer(container, rawItems, isCheckedFn, closeBtn) {
    const items = rawItems.filter((el) => {
      if (!(el instanceof HTMLElement)) return false;
      if (el.tagName === 'LI' && el.querySelector('a, button, [role="menuitemradio"]')) {
        return false;
      }
      return true;
    });
    if (items.length === 0) return false;

    const options = items.map((el) => ({
      value: el.getAttribute('value') ?? el.dataset?.value ?? '',
      label: el.textContent || '',
      checked: isCheckedFn(el),
      disabled: Boolean(
        el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'
      ),
    }));

    const bestIdx = S.pickLowestQualityIndex(options);
    if (bestIdx < 0) return false;

    const bestOpt = options[bestIdx];
    const h = S.parseQualityHeight(bestOpt.value) ?? S.parseQualityHeight(bestOpt.label);
    if (h) {
      appliedQualityLabel = `${h}p`;
    }

    const now = Date.now();
    const lastAttempt = lastQualityAttemptByContainer.get(container) || 0;
    if (!bestOpt.checked && now - lastAttempt >= 1500) {
      lastQualityAttemptByContainer.set(container, now);
      try {
        items[bestIdx].click();
      } catch {
        // Ignore click failures.
      }
    }

    if (closeBtn && closeBtn.getAttribute('aria-expanded') === 'true') {
      try {
        closeBtn.click();
      } catch {
        // Ignore close failures.
      }
    }
    return true;
  }

  function applyLowestQuality() {
    if (!active || !config.enabled || !config.lowestQuality) return;
    const docs = collectAccessibleDocs(document);

    for (const doc of docs) {
      // 1. Plyr + HLS.js quality buttons (exact PTIT LMS player)
      const plyrButtons = Array.from(
        doc.querySelectorAll('button[data-plyr="quality"][role="menuitemradio"]')
      );
      if (plyrButtons.length > 0) {
        const container = plyrButtons[0].parentElement || doc;
        selectLowestInContainer(
          container,
          plyrButtons,
          (el) => el.getAttribute('aria-checked') === 'true',
          null
        );
      }

      // 2. H5P Interactive Video & Video.js quality choosers
      const qualitySelectors = [
        '.h5p-chooser.h5p-quality li',
        '.h5p-chooser.h5p-quality a',
        '.h5p-chooser.h5p-quality button',
        '.h5p-chooser.h5p-quality [role="menuitemradio"]',
        '.h5p-quality-chooser li',
        '.h5p-chooser li[role="menuitemradio"]',
        '.h5p-chooser a[role="menuitemradio"]',
        '.h5p-quality [role="menuitemradio"]',
        '.vjs-quality-selector .vjs-menu-item',
      ].join(', ');
      const extraItems = Array.from(doc.querySelectorAll(qualitySelectors));
      const toggleBtn = doc.querySelector(
        '.h5p-control.h5p-quality, button.h5p-quality, [class*="h5p-quality"][role="button"]'
      );

      if (extraItems.length > 0) {
        const container = extraItems[0].closest('.h5p-chooser, .vjs-quality-selector') || doc;
        selectLowestInContainer(
          container,
          extraItems,
          (el) =>
            el.getAttribute('aria-checked') === 'true' ||
            el.getAttribute('aria-current') === 'true' ||
            el.classList.contains('h5p-selected') ||
            el.classList.contains('vjs-selected'),
          toggleBtn
        );
      } else if (toggleBtn instanceof HTMLElement && !h5pClickedToggle.has(toggleBtn)) {
        h5pClickedToggle.add(toggleBtn);
        try {
          toggleBtn.click();
          if (qualityReopenTimer) clearTimeout(qualityReopenTimer);
          qualityReopenTimer = setTimeout(() => {
            qualityReopenTimer = null;
            applyLowestQuality();
          }, 120);
        } catch {
          // Ignore button errors.
        }
      }
    }
  }

  function forcePlayCurrent() {
    if (!active || !config.enabled) return;
    applyLowestQuality();
    const media = collectMediaElements(document);
    let anyPlaying = false;
    for (const el of media) {
      userPausedSrc.delete(el);
      autoPlayedSrc.delete(el);
      applyToMedia(el);
      if (el.paused && !el.ended) {
        try {
          const p = el.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {
          // Ignore autoplay errors.
        }
      }
      if (!el.paused && !el.ended) {
        anyPlaying = true;
      }
    }
    if (!anyPlaying) {
      const splashBtn = document.querySelector('.h5p-splash-play-icon, .h5p-play');
      if (splashBtn instanceof HTMLElement) {
        try {
          splashBtn.click();
        } catch {
          // Ignore splash click errors.
        }
      }
    }
    updateHud();
  }

  function scheduleReenforce(el) {
    if (!active || !config.enabled || !config.lockSettings) return;
    const now = Date.now();
    let burst = enforceBurst.get(el);
    if (!burst || now - burst.windowStart > 200) {
      burst = { windowStart: now, count: 0, pending: false };
      enforceBurst.set(el, burst);
    }
    if (burst.count >= 15 || burst.pending) return;

    burst.count += 1;
    burst.pending = true;
    setTimeout(() => {
      burst.pending = false;
      applyToMedia(el);
      updateHud();
    }, 0);
  }

  function onMediaEvent(e) {
    if (!active || !config.enabled) return;
    const el = e.target;
    if (!(el instanceof HTMLMediaElement)) return;
    const srcKey = el.currentSrc || el.src || '__inline__';

    if (e.type === 'ended') {
      if (config.autoNext) {
        if (window === window.top) {
          handleVideoEndedInTop();
        } else {
          safeSendMessage({ type: 'VIDEO_ENDED' });
        }
      }
      return;
    }

    if (e.type === 'emptied') {
      userPausedSrc.delete(el);
      autoPlayedSrc.delete(el);
      adaptiveRateMap.delete(el);
      lastStallAtMap.delete(el);
      lastStepDownAtMap.delete(el);
      progressWatchMap.delete(el);
      appliedQualityLabel = '';
      h5pClickedToggle = new WeakSet();
      return;
    }

    if (
      e.type === 'ratechange' &&
      adaptiveRateMap.has(el) &&
      Math.abs((Number(el.playbackRate) || 1) - adaptiveRateMap.get(el)) <= 0.05
    ) {
      return;
    }

    if (e.type === 'stalled') {
      if (!el.seeking) {
        lastStallAtMap.set(el, Date.now());
        applyToMedia(el);
        updateHud();
      }
      return;
    }

    if (e.type === 'waiting') {
      if (el.seeking) return;
      const buf = getBufferedAhead(el);
      const dur = Number(el.duration);
      const rem = Number.isFinite(dur) && dur > 0 ? Math.max(0, dur - (Number(el.currentTime) || 0)) : Infinity;
      if (buf < 2.0 && rem > 2.5) {
        lastStallAtMap.set(el, Date.now());
        applyToMedia(el);
        updateHud();
      } else {
        const snapTime = Number(el.currentTime) || 0;
        setTimeout(() => {
          if (!active || !config.enabled || el.paused || el.ended || el.seeking) return;
          const nowT = Number(el.currentTime) || 0;
          if (Math.abs(nowT - snapTime) < 0.05 || el.readyState <= 2) {
            lastStallAtMap.set(el, Date.now());
            applyToMedia(el);
            updateHud();
          }
        }, 350);
      }
      return;
    }

    if (e.type === 'pause') {
      if (!el.ended && Date.now() - (lastAutoPlayAt.get(el) || 0) > 250) {
        const pausedSet = userPausedSrc.get(el) || new Set();
        pausedSet.add(srcKey);
        userPausedSrc.set(el, pausedSet);
      }
      return;
    }

    if (e.type === 'play' || e.type === 'playing') {
      const pausedSet = userPausedSrc.get(el);
      if (pausedSet) pausedSet.delete(srcKey);
      progressWatchMap.set(el, {
        lastTime: Number(el.currentTime) || 0,
        lastMovedAt: Date.now(),
        lastRecoveryAt: 0,
      });
    }

    if (e.type === 'loadedmetadata' || e.type === 'loadeddata' || e.type === 'canplay' || e.type === 'canplaythrough' || e.type === 'progress') {
      applyLowestQuality();
      applyToMedia(el);
      updateHud();
      return;
    }

    if (config.lockSettings) {
      scheduleReenforce(el);
    }
  }

  function bindRootListeners(root) {
    if (!root || boundRoots.has(root)) return;
    boundRoots.add(root);
    for (const ev of MEDIA_EVENTS) {
      root.addEventListener(ev, onMediaEvent, true);
    }
  }

  // --- PTIT LMS Top-Frame Auto-Next & Auto-Slide Chain Controller ---

  function getLessonRows() {
    return Array.from(document.querySelectorAll('[data-lesson-id]'));
  }

  function getActiveLessonRow(rows) {
    return rows.find((r) => r.getAttribute('data-lesson-active') === 'true') || null;
  }

  function isLessonRowCompleted(row) {
    if (!row) return false;
    return (
      Boolean(row.querySelector('input[type="checkbox"]:checked, .ant-checkbox-checked')) &&
      !row.querySelector('.ant-spin')
    );
  }

  function isLessonRowLocked(row) {
    return Boolean(row && row.getAttribute('aria-disabled') === 'true');
  }

  function getLessonRowKind(row) {
    if (!row) return 'other';
    const explicitType = row.dataset?.lessonType || '';
    if (explicitType) {
      return S.classifyLessonType({ dataLessonType: explicitType });
    }
    const svgs = Array.from(row.querySelectorAll('svg'));
    let detected = 'other';
    for (const svg of svgs) {
      const viewBox = svg.getAttribute('viewBox') || '';
      const paths = Array.from(svg.querySelectorAll('path')).map(
        (p) => p.getAttribute('d') || ''
      );
      const kind = S.classifyLessonType({ viewBox, paths });
      if (kind === 'video') return 'video';
      if (kind !== 'other' && detected === 'other') {
        detected = kind;
      }
    }
    return detected;
  }

  function isVideoLessonRow(row) {
    return getLessonRowKind(row) === 'video';
  }

  function isSlideLessonRow(row) {
    const kind = getLessonRowKind(row);
    return kind === 'document' || kind === 'pdf' || kind === 'reading' || kind === 'file';
  }

  function isChainRunnableRow(row) {
    return isVideoLessonRow(row) || (Boolean(config.autoSlides) && isSlideLessonRow(row));
  }

  function getRowTitle(row) {
    if (!row) return '';
    const titled = row.querySelector('[title]');
    const raw = (titled?.getAttribute('title') || row.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    return raw.length > 36 ? raw.slice(0, 35) + '…' : raw;
  }

  function clearKickTimers() {
    for (const id of kickTimers) {
      clearTimeout(id);
    }
    kickTimers = [];
  }

  function scheduleKickPlayNudges() {
    clearKickTimers();
    for (const delay of [600, 1600]) {
      const t = setTimeout(() => {
        if (active && config.enabled && config.autoNext) {
          safeSendMessage({ type: 'KICK_PLAY' });
        }
      }, delay);
      kickTimers.push(t);
    }
  }

  function cancelAdvancePoll() {
    if (advancePollTimer) {
      clearInterval(advancePollTimer);
      advancePollTimer = null;
    }
    if (slideRunTimer) {
      clearInterval(slideRunTimer);
      slideRunTimer = null;
    }
    pendingAdvanceLessonId = null;
    pendingSlideLessonId = null;
    clearKickTimers();
  }

  function stopChainWithNotice(message) {
    cancelAdvancePoll();
    chainStatus = message || '';
    config = S.sanitizeConfig({ ...config, autoNext: false });
    updateHud();
    safeSendMessage({ type: 'UPDATE_CONFIG', patch: { autoNext: false } });
  }

  function findScrollableAncestor(el) {
    let cur = el?.parentElement || null;
    while (cur && cur !== document.documentElement) {
      try {
        const style = window.getComputedStyle(cur);
        const ov = style.overflowY || '';
        if (
          (ov === 'auto' || ov === 'scroll') &&
          cur.scrollHeight > cur.clientHeight + 5 &&
          !cur.closest('[data-section-key]') &&
          !cur.querySelector('[data-lesson-id]')
        ) {
          return cur;
        }
      } catch {
        // Ignore style lookup errors.
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function findReadingScrollContainer() {
    if (!document.body) return null;
    const candidates = document.body.querySelectorAll('div, section, article, main');
    for (const el of candidates) {
      if (!(el instanceof HTMLElement)) continue;
      if (el.id === 'ptit-lms-speed-hud') continue;
      if (el.closest('[data-section-key]') || el.querySelector('[data-lesson-id]')) continue;
      if (el.clientHeight < 150 || el.scrollHeight <= el.clientHeight + 5) continue;
      try {
        const ov = window.getComputedStyle(el).overflowY || '';
        if (ov === 'auto' || ov === 'scroll') {
          return el;
        }
      } catch {
        // Ignore style errors.
      }
    }
    return null;
  }

  function runSlideLessonInTop(lessonId) {
    if (window !== window.top || !active || !config.enabled || !config.autoNext || !config.autoSlides) {
      return;
    }
    if (!lessonId || pendingSlideLessonId === lessonId) return;

    cancelAdvancePoll();
    pendingSlideLessonId = lessonId;
    chainStatus = 'Đang lướt slide...';
    updateHud();

    const startedAt = Date.now();
    let scrollStarted = false;

    slideRunTimer = setInterval(() => {
      if (!active || !config.enabled || !config.autoNext || !config.autoSlides) {
        cancelAdvancePoll();
        updateHud();
        return;
      }

      const rows = getLessonRows();
      const curRow = rows.find((r) => (r.getAttribute('data-lesson-id') || '') === lessonId);
      if (!curRow) {
        stopChainWithNotice('Không thấy bài slide hiện tại');
        return;
      }

      if (isLessonRowCompleted(curRow)) {
        cancelAdvancePoll();
        waitAndAdvanceFromLesson(lessonId);
        return;
      }

      if (scrollStarted) {
        if (Date.now() - startedAt > 15000) {
          cancelAdvancePoll();
          waitAndAdvanceFromLesson(lessonId);
        }
        return;
      }

      const pdfPages = Array.from(document.querySelectorAll('[data-page-number]')).sort(
        (a, b) => Number(a.dataset?.pageNumber || 0) - Number(b.dataset?.pageNumber || 0)
      );

      if (pdfPages.length > 0) {
        scrollStarted = true;
        const scrollRoot = findScrollableAncestor(pdfPages[0]);
        const maxIdx = pdfPages.length - 1;
        const stepCount = Math.min(6, pdfPages.length);
        const stepIndices = [];
        for (let s = 0; s < stepCount; s += 1) {
          const idx = s === stepCount - 1 ? maxIdx : Math.floor((s * maxIdx) / Math.max(1, stepCount - 1));
          if (!stepIndices.includes(idx)) stepIndices.push(idx);
        }
        if (!stepIndices.includes(maxIdx)) stepIndices.push(maxIdx);

        stepIndices.forEach((pageIdx, stepNum) => {
          const t = setTimeout(() => {
            if (!active || !config.enabled || !config.autoNext || pendingSlideLessonId !== lessonId) return;
            const pageEl = pdfPages[pageIdx];
            try {
              pageEl?.scrollIntoView({ block: 'center', behavior: 'instant' });
            } catch {
              // Ignore scroll errors.
            }
            if (scrollRoot && stepNum === stepIndices.length - 1) {
              try {
                scrollRoot.scrollTop = scrollRoot.scrollHeight;
                scrollRoot.dispatchEvent(new Event('scroll', { bubbles: false }));
              } catch {
                // Ignore scroll errors.
              }
            }
            if (stepNum === stepIndices.length - 1) {
              const doneTimer = setTimeout(() => {
                if (pendingSlideLessonId === lessonId) {
                  cancelAdvancePoll();
                  waitAndAdvanceFromLesson(lessonId);
                }
              }, 350);
              kickTimers.push(doneTimer);
            }
          }, stepNum * 220);
          kickTimers.push(t);
        });
        return;
      }

      const officeEmbed = document.querySelector('iframe[src*="view.officeapps.live.com"]');
      if (officeEmbed && Date.now() - startedAt >= 1200) {
        scrollStarted = true;
        cancelAdvancePoll();
        waitAndAdvanceFromLesson(lessonId);
        return;
      }

      const readBox = findReadingScrollContainer();
      if (readBox && Date.now() - startedAt >= 400) {
        scrollStarted = true;
        const pcts = [0.25, 0.5, 0.75, 1.0];
        pcts.forEach((pct, stepNum) => {
          const t = setTimeout(() => {
            if (!active || !config.enabled || !config.autoNext || pendingSlideLessonId !== lessonId) return;
            try {
              const maxScroll = Math.max(0, readBox.scrollHeight - readBox.clientHeight);
              readBox.scrollTop = Math.ceil(maxScroll * pct);
              readBox.dispatchEvent(new Event('scroll', { bubbles: false }));
            } catch {
              // Ignore scroll errors.
            }
            if (stepNum === pcts.length - 1) {
              const doneTimer = setTimeout(() => {
                if (pendingSlideLessonId === lessonId) {
                  cancelAdvancePoll();
                  waitAndAdvanceFromLesson(lessonId);
                }
              }, 350);
              kickTimers.push(doneTimer);
            }
          }, stepNum * 180);
          kickTimers.push(t);
        });
        return;
      }

      if (Date.now() - startedAt >= 4500) {
        scrollStarted = true;
        cancelAdvancePoll();
        waitAndAdvanceFromLesson(lessonId);
      }
    }, 300);
  }

  function startChainInTop() {
    if (window !== window.top) return;
    hudDismissed = false;
    cancelAdvancePoll();

    const rows = getLessonRows();
    const activeRow = getActiveLessonRow(rows);
    if (activeRow) {
      if (isSlideLessonRow(activeRow)) {
        if (config.autoSlides) {
          const activeId = activeRow.getAttribute('data-lesson-id') || '';
          runSlideLessonInTop(activeId);
          return;
        }
        stopChainWithNotice('Bài hiện tại là slide');
        return;
      }
      if (!isVideoLessonRow(activeRow)) {
        stopChainWithNotice('Bài hiện tại không phải video');
        return;
      }
    }

    chainStatus = 'Đang chạy chuỗi...';
    updateHud();
    forcePlayCurrent();

    const media = collectMediaElements(document);
    if (media.some((el) => el.ended)) {
      handleVideoEndedInTop();
    }
  }

  function waitAndAdvanceFromLesson(completedId) {
    if (window !== window.top || !active || !config.enabled || !config.autoNext) return;
    if (!completedId || pendingAdvanceLessonId === completedId) return;

    const rows = getLessonRows();
    const activeRow = rows.find((r) => (r.getAttribute('data-lesson-id') || '') === completedId);
    if (!activeRow) {
      stopChainWithNotice('Không thấy danh sách bài học');
      return;
    }

    const now = Date.now();
    const wasAlreadyCompleted = isLessonRowCompleted(activeRow);
    const startedWaitAt = now;
    let completedSeenAt = wasAlreadyCompleted ? startedWaitAt : 0;

    cancelAdvancePoll();
    pendingAdvanceLessonId = completedId;
    chainStatus = 'Đang chờ lưu tiến độ...';
    updateHud();

    advancePollTimer = setInterval(() => {
      if (!active || !config.enabled || !config.autoNext) {
        cancelAdvancePoll();
        updateHud();
        return;
      }

      const curRows = getLessonRows();
      const curActive = getActiveLessonRow(curRows);
      if (curActive) {
        const curActiveId = curActive.getAttribute('data-lesson-id') || '';
        if (curActiveId && curActiveId !== completedId) {
          cancelAdvancePoll();
          if (config.autoSlides && isSlideLessonRow(curActive)) {
            runSlideLessonInTop(curActiveId);
          } else {
            chainStatus = 'Đang chạy chuỗi...';
            updateHud();
            scheduleKickPlayNudges();
          }
          return;
        }
      }

      const curIdx = curRows.findIndex(
        (r) => (r.getAttribute('data-lesson-id') || '') === completedId
      );
      if (curIdx === -1) {
        stopChainWithNotice('Không tìm thấy bài đang học');
        return;
      }

      const curRow = curRows[curIdx];
      const nextRow = curRows[curIdx + 1] || null;
      const elapsed = Date.now() - startedWaitAt;

      if (!completedSeenAt && isLessonRowCompleted(curRow)) {
        completedSeenAt = Date.now();
      }

      if (!nextRow) {
        const readyToFinish =
          (completedSeenAt > 0 && Date.now() - completedSeenAt >= 800) || elapsed >= 3000;
        if (readyToFinish) {
          stopChainWithNotice('Đã xong chuỗi bài!');
        }
        return;
      }

      if (!isChainRunnableRow(nextRow)) {
        const safeToStop =
          (completedSeenAt > 0 && Date.now() - completedSeenAt >= 500) || elapsed >= 5000;
        if (safeToStop) {
          const title = getRowTitle(nextRow);
          stopChainWithNotice(title ? `Dừng: ${title}` : 'Dừng: bài tiếp không phải video');
        }
        return;
      }

      const nextUnlocked = !isLessonRowLocked(nextRow);
      const completionSettled =
        (completedSeenAt > 0 && Date.now() - completedSeenAt >= 500) || elapsed >= 12000;

      if (nextUnlocked && completionSettled) {
        const nextId = nextRow.getAttribute('data-lesson-id') || '';
        const nextIsSlide = isSlideLessonRow(nextRow);
        cancelAdvancePoll();
        chainStatus = nextIsSlide ? 'Chuyển sang slide...' : 'Chuyển bài tiếp...';
        updateHud();
        try {
          nextRow.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        } catch {
          // Ignore scroll failures.
        }
        nextRow.click();

        if (nextIsSlide) {
          const slideDelay = setTimeout(() => {
            if (active && config.enabled && config.autoNext && config.autoSlides) {
              runSlideLessonInTop(nextId);
            }
          }, 450);
          kickTimers.push(slideDelay);
        } else {
          scheduleKickPlayNudges();
        }
        return;
      }

      if (elapsed > 20000) {
        stopChainWithNotice('Tạm dừng: bài kế chưa mở khóa');
      }
    }, 350);
  }

  function handleVideoEndedInTop() {
    if (window !== window.top || !active || !config.enabled || !config.autoNext) return;
    const rows = getLessonRows();
    const activeRow = getActiveLessonRow(rows);
    if (!activeRow) {
      stopChainWithNotice('Không thấy danh sách bài học');
      return;
    }
    const completedId = activeRow.getAttribute('data-lesson-id') || '';
    if (!completedId) {
      stopChainWithNotice('Không đọc được mã bài học');
      return;
    }

    const now = Date.now();
    if (lastHandledEndedKey === completedId && now - lastHandledEndedAt < 1500) {
      return;
    }
    lastHandledEndedKey = completedId;
    lastHandledEndedAt = now;

    waitAndAdvanceFromLesson(completedId);
  }

  // --- Sweep, Watchdog, HUD, Keyboard Shortcuts ---

  function runWatchdogAndApply(el) {
    if (!el.paused && !el.ended && config.antiStutter) {
      const now = Date.now();
      let watch = progressWatchMap.get(el);
      if (!watch) {
        watch = { lastTime: Number(el.currentTime) || 0, lastMovedAt: now, lastRecoveryAt: 0 };
        progressWatchMap.set(el, watch);
      } else {
        const curT = Number(el.currentTime) || 0;
        if (Math.abs(curT - watch.lastTime) >= 0.05) {
          watch.lastTime = curT;
          watch.lastMovedAt = now;
        } else if (now - watch.lastMovedAt >= 3500 && now - watch.lastRecoveryAt >= 5000) {
          watch.lastRecoveryAt = now;
          lastStallAtMap.set(el, now);
          lastStepDownAtMap.set(el, now);
          adaptiveRateMap.set(el, Math.min(config.playbackRate, 2.0));
          S.applyPlaybackRateSafe(el, Math.min(config.playbackRate, 2.0));
          try {
            const p = el.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch {
            // Ignore play errors.
          }
        }
      }
    }
    applyToMedia(el);
  }

  function scanAndApply() {
    if (!active || !config.enabled) return;
    applyLowestQuality();
    const media = collectMediaElements(document);
    for (const el of media) {
      runWatchdogAndApply(el);
    }
    updateHud();
  }

  function scheduleScan() {
    if (!active || !config.enabled || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      scanAndApply();
    }, 40);
  }

  function updateHud() {
    if (window !== window.top) return;
    if (!active || !config.enabled || !config.showHud || hudDismissed) {
      removeHud();
      return;
    }
    ensureHud();
    if (!hudEls) return;

    const targetRate = S.clampRate(config.playbackRate);
    const media = collectMediaElements(document);
    let activeDisplayRate = targetRate;
    let adapting = false;
    let maxBuf = 0;
    if (media.length > 0) {
      let maxActual = 0;
      for (const el of media) {
        const r = Number(el.playbackRate || 0);
        if (r > maxActual) maxActual = r;
        const b = getBufferedAhead(el);
        if (b > maxBuf) maxBuf = b;
      }
      if (maxActual > 0) {
        activeDisplayRate = maxActual;
        adapting = maxActual < targetRate - 0.1;
      }
    }

    hudEls.dot.classList.toggle('chain-on', Boolean(config.autoNext));
    const rateTxt = Number.isInteger(activeDisplayRate)
      ? `${activeDisplayRate}x`
      : `${activeDisplayRate.toFixed(1)}x`;
    const bufRounded = Math.round(maxBuf * 10) / 10;
    hudEls.speedBtn.textContent = adapting ? `${rateTxt} (đệm ${bufRounded.toFixed(1)}s)` : rateTxt;

    hudEls.muteBtn.textContent = config.muteVideo ? 'Tắt tiếng' : 'Có tiếng';
    hudEls.muteBtn.setAttribute('aria-pressed', String(Boolean(config.muteVideo)));

    if (appliedQualityLabel && config.lowestQuality) {
      hudEls.qualityBadge.textContent = appliedQualityLabel;
      hudEls.qualityBadge.hidden = false;
    } else {
      hudEls.qualityBadge.textContent = '';
      hudEls.qualityBadge.hidden = true;
    }

    hudEls.chainBtn.textContent = config.autoNext ? '■ Dừng chuỗi' : '▶ Chạy chuỗi';
    hudEls.chainBtn.classList.toggle('chain-active', Boolean(config.autoNext));
    hudEls.chainBtn.setAttribute('aria-pressed', String(Boolean(config.autoNext)));

    if (chainStatus) {
      hudEls.statusText.textContent = chainStatus;
      hudEls.statusText.hidden = false;
    } else {
      hudEls.statusText.textContent = '';
      hudEls.statusText.hidden = true;
    }
  }

  function removeHud() {
    if (hudHost && hudHost.parentNode) {
      hudHost.parentNode.removeChild(hudHost);
    }
    hudHost = null;
    hudEls = null;
  }

  function ensureHud() {
    if (window !== window.top || !document.body) return;
    if (hudHost && document.contains(hudHost)) return;

    const existing = document.getElementById('ptit-lms-speed-hud');
    if (existing) existing.remove();

    const host = document.createElement('div');
    host.id = 'ptit-lms-speed-hud';
    host.style.cssText = 'all:initial;';

    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .pill {
        position: fixed;
        bottom: 16px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 2147483647;
        display: inline-flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        max-width: calc(100vw - 32px);
        padding: 5px 8px;
        background: #111318;
        border: 1px solid #2a3140;
        border-radius: 999px;
        color: #f1f5f9;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 12px;
        line-height: 1;
        font-variant-numeric: tabular-nums;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
      }
      .dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: #d92d20;
        flex-shrink: 0;
      }
      .dot.chain-on {
        background: #16a34a;
      }
      button {
        border: 1px solid #2a3140;
        background: #1b202b;
        color: #f8fafc;
        border-radius: 999px;
        padding: 4px 8px;
        font-size: 11px;
        font-weight: 600;
        font-family: inherit;
        font-variant-numeric: tabular-nums;
        cursor: pointer;
        white-space: nowrap;
      }
      button:hover {
        border-color: #d92d20;
      }
      button.primary {
        background: #d92d20;
        border-color: #d92d20;
        color: #ffffff;
      }
      button.chain-active {
        background: #16a34a;
        border-color: #16a34a;
        color: #ffffff;
      }
      .quality-badge {
        font-size: 10px;
        font-weight: 600;
        color: #93c5fd;
        background: #1e293b;
        border: 1px solid #334155;
        border-radius: 999px;
        padding: 3px 6px;
      }
      .quality-badge[hidden] {
        display: none;
      }
      .status-text {
        font-size: 11px;
        color: #cbd5e1;
        padding: 0 4px;
        max-width: 210px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .status-text[hidden] {
        display: none;
      }
      button.close {
        background: transparent;
        border-color: transparent;
        color: #94a3b8;
        padding: 4px 5px;
      }
      button.close:hover {
        color: #ffffff;
      }
    `;

    const pill = document.createElement('div');
    pill.className = 'pill';

    const dot = document.createElement('span');
    dot.className = 'dot';

    const speedBtn = document.createElement('button');
    speedBtn.type = 'button';
    speedBtn.className = 'primary';
    speedBtn.setAttribute('data-action', 'cycle-speed');
    speedBtn.setAttribute('aria-label', 'Đổi nhanh tốc độ phát');

    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
    muteBtn.setAttribute('data-action', 'toggle-mute');
    muteBtn.setAttribute('aria-label', 'Bật hoặc tắt tiếng');

    const qualityBadge = document.createElement('span');
    qualityBadge.className = 'quality-badge';
    qualityBadge.setAttribute('data-role', 'quality-badge');
    qualityBadge.hidden = true;

    const chainBtn = document.createElement('button');
    chainBtn.type = 'button';
    chainBtn.setAttribute('data-action', 'toggle-chain');
    chainBtn.setAttribute('aria-label', 'Tự động chạy hết chuỗi video và slide');

    const statusText = document.createElement('span');
    statusText.className = 'status-text';
    statusText.setAttribute('data-role', 'chain-status');
    statusText.hidden = true;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'close';
    closeBtn.setAttribute('data-action', 'dismiss-hud');
    closeBtn.setAttribute('aria-label', 'Ẩn thanh điều khiển');
    closeBtn.textContent = '×';

    speedBtn.addEventListener('click', () => {
      const current = S.clampRate(config.playbackRate);
      const idx = SPEED_STEPS.findIndex((s) => Math.abs(s - current) < 0.05);
      const nextRate = SPEED_STEPS[(idx + 1) % SPEED_STEPS.length];
      commitPatch({ playbackRate: nextRate });
    });

    muteBtn.addEventListener('click', () => {
      const nextMute = !config.muteVideo;
      commitPatch({ muteVideo: nextMute, muteTab: nextMute });
    });

    chainBtn.addEventListener('click', () => {
      if (config.autoNext) {
        chainStatus = 'Đã dừng chuỗi';
        safeSendMessage({ type: 'STOP_CHAIN' });
      } else {
        safeSendMessage({ type: 'START_CHAIN' });
      }
    });

    closeBtn.addEventListener('click', () => {
      hudDismissed = true;
      removeHud();
    });

    pill.append(dot, speedBtn, muteBtn, qualityBadge, chainBtn, statusText, closeBtn);
    shadow.append(style, pill);
    document.body.appendChild(host);

    hudHost = host;
    hudEls = { dot, speedBtn, muteBtn, qualityBadge, chainBtn, statusText, closeBtn };
  }

  function isEditableTarget(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    const target = path[0];
    if (!target || !(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return (
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      target.isContentEditable
    );
  }

  function onKeyDown(e) {
    if (!active || !config.enabled) return;
    if (!e.altKey || !e.shiftKey) return;
    if (isEditableTarget(e)) return;

    const key = e.key;
    if (key.toLowerCase() === 'n') {
      e.preventDefault();
      e.stopPropagation();
      if (config.autoNext) {
        chainStatus = 'Đã dừng chuỗi';
        safeSendMessage({ type: 'STOP_CHAIN' });
      } else {
        safeSendMessage({ type: 'START_CHAIN' });
      }
      return;
    }

    let patch = null;
    if (key === '0' || e.code === 'Digit0') patch = { playbackRate: 16 };
    else if (key === '8' || e.code === 'Digit8') patch = { playbackRate: 8 };
    else if (key === '2' || e.code === 'Digit2') patch = { playbackRate: 2 };
    else if (key === '1' || e.code === 'Digit1') patch = { playbackRate: 1 };
    else if (key.toLowerCase() === 'm') {
      const nextMute = !config.muteVideo;
      patch = { muteVideo: nextMute, muteTab: nextMute };
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      const cur = S.clampRate(config.playbackRate);
      let idx = FULL_STEPS.findIndex((r) => r >= cur - 0.01);
      if (idx === -1) idx = FULL_STEPS.length - 1;
      const nextIdx =
        key === 'ArrowUp'
          ? Math.min(FULL_STEPS.length - 1, idx + 1)
          : Math.max(0, idx - 1);
      patch = { playbackRate: FULL_STEPS[nextIdx] };
    }

    if (patch) {
      e.preventDefault();
      e.stopPropagation();
      commitPatch(patch);
    }
  }

  function startRuntime() {
    if (!listenersBound) {
      bindRootListeners(document);
      listenersBound = true;
    }
    if (!keydownBound) {
      window.addEventListener('keydown', onKeyDown, true);
      keydownBound = true;
    }
    if (!observer && document.documentElement) {
      observer = new MutationObserver(() => scheduleScan());
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }
    if (!sweepTimer) {
      sweepTimer = setInterval(scanAndApply, 700);
    }
    scanAndApply();
  }

  function releaseAll() {
    cancelAdvancePoll();
    if (qualityReopenTimer) {
      clearTimeout(qualityReopenTimer);
      qualityReopenTimer = null;
    }
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (keydownBound) {
      window.removeEventListener('keydown', onKeyDown, true);
      keydownBound = false;
    }
    removeHud();

    const media = collectMediaElements(document);
    for (const el of media) {
      adaptiveRateMap.delete(el);
      if (originalState.has(el)) {
        try {
          el.playbackRate = 1.0;
          el.defaultPlaybackRate = 1.0;
        } catch {
          // Ignore errors.
        }
        restoreMediaMute(el);
      }
    }
  }

  function applyState(nextActive, nextConfig) {
    const prevAutoNext = Boolean(config.autoNext);
    active = Boolean(nextActive);
    config = S.sanitizeConfig(nextConfig);

    if (prevAutoNext && !config.autoNext) {
      cancelAdvancePoll();
    }

    if (active && config.enabled) {
      startRuntime();
    } else {
      releaseAll();
    }
  }

  async function commitPatch(patch) {
    config = S.sanitizeConfig({ ...config, ...patch });
    if (active && config.enabled) {
      scanAndApply();
    }
    const res = await safeSendMessage({ type: 'UPDATE_CONFIG', patch });
    if (res && res.ok && res.config) {
      config = S.sanitizeConfig(res.config);
      if (active && config.enabled) {
        scanAndApply();
      }
    }
  }

  async function refreshFromBackground() {
    const res = await safeSendMessage({ type: 'GET_TAB_CONFIG' });
    if (res && res.ok) {
      applyState(res.active, res.config);
    }
  }

  function getStats() {
    const media = collectMediaElements(document);
    let effectiveRate = 0;
    let mutedCount = 0;
    let playingCount = 0;
    let maxBuf = 0;
    const target = S.clampRate(config.playbackRate);
    let adapting = false;
    for (const el of media) {
      const rate = Number(el.playbackRate || 0);
      if (rate > effectiveRate) effectiveRate = rate;
      if (rate > 0 && rate < target - 0.1) adapting = true;
      const b = getBufferedAhead(el);
      if (b > maxBuf) maxBuf = b;
      if (el.muted || el.volume === 0) mutedCount += 1;
      if (!el.paused && !el.ended) playingCount += 1;
    }
    return {
      isTop: window === window.top,
      videoCount: media.length,
      effectiveRate,
      mutedCount,
      playingCount,
      active,
      enabled: config.enabled,
      chainStatus: window === window.top ? chainStatus : '',
      qualityLabel: appliedQualityLabel,
      adapting,
      bufferAhead: Math.round(maxBuf * 10) / 10,
    };
  }

  function applyNow(opts) {
    if (opts && opts.showHud) {
      hudDismissed = false;
    }
    scanAndApply();
  }

  if (chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'APPLY_CONFIG') {
        applyState(msg.active, msg.config);
      } else if (msg.type === 'FORCE_PLAY_CURRENT') {
        forcePlayCurrent();
      } else if (msg.type === 'TOP_VIDEO_ENDED') {
        if (window === window.top) {
          handleVideoEndedInTop();
        }
      } else if (msg.type === 'START_CHAIN_TOP') {
        if (window === window.top) {
          startChainInTop();
        }
      } else if (msg.type === 'STOP_CHAIN_TOP') {
        if (window === window.top) {
          cancelAdvancePoll();
          chainStatus = 'Đã dừng chuỗi';
          updateHud();
        }
      }
    });
  }

  globalThis.__PTIT_SPEED_EXT__ = {
    getStats,
    applyNow,
    forcePlayCurrent,
    refreshFromBackground,
  };

  refreshFromBackground();
})();
