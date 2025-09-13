// オプションページ：設定の保存（ローカル）とテスト再生
function loadSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(
      { ttsEnabled: true, ttsRate: 2.0, ttsVolume: 1.0, ttsVoiceName: "", ttsMode: "all", ttsMinHoldSec: 10, ttsQueueSize: 1, ttsMergeAdjacent: true, ttsOffsetMs: 0 },
      resolve
    );
  });
}

function saveSettings(data) {
  return new Promise((resolve) => chrome.storage.local.set(data, resolve));
}

function populateVoices(select, preferredName) {
  const list = window.speechSynthesis.getVoices();
  select.innerHTML = '';
  const optDefault = document.createElement('option');
  optDefault.value = '';
  optDefault.textContent = '既定 (ja-JP)';
  select.appendChild(optDefault);
  const jaVoices = list.filter(v => (v.lang || '').toLowerCase().startsWith('ja'));
  jaVoices.forEach(v => {
    const opt = document.createElement('option');
    opt.value = v.name;
    opt.textContent = `${v.name} (${v.lang})`;
    select.appendChild(opt);
  });
  if (preferredName) select.value = preferredName;
}

async function init() {
  const enabled = document.getElementById('enabled');
  const rate = document.getElementById('rate');
  const rateVal = document.getElementById('rateVal');
  const volume = document.getElementById('volume');
  const volVal = document.getElementById('volVal');
  const voice = document.getElementById('voice');
  const mode = document.getElementById('mode');
  const minHold = document.getElementById('minHold');
  const queue = document.getElementById('queue');
  const merge = document.getElementById('merge');
  const offset = document.getElementById('offset');
  const duckEnabled = document.getElementById('duckEnabled');
  const duckLevel = document.getElementById('duckLevel');
  const duckVal = document.getElementById('duckVal');
  const btnSave = document.getElementById('save');
  const btnTest = document.getElementById('test');

  const settings = await loadSettings();
  enabled.checked = !!settings.ttsEnabled;
  rate.value = String(settings.ttsRate || 1.0);
  rateVal.textContent = `${Number(rate.value).toFixed(1)}x`;
  volume.value = String(settings.ttsVolume || 1.0);
  volVal.textContent = `${Math.round(Number(volume.value) * 100)}%`;
  populateVoices(voice, settings.ttsVoiceName || '');
  mode.value = settings.ttsMode === 'all' ? 'all' : 'latest';
  minHold.value = String(settings.ttsMinHoldSec ?? 3);
  queue.value = String(Math.max(0, Math.min(2, Number(settings.ttsQueueSize ?? 1))));
  merge.checked = !!settings.ttsMergeAdjacent;
  offset.value = String((settings.ttsOffsetMs ?? 0) / 1000);
  duckEnabled.checked = !!settings.ttsDuckEnabled;
  duckLevel.value = String(settings.ttsDuckLevel ?? 0.3);
  duckVal.textContent = `${Math.round((Number(duckLevel.value)||0)*100)}%`;
  if (!window.speechSynthesis.getVoices().length) {
    window.speechSynthesis.onvoiceschanged = () => populateVoices(voice, settings.ttsVoiceName || '');
  }

  rate.addEventListener('input', () => (rateVal.textContent = `${Number(rate.value).toFixed(1)}x`));
  volume.addEventListener('input', () => (volVal.textContent = `${Math.round(Number(volume.value) * 100)}%`));
  duckLevel.addEventListener('input', () => (duckVal.textContent = `${Math.round((Number(duckLevel.value)||0)*100)}%`));

  btnSave.addEventListener('click', async () => {
    const data = {
      ttsEnabled: enabled.checked,
      ttsRate: Number(rate.value),
      ttsVolume: Number(volume.value),
      ttsVoiceName: voice.value || '',
      ttsMode: mode.value,
      ttsMinHoldSec: Number(minHold.value) || 0,
      ttsQueueSize: Number(queue.value) || 0,
      ttsMergeAdjacent: !!merge.checked,
      ttsOffsetMs: Math.round((Number(offset.value) || 0) * 1000),
      ttsDuckEnabled: duckEnabled.checked,
      ttsDuckLevel: Number(duckLevel.value) || 0.3,
    };
    await saveSettings(data);
    // No direct tab messaging from options; settings listener will update content script.
  });

  btnTest.addEventListener('click', () => {
    const u = new SpeechSynthesisUtterance('テストです。音声が聞こえますか。');
    const list = window.speechSynthesis.getVoices();
    const v = (voice.value && list.find(x => x.name === voice.value)) || list.find(x => (x.lang || '').toLowerCase().startsWith('ja'));
    if (v) u.voice = v;
    u.lang = 'ja-JP';
    u.rate = Number(rate.value) || 1.0;
    u.volume = Number(volume.value) || 1.0;
    try { speechSynthesis.speak(u); } catch {}
  });
}

document.addEventListener('DOMContentLoaded', init);
