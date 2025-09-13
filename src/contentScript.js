(() => {
  // 実行時状態（既定値は要望に合わせて日本語用に最適化）
  const STATE = {
    enabled: true,
    rate: 2.0,        // 既定の速度: 2.0x
    volume: 1.0,
    voiceName: "",
    mode: "all",     // 既定モード: 全て読む（キュー）
    minHoldMs: 10000, // 既定の最短継続: 10秒
    queueSize: 1,     // バッファ件数（0..2）
    mergeAdjacent: true,
    offsetMs: 0,
    duckEnabled: false, // 読み上げ中に元音声を自動で小さくする
    duckLevel: 0.3,     // 低減時の動画音量（0..1）
  };

  // アルゴリズム用固定パラメータ
  const CONFIG = {
    stabilityMs: 220,
    maxUtteranceChars: 120,
    cpsBase: 8,
    catchUpMaxRate: 1.6,
  };

  let lastText = "";
  let observer = null;
  let pageObserver = null;
  let voicesReady = false;
  let trackListenerAttached = false;
  let videoEl = null;
  let debounceTimer = null;
  let isSpeaking = false;
  let currentStartMs = 0;
  let lastEnqueueMs = 0;
  const queue = [];
  const MERGE_WINDOW_MS = 450;
  let manualDuck = false; // ページ上ボタンで手動低減中か
  let savedNormalVolume = null; // 復元用の通常音量

  function loadSettings() {
    return new Promise((resolve) => {
      chrome.storage.local.get(
        {
          ttsEnabled: true,
          ttsRate: 2.0,
          ttsVolume: 1.0,
          ttsVoiceName: "",
          ttsMode: "all",
          ttsMinHoldSec: 10,
          ttsQueueSize: 1,
          ttsMergeAdjacent: true,
          ttsOffsetMs: 0,
          ttsDuckEnabled: false,
          ttsDuckLevel: 0.3,
        },
        (items) => {
          STATE.enabled = items.ttsEnabled;
          STATE.rate = clamp(Number(items.ttsRate) || 2.0, 0.5, 2.0);
          STATE.volume = clamp(Number(items.ttsVolume) || 1.0, 0, 1);
          STATE.voiceName = items.ttsVoiceName || "";
          STATE.mode = items.ttsMode === 'all' ? 'all' : 'latest';
          STATE.minHoldMs = Math.max(0, Math.floor((Number(items.ttsMinHoldSec) || 10) * 1000));
          STATE.queueSize = Math.max(0, Math.min(2, Number(items.ttsQueueSize) ?? 1));
          STATE.mergeAdjacent = !!items.ttsMergeAdjacent;
          STATE.offsetMs = Number(items.ttsOffsetMs) || 0;
          STATE.duckEnabled = !!items.ttsDuckEnabled;
          STATE.duckLevel = clamp(Number(items.ttsDuckLevel) || 0.3, 0, 1);
          resolve();
        }
      );
    });
  }

  function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

  function waitForVoices() {
    return new Promise((resolve) => {
      const have = speechSynthesis.getVoices();
      if (have && have.length) { voicesReady = true; return resolve(have); }
      function handler() {
        const list = speechSynthesis.getVoices();
        if (list && list.length) {
          voicesReady = true;
          speechSynthesis.removeEventListener('voiceschanged', handler);
          resolve(list);
        }
      }
      speechSynthesis.addEventListener('voiceschanged', handler);
      setTimeout(() => { const list = speechSynthesis.getVoices(); voicesReady = list && list.length > 0; resolve(list); }, 1500);
    });
  }

  function chooseVoice() {
    const voices = speechSynthesis.getVoices();
    if (!voices || !voices.length) return null;
    if (STATE.voiceName) {
      const byName = voices.find(v => v.name === STATE.voiceName);
      if (byName) return byName;
    }
    const ja = voices.find(v => (v.lang || '').toLowerCase().startsWith('ja'));
    return ja || null;
  }

  function splitSentences(text) {
    const normalized = (text || '')
      .replace(/[\n\r]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!normalized) return [];
    const parts = normalized
      .split(/(?<=[。！？!?])\s+/)
      .flatMap(p => p.split(/\s*\u3001\s*/));
    return parts.map(p => p.trim()).filter(Boolean);
  }

  function cancelSpeak() { try { speechSynthesis.cancel(); } catch {} }

  function speakText(text, remainingSec = null, { cancelPrev = true } = {}) {
    if (!STATE.enabled) return;
    if (!text || text === lastText) return;
    lastText = text;
    if (cancelPrev) cancelSpeak();

    let trimmed = text.trim();
    if (trimmed.length > CONFIG.maxUtteranceChars) {
      const parts = splitSentences(trimmed);
      trimmed = (parts.slice(0, 2).join(' ').slice(0, CONFIG.maxUtteranceChars)).trim();
    }
    const pieces = splitSentences(trimmed);
    if (pieces.length === 0) return;

    const voice = chooseVoice();
    let idx = 0;
    let tempRate = STATE.rate;
    if (remainingSec != null) {
      const totalChars = pieces.join(' ').length;
      const est = Math.max(0.6, totalChars / (CONFIG.cpsBase * Math.max(0.6, STATE.rate)));
      if (est > remainingSec * 1.15) {
        const neededRate = (totalChars / (CONFIG.cpsBase * Math.max(remainingSec, 0.4)));
        tempRate = clamp(Math.min(STATE.rate * 1.4, neededRate), 0.6, CONFIG.catchUpMaxRate);
      }
    }

    const speakNext = () => {
      if (idx >= pieces.length) return;
      const u = new SpeechSynthesisUtterance(pieces[idx]);
      u.lang = 'ja-JP';
      if (voice) u.voice = voice;
      u.rate = tempRate;
      u.volume = STATE.volume;
      u.onstart = () => { isSpeaking = true; currentStartMs = Date.now(); updateDucking(); };
      u.onend = () => { idx += 1; if (idx < pieces.length) { speakNext(); } else { isSpeaking = false; updateDucking(); drainQueue(); } };
      u.onerror = () => { idx += 1; speakNext(); };
      try { speechSynthesis.speak(u); } catch (e) { try { speechSynthesis.resume(); speechSynthesis.speak(u); } catch {} }
    };
    speakNext();
  }

  function mergeText(a, b) {
    if (!a) return b;
    if (!b) return a;
    if (/[、，,]$/.test(a)) return a + ' ' + b;
    if (/[。！？!?]$/.test(a)) return a + ' ' + b;
    return a + '、' + b;
  }

  function enqueue(text, remainingSec = null) {
    const now = Date.now();
    if (STATE.mergeAdjacent && queue.length > 0 && (now - lastEnqueueMs) <= MERGE_WINDOW_MS) {
      const last = queue[queue.length - 1];
      last.text = mergeText(last.text, text);
      last.remainingSec = Math.min(last.remainingSec ?? Infinity, remainingSec ?? Infinity);
      lastEnqueueMs = now;
      return;
    }
    if (STATE.queueSize <= 0) {
      if (STATE.mode === 'latest') { queue.length = 0; queue.push({ text, remainingSec }); }
      lastEnqueueMs = now; return;
    }
    if (queue.length >= STATE.queueSize) {
      if (STATE.mode === 'latest') { queue.splice(0, queue.length - STATE.queueSize + 1); queue[queue.length - 1] = { text, remainingSec }; }
      else { queue.shift(); queue.push({ text, remainingSec }); }
    } else {
      queue.push({ text, remainingSec });
    }
    lastEnqueueMs = now;
  }

  function drainQueue() {
    if (!STATE.enabled || isSpeaking) return;
    if (queue.length === 0) return;
    const { text, remainingSec } = queue.shift();
    speakText(text, remainingSec, { cancelPrev: false });
  }

  function handleIncomingCaption(text, remainingSec) {
    if (!STATE.enabled) return;
    const now = Date.now();
    if (!isSpeaking) { speakText(text, remainingSec, { cancelPrev: false }); return; }
    const elapsed = now - currentStartMs;
    const respectHold = STATE.minHoldMs > 0 && elapsed < STATE.minHoldMs;
    if (STATE.mode === 'all' || respectHold) { enqueue(text, remainingSec); }
    else { speakText(text, remainingSec, { cancelPrev: true }); queue.length = 0; }
  }

  function currentCaptionText(root) {
    if (!root) return '';
    const txt = root.innerText || '';
    return (txt || '').replace(/\u00A0/g, ' ').trim();
  }

  function findCaptionNode() {
    const node = document.querySelector('.vjs-text-track-display');
    if (node) return node;
    return (
      document.querySelector('[class*="text-track-display"]') ||
      document.querySelector('div[aria-live][aria-atomic]') || null
    );
  }

  function setupObserver() {
    const target = findCaptionNode();
    if (!target) {
      let retries = 30;
      const intv = setInterval(() => {
        const t = findCaptionNode();
        if (t) { clearInterval(intv); hookObserver(t); }
        else if (--retries <= 0) { clearInterval(intv); }
      }, 500);
      return;
    }
    hookObserver(target);
  }

  function hookObserver(target) {
    if (observer) observer.disconnect();
    observer = new MutationObserver(() => {
      const txt = currentCaptionText(target);
      if (!txt) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      const delay = Math.max(0, CONFIG.stabilityMs + (STATE.offsetMs || 0));
      debounceTimer = setTimeout(() => { handleIncomingCaption(txt, null); }, delay);
    });
    observer.observe(target, { childList: true, characterData: true, subtree: true });
    const initTxt = currentCaptionText(target);
    if (initTxt) {
      if (debounceTimer) clearTimeout(debounceTimer);
      const delay = Math.max(0, CONFIG.stabilityMs + (STATE.offsetMs || 0));
      debounceTimer = setTimeout(() => { handleIncomingCaption(initTxt, null); }, delay);
    }
    const isHidden = target.classList.contains('vjs-hidden') || target.getAttribute('aria-live') === 'off';
    if (isHidden) { setupTextTrackFallback(); }
  }

  function setupTextTrackFallback() {
    if (trackListenerAttached) return;
    const attach = (video) => {
      if (!video) return false;
      videoEl = video;
      hookVideoEvents(video);
      const tryAttachTracks = () => {
        const tracks = video.textTracks; if (!tracks || tracks.length === 0) return false;
        let chosen = null;
        for (let i = 0; i < tracks.length; i++) {
          const t = tracks[i];
          const lang = (t.language || '').toLowerCase();
          const label = (t.label || '').toLowerCase();
          if (lang.startsWith('ja') || label.includes('日本')) { chosen = t; break; }
          if (!chosen && (t.kind === 'captions' || t.kind === 'subtitles')) chosen = t;
        }
        const t = chosen || tracks[0]; if (!t) return false;
        try { t.mode = 'hidden'; } catch {}
        t.oncuechange = () => {
          const cues = t.activeCues ? Array.from(t.activeCues) : [];
          if (!cues.length) return;
          const c = cues[cues.length - 1];
          const text = (cues.map(cu => (cu.text || '')).join(' ').replace(/\s+/g, ' ').trim());
          if (!text) return;
          let remaining = null;
          try {
            if (typeof c.endTime === 'number' && videoEl && typeof videoEl.currentTime === 'number') {
              remaining = Math.max(0, c.endTime - videoEl.currentTime);
            }
          } catch {}
          if (debounceTimer) clearTimeout(debounceTimer);
          const delay = Math.max(0, CONFIG.stabilityMs + (STATE.offsetMs || 0));
          debounceTimer = setTimeout(() => { handleIncomingCaption(text, remaining); }, delay);
        };
        trackListenerAttached = true; return true;
      };
      if (tryAttachTracks()) return true;
      let retries = 20;
      const intv = setInterval(() => { if (tryAttachTracks() || --retries <= 0) clearInterval(intv); }, 500);
      return true;
    };
    const v = document.querySelector('video');
    if (v) attach(v); else {
      let tries = 20; const intv = setInterval(() => {
        const vid = document.querySelector('video');
        if (vid) { clearInterval(intv); attach(vid); }
        else if (--tries <= 0) clearInterval(intv);
      }, 500);
    }
  }

  function handleMessages() {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return;
      if (msg.type === 'coursera-tts-toggle') {
        STATE.enabled = !!msg.enabled; if (!STATE.enabled) cancelSpeak();
        sendResponse({ ok: true, enabled: STATE.enabled });
      } else if (msg.type === 'coursera-tts-update') {
        if (typeof msg.rate === 'number') STATE.rate = clamp(msg.rate, 0.5, 2.0);
        if (typeof msg.volume === 'number') STATE.volume = clamp(msg.volume, 0, 1);
        if (typeof msg.voiceName === 'string') STATE.voiceName = msg.voiceName;
        if (typeof msg.mode === 'string') STATE.mode = (msg.mode === 'all' ? 'all' : 'latest');
        if (typeof msg.minHoldSec === 'number') STATE.minHoldMs = Math.max(0, Math.floor(msg.minHoldSec * 1000));
        if (typeof msg.queueSize === 'number') STATE.queueSize = Math.max(0, Math.min(2, msg.queueSize));
        if (typeof msg.mergeAdjacent === 'boolean') STATE.mergeAdjacent = msg.mergeAdjacent;
        if (typeof msg.offsetMs === 'number') STATE.offsetMs = msg.offsetMs;
        if (typeof msg.duckEnabled === 'boolean') STATE.duckEnabled = msg.duckEnabled;
        if (typeof msg.duckLevel === 'number') STATE.duckLevel = clamp(msg.duckLevel, 0, 1);
        sendResponse({ ok: true });
      } else if (msg.type === 'coursera-tts-test') {
        speakText(msg.text || 'テストです。音声が聞こえますか。');
        sendResponse({ ok: true });
      }
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.ttsEnabled) STATE.enabled = !!changes.ttsEnabled.newValue;
      if (changes.ttsRate) STATE.rate = clamp(Number(changes.ttsRate.newValue) || 1, 0.5, 2);
      if (changes.ttsVolume) STATE.volume = clamp(Number(changes.ttsVolume.newValue) || 1, 0, 1);
      if (changes.ttsVoiceName) STATE.voiceName = changes.ttsVoiceName.newValue || '';
      if (changes.ttsMode) STATE.mode = (changes.ttsMode.newValue === 'all' ? 'all' : 'latest');
      if (changes.ttsMinHoldSec) STATE.minHoldMs = Math.max(0, Math.floor((Number(changes.ttsMinHoldSec.newValue)||0)*1000));
      if (changes.ttsQueueSize) STATE.queueSize = Math.max(0, Math.min(2, Number(changes.ttsQueueSize.newValue)||0));
      if (changes.ttsMergeAdjacent) STATE.mergeAdjacent = !!changes.ttsMergeAdjacent.newValue;
      if (changes.ttsOffsetMs) STATE.offsetMs = Number(changes.ttsOffsetMs.newValue) || 0;
      if (changes.ttsDuckEnabled) STATE.duckEnabled = !!changes.ttsDuckEnabled.newValue;
      if (changes.ttsDuckLevel) STATE.duckLevel = clamp(Number(changes.ttsDuckLevel.newValue)||0.3, 0, 1);
      if (!STATE.enabled) cancelSpeak();
    });
  }

  async function init() {
    await loadSettings();
    await waitForVoices();
    handleMessages();
    setupObserver();
    setupTextTrackFallback();
    watchSpaNavigation();
    watchVideoLifecycle();
    ensureAlignButton();
    ensureDuckButton();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else { init(); }

  // Re-init when SPA changes URL without full reload
  function watchSpaNavigation() {
    const fire = () => {
      // reset state and rehook
      try { if (observer) observer.disconnect(); } catch {}
      try { if (pageObserver) pageObserver.disconnect(); } catch {}
      trackListenerAttached = false;
      lastText = '';
      setupObserver();
      setupTextTrackFallback();
      watchVideoLifecycle();
    };
    const wrap = (type) => {
      const orig = history[type];
      if (typeof orig === 'function') {
        history[type] = function() {
          const ret = orig.apply(this, arguments);
          window.dispatchEvent(new Event('coursera-urlchange'));
          return ret;
        };
      }
    };
    wrap('pushState');
    wrap('replaceState');
    window.addEventListener('popstate', () => window.dispatchEvent(new Event('coursera-urlchange')));
    window.addEventListener('coursera-urlchange', () => {
      // small delay so DOM can update
      setTimeout(fire, 300);
    });
  }

  // Observe DOM to reattach when <video> nodes are replaced
  function watchVideoLifecycle() {
    try { if (pageObserver) pageObserver.disconnect(); } catch {}
    pageObserver = new MutationObserver(() => {
      const v = document.querySelector('video');
      if (!v) return;
      if (videoEl !== v) {
        videoEl = v;
        trackListenerAttached = false;
        setupTextTrackFallback();
        ensureAlignButton();
        ensureDuckButton();
      }
    });
    pageObserver.observe(document.documentElement || document.body, { childList: true, subtree: true });
  }

  function hookVideoEvents(v) {
    if (!v || v.__courseraTtsBound) return;
    v.__courseraTtsBound = true;
    const resetForNewMedia = () => {
      cancelSpeak();
      isSpeaking = false;
      lastText = '';
      queue.length = 0;
      savedNormalVolume = null;
      manualDuck = false;
      updateDucking();
    };
    v.addEventListener('pause', () => {
      cancelSpeak();
      isSpeaking = false;
      updateDucking();
    });
    v.addEventListener('seeking', () => {
      cancelSpeak();
      isSpeaking = false;
      // keep lastText so we don't immediately re-say the same cue after seek back
      updateDucking();
    });
    v.addEventListener('ended', () => {
      resetForNewMedia();
    });
    v.addEventListener('emptied', () => {
      resetForNewMedia();
    });
    v.addEventListener('loadedmetadata', () => {
      resetForNewMedia();
      // track attachments may need to be refreshed after new media
      trackListenerAttached = false;
      setupTextTrackFallback();
    });
  }

  // 動画の音量を自動/手動で低減（ダッキング）
  function updateDucking() {
    if (!videoEl) return;
    if (videoEl.muted) return; // ミュート中は何もしない
    if (savedNormalVolume == null) savedNormalVolume = clamp(videoEl.volume, 0, 1);
    const autoActive = STATE.duckEnabled && isSpeaking;
    const shouldDuck = manualDuck || autoActive;
    if (shouldDuck) {
      const target = clamp(STATE.duckLevel, 0, 1);
      videoEl.volume = target;
    } else {
      if (savedNormalVolume != null) videoEl.volume = clamp(savedNormalVolume, 0, 1);
    }
  }

  // 画面右下に「合わせる」ボタンを設置し、最新字幕へ即時追従
  function ensureAlignButton() {
    if (document.getElementById('coursera-tts-align-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'coursera-tts-align-btn';
    btn.type = 'button';
    btn.textContent = '合わせる';
    btn.title = '読み上げを最新の字幕に合わせる';
    Object.assign(btn.style, {
      position: 'fixed', right: '16px', bottom: '16px', zIndex: '2147483647',
      padding: '8px 12px', borderRadius: '20px', border: '1px solid #16a34a', cursor: 'pointer',
      color: '#fff', background: '#22c55e', boxShadow: '0 2px 8px rgba(0,0,0,0.2)',
      font: '13px/1.2 system-ui, -apple-system, Segoe UI, Roboto, "Noto Sans JP", sans-serif'
    });
    btn.addEventListener('click', alignNow);
    document.body.appendChild(btn);
    try {
      const style = document.createElement('style');
      style.textContent = `#coursera-tts-align-btn:hover{background:#16a34a}#coursera-tts-align-btn:active{transform:scale(0.98)}#coursera-tts-align-btn:focus{outline:2px solid #bbf7d0;outline-offset:2px}`;
      (document.head || document.documentElement).appendChild(style);
    } catch {}
  }

  // 「音量小」ボタンをページ右下に設置（トグルで常時低減ON/OFF）
  function ensureDuckButton() {
    if (document.getElementById('coursera-tts-duck-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'coursera-tts-duck-btn';
    btn.type = 'button';
    btn.textContent = '音量小';
    btn.title = '動画の元音声を小さくする（トグル）';
    Object.assign(btn.style, {
      position: 'fixed', right: '16px', bottom: '56px', zIndex: '2147483647',
      padding: '8px 12px', borderRadius: '20px', border: '1px solid #2563eb', cursor: 'pointer',
      color: '#fff', background: '#3b82f6', boxShadow: '0 2px 8px rgba(0,0,0,0.2)',
      font: '13px/1.2 system-ui, -apple-system, Segoe UI, Roboto, "Noto Sans JP", sans-serif'
    });
    btn.addEventListener('click', () => {
      manualDuck = !manualDuck;
      btn.textContent = manualDuck ? '音量通常' : '音量小';
      btn.style.background = manualDuck ? '#1d4ed8' : '#3b82f6';
      updateDucking();
    });
    document.body.appendChild(btn);
    try {
      const style = document.createElement('style');
      style.textContent = `#coursera-tts-duck-btn:hover{filter:brightness(0.95)}#coursera-tts-duck-btn:active{transform:scale(0.98)}#coursera-tts-duck-btn:focus{outline:2px solid #bfdbfe;outline-offset:2px}`;
      (document.head || document.documentElement).appendChild(style);
    } catch {}
  }

  function alignNow() {
    try {
      cancelSpeak();
      isSpeaking = false;
      lastText = '';
      queue.length = 0;

      // TextTrack を優先して現在のアクティブキューを取得
      const v = document.querySelector('video');
      let spoken = false;
      if (v && v.textTracks && v.textTracks.length) {
        for (const t of v.textTracks) {
          const lang = (t.language || '').toLowerCase();
          const label = (t.label || '').toLowerCase();
          if (!(lang.startsWith('ja') || label.includes('日本') || t.kind === 'captions' || t.kind === 'subtitles')) continue;
          const cues = t.activeCues ? Array.from(t.activeCues) : [];
          if (cues.length) {
            const c = cues[cues.length - 1];
            const text = (cues.map(cu => (cu.text || '')).join(' ').replace(/\s+/g, ' ').trim());
            let remaining = null;
            try { if (typeof c.endTime === 'number' && v && typeof v.currentTime === 'number') { remaining = Math.max(0, c.endTime - v.currentTime); } } catch {}
            if (text) { speakText(text, remaining, { cancelPrev: true }); spoken = true; break; }
          }
        }
      }
      if (!spoken) {
        // DOMから取得（字幕レイヤーが表示されている場合）
        const node = findCaptionNode();
        const txt = currentCaptionText(node);
        if (txt) speakText(txt, null, { cancelPrev: true });
      }
    } catch {}
  }
})();
