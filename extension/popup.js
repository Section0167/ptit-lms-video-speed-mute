/**
 * PTIT LMS Speed & Mute - Popup Logic
 */
(function () {
  'use strict';

  const S = globalThis.LmsSpeedShared;

  const statusBadge = document.getElementById('statusBadge');
  const hostnameDisplay = document.getElementById('hostnameDisplay');
  const videoCountEl = document.getElementById('videoCount');
  const effectiveRateEl = document.getElementById('effectiveRate');
  const audioStatusEl = document.getElementById('audioStatus');
  const chainButton = document.getElementById('chainButton');
  const chainStatusText = document.getElementById('chainStatusText');
  const masterToggle = document.getElementById('masterToggle');
  const speedSection = document.getElementById('speedSection');
  const togglesSection = document.getElementById('togglesSection');
  const currentSpeedEl = document.getElementById('currentSpeed');
  const sliderValueEl = document.getElementById('sliderValue');
  const speedSlider = document.getElementById('speedSlider');
  const presets = document.querySelectorAll('.preset-btn');
  const autoNextToggle = document.getElementById('autoNextToggle');
  const autoSlidesToggle = document.getElementById('autoSlidesToggle');
  const lowestQualityToggle = document.getElementById('lowestQualityToggle');
  const antiStutterToggle = document.getElementById('antiStutterToggle');
  const muteVideoToggle = document.getElementById('muteVideoToggle');
  const muteTabToggle = document.getElementById('muteTabToggle');
  const lockSettingsToggle = document.getElementById('lockSettingsToggle');
  const autoPlayToggle = document.getElementById('autoPlayToggle');
  const showHudToggle = document.getElementById('showHudToggle');
  const applyButton = document.getElementById('applyButton');
  const toggleHostButton = document.getElementById('toggleHostButton');
  const checkUpdateButton = document.getElementById('checkUpdateButton');
  const updateStatusEl = document.getElementById('updateStatus');

  const REPO_URL = 'https://github.com/Section0167/ptit-lms-video-speed-mute';
  const RELEASE_API = 'https://api.github.com/repos/Section0167/ptit-lms-video-speed-mute/releases/latest';
  const RELEASES_PAGE = REPO_URL + '/releases/latest';

  let state = null;
  let refreshTimer = null;

  function sendMessage(type, payload = {}) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type, ...payload }, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(response || { ok: false });
        });
      } catch (err) {
        resolve({ ok: false, error: String(err) });
      }
    });
  }

  function formatSpeed(rate) {
    const n = Number(rate);
    if (!Number.isFinite(n) || n <= 0) return '—';
    return n.toFixed(2) + 'x';
  }

  function render() {
    if (!state || !state.config) return;
    const cfg = state.config;
    const stats = state.stats || {
      framesScanned: 0,
      videoCount: 0,
      effectiveRate: 0,
      mutedCount: 0,
      playingCount: 0,
      chainStatus: '',
      qualityLabel: '',
      stutterAdapting: false,
      bufferAhead: 0,
    };

    hostnameDisplay.textContent = state.hostname || 'Trang nội bộ';

    statusBadge.classList.remove('running', 'unsupported', 'inactive-host');
    if (!state.supportedUrl) {
      statusBadge.textContent = 'Trang không hỗ trợ';
      statusBadge.classList.add('unsupported');
    } else if (!state.hostEnabled) {
      statusBadge.textContent = 'Chưa bật cho trang này';
      statusBadge.classList.add('inactive-host');
    } else if (!cfg.enabled) {
      statusBadge.textContent = 'Đã tắt';
    } else {
      statusBadge.textContent = 'Đang chạy';
      statusBadge.classList.add('running');
    }

    videoCountEl.textContent = String(stats.videoCount ?? 0);
    if ((stats.videoCount || 0) > 0 && stats.effectiveRate > 0) {
      const speedTxt = formatSpeed(stats.effectiveRate);
      effectiveRateEl.textContent = stats.qualityLabel
        ? `${speedTxt} · ${stats.qualityLabel}`
        : speedTxt;
    } else {
      effectiveRateEl.textContent = stats.qualityLabel || '—';
    }

    if (!state.supportedUrl || !state.hostEnabled || !cfg.enabled) {
      audioStatusEl.textContent = state.tabMuted ? 'Tab đã tắt' : 'Mặc định';
    } else if (cfg.muteVideo || cfg.muteTab || state.tabMuted || (stats.mutedCount || 0) > 0) {
      audioStatusEl.textContent = 'Đã tắt tiếng';
    } else {
      audioStatusEl.textContent = 'Đang bật';
    }

    const canRunChain = Boolean(state.supportedUrl && state.hostEnabled && state.tabId != null);
    const isChainActive = Boolean(cfg.enabled && cfg.autoNext);
    chainButton.disabled = !canRunChain;
    chainButton.classList.toggle('active', isChainActive);
    chainButton.textContent = isChainActive
      ? '■ Đang chạy chuỗi — Bấm để dừng'
      : '▶ Chạy chuỗi Video + Slide (16x · 0 tiếng)';

    if (stats.chainStatus) {
      chainStatusText.textContent = stats.chainStatus;
      chainStatusText.hidden = false;
    } else if (stats.stutterAdapting) {
      const bufVal = Number(stats.bufferAhead || 0).toFixed(1);
      chainStatusText.textContent = `Server tải chậm (đệm ${bufVal}s) — đang giữ tốc độ mượt`;
      chainStatusText.hidden = false;
    } else {
      chainStatusText.textContent = '';
      chainStatusText.hidden = true;
    }

    masterToggle.checked = Boolean(cfg.enabled);
    const controlsDisabled = !cfg.enabled;
    speedSection.classList.toggle('section-disabled', controlsDisabled);
    speedSection.setAttribute('aria-disabled', String(controlsDisabled));
    togglesSection.classList.toggle('section-disabled', controlsDisabled);
    togglesSection.setAttribute('aria-disabled', String(controlsDisabled));

    const rate = S ? S.clampRate(cfg.playbackRate) : Number(cfg.playbackRate || 16);
    currentSpeedEl.textContent = formatSpeed(rate);
    sliderValueEl.textContent = formatSpeed(rate);
    speedSlider.value = String(rate);

    presets.forEach((btn) => {
      const btnRate = parseFloat(btn.dataset.rate || '0');
      btn.classList.toggle('active', Math.abs(btnRate - rate) < 0.01);
    });

    autoNextToggle.checked = Boolean(cfg.autoNext);
    autoSlidesToggle.checked = Boolean(cfg.autoSlides);
    lowestQualityToggle.checked = Boolean(cfg.lowestQuality);
    antiStutterToggle.checked = Boolean(cfg.antiStutter);
    muteVideoToggle.checked = Boolean(cfg.muteVideo);
    muteTabToggle.checked = Boolean(cfg.muteTab);
    lockSettingsToggle.checked = Boolean(cfg.lockSettings);
    autoPlayToggle.checked = Boolean(cfg.autoPlay);
    showHudToggle.checked = Boolean(cfg.showHud);

    applyButton.disabled = !state.supportedUrl || state.tabId == null;
    if (!state.supportedUrl || !state.hostname) {
      toggleHostButton.disabled = true;
      toggleHostButton.textContent = 'Không hỗ trợ';
    } else {
      toggleHostButton.disabled = false;
      toggleHostButton.textContent = state.hostEnabled
        ? `Tắt trên ${state.hostname}`
        : `Bật cho ${state.hostname}`;
    }
  }

  async function refreshState() {
    const res = await sendMessage('POPUP_GET_STATE');
    if (res && res.ok) {
      state = res;
      render();
    }
  }

  async function updateConfig(patch) {
    if (state && state.config) {
      const merged = { ...state.config, ...patch };
      state.config = S ? S.sanitizeConfig(merged) : merged;
      render();
    }
    const res = await sendMessage('POPUP_UPDATE_CONFIG', { patch });
    if (res && res.ok && res.config && state) {
      state.config = res.config;
      render();
    }
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refreshState, 180);
  }

  function bindEvents() {
    chainButton.addEventListener('click', async () => {
      if (!state || state.tabId == null) return;
      const isChainActive = Boolean(state.config?.enabled && state.config?.autoNext);
      const res = await sendMessage(
        isChainActive ? 'POPUP_STOP_CHAIN' : 'POPUP_START_CHAIN',
        { tabId: state.tabId }
      );
      if (res && res.ok) {
        state = res;
        render();
        setTimeout(refreshState, 250);
      }
    });

    masterToggle.addEventListener('change', () => {
      updateConfig({ enabled: masterToggle.checked });
    });

    presets.forEach((btn) => {
      btn.addEventListener('click', () => {
        const rate = parseFloat(btn.dataset.rate || '16');
        updateConfig({ playbackRate: rate });
      });
    });

    speedSlider.addEventListener('input', () => {
      const rate = parseFloat(speedSlider.value);
      currentSpeedEl.textContent = formatSpeed(rate);
      sliderValueEl.textContent = formatSpeed(rate);
      presets.forEach((btn) => {
        btn.classList.toggle('active', Math.abs(parseFloat(btn.dataset.rate || '0') - rate) < 0.01);
      });
    });

    speedSlider.addEventListener('change', () => {
      updateConfig({ playbackRate: parseFloat(speedSlider.value) });
    });

    autoNextToggle.addEventListener('change', () => updateConfig({ autoNext: autoNextToggle.checked }));
    autoSlidesToggle.addEventListener('change', () => updateConfig({ autoSlides: autoSlidesToggle.checked }));
    lowestQualityToggle.addEventListener('change', () => updateConfig({ lowestQuality: lowestQualityToggle.checked }));
    antiStutterToggle.addEventListener('change', () => updateConfig({ antiStutter: antiStutterToggle.checked }));
    muteVideoToggle.addEventListener('change', () => updateConfig({ muteVideo: muteVideoToggle.checked }));
    muteTabToggle.addEventListener('change', () => updateConfig({ muteTab: muteTabToggle.checked }));
    lockSettingsToggle.addEventListener('change', () => updateConfig({ lockSettings: lockSettingsToggle.checked }));
    autoPlayToggle.addEventListener('change', () => updateConfig({ autoPlay: autoPlayToggle.checked }));
    showHudToggle.addEventListener('change', () => updateConfig({ showHud: showHudToggle.checked }));

    applyButton.addEventListener('click', async () => {
      if (!state || state.tabId == null) return;
      const res = await sendMessage('POPUP_APPLY_NOW', { tabId: state.tabId });
      if (res && res.ok) {
        state = res;
        render();
      }
    });

    toggleHostButton.addEventListener('click', async () => {
      if (!state || !state.hostname) return;
      const enable = !state.hostEnabled;
      const res = await sendMessage('POPUP_TOGGLE_HOST', {
        hostname: state.hostname,
        enable,
      });
      if (res && res.ok) {
        await refreshState();
      }
    });

    if (checkUpdateButton && updateStatusEl) {
      const currentVer = chrome.runtime.getManifest().version || '1.1.0';
      updateStatusEl.textContent = `v${currentVer} · GitHub`;

      const makeLink = (href, label) => {
        const a = document.createElement('a');
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = label;
        return a;
      };

      checkUpdateButton.addEventListener('click', async () => {
        checkUpdateButton.disabled = true;
        updateStatusEl.classList.remove('has-update');
        updateStatusEl.textContent = 'Đang kiểm tra…';
        try {
          const resp = await fetch(RELEASE_API, {
            headers: { Accept: 'application/vnd.github+json' },
            cache: 'no-store',
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const data = await resp.json();
          const latest = String(data.tag_name || '').replace(/^v/i, '');
          if (!latest) throw new Error('Thiếu tag');
          const htmlUrl =
            typeof data.html_url === 'string' && data.html_url.startsWith(REPO_URL + '/')
              ? data.html_url
              : RELEASES_PAGE;
          const zipAsset = Array.isArray(data.assets)
            ? data.assets.find(
                (a) =>
                  typeof a?.name === 'string' &&
                  a.name.endsWith('.zip') &&
                  typeof a.browser_download_url === 'string' &&
                  a.browser_download_url.startsWith(REPO_URL + '/')
              )
            : null;
          const cmp = S && typeof S.compareSemver === 'function' ? S.compareSemver(latest, currentVer) : 0;
          updateStatusEl.replaceChildren();
          if (cmp > 0) {
            updateStatusEl.classList.add('has-update');
            updateStatusEl.append(`Có v${latest} · `);
            if (zipAsset) {
              updateStatusEl.append(makeLink(zipAsset.browser_download_url, 'Tải ZIP'), ' · ');
            }
            updateStatusEl.append(makeLink(htmlUrl, 'Release'));
          } else {
            updateStatusEl.append(`Mới nhất (v${currentVer}) · `, makeLink(htmlUrl, 'GitHub'));
          }
        } catch (err) {
          updateStatusEl.replaceChildren(
            `Lỗi kiểm tra (${err?.message || 'mạng'}) · `,
            makeLink(RELEASES_PAGE, 'Mở GitHub')
          );
        } finally {
          checkUpdateButton.disabled = false;
        }
      });
    }
  }

  bindEvents();
  refreshState();
})();
