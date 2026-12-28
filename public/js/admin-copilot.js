// Native ES Module: Multi-Provider BYOK + AI Lecture Copilot & Live AI Summary Slide
const DEFAULT_MODELS = {
  gemini: 'gemini-2.5-flash',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-sonnet-latest',
  openrouter: 'google/gemini-2.5-flash',
  'openai-compat': 'gpt-4o-mini',
};

const STORAGE_KEY = 'sdi_byok_cfg_v1';

function loadByokConfig() {
  try {
    const persistent = localStorage.getItem(STORAGE_KEY);
    if (persistent) return { ...JSON.parse(persistent), remember: true };
    const sess = sessionStorage.getItem(STORAGE_KEY);
    if (sess) return { ...JSON.parse(sess), remember: false };
  } catch { }
  const legacyGemini = sessionStorage.getItem('sdi_gemini_key') || '';
  return { provider: 'gemini', apiKey: legacyGemini, model: '', baseUrl: '', remember: false };
}

function saveByokConfig(cfg) {
  const clean = {
    provider: cfg.provider || 'gemini',
    apiKey: String(cfg.apiKey || '').trim(),
    model: String(cfg.model || '').trim(),
    baseUrl: String(cfg.baseUrl || '').trim(),
  };
  try {
    if (cfg.remember) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
      sessionStorage.removeItem(STORAGE_KEY);
    } else {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
      localStorage.removeItem(STORAGE_KEY);
    }
    if (clean.provider === 'gemini') {
      sessionStorage.setItem('sdi_gemini_key', clean.apiKey);
    }
  } catch { }
}

export function initAdminCopilot(ctx) {
  const { $, api, setState, render, getState, hasServerGeminiKey } = ctx;
  const openBtn = $('openCopilotBtn');
  if (!openBtn) return;

  let byok = loadByokConfig();
  window._sdiGetByok = () => ({ ...byok });

  function syncByokUi() {
    if ($('byokProviderSel')) $('byokProviderSel').value = byok.provider || 'gemini';
    if ($('byokModelInput')) {
      $('byokModelInput').value = byok.model || '';
      $('byokModelInput').placeholder = DEFAULT_MODELS[byok.provider] || 'model-name';
    }
    if ($('byokBaseUrlInput')) $('byokBaseUrlInput').value = byok.baseUrl || '';
    if ($('byokBaseUrlWrap')) $('byokBaseUrlWrap').style.display = byok.provider === 'openai-compat' ? 'block' : 'none';
    if ($('byokKeyInput')) $('byokKeyInput').value = byok.apiKey || '';
    if ($('byokRememberChk')) $('byokRememberChk').checked = Boolean(byok.remember);

    const badge = $('byokStatusBadge');
    if (badge) {
      if (byok.apiKey) {
        badge.className = 'tag ok';
        badge.textContent = `🟢 自帶 Key (${byok.provider})`;
      } else if (hasServerGeminiKey?.()) {
        badge.className = 'tag';
        badge.style.color = '#38bdf8';
        badge.textContent = '🔵 站台內建 Gemini';
      } else {
        badge.className = 'tag warn';
        badge.textContent = '⚪ 未設 Key（範本模式）';
      }
    }
  }

  function updateByokFromInputs() {
    byok = {
      provider: $('byokProviderSel')?.value || 'gemini',
      model: $('byokModelInput')?.value?.trim() || '',
      baseUrl: $('byokBaseUrlInput')?.value?.trim() || '',
      apiKey: $('byokKeyInput')?.value?.trim() || '',
      remember: Boolean($('byokRememberChk')?.checked),
    };
    saveByokConfig(byok);
    syncByokUi();
  }

  $('byokProviderSel')?.addEventListener('change', updateByokFromInputs);
  $('byokModelInput')?.addEventListener('input', updateByokFromInputs);
  $('byokBaseUrlInput')?.addEventListener('input', updateByokFromInputs);
  $('byokKeyInput')?.addEventListener('input', updateByokFromInputs);
  $('byokRememberChk')?.addEventListener('change', updateByokFromInputs);

  $('byokClearBtn')?.addEventListener('click', () => {
    byok = { provider: byok.provider || 'gemini', apiKey: '', model: '', baseUrl: '', remember: false };
    try {
      localStorage.removeItem(STORAGE_KEY);
      sessionStorage.removeItem(STORAGE_KEY);
      sessionStorage.removeItem('sdi_gemini_key');
    } catch { }
    if ($('geminiKeyInput')) $('geminiKeyInput').value = '';
    $('byokTestMsg').textContent = '✓ 已清除本機暫存的金鑰';
    syncByokUi();
  });

  $('byokTestBtn')?.addEventListener('click', async () => {
    updateByokFromInputs();
    $('byokTestBtn').disabled = true;
    $('byokTestMsg').textContent = '🔌 測試連線中...';
    try {
      const res = await api('/api/admin/ai-test-key', 'POST', {});
      $('byokTestMsg').textContent = `✓ 連線成功！${res.provider}/${res.model}（${res.usingUserKey ? '您的自帶 Key' : '站台內建 Key'}）`;
    } catch (e) {
      $('byokTestMsg').textContent = '✕ 連線失敗：' + e.message;
    }
    $('byokTestBtn').disabled = false;
  });

  syncByokUi();

  openBtn.onclick = () => {
    $('cpMsg').textContent = '';
    $('cpSummaryMsg').textContent = '';
    $('byokTestMsg').textContent = '';
    syncByokUi();
    $('copilotModal').classList.add('show');
  };

  $('cpGenDeckBtn').onclick = async () => {
    const topic = $('cpTopic').value.trim();
    if (!topic) {
      $('cpMsg').textContent = '⚠ 請先輸入講座主題';
      return;
    }
    $('cpGenDeckBtn').disabled = true;
    $('cpMsg').textContent = '✨ AI 正在設計含互動題的完整講綱，請稍候...';
    try {
      const res = await api('/api/admin/ai-generate-deck', 'POST', {
        topic,
        audience: $('cpAudience').value.trim() || '與會來賓',
        durationMin: Number($('cpDuration').value) || 60,
        slideCount: Number($('cpCount').value) || 10,
        bgTheme: $('cpTheme').value || 'DARK_NEBULA',
        outline: $('cpOutline').value.trim(),
        apply: true,
      });
      setState(res.state);
      render();
      const note = res.fallback
        ? '（未設 API Key，已套用結構化互動範本）'
        : `（${res.model} · ${res.usingUserKey ? '自帶 Key' : '站台額度'}）`;
      $('cpMsg').textContent = `✓ 已生成 ${res.state.total} 頁互動簡報！${note}`;
    } catch (e) {
      $('cpMsg').textContent = '✕ 生成失敗：' + e.message;
    }
    $('cpGenDeckBtn').disabled = false;
  };

  $('cpSummaryBtn').onclick = async () => {
    $('cpSummaryBtn').disabled = true;
    $('cpSummaryMsg').textContent = '✨ 正在彙整本場所有投票、彈幕與願景樹數據並生成總結頁...';
    try {
      const res = await api('/api/admin/ai-summary-slide', 'POST', {});
      setState(res.state);
      render();
      $('cpSummaryMsg').textContent = `✓ 已在結尾插入「✨ 本場全體共創洞察總結」並切換至該頁！`;
    } catch (e) {
      $('cpSummaryMsg').textContent = '✕ 總結頁生成失敗：' + e.message;
    }
    $('cpSummaryBtn').disabled = false;
  };

  const pvPolishBtn = $('pvModalPolishBtn');
  if (pvPolishBtn) {
    pvPolishBtn.onclick = async () => {
      const st = getState();
      if (!st) return;
      const inst = await ctx.uiPrompt('請輸入 AI 潤飾指令（例如：精簡成 3 點條列、語氣更生動、補講者提詞）：', '潤飾得更精煉生動，並補上講者提詞', '✨ AI 單頁潤飾');
      if (!inst) return;
      pvPolishBtn.disabled = true;
      pvPolishBtn.textContent = '✨ 潤飾中...';
      try {
        const res = await api('/api/admin/ai-polish-slide', 'POST', {
          index: st.idx,
          instruction: inst,
        });
        setState(res.state);
        render();
      } catch (e) {
        alert('AI 潤飾失敗：' + e.message);
      }
      pvPolishBtn.disabled = false;
      pvPolishBtn.textContent = '✨ AI 潤飾';
    };
  }
}
