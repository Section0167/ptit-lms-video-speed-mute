importScripts('shared.js');

const S = globalThis.LmsSpeedShared;
const MUTED_TABS_KEY = 'mutedTabIds';

async function getConfig() {
  const data = await chrome.storage.sync.get(S.STORAGE_KEY);
  return S.sanitizeConfig(data?.[S.STORAGE_KEY]);
}

async function saveConfig(patch) {
  const current = await getConfig();
  const next = S.sanitizeConfig({ ...current, ...(patch || {}) });
  await chrome.storage.sync.set({ [S.STORAGE_KEY]: next });
  return next;
}

async function getMutedTabIds() {
  try {
    const data = await chrome.storage.session.get(MUTED_TABS_KEY);
    return Array.isArray(data?.[MUTED_TABS_KEY]) ? data[MUTED_TABS_KEY] : [];
  } catch {
    return [];
  }
}

async function setMutedTabIds(ids) {
  try {
    await chrome.storage.session.set({ [MUTED_TABS_KEY]: ids });
  } catch {
    // Ignore session storage failures in restricted contexts.
  }
}

async function syncTabMute(tabId, shouldMute) {
  if (tabId == null) return;
  try {
    const mutedIds = await getMutedTabIds();
    const hasId = mutedIds.includes(tabId);
    if (shouldMute) {
      await chrome.tabs.update(tabId, { muted: true });
      if (!hasId) {
        await setMutedTabIds([...mutedIds, tabId]);
      }
    } else if (hasId) {
      await chrome.tabs.update(tabId, { muted: false });
      await setMutedTabIds(mutedIds.filter((id) => id !== tabId));
    }
  } catch {
    // Tab may have been closed or is a restricted internal page.
  }
}

async function injectTabScripts(tabId) {
  if (tabId == null) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['shared.js', 'content.js'],
    });
  } catch {
    // Ignore injection failures on chrome://, edge://, or Chrome Web Store pages.
  }
}

async function kickPlayTab(tabId) {
  if (tabId == null) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'FORCE_PLAY_CURRENT' });
  } catch {
    // Ignore if frames do not listen.
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => globalThis.__PTIT_SPEED_EXT__?.forcePlayCurrent?.(),
    });
  } catch {
    // Ignore restricted frames.
  }
}

function isTabActive(url, config) {
  return Boolean(
    config.enabled &&
      S.isHostEnabled(url || '', config.enabledHosts, config.disabledHosts)
  );
}

async function syncAllTabs(config, { injectMissing = false } = {}) {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return;
  }

  for (const tab of tabs) {
    if (tab.id == null) continue;
    const hostname = S.extractHostname(tab.url || '');
    if (!hostname) continue;

    const active = isTabActive(tab.url, config);
    await syncTabMute(tab.id, active && config.muteTab);

    if (active && injectMissing) {
      await injectTabScripts(tab.id);
    }

    try {
      await chrome.tabs.sendMessage(tab.id, {
        type: 'APPLY_CONFIG',
        active,
        config,
      });
    } catch {
      // Content script may not be loaded on inactive/non-injected tabs.
    }
  }
}

async function buildPopupState(config) {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0] || null;
  const url = tab?.url || '';
  const hostname = S.extractHostname(url);
  const supportedUrl = Boolean(hostname);
  const hostEnabled =
    supportedUrl && S.isHostEnabled(hostname, config.enabledHosts, config.disabledHosts);
  const tabMuted = Boolean(tab?.mutedInfo?.muted);

  const stats = {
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

  if (supportedUrl && tab?.id != null) {
    try {
      const injections = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: () => (globalThis.__PTIT_SPEED_EXT__ ? globalThis.__PTIT_SPEED_EXT__.getStats() : null),
      });
      for (const inj of injections || []) {
        const res = inj?.result;
        if (!res) continue;
        stats.framesScanned += 1;
        stats.videoCount += Number(res.videoCount || 0);
        stats.effectiveRate = Math.max(stats.effectiveRate, Number(res.effectiveRate || 0));
        stats.mutedCount += Number(res.mutedCount || 0);
        stats.playingCount += Number(res.playingCount || 0);
        stats.bufferAhead = Math.max(stats.bufferAhead, Number(res.bufferAhead || 0));
        if (res.isTop && typeof res.chainStatus === 'string' && res.chainStatus) {
          stats.chainStatus = res.chainStatus;
        }
        if (!stats.qualityLabel && typeof res.qualityLabel === 'string' && res.qualityLabel) {
          stats.qualityLabel = res.qualityLabel;
        }
        if (res.adapting) {
          stats.stutterAdapting = true;
        }
      }
    } catch {
      // Restricted frame or unloaded page.
    }
  }

  return {
    ok: true,
    tabId: tab?.id ?? null,
    url,
    hostname,
    supportedUrl,
    hostEnabled,
    tabMuted,
    config,
    stats,
  };
}

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const existing = await chrome.storage.sync.get(S.STORAGE_KEY);
    const config = S.sanitizeConfig(existing?.[S.STORAGE_KEY]);
    await chrome.storage.sync.set({ [S.STORAGE_KEY]: config });
    await syncAllTabs(config, { injectMissing: true });
  } catch {
    // Ignore transient startup/storage errors.
  }
});

chrome.runtime.onStartup.addListener(async () => {
  try {
    const config = await getConfig();
    await syncAllTabs(config, { injectMissing: true });
  } catch {
    // Ignore transient startup/storage errors.
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete') return;
  const url = changeInfo.url || tab?.url || '';
  if (!S.extractHostname(url)) return;

  try {
    const config = await getConfig();
    const active = isTabActive(url, config);
    await syncTabMute(tabId, active && config.muteTab);
    await chrome.tabs.sendMessage(tabId, {
      type: 'APPLY_CONFIG',
      active,
      config,
    });
  } catch {
    // Content script not yet attached or tab closed.
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    const ids = await getMutedTabIds();
    if (ids.includes(tabId)) {
      await setMutedTabIds(ids.filter((id) => id !== tabId));
    }
  } catch {
    // Ignore session cleanup errors.
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') {
    return false;
  }

  (async () => {
    switch (msg.type) {
      case 'GET_TAB_CONFIG': {
        const url = sender.tab?.url || sender.url || '';
        const config = await getConfig();
        const active = isTabActive(url, config);
        if (sender.tab?.id != null) {
          await syncTabMute(sender.tab.id, active && config.muteTab);
        }
        return {
          ok: true,
          active,
          hostname: S.extractHostname(url),
          tabId: sender.tab?.id ?? null,
          config,
        };
      }

      case 'UPDATE_CONFIG':
      case 'POPUP_UPDATE_CONFIG': {
        const nextConfig = await saveConfig(msg.patch);
        await syncAllTabs(nextConfig, { injectMissing: false });
        return { ok: true, config: nextConfig };
      }

      case 'VIDEO_ENDED': {
        if (sender.tab?.id != null) {
          try {
            await chrome.tabs.sendMessage(
              sender.tab.id,
              { type: 'TOP_VIDEO_ENDED', fromFrameId: sender.frameId ?? 0 },
              { frameId: 0 }
            );
          } catch {
            // Top frame may be unavailable.
          }
        }
        return { ok: true };
      }

      case 'KICK_PLAY': {
        const tabId = msg.tabId ?? sender.tab?.id ?? null;
        if (tabId != null) {
          await kickPlayTab(tabId);
        }
        return { ok: true };
      }

      case 'START_CHAIN':
      case 'POPUP_START_CHAIN': {
        let targetTabId = msg.tabId ?? sender.tab?.id ?? null;
        if (targetTabId == null) {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          targetTabId = tabs[0]?.id ?? null;
        }
        const nextConfig = await saveConfig({
          enabled: true,
          playbackRate: 16.0,
          muteVideo: true,
          muteTab: true,
          lockSettings: true,
          autoPlay: true,
          autoNext: true,
        });
        await syncAllTabs(nextConfig, { injectMissing: true });
        if (targetTabId != null) {
          try {
            const tab = await chrome.tabs.get(targetTabId);
            if (isTabActive(tab?.url || '', nextConfig)) {
              await kickPlayTab(targetTabId);
              await chrome.tabs.sendMessage(
                targetTabId,
                { type: 'START_CHAIN_TOP' },
                { frameId: 0 }
              ).catch(() => {});
            }
          } catch {
            // Tab closed or restricted.
          }
        }
        if (msg.type === 'POPUP_START_CHAIN') {
          return await buildPopupState(nextConfig);
        }
        return { ok: true, config: nextConfig };
      }

      case 'STOP_CHAIN':
      case 'POPUP_STOP_CHAIN': {
        let targetTabId = msg.tabId ?? sender.tab?.id ?? null;
        if (targetTabId == null) {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          targetTabId = tabs[0]?.id ?? null;
        }
        const nextConfig = await saveConfig({ autoNext: false });
        await syncAllTabs(nextConfig, { injectMissing: false });
        if (targetTabId != null) {
          try {
            await chrome.tabs.sendMessage(
              targetTabId,
              { type: 'STOP_CHAIN_TOP' },
              { frameId: 0 }
            );
          } catch {
            // Ignore if top frame unavailable.
          }
        }
        if (msg.type === 'POPUP_STOP_CHAIN') {
          return await buildPopupState(nextConfig);
        }
        return { ok: true, config: nextConfig };
      }

      case 'POPUP_TOGGLE_HOST': {
        const host = S.normalizeHostPattern(msg.hostname);
        if (!host) {
          return { ok: false, error: 'Invalid hostname' };
        }
        const enable = Boolean(msg.enable);
        const current = await getConfig();
        let enabledHosts = [...current.enabledHosts];
        let disabledHosts = [...current.disabledHosts];

        if (enable) {
          disabledHosts = disabledHosts.filter((h) => h !== host);
          if (!S.isHostEnabled(host, enabledHosts, [])) {
            enabledHosts.push(host);
          }
        } else {
          enabledHosts = enabledHosts.filter((h) => h !== host);
          if (S.isHostEnabled(host, enabledHosts, []) && !disabledHosts.includes(host)) {
            disabledHosts.push(host);
          }
        }

        const nextConfig = await saveConfig({ enabledHosts, disabledHosts });
        await syncAllTabs(nextConfig, { injectMissing: enable });
        return { ok: true, config: nextConfig };
      }

      case 'POPUP_GET_STATE': {
        const config = await getConfig();
        return await buildPopupState(config);
      }

      case 'POPUP_APPLY_NOW': {
        let targetTabId = msg.tabId ?? null;
        if (targetTabId == null) {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          targetTabId = tabs[0]?.id ?? null;
        }
        const config = await getConfig();
        if (targetTabId != null) {
          try {
            const tab = await chrome.tabs.get(targetTabId);
            const active = isTabActive(tab?.url || '', config);
            await syncTabMute(targetTabId, active && config.muteTab);
            await injectTabScripts(targetTabId);
            await chrome.tabs.sendMessage(targetTabId, {
              type: 'APPLY_CONFIG',
              active,
              config,
            }).catch(() => {});
            await chrome.scripting.executeScript({
              target: { tabId: targetTabId, frameIds: [0] },
              func: () => globalThis.__PTIT_SPEED_EXT__?.applyNow?.({ showHud: true }),
            }).catch(() => {});
          } catch {
            // Tab closed or inaccessible.
          }
        }
        return await buildPopupState(config);
      }

      default:
        return { ok: false, error: 'Unknown message type' };
    }
  })()
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));

  return true;
});
