(function (global) {
  'use strict';

  const MIN_RATE = 0.25;
  const MAX_RATE = 16.0;
  const STORAGE_KEY = 'lmsSpeedConfig';

  const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    playbackRate: 16.0,
    muteVideo: true,
    muteTab: true,
    lockSettings: true,
    autoPlay: true,
    autoNext: false,
    autoSlides: true,
    lowestQuality: true,
    antiStutter: true,
    showHud: true,
    enabledHosts: Object.freeze(['lms.ptit.edu.vn', '*.ptit.edu.vn']),
    disabledHosts: Object.freeze([]),
  });

  function clampRate(value) {
    if (value === null || value === undefined || value === '') {
      return DEFAULT_CONFIG.playbackRate;
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
      return DEFAULT_CONFIG.playbackRate;
    }
    const clamped = Math.max(MIN_RATE, Math.min(MAX_RATE, num));
    return Math.round(clamped * 100) / 100;
  }

  function normalizeHostPattern(pattern) {
    if (typeof pattern !== 'string') {
      return '';
    }
    let host = pattern.trim().toLowerCase();
    if (!host) {
      return '';
    }
    host = host.replace(/^https?:\/\//, '');
    host = host.split(/[/?#]/)[0];
    host = host.replace(/:\d+$/, '');
    if (!host || host === '*' || host === '*.') {
      return '';
    }
    return host;
  }

  function extractHostname(url) {
    if (typeof url !== 'string') {
      return '';
    }
    const trimmed = url.trim();
    if (!trimmed) {
      return '';
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return '';
      }
      return parsed.hostname.toLowerCase();
    } catch {
      return '';
    }
  }

  function resolveHostname(urlOrHost) {
    if (typeof urlOrHost !== 'string') {
      return '';
    }
    const trimmed = urlOrHost.trim();
    if (!trimmed) {
      return '';
    }
    if (trimmed.includes(':') || trimmed.includes('/')) {
      return extractHostname(trimmed);
    }
    const host = normalizeHostPattern(trimmed);
    if (!host || host.includes('*') || /\s/.test(host)) {
      return '';
    }
    return host;
  }

  function matchHostPattern(hostname, pattern) {
    const norm = normalizeHostPattern(pattern);
    if (!hostname || !norm) {
      return false;
    }
    if (norm.startsWith('*.')) {
      const suffix = norm.slice(2);
      if (!suffix) {
        return false;
      }
      return hostname === suffix || hostname.endsWith('.' + suffix);
    }
    return hostname === norm;
  }

  function isHostEnabled(urlOrHost, enabledHosts, disabledHosts = []) {
    const hostname = resolveHostname(urlOrHost);
    if (!hostname) {
      return false;
    }
    const disabled = Array.isArray(disabledHosts) ? disabledHosts : [];
    for (const pattern of disabled) {
      if (matchHostPattern(hostname, pattern)) {
        return false;
      }
    }
    const enabled = Array.isArray(enabledHosts) ? enabledHosts : [];
    for (const pattern of enabled) {
      if (matchHostPattern(hostname, pattern)) {
        return true;
      }
    }
    return false;
  }

  function sanitizeConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const normalizeList = (arr) => [...new Set(arr.map(normalizeHostPattern).filter(Boolean))];

    return {
      enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_CONFIG.enabled,
      playbackRate: src.playbackRate !== undefined ? clampRate(src.playbackRate) : DEFAULT_CONFIG.playbackRate,
      muteVideo: src.muteVideo !== undefined ? Boolean(src.muteVideo) : DEFAULT_CONFIG.muteVideo,
      muteTab: src.muteTab !== undefined ? Boolean(src.muteTab) : DEFAULT_CONFIG.muteTab,
      lockSettings: src.lockSettings !== undefined ? Boolean(src.lockSettings) : DEFAULT_CONFIG.lockSettings,
      autoPlay: src.autoPlay !== undefined ? Boolean(src.autoPlay) : DEFAULT_CONFIG.autoPlay,
      autoNext: src.autoNext !== undefined ? Boolean(src.autoNext) : DEFAULT_CONFIG.autoNext,
      autoSlides: src.autoSlides !== undefined ? Boolean(src.autoSlides) : DEFAULT_CONFIG.autoSlides,
      lowestQuality: src.lowestQuality !== undefined ? Boolean(src.lowestQuality) : DEFAULT_CONFIG.lowestQuality,
      antiStutter: src.antiStutter !== undefined ? Boolean(src.antiStutter) : DEFAULT_CONFIG.antiStutter,
      showHud: src.showHud !== undefined ? Boolean(src.showHud) : DEFAULT_CONFIG.showHud,
      enabledHosts: Array.isArray(src.enabledHosts)
        ? normalizeList(src.enabledHosts)
        : [...DEFAULT_CONFIG.enabledHosts],
      disabledHosts: Array.isArray(src.disabledHosts)
        ? normalizeList(src.disabledHosts)
        : [...DEFAULT_CONFIG.disabledHosts],
    };
  }

  function applyPlaybackRateSafe(media, desiredRate) {
    const target = clampRate(desiredRate);
    if (!media) {
      return { appliedRate: 1, fallbackUsed: true };
    }
    const candidates = [
      ...new Set([target, 16, 12, 8, 4, 2, 1].filter((r) => r <= target && r > 0)),
    ].sort((a, b) => b - a);

    for (const rate of candidates) {
      try {
        media.defaultPlaybackRate = rate;
        media.playbackRate = rate;
        const actual = Number(media.playbackRate);
        if (Number.isFinite(actual) && Math.abs(actual - rate) <= 0.05) {
          return {
            appliedRate: actual,
            fallbackUsed: Math.abs(actual - target) > 0.05,
          };
        }
      } catch {
        // Codec/browser rejected this rate; try next lower candidate.
      }
    }

    const current = Number(media.playbackRate);
    return {
      appliedRate: Number.isFinite(current) && current > 0 ? current : 1,
      fallbackUsed: true,
    };
  }

  function classifyLessonType(meta = {}) {
    const dataType = String(meta?.dataLessonType || '').trim().toLowerCase();
    if (dataType) {
      if (dataType === 'video') return 'video';
      if (['quiz', 'reading', 'document', 'file', 'pdf', 'coding', 'scorm', 'lti'].includes(dataType)) {
        return dataType;
      }
    }

    const viewBox = String(meta?.viewBox || '').trim();
    const paths = Array.isArray(meta?.paths)
      ? meta.paths.map((p) => String(p || '').trim())
      : [];

    if (
      paths.some((p) => p.startsWith('M7.10454')) ||
      (viewBox === '0 0 18 18' && paths.some((p) => p.startsWith('M8.99998 18')))
    ) {
      return 'video';
    }
    if (paths.some((p) => p.startsWith('M9.34937'))) return 'document';
    if (paths.some((p) => p.startsWith('M10.583'))) return 'pdf';
    if (paths.some((p) => p.startsWith('M4.94717'))) return 'scorm';
    if (paths.some((p) => p.startsWith('M5.01983'))) return 'coding';
    if (paths.some((p) => p.startsWith('M6.3748'))) return 'lti';
    if (viewBox === '0 0 15 15') return 'quiz';
    return 'other';
  }

  function isVideoLessonMeta(meta = {}) {
    return classifyLessonType(meta) === 'video';
  }

  function isSlideOrReadingMeta(meta = {}) {
    const kind = classifyLessonType(meta);
    return kind === 'document' || kind === 'pdf' || kind === 'reading' || kind === 'file';
  }

  function isChainRunnableMeta(meta = {}, autoSlides = true) {
    return isVideoLessonMeta(meta) || (Boolean(autoSlides) && isSlideOrReadingMeta(meta));
  }

  function parseQualityHeight(labelOrValue) {
    if (labelOrValue === null || labelOrValue === undefined) return null;
    const raw = String(labelOrValue).trim();
    if (!raw) return null;
    if (/\b(auto|off|default|speed)\b/i.test(raw)) return null;
    if (/\d+(?:\.\d+)?\s*x\b/i.test(raw)) return null;

    const match = raw.match(/\b(\d{3,4})\s*p?\b/i);
    if (!match) return null;
    const height = Number(match[1]);
    if (!Number.isFinite(height) || height < 144 || height > 4320) {
      return null;
    }
    return height;
  }

  function pickLowestQualityIndex(options) {
    if (!Array.isArray(options) || options.length === 0) return -1;
    let bestIdx = -1;
    let bestHeight = Infinity;

    for (let i = 0; i < options.length; i += 1) {
      const opt = options[i];
      if (!opt || opt.disabled) continue;
      const valStr = opt.value !== undefined && opt.value !== null ? String(opt.value).trim() : '';
      const lblStr = opt.label !== undefined && opt.label !== null ? String(opt.label).trim() : '';
      if (/\bauto\b/i.test(valStr) || /\bauto\b/i.test(lblStr)) continue;

      const h = parseQualityHeight(valStr) ?? parseQualityHeight(lblStr);
      if (h !== null && h < bestHeight) {
        bestHeight = h;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function computeAdaptiveRate({
    desiredRate,
    currentAdaptiveRate,
    bufferAhead,
    remainingTime,
    readyState,
    stalledRecently,
    allowStepDown = true,
    antiStutter,
  } = {}) {
    const target = clampRate(desiredRate);
    if (!antiStutter || target <= 2) {
      return target;
    }

    const ready = Number.isFinite(Number(readyState)) ? Number(readyState) : 4;
    const cur =
      Number.isFinite(Number(currentAdaptiveRate)) && Number(currentAdaptiveRate) > 0
        ? Math.min(target, Number(currentAdaptiveRate))
        : target;

    if (ready <= 2) {
      return Math.min(target, 2.0);
    }

    if (stalledRecently) {
      if (!allowStepDown) {
        return cur;
      }
      let down = 2;
      if (cur > 10) down = 8;
      else if (cur > 6) down = 6;
      else if (cur > 4) down = 4;
      return Math.min(target, down);
    }

    const buf = Number.isFinite(Number(bufferAhead)) ? Math.max(0, Number(bufferAhead)) : 0;
    const rem = Number(remainingTime);
    if (Number.isFinite(rem) && rem > 0 && buf >= rem - 0.5) {
      return target;
    }

    if (buf < 1.0) return Math.min(target, 2.0);
    if (buf < 2.5) return Math.min(target, 3.5);
    if (buf < 5.0) return Math.min(target, 6.0);
    if (buf < 9.0) return Math.min(target, Math.max(cur, 10.0));
    return Math.min(target, Math.max(cur, cur < 10 ? 12.0 : target));
  }

  function compareSemver(a, b) {
    const parseParts = (v) =>
      String(v || '')
        .trim()
        .replace(/^v/i, '')
        .split('.')
        .map((n) => parseInt(n, 10) || 0);
    const pa = parseParts(a);
    const pb = parseParts(b);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i += 1) {
      const diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    }
    return 0;
  }

  const api = Object.freeze({
    MIN_RATE,
    MAX_RATE,
    STORAGE_KEY,
    DEFAULT_CONFIG,
    clampRate,
    normalizeHostPattern,
    extractHostname,
    matchHostPattern,
    isHostEnabled,
    sanitizeConfig,
    applyPlaybackRateSafe,
    classifyLessonType,
    isVideoLessonMeta,
    isSlideOrReadingMeta,
    isChainRunnableMeta,
    parseQualityHeight,
    pickLowestQualityIndex,
    computeAdaptiveRate,
    compareSemver,
  });

  global.LmsSpeedShared = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
