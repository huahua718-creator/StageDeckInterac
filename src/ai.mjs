import { GoogleGenAI } from '@google/genai';

function extractJsonBlock(rawText) {
  const txt = String(rawText || '').trim();
  const fenced = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : txt;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start !== -1 && end > start) {
    return JSON.parse(candidate.slice(start, end + 1));
  }
  return JSON.parse(candidate);
}

export const BYOK_PROVIDERS = {
  gemini: { label: 'Google Gemini', defaultModel: 'gemini-2.5-flash' },
  openai: { label: 'OpenAI', defaultModel: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { label: 'Anthropic Claude', defaultModel: 'claude-3-5-sonnet-latest', baseUrl: 'https://api.anthropic.com/v1' },
  openrouter: { label: 'OpenRouter', defaultModel: 'google/gemini-2.5-flash', baseUrl: 'https://openrouter.ai/api/v1' },
  'openai-compat': { label: '自訂 OpenAI 相容 (Groq / DeepSeek / Ollama)', defaultModel: 'gpt-4o-mini' },
};

export function resolveByokConfig(opts = {}) {
  const rawProv = String(opts.provider || 'gemini').trim().toLowerCase();
  const provider = rawProv in BYOK_PROVIDERS ? rawProv : 'gemini';
  const userKey = String(opts.apiKey || '').trim();
  const allowServerFallback = opts.allowServerFallback !== false;
  const serverKey = provider === 'gemini' && allowServerFallback ? String(process.env.GEMINI_API_KEY || '').trim() : '';
  const apiKey = userKey || serverKey;
  const usingUserKey = Boolean(userKey);
  const model = String(opts.model || '').trim() || BYOK_PROVIDERS[provider].defaultModel;
  const baseUrl = String(opts.baseUrl || BYOK_PROVIDERS[provider].baseUrl || '').trim().replace(/\/+$/, '');
  return { provider, apiKey, usingUserKey, model, baseUrl };
}

async function callLLMText(byokOpts, prompt) {
  const cfg = resolveByokConfig(byokOpts);
  if (!cfg.apiKey) return null;

  if (cfg.provider === 'gemini') {
    const ai = new GoogleGenAI({ apiKey: cfg.apiKey });
    const models = byokOpts?.model ? [cfg.model] : ['gemini-2.5-flash', 'gemini-2.0-flash'];
    let lastErr = null;
    for (const model of models) {
      try {
        const resp = await ai.models.generateContent({ model, contents: prompt });
        const text = resp?.text || resp?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (text) return { text, model, provider: 'gemini', usingUserKey: cfg.usingUserKey };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Gemini 呼叫失敗');
  }

  if (cfg.provider === 'anthropic') {
    const url = `${cfg.baseUrl || 'https://api.anthropic.com/v1'}/messages`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: 4096,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `Anthropic HTTP ${res.status}`);
    const text = (data?.content || []).map((c) => c?.text || '').join('\n').trim();
    if (!text) throw new Error('Anthropic 回傳空白內容');
    return { text, model: cfg.model, provider: 'anthropic', usingUserKey: cfg.usingUserKey };
  }

  // OpenAI / OpenRouter / OpenAI-Compatible
  if (!/^https?:\/\//i.test(cfg.baseUrl)) {
    throw new Error('請填寫有效的 API Base URL（需以 http:// 或 https:// 開頭）');
  }
  const url = cfg.baseUrl.endsWith('/chat/completions') ? cfg.baseUrl : `${cfg.baseUrl}/chat/completions`;
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${cfg.apiKey}`,
  };
  if (cfg.provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://stagedeckinteract.app';
    headers['X-Title'] = 'StageDeckInteract';
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: cfg.model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.7,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `${BYOK_PROVIDERS[cfg.provider].label} HTTP ${res.status}`);
  const text = String(data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('模型回傳空白內容');
  return { text, model: cfg.model, provider: cfg.provider, usingUserKey: cfg.usingUserKey };
}

export async function testByokConnection(byokOpts = {}) {
  const cfg = resolveByokConfig(byokOpts);
  if (!cfg.apiKey) {
    throw new Error('尚未輸入 API Key（或此房間不允許使用站台內建額度）');
  }
  const res = await callLLMText(byokOpts, 'Reply with exactly one word: OK');
  return {
    ok: true,
    provider: res.provider,
    model: res.model,
    usingUserKey: res.usingUserKey,
    reply: res.text.slice(0, 40),
  };
}

function buildFallbackDeck({ topic, audience, durationMin, slideCount, bgTheme }) {
  const cleanTopic = String(topic || '互動專題講座').trim();
  const cleanAudience = String(audience || '與會來賓').trim();
  const count = Math.max(5, Math.min(18, Number(slideCount) || 8));
  const slides = [
    {
      mode: 'SLIDE',
      layout: 'COVER',
      title: cleanTopic,
      subtitle: `${cleanAudience} ｜ ${durationMin || 60} 分鐘互動工作坊`,
      speakerNote: `歡迎各位${cleanAudience}，請先掃描右側 QR Code 加入本場互動！`,
    },
    {
      mode: 'BUBBLE',
      title: `開場破冰：提到「${cleanTopic}」，你最想解決哪個痛點？`,
      subtitle: '選出最貼近你現況的一項',
      opt_1: '不知道從哪裡開始',
      opt_2: '時間不夠用、流程太繁瑣',
      opt_3: '想看具體實戰案例',
      opt_4: '希望帶回可複製的範本',
      timerSec: 30,
      speakerNote: '讓大家先投票 30 秒，依現場最多票的項目調整接下來講解重點。',
    },
    {
      mode: 'SLIDE',
      layout: 'BULLETS',
      title: '今天你會帶走的三個關鍵收穫',
      subtitle: '從觀念釐清到現場實作',
      body: '建立清楚的核心框架與判斷標準|掌握立即可用的實作工具與流程|透過現場互動共創屬於團隊的行動方案',
      speakerNote: '逐點展開今日目標，讓聽眾有明確預期。',
    },
    {
      mode: 'MYTH',
      title: `迷思快問快答：關於「${cleanTopic}」常見的誤區`,
      subtitle: '限時 15 秒，選出最正確的觀念',
      opt_1: '必須一次做到完美才能開始導入',
      opt_2: '先從單一高頻痛點小步驗證，再逐步擴散',
      opt_3: '只要買最貴的工具就能自動解決問題',
      correctOpt: 'opt_2',
      explanation: '小步快跑、從高頻痛點切入，是最容易看到成效且風險最低的落地策略。',
      timerSec: 15,
      speakerNote: '倒數 15 秒後揭曉答案，帶出核心方法論。',
    },
    {
      mode: 'SLIDE',
      layout: 'CARDS',
      title: '三步驟落地實戰流程',
      subtitle: '明天就能開始執行',
      body: 'STEP 1|盤點現況|找出每週重複最耗時的 1 件事::STEP 2|最小實驗|設定 7 天驗證目標與衡量指標::STEP 3|固化分享|整理成標準流程並回饋團隊',
      speakerNote: '說明三個步驟，並舉一個真實案例。',
    },
    {
      mode: 'QUADRANT',
      title: '現場自我診斷：目前所處的象限位置',
      subtitle: 'X 軸：目前熟悉度 ｜ Y 軸：未來導入意願',
      opt_1: '目前熟悉度',
      opt_2: '未來導入意願',
      timerSec: 30,
      speakerNote: '觀察全場重心落點，針對左下與右上族群給予不同建議。',
    },
    {
      mode: 'TREE',
      title: '共創願景樹：寫下你明天最想啟動的一個小行動',
      subtitle: '輸入 20 字以內，點亮現場星空',
      opt_1: '立刻動手試一次',
      opt_2: '分享給夥伴',
      opt_3: '優化現有流程',
      opt_4: '建立範本',
      opt_5: '準時下班✨',
      speakerNote: '邀請每位參與者送出行動承諾，點亮大螢幕願景樹。',
    },
    {
      mode: 'DANMAKU',
      title: 'Q&A 彈幕提問與許願牆',
      subtitle: '有任何問題或想法，直接發送到大螢幕！',
      opt_1: '提問',
      opt_2: '回饋',
      opt_3: '許願',
      speakerNote: '挑選 2~3 則代表性留言推上中央聚焦回答。',
    },
  ];
  return {
    config: {
      event_title: cleanTopic,
      event_subtitle: `${cleanAudience} 互動簡報`,
      bg_theme: bgTheme || 'DARK_NEBULA',
      primary_color: '#6366f1',
    },
    slides: slides.slice(0, count),
    model: 'template-fallback',
    fallback: true,
  };
}

export async function generateDeckWithAI({
  provider = 'gemini',
  apiKey = '',
  model = '',
  baseUrl = '',
  allowServerFallback = true,
  topic = '',
  audience = '與會來賓',
  durationMin = 60,
  outline = '',
  slideCount = 10,
  bgTheme = 'DARK_NEBULA',
}) {
  const cleanTopic = String(topic || '').trim();
  if (!cleanTopic) throw new Error('請輸入講座主題');

  const cfg = resolveByokConfig({ provider, apiKey, model, baseUrl, allowServerFallback });
  if (!cfg.apiKey) {
    return buildFallbackDeck({ topic: cleanTopic, audience, durationMin, slideCount, bgTheme });
  }

  const prompt = `你是頂尖的互動式演講設計師，請為 StageDeckInteract 系統設計一份繁體中文互動簡報。
主題：${cleanTopic}
聽眾對象：${audience}
演講時間：約 ${durationMin} 分鐘
目標頁數：約 ${Math.max(5, Math.min(20, Number(slideCount) || 10))} 頁
補充講綱：${outline || '（由你依主題專業規劃）'}

請嚴格輸出「純 JSON 物件」（不要任何多餘文字），格式如下：
{
  "config": {
    "event_title": "講座主標題",
    "event_subtitle": "副標題",
    "bg_theme": "${bgTheme || 'DARK_NEBULA'}",
    "primary_color": "#6366f1"
  },
  "slides": [
    {
      "mode": "SLIDE | BUBBLE | SPECTRUM | MYTH | QUADRANT | TREE | DANMAKU",
      "layout": "僅 mode=SLIDE 時填寫：COVER | QUOTE | BULLETS | SPLIT | CARDS | CHART",
      "title": "頁面標題",
      "subtitle": "副標題",
      "body": "BULLETS 用 | 分隔；SPLIT/CARDS 用 :: 分隔欄位、| 分隔列；CHART 用 type: bar|標籤: 數值",
      "opt_1": "互動題選項1（QUADRANT 時為 X 軸名稱）",
      "opt_2": "互動題選項2（QUADRANT 時為 Y 軸名稱）",
      "opt_3": "選項3",
      "opt_4": "選項4",
      "correctOpt": "僅 MYTH 必填，如 opt_2",
      "explanation": "僅 MYTH 必填，揭曉解析",
      "timerSec": 15,
      "speakerNote": "講者口白提詞（30~60字）"
    }
  ]
}
設計要求：
1. 第 1 頁必須是 SLIDE/COVER。
2. 穿插 3~4 題不同類型的互動題（BUBBLE、MYTH、QUADRANT、TREE、DANMAKU），MYTH 一定要填 correctOpt 與 explanation。
3. 每頁都要有自然實用的 speakerNote。`;

  const res = await callLLMText({ provider, apiKey, model, baseUrl, allowServerFallback }, prompt);
  const parsed = extractJsonBlock(res.text);
  if (!Array.isArray(parsed?.slides) || parsed.slides.length === 0) {
    throw new Error('AI 未回傳有效的 slides 陣列，請重試');
  }
  return {
    config: parsed.config || { event_title: cleanTopic, bg_theme: bgTheme || 'DARK_NEBULA' },
    slides: parsed.slides,
    model: `${res.provider}/${res.model}`,
    usingUserKey: res.usingUserKey,
    fallback: false,
  };
}

export async function polishSlideWithAI({
  provider = 'gemini',
  apiKey = '',
  model = '',
  baseUrl = '',
  allowServerFallback = true,
  slide = {},
  instruction = '潤飾得更精煉生動，並補上講者提詞',
}) {
  const cfg = resolveByokConfig({ provider, apiKey, model, baseUrl, allowServerFallback });
  if (!cfg.apiKey) {
    return {
      slideData: {
        ...slide,
        speakerNote: slide.speakerNote || `這頁聚焦於「${slide.title || '本頁主題'}」，請先帶大家看核心重點，再補充現場案例。`,
      },
      model: 'template-fallback',
      usingUserKey: false,
      fallback: true,
    };
  }
  const prompt = `你是演講簡報顧問，請依據以下指令優化這一頁投影片，並只回傳純 JSON 物件（保持相容欄位：mode, layout, title, subtitle, body, opt_1..opt_4, correctOpt, explanation, timerSec, speakerNote）：
指令：${instruction}
原始頁面 JSON：
${JSON.stringify(slide, null, 2)}`;
  const res = await callLLMText({ provider, apiKey, model, baseUrl, allowServerFallback }, prompt);
  const parsed = extractJsonBlock(res.text);
  return {
    slideData: { ...slide, ...parsed },
    model: `${res.provider}/${res.model}`,
    usingUserKey: res.usingUserKey,
    fallback: false,
  };
}

export async function generateSummarySlideFromReport({
  provider = 'gemini',
  apiKey = '',
  model = '',
  baseUrl = '',
  allowServerFallback = true,
  report,
}) {
  const items = report?.items || [];
  const cfg = resolveByokConfig({ provider, apiKey, model, baseUrl, allowServerFallback });

  // Deterministic summary fallback (works even without Gemini API key!)
  const buildDeterministicSummary = () => {
    const cards = [];
    cards.push(`場次熱度|累計互動 ${report.totalInteractions || 0} 次|涵蓋 ${report.interactiveSlides || 0} 題現場共創`);
    for (const it of items.slice(0, 3)) {
      if (it.mode === 'BUBBLE' || it.mode === 'MYTH') {
        const top = (it.options || []).slice().sort((a, b) => b.count - a.count)[0];
        if (top) {
          const extra = it.mythAccuracyPct !== null ? `答對率 ${it.mythAccuracyPct}%` : `最高票 ${top.pct}%`;
          cards.push(`${it.title.slice(0, 14)}|多數選擇：${top.label}|${extra}`);
        }
      } else if (it.mode === 'QUADRANT' && it.avgX !== null) {
        cards.push(`全場定位|平均重心 (${it.avgX}, ${it.avgY})|共 ${it.totalVotes} 位參與定位`);
      } else if (it.mode === 'TREE' && it.blessings?.length) {
        cards.push(`願景關鍵字|${it.blessings.slice(0, 3).join('、')}|共點亮 ${it.blessings.length} 盞星火`);
      } else if (it.mode === 'DANMAKU' && it.messages?.length) {
        cards.push(`現場熱門提問|${it.messages[0].text.slice(0, 18)}|共收到 ${it.messages.length} 則留言`);
      }
    }
    return {
      slideData: {
        mode: 'SLIDE',
        layout: 'CARDS',
        title: `✨ 本場全體共創洞察總結`,
        subtitle: `${report.config?.event_title || report.roomId} ｜ 累計 ${report.totalInteractions || 0} 次即時互動`,
        body: cards.slice(0, 4).join('::'),
        speakerNote: `感謝今天全場貢獻了 ${report.totalInteractions || 0} 次互動！這是我們一起即時共創出的本場核心結論。`,
      },
      model: 'stats-summary',
      fallback: true,
    };
  };

  if (!cfg.apiKey || items.length === 0) {
    return buildDeterministicSummary();
  }

  try {
    const prompt = `你是現場演講的 AI 總結師。請根據以下這場演講的「即時觀眾互動數據報告」，產出一張極具感染力與洞察力的結尾總結投影片（繁體中文）。
請只回傳純 JSON 物件：
{
  "mode": "SLIDE",
  "layout": "CARDS",
  "title": "✨ 本場全體共創洞察（12~20字）",
  "subtitle": "一句點出全場核心共鳴的副標",
  "body": "用 :: 分隔 3~4 張卡片，每張用 | 分隔「卡片標題|核心發現|行動建議」",
  "speakerNote": "給講者在最後 2 分鐘唸出的感性有力結語（60~100字）"
}
本場互動報告 JSON：
${JSON.stringify(report, null, 2).slice(0, 6000)}`;
    const res = await callLLMText({ provider, apiKey, model, baseUrl, allowServerFallback }, prompt);
    const parsed = extractJsonBlock(res.text);
    return {
      slideData: {
        mode: 'SLIDE',
        layout: parsed.layout || 'CARDS',
        title: parsed.title || '✨ 本場全體共創洞察總結',
        subtitle: parsed.subtitle || '',
        body: parsed.body || '',
        speakerNote: parsed.speakerNote || '',
      },
      model: `${res.provider}/${res.model}`,
      usingUserKey: res.usingUserKey,
      fallback: false,
    };
  } catch {
    return buildDeterministicSummary();
  }
}
