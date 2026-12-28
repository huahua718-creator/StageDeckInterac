import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { deckToCsvText, listPresets, loadDeckFromCsvTexts, loadDeckPackage, loadPreset, VALID_LAYOUTS, VALID_MODES, VALID_THEMES } from './sheets.mjs';
import { createRoomStore, previewMutateDeck, sanitizeRoomId, validateDeck } from './store.mjs';
import { generateBatchImagePrompts, generateSlideIllustration, saveDataUrlImage } from './media.mjs';
import { BYOK_PROVIDERS, generateDeckWithAI, generateSummarySlideFromReport, polishSlideWithAI, testByokConnection } from './ai.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(ROOT_DIR, 'data');

export function loadEnvFile() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) process.env[key] = val;
  }
}

export function getLanUrls(port = 3000) {
  const nets = os.networkInterfaces();
  const urls = [];
  for (const iface of Object.values(nets)) {
    if (!iface) continue;
    for (const info of iface) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  if (urls.length === 0) urls.push(`http://localhost:${port}`);
  return urls;
}

export function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function readJsonBody(req, maxBytes = 65536) {
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export async function createAppContext() {
  loadEnvFile();
  const port = Number.parseInt(process.env.PORT || '3000', 10);
  const defaultRoom = sanitizeRoomId(process.env.DEFAULT_ROOM || 'main');
  const adminPassword = process.env.ADMIN_PASSWORD || '2026';
  const remoteToken =
    process.env.REMOTE_TOKEN ||
    crypto.createHash('sha256').update(`sdi-remote:${adminPassword}`).digest('hex').slice(0, 12);

  let defaultPackage;
  try {
    defaultPackage = await loadDeckPackage({
      deckUrl: process.env.DEFAULT_DECK_CSV_URL || '',
      configUrl: process.env.DEFAULT_CONFIG_CSV_URL || '',
    });
  } catch (err) {
    console.error('[預設題庫載入失敗，改用內建範本]', err.message);
    defaultPackage = await loadDeckPackage({});
  }

  const presetMap = {};
  for (const p of listPresets()) {
    if (p.id === 'default') continue;
    try {
      presetMap[p.id] = await loadPreset(p.id);
    } catch {
      // Ignore optional broken preset
    }
  }

  const store = createRoomStore(defaultPackage, presetMap);

  // Cache HTML pages in memory for fast serving (local/persistent Node; Vercel serves public/ directly)
  const htmlCache = {};
  for (const name of ['index', 'mobile', 'admin', 'remote']) {
    const htmlPath = path.join(PUBLIC_DIR, `${name}.html`);
    if (fs.existsSync(htmlPath)) {
      const raw = fs.readFileSync(htmlPath);
      htmlCache[name] = { raw, gzip: zlib.gzipSync(raw) };
    }
  }

  // SSE clients per room (only active in non-serverless MemoryStore mode)
  const mobileClients = new Map(); // roomId -> Set<res>
  const stageClients = new Map();

  function addClient(map, roomId, res) {
    if (!map.has(roomId)) map.set(roomId, new Set());
    map.get(roomId).add(res);
  }
  function removeClient(map, roomId, res) {
    map.get(roomId)?.delete(res);
  }

  const stageBroadcastTimers = new Map();
  function scheduleRoomBroadcast(roomId, eventType) {
    if (eventType === 'state' || eventType === 'deck') {
      const mSet = mobileClients.get(roomId);
      if (mSet && mSet.size > 0) {
        store.getMobileState(roomId).then((st) => {
          const payload = `data: ${JSON.stringify(st)}\n\n`;
          for (const res of mSet) res.write(payload);
        });
      }
    }
    const sSet = stageClients.get(roomId);
    if (!sSet || sSet.size === 0 || stageBroadcastTimers.has(roomId)) return;
    const t = setTimeout(async () => {
      stageBroadcastTimers.delete(roomId);
      const st = await store.getStageState(roomId);
      const payload = `data: ${JSON.stringify(st)}\n\n`;
      for (const res of sSet) res.write(payload);
    }, 70);
    stageBroadcastTimers.set(roomId, t);
  }

  // Subscribe MemoryStore rooms dynamically as SSE connects
  const hookedRooms = new Set();
  function ensureRoomHook(roomId) {
    if (store.kind !== 'memory' || hookedRooms.has(roomId)) return;
    hookedRooms.add(roomId);
    store.subscribe(roomId, (ev) => scheduleRoomBroadcast(roomId, ev));
  }

  const DEMO_ROOMS = new Set(['demo', 'demo-parent', 'demo-ai']);

  async function listPublicDemoRooms() {
    const ids = ['demo-parent', 'demo-ai'];
    const out = [];
    for (const id of ids) {
      const st = await store.getAdminState(id);
      out.push({ roomId: id, title: st.config?.event_title || id, total: st.total || 0 });
    }
    return out;
  }

  function getRoomRemoteToken(targetRoom, roomPwd) {
    return crypto
      .createHash('sha256')
      .update(`sdi-room-remote:${sanitizeRoomId(targetRoom)}:${roomPwd}`)
      .digest('hex')
      .slice(0, 12);
  }

  function extractAuthCredential(req, body, reqUrl = null) {
    const authHeader = String(req.headers['authorization'] || '').trim();
    const bearer = /^Bearer\s+(.+)$/i.test(authHeader) ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';
    const agentHeader = String(req.headers['x-agent-token'] || '').trim();
    const adminHeader = String(req.headers['x-admin-password'] || '').trim();
    const queryToken = reqUrl ? String(reqUrl.searchParams.get('token') || '').trim() : '';
    const bodyToken = String(body?.agentToken || body?.password || '').trim();
    return agentHeader || bearer || adminHeader || queryToken || bodyToken;
  }

  async function getAuthRole(req, body, targetRoom, reqUrl = null) {
    const cleanRoom = sanitizeRoomId(targetRoom);
    const pass = extractAuthCredential(req, body, reqUrl);

    if (pass && (pass === adminPassword || pass === remoteToken)) {
      return { ok: true, role: 'master', roomToken: remoteToken };
    }
    if (pass && pass.startsWith('sdi_ag_')) {
      const verified = await store.verifyAgentToken(pass, cleanRoom);
      if (verified && verified.ok) {
        return { ok: true, role: 'agent', roomToken: '', roomId: verified.roomId, tokenEntry: verified };
      }
      if (verified && verified.mismatch) {
        return { ok: false, status: 403, message: `此 AI Agent Token 僅授權操作房間「${verified.roomId}」，不可跨房存取「${cleanRoom}」` };
      }
      return { ok: false, status: 401, message: 'AI Agent Token 無效或已過期，請在後台重新產生' };
    }
    if (DEMO_ROOMS.has(cleanRoom)) {
      return { ok: true, role: 'demo', roomToken: '' };
    }
    if (pass) {
      const access = await store.getRoomAccess(cleanRoom);
      if (access && access.password) {
        const expectedToken = getRoomRemoteToken(cleanRoom, access.password);
        if (pass === access.password || pass === expectedToken) {
          if (access.disabled) {
            return { ok: false, status: 403, message: '此講題權限已暫停使用，請聯繫管理員' };
          }
          if (access.expiresAt) {
            const expMs = Date.parse(access.expiresAt.length <= 10 ? `${access.expiresAt}T23:59:59+08:00` : access.expiresAt);
            if (Number.isFinite(expMs) && Date.now() > expMs) {
              return { ok: false, status: 403, message: `此講題使用期限（${access.expiresAt}）已到期，請聯繫管理員` };
            }
          }
          return { ok: true, role: 'room', roomToken: expectedToken, access };
        }
      }
    }
    return { ok: false, status: 401, message: '控場密碼錯誤（或此講題尚未開通專屬權限）' };
  }

  function buildAgentSchemaPayload(origin = '') {
    return {
      name: 'StageDeckInteract',
      version: '2.0.0',
      guideUrl: `${origin}/llms.txt`,
      mcpEndpoint: `${origin}/api/mcp`,
      auth: {
        preferred: 'Authorization: Bearer sdi_ag_<room-scoped-token> (or x-agent-token header)',
        fallback: 'x-admin-password header',
        sandboxRooms: ['demo', 'demo-parent', 'demo-ai'],
      },
      enums: {
        modes: Array.from(VALID_MODES),
        slideLayouts: Array.from(VALID_LAYOUTS),
        themes: Array.from(VALID_THEMES),
      },
      slideSchema: {
        type: 'object',
        required: ['mode', 'title'],
        properties: {
          mode: { enum: Array.from(VALID_MODES) },
          layout: { enum: Array.from(VALID_LAYOUTS), description: 'Required when mode=SLIDE' },
          title: { type: 'string' },
          subtitle: { type: 'string' },
          body: { type: 'string', description: 'BULLETS: A|B|C; SPLIT/CARDS: col1::col2; CHART: type: bar|Label: 42; LINKS: TAG|Title|URL|Desc|slug; HANDOFF: URL|Btn|Desc; VIDEO: YT_URL|startSec|Caption; EMBED: URL|Caption; GALLERY: img1|img2|sec|musicUrl' },
          mediaUrl: { type: 'string' },
          imagePrompt: { type: 'string' },
          opt_1: { type: 'string' },
          opt_2: { type: 'string' },
          opt_3: { type: 'string' },
          opt_4: { type: 'string' },
          opt_5: { type: 'string' },
          correctOpt: { type: 'string', description: 'Required for MYTH (e.g. opt_1)' },
          explanation: { type: 'string', description: 'Recommended for MYTH' },
          timerSec: { type: 'integer', description: 'Countdown seconds for interactive slides (e.g. 15 or 30)' },
          speakerNote: { type: 'string' },
          branches: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                optKey: { type: 'string', description: 'Optional opt_1..opt_5 binding' },
                label: { type: 'string' },
                targetOrder: { type: 'integer', description: '1-based slide order' },
              },
            },
          },
        },
      },
      endpoints: {
        getState: 'GET /api/admin/state?room=<roomId>',
        editDeck: 'POST /api/admin/deck-edit?room=<roomId> (supports op: resetBlank | batchSlides | upsert | delete | move | setBranches | updateConfig, plus dryRun: true)',
        rollback: 'POST /api/admin/deck-rollback?room=<roomId>',
        mcp: 'POST /api/mcp (JSON-RPC 2.0 Streamable HTTP MCP)',
      },
    };
  }

  const MCP_TOOLS = [
    {
      name: 'get_deck',
      description: 'Read current room presentation config, all slides (order, mode, layout, title, body, options, branches), and undo history count.',
      inputSchema: {
        type: 'object',
        properties: { roomId: { type: 'string', description: 'Target room ID (optional if using a room-scoped Agent Token)' } },
      },
    },
    {
      name: 'validate_deck',
      description: 'Dry-run validate a list of slides before writing. Returns errors and warnings (e.g. missing MYTH correctOpt or broken branch targets).',
      inputSchema: {
        type: 'object',
        required: ['slides'],
        properties: {
          roomId: { type: 'string' },
          slides: { type: 'array', items: { type: 'object' } },
        },
      },
    },
    {
      name: 'replace_deck',
      description: 'Replace (or append to) all slides in the room. Automatically saves an undo snapshot first and returns validation warnings + preview URLs.',
      inputSchema: {
        type: 'object',
        required: ['slides'],
        properties: {
          roomId: { type: 'string' },
          append: { type: 'boolean', description: 'Default false (replace entire deck); set true to append.' },
          sourceLabel: { type: 'string' },
          slides: { type: 'array', items: { type: 'object' } },
        },
      },
    },
    {
      name: 'upsert_slide',
      description: 'Insert a new slide (using afterIndex, 0-based; -1 for start) or replace an existing slide (using replaceIndex, 0-based).',
      inputSchema: {
        type: 'object',
        required: ['slideData'],
        properties: {
          roomId: { type: 'string' },
          afterIndex: { type: 'integer' },
          replaceIndex: { type: 'integer' },
          jumpToNew: { type: 'boolean' },
          slideData: { type: 'object' },
        },
      },
    },
    {
      name: 'delete_slide',
      description: 'Delete a slide at 0-based index (resets to a blank slide if it is the last slide).',
      inputSchema: {
        type: 'object',
        required: ['index'],
        properties: {
          roomId: { type: 'string' },
          index: { type: 'integer' },
        },
      },
    },
    {
      name: 'set_branches',
      description: 'Set conditional jump branches on a slide (0-based index). Each branch has { optKey?, label, targetOrder (1-based) }.',
      inputSchema: {
        type: 'object',
        required: ['index', 'branches'],
        properties: {
          roomId: { type: 'string' },
          index: { type: 'integer' },
          branches: { type: 'array', items: { type: 'object' } },
        },
      },
    },
    {
      name: 'update_theme',
      description: 'Update presentation title, subtitle, theme (DARK_NEBULA | CLEAN_LIGHT | WARM_PAPER | TECH_GRID), and primary_color (#hex).',
      inputSchema: {
        type: 'object',
        required: ['config'],
        properties: {
          roomId: { type: 'string' },
          config: { type: 'object' },
        },
      },
    },
    {
      name: 'rollback_deck',
      description: 'Undo the last deck mutation and restore the previous snapshot.',
      inputSchema: {
        type: 'object',
        properties: { roomId: { type: 'string' } },
      },
    },
  ];

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function formatReportMarkdown(report) {
    const lines = [
      `# 📊 會後互動洞察報告 — ${report.config?.event_title || report.roomId}`,
      report.config?.event_subtitle ? `> ${report.config.event_subtitle}` : '',
      `- 房間代碼：\`${report.roomId}\``,
      `- 產出時間：${report.generatedAt}`,
      `- 總頁數：${report.totalSlides} 頁（含 ${report.interactiveSlides} 題互動）`,
      `- 累計互動次數：${report.totalInteractions} 次`,
      '',
    ].filter((x) => x !== null);
    for (const it of report.items || []) {
      lines.push(`## #${it.order} [${it.mode}] ${it.title}`);
      lines.push(`- 參與次數：${it.totalVotes}`);
      if (it.mythAccuracyPct !== null) lines.push(`- 答對率：${it.mythAccuracyPct}%`);
      if (it.avgSpectrum !== null) lines.push(`- 平均光譜傾向：${it.avgSpectrum} / 100`);
      if (it.avgX !== null) lines.push(`- 四象限平均重心：X = ${it.avgX}, Y = ${it.avgY}`);
      for (const o of it.options || []) {
        lines.push(`  - ${o.isCorrect ? '✅ ' : ''}${o.label}：${o.count} 票 (${o.pct}%)`);
      }
      if (it.blessings?.length) {
        lines.push(`- 願景祝福精選（共 ${it.blessings.length} 則）：${it.blessings.slice(0, 20).join('、')}`);
      }
      if (it.messages?.length) {
        lines.push(`- 現場彈幕精選（共 ${it.messages.length} 則）：`);
        for (const m of it.messages.slice(0, 20)) lines.push(`  - [${m.tag}] ${m.text}`);
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  function formatReportHtml(report) {
    const cards = (report.items || []).map((it) => {
      const bars = (it.options || []).map((o) => `
        <div style="margin:6px 0">
          <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:3px">
            <span>${o.isCorrect ? '✅ ' : ''}${escapeHtml(o.label)}</span>
            <strong>${o.count} 票 (${o.pct}%)</strong>
          </div>
          <div style="height:10px;background:#e2e8f0;border-radius:999px;overflow:hidden">
            <div style="height:100%;width:${Math.min(100, o.pct)}%;background:${o.isCorrect ? '#16a34a' : '#4f46e5'}"></div>
          </div>
        </div>`).join('');
      const meta = [
        `參與 ${it.totalVotes} 次`,
        it.mythAccuracyPct !== null ? `答對率 ${it.mythAccuracyPct}%` : '',
        it.avgSpectrum !== null ? `平均傾向 ${it.avgSpectrum}/100` : '',
        it.avgX !== null ? `平均重心 (${it.avgX}, ${it.avgY})` : '',
      ].filter(Boolean).join(' · ');
      const tags = it.blessings?.length
        ? `<div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:6px">${it.blessings.slice(0, 30).map((b) => `<span style="background:#eff6ff;color:#1d4ed8;padding:3px 9px;border-radius:999px;font-size:12px">${escapeHtml(b)}</span>`).join('')}</div>`
        : '';
      const msgs = it.messages?.length
        ? `<ul style="margin:8px 0 0;padding-left:18px;font-size:13px;color:#334155">${it.messages.slice(0, 25).map((m) => `<li><strong>[${escapeHtml(m.tag)}]</strong> ${escapeHtml(m.text)}</li>`).join('')}</ul>`
        : '';
      return `<section style="background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:18px;margin-bottom:14px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px">
          <h3 style="margin:0;font-size:17px">#${it.order} [${escapeHtml(it.mode)}] ${escapeHtml(it.title)}</h3>
          <span style="font-size:12px;color:#475569;background:#f1f5f9;padding:3px 10px;border-radius:999px">${escapeHtml(meta)}</span>
        </div>
        ${bars}${tags}${msgs}
      </section>`;
    }).join('');
    return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>會後互動報告 — ${escapeHtml(report.config?.event_title || report.roomId)}</title></head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:28px">
  <div style="max-width:880px;margin:0 auto">
    <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:12px;margin-bottom:20px">
      <div>
        <h1 style="margin:0 0 6px;font-size:26px">📊 ${escapeHtml(report.config?.event_title || report.roomId)}</h1>
        <div style="color:#64748b;font-size:14px">${escapeHtml(report.config?.event_subtitle || '')} ｜ 房間：${escapeHtml(report.roomId)} ｜ ${escapeHtml(report.generatedAt.slice(0, 19).replace('T', ' '))}</div>
      </div>
      <button onclick="window.print()" style="padding:8px 16px;border-radius:10px;border:none;background:#4f46e5;color:#fff;font-weight:700;cursor:pointer">🖨 列印 / 另存 PDF</button>
    </div>
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:20px">
      <div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px"><div style="font-size:12px;color:#64748b">總頁數</div><div style="font-size:24px;font-weight:800">${report.totalSlides}</div></div>
      <div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px"><div style="font-size:12px;color:#64748b">互動題數</div><div style="font-size:24px;font-weight:800">${report.interactiveSlides}</div></div>
      <div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px"><div style="font-size:12px;color:#64748b">累計互動次數</div><div style="font-size:24px;font-weight:800;color:#4f46e5">${report.totalInteractions}</div></div>
    </div>
    ${cards || '<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;text-align:center;color:#64748b">本場尚無互動題目紀錄</div>'}
  </div>
</body></html>`;
  }

  function isServerAiMasterOnly() {
    return /^(1|true|yes)$/i.test(String(process.env.SERVER_AI_MASTER_ONLY || '').trim());
  }

  function extractByokFromReq(req, body, auth) {
    const provider = String(req.headers['x-ai-provider'] || body?.aiProvider || 'gemini').trim().toLowerCase();
    const apiKey = String(
      req.headers['x-ai-api-key'] ||
      req.headers['x-gemini-api-key'] ||
      body?.aiApiKey ||
      body?.geminiApiKey ||
      ''
    ).trim();
    const model = String(req.headers['x-ai-model'] || body?.aiModel || '').trim();
    const baseUrl = String(req.headers['x-ai-base-url'] || body?.aiBaseUrl || '').trim();
    const allowServerFallback = !isServerAiMasterOnly() || auth?.role === 'master';
    return { provider, apiKey, model, baseUrl, allowServerFallback };
  }

  function buildPreviewUrls(origin, targetRoom) {
    const q = encodeURIComponent(targetRoom);
    return {
      stage: `${origin}/?room=${q}&preview=1`,
      mobile: `${origin}/m?room=${q}&preview=1`,
      admin: `${origin}/admin?room=${q}`,
    };
  }

  async function isStagePresenterAuthorized(req, body, targetRoom) {
    const auth = await getAuthRole(req, body, targetRoom);
    if (auth.ok) return true;
    const host = String(req.headers.host || '');
    if (host.startsWith('localhost') || host.startsWith('127.0.0.1')) return true;
    return false;
  }

  function sendHtml(req, res, name) {
    const asset = htmlCache[name];
    if (!asset) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const acceptEnc = req.headers['accept-encoding'] || '';
    if (acceptEnc.includes('gzip')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Cache-Control': 'no-cache',
      });
      res.end(asset.gzip);
    } else {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end(asset.raw);
    }
  }

  function keepAliveHeartbeat() {
    for (const set of mobileClients.values()) {
      for (const res of set) res.write(': ping\n\n');
    }
    for (const set of stageClients.values()) {
      for (const res of set) res.write(': ping\n\n');
    }
  }

  async function handleRequest(req, res) {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;
    const roomId = sanitizeRoomId(reqUrl.searchParams.get('room') || defaultRoom);
    const isVercel = process.env.VERCEL === '1';

    try {
      // Page routes (local Node; on Vercel, vercel.json serves static files directly)
      if (req.method === 'GET' && pathname === '/') return sendHtml(req, res, 'index');
      if (req.method === 'GET' && (pathname === '/m' || pathname === '/pc')) return sendHtml(req, res, 'mobile');
      if (req.method === 'GET' && pathname === '/admin') return sendHtml(req, res, 'admin');
      if (req.method === 'GET' && pathname === '/remote') return sendHtml(req, res, 'remote');
      if (req.method === 'GET' && (pathname === '/llms.txt' || pathname === '/agent-guide.md')) {
        const guidePath = path.join(PUBLIC_DIR, 'llms.txt');
        if (fs.existsSync(guidePath)) {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
          res.end(fs.readFileSync(guidePath, 'utf8'));
          return;
        }
      }

      // Global short-link redirector (/go/:slug, /api/go?slug=..., or Vercel rewrite ?go_slug=...)
      if (req.method === 'GET' && (pathname.startsWith('/go/') || pathname === '/api/go' || reqUrl.searchParams.has('go_slug'))) {
        const rawSlug = reqUrl.searchParams.has('go_slug')
          ? reqUrl.searchParams.get('go_slug') || ''
          : pathname === '/api/go'
            ? reqUrl.searchParams.get('slug') || ''
            : decodeURIComponent(pathname.slice(4).split('/')[0] || '');
        const lookupRoom = reqUrl.searchParams.get('room') ? roomId : defaultRoom;
        const found = await store.resolveShortLink(lookupRoom, rawSlug);
        if (found && /^https?:\/\//i.test(found.url)) {
          res.writeHead(302, {
            Location: found.url,
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>找不到短網址</title></head><body style="font-family:sans-serif;background:#090f1f;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center"><div style="max-width:440px;background:#121b30;border:1px solid #24324d;border-radius:18px;padding:28px"><h2 style="margin:0 0 10px">找不到短網址 <code>/go/${rawSlug.replace(/[<>&"]/g, '')}</code></h2><p style="color:#94a3b8;line-height:1.6">請確認代碼是否正確，或直接進入筆電同步入口查看全部實作連結。</p><a href="/pc" style="display:inline-block;margin-top:12px;padding:12px 20px;border-radius:12px;background:#6366f1;color:#fff;text-decoration:none;font-weight:700">💻 前往筆電工作區 (/pc)</a></div></body></html>`);
        return;
      }

      // Static assets, JS modules & local uploads
      if (req.method === 'GET' && (pathname.startsWith('/assets/') || pathname.startsWith('/uploads/') || pathname.startsWith('/js/'))) {
        const rel = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
        const filePath = path.join(PUBLIC_DIR, rel);
        if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath)) {
          const ext = path.extname(filePath).toLowerCase();
          const mime =
            ext === '.js' || ext === '.mjs' ? 'application/javascript; charset=utf-8' :
              ext === '.svg' ? 'image/svg+xml' :
                ext === '.png' ? 'image/png' :
                  ext === '.webp' ? 'image/webp' :
                    (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' :
                      'application/octet-stream';
          res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': ext === '.js' || ext === '.mjs' ? 'no-cache' : 'public, max-age=3600' });
          res.end(fs.readFileSync(filePath));
          return;
        }
      }

      // Sample CSV downloads
      if (req.method === 'GET' && pathname === '/api/sample-deck.csv') {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="sample-deck.csv"',
        });
        res.end(fs.readFileSync(path.join(DATA_DIR, 'sample-deck.csv')));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/sample-config.csv') {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="sample-config.csv"',
        });
        res.end(fs.readFileSync(path.join(DATA_DIR, 'sample-config.csv')));
        return;
      }

      // QR Code SVG generator
      if (req.method === 'GET' && pathname === '/api/qr.svg') {
        const target = reqUrl.searchParams.get('url') || `${getLanUrls(port)[0]}/m?room=${encodeURIComponent(roomId)}`;
        const svg = await QRCode.toString(target, {
          type: 'svg',
          margin: 1,
          color: { dark: '#0f172a', light: '#ffffff' },
        });
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
        res.end(svg);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/network-info') {
        return sendJson(res, 200, {
          port,
          urls: isVercel ? [] : getLanUrls(port),
          isVercel,
          storageKind: store.kind,
          defaultRoom,
        });
      }

      // Mobile state (CDN s-maxage=2 on Vercel absorbs 1,000~3,000 concurrent phones!)
      if (req.method === 'GET' && pathname === '/api/state') {
        const mobileState = await store.getMobileState(roomId);
        const sse = store.kind === 'memory' && !isVercel;
        const cacheHeaders = isVercel
          ? {
              'Cache-Control': 'public, max-age=1, s-maxage=2, stale-while-revalidate=2',
              'CDN-Cache-Control': 'public, s-maxage=2, stale-while-revalidate=2',
            }
          : { 'Cache-Control': 'no-store' };
        return sendJson(res, 200, { ...mobileState, sse, pollMs: isVercel ? 3000 : 1500 }, cacheHeaders);
      }

      // Presets listing
      if (req.method === 'GET' && pathname === '/api/presets') {
        return sendJson(res, 200, { presets: listPresets() });
      }

      // Stage state (supports ?sheet=... & ?config=... & ?preset=... initialization)
      if (req.method === 'GET' && pathname === '/api/stage-state') {
        const sheetUrl = reqUrl.searchParams.get('sheet') || '';
        const configUrl = reqUrl.searchParams.get('config') || '';
        const presetId = reqUrl.searchParams.get('preset') || '';
        if (sheetUrl) {
          await store.ensureRoomInitialized(roomId, { sheetUrl, configUrl });
        } else if (presetId) {
          const loaded = await loadPreset(presetId);
          await store.setDeckPackage(roomId, loaded, { explicitLock: true });
        }
        const stageState = await store.getStageState(roomId);
        return sendJson(res, 200, {
          ...stageState,
          storageKind: store.kind,
          isVercel,
          presenterAuthorized: isStagePresenterAuthorized(req, null),
        });
      }

      // SSE Streams (local/persistent Node only; Vercel tells client to use polling)
      if (req.method === 'GET' && pathname === '/api/stream/mobile') {
        if (store.kind !== 'memory' || isVercel) {
          return sendJson(res, 501, { ok: false, polling: true });
        }
        ensureRoomHook(roomId);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const initial = await store.getMobileState(roomId);
        res.write(`data: ${JSON.stringify(initial)}\n\n`);
        addClient(mobileClients, roomId, res);
        req.on('close', () => removeClient(mobileClients, roomId, res));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/stream/stage') {
        if (store.kind !== 'memory' || isVercel) {
          return sendJson(res, 501, { ok: false, polling: true });
        }
        ensureRoomHook(roomId);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const initial = await store.getStageState(roomId);
        res.write(`data: ${JSON.stringify(initial)}\n\n`);
        addClient(stageClients, roomId, res);
        req.on('close', () => removeClient(stageClients, roomId, res));
        return;
      }

      // High-concurrency mobile submission
      if (req.method === 'POST' && pathname === '/api/vote') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const result = await store.submitVote(targetRoom, body);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // Live audience emoji reactions (clap / fire / idea / confused)
      if (req.method === 'POST' && pathname === '/api/reaction') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const result = await store.submitReaction(targetRoom, body);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // Stage presenter & hotkeys (nextStep, prevSlide, goto, toggleQr, reload, burst, adjust)
      if (req.method === 'POST' && pathname === '/api/stage/control') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        if (!(await isStagePresenterAuthorized(req, body, targetRoom))) {
          return sendJson(res, 401, { ok: false, message: '請輸入講師控場密碼以同步全場' });
        }
        const { action } = body;
        if (action === 'next') await store.nextStep(targetRoom);
        else if (action === 'prev') await store.prevSlide(targetRoom);
        else if (action === 'goto') await store.gotoSlide(targetRoom, Number(body.index));
        else if (action === 'toggleQr') await store.toggleQr(targetRoom, body.value);
        else if (action === 'burst') await store.simulateBurst(targetRoom, Number(body.count) || 30);
        else if (action === 'adjust') await store.adjustVoteHotkey(targetRoom, Number(body.optNum), Number(body.delta) || 1);
        else if (action === 'reload') {
          const cur = await store.getStageState(targetRoom);
          const loaded = await loadDeckPackage({
            deckUrl: body.sheetUrl ?? cur.deckUrl,
            configUrl: body.configUrl ?? cur.configUrl,
          });
          await store.setDeckPackage(targetRoom, loaded, { explicitLock: Boolean(body.sheetUrl) });
        } else {
          return sendJson(res, 400, { ok: false, message: '未知操作' });
        }
        const stageState = await store.getStageState(targetRoom);
        return sendJson(res, 200, { ok: true, state: stageState });
      }

      // Admin Auth
      if (req.method === 'POST' && pathname === '/api/admin/login') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '控場密碼錯誤' });
        }
        const adminState = await store.getAdminState(targetRoom);
        const visibleRooms =
          auth.role === 'master'
            ? await store.listRooms()
            : auth.role === 'demo'
              ? await listPublicDemoRooms()
              : [{ roomId: targetRoom, title: adminState.config?.event_title || targetRoom, total: adminState.total || 0 }];
        return sendJson(res, 200, {
          ok: true,
          role: auth.role,
          remoteToken: auth.roomToken || '',
          hasServerGeminiKey: Boolean(process.env.GEMINI_API_KEY) && (!isServerAiMasterOnly() || auth.role === 'master'),
          serverAiMasterOnly: isServerAiMasterOnly(),
          byokProviders: BYOK_PROVIDERS,
          hasBlobStorage: Boolean(process.env.BLOB_READ_WRITE_TOKEN),
          rooms: visibleRooms,
          roomAccessList: auth.role === 'master' ? await store.listRoomAccess() : [],
          state: adminState,
        });
      }

      // Admin Rooms List
      if (req.method === 'GET' && pathname === '/api/admin/rooms') {
        const auth = await getAuthRole(req, null, roomId);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        if (auth.role !== 'master') {
          if (auth.role === 'demo') {
            return sendJson(res, 200, { ok: true, role: 'demo', rooms: await listPublicDemoRooms() });
          }
          const st = await store.getAdminState(roomId);
          return sendJson(res, 200, {
            ok: true,
            role: auth.role,
            rooms: [{ roomId, title: st.config?.event_title || roomId, total: st.total || 0 }],
          });
        }
        return sendJson(res, 200, { ok: true, role: 'master', rooms: await store.listRooms() });
      }

      // Master-only Delete Custom Room
      if (req.method === 'POST' && pathname === '/api/admin/room-delete') {
        const body = await readJsonBody(req);
        const auth = await getAuthRole(req, body, roomId);
        if (!auth.ok || auth.role !== 'master') {
          return sendJson(res, 403, { ok: false, message: '僅超級管理員可刪除房間' });
        }
        const targetRoomId = sanitizeRoomId(body.targetRoomId || '');
        if (!targetRoomId) {
          return sendJson(res, 400, { ok: false, message: '請指定要刪除的房間代碼' });
        }
        await store.deleteRoom(targetRoomId);
        return sendJson(res, 200, {
          ok: true,
          rooms: await store.listRooms(),
        });
      }

      // Master-only Room Access Management
      if (req.method === 'GET' && pathname === '/api/admin/access') {
        const auth = await getAuthRole(req, null, roomId);
        if (!auth.ok || auth.role !== 'master') {
          return sendJson(res, 403, { ok: false, message: '僅超級管理員可管理講題權限' });
        }
        return sendJson(res, 200, { ok: true, list: await store.listRoomAccess() });
      }

      if (req.method === 'POST' && pathname === '/api/admin/access') {
        const body = await readJsonBody(req);
        const auth = await getAuthRole(req, body, roomId);
        if (!auth.ok || auth.role !== 'master') {
          return sendJson(res, 403, { ok: false, message: '僅超級管理員可管理講題權限' });
        }
        if (body.op === 'batchCreate') {
          const rawPrefix = sanitizeRoomId(body.prefix || 'share').replace(/-+$/, '') || 'share';
          const count = Math.max(1, Math.min(30, Number.parseInt(body.count, 10) || 10));
          const expiresAt = String(body.expiresAt || '').trim().slice(0, 32);
          const notePrefix = String(body.notePrefix || '借用備用房').trim().slice(0, 60);
          const existing = new Set((await store.listRoomAccess()).map((a) => a.roomId));
          const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
          const genPwd = () => {
            const bytes = crypto.randomBytes(8);
            let s = '';
            for (let i = 0; i < 8; i++) s += alphabet[bytes[i] % alphabet.length];
            return s;
          };
          const created = [];
          let seq = Math.max(1, Number.parseInt(body.startNum, 10) || 1);
          while (created.length < count && seq < 999) {
            const candidate = sanitizeRoomId(`${rawPrefix}-${String(seq).padStart(2, '0')}`);
            seq++;
            if (!candidate || DEMO_ROOMS.has(candidate) || existing.has(candidate)) continue;
            existing.add(candidate);
            const entry = await store.setRoomAccess(candidate, {
              password: genPwd(),
              note: notePrefix ? `${notePrefix} #${String(seq - 1).padStart(2, '0')}` : '',
              expiresAt,
              disabled: false,
            });
            created.push(entry);
          }
          return sendJson(res, 200, {
            ok: true,
            created,
            list: await store.listRoomAccess(),
            rooms: await store.listRooms(),
          });
        }
        const targetRoomId = sanitizeRoomId(body.targetRoomId || '');
        if (!targetRoomId || DEMO_ROOMS.has(targetRoomId)) {
          return sendJson(res, 400, { ok: false, message: '請輸入有效的講題房間代碼（demo / demo-parent / demo-ai 為公開試用房不可設密碼）' });
        }
        if (body.op === 'delete') {
          await store.deleteRoomAccess(targetRoomId);
        } else {
          if (!String(body.password || '').trim()) {
            return sendJson(res, 400, { ok: false, message: '請設定該講題的專屬密碼' });
          }
          await store.setRoomAccess(targetRoomId, {
            password: body.password,
            note: body.note || '',
            expiresAt: body.expiresAt || '',
            disabled: Boolean(body.disabled),
          });
        }
        return sendJson(res, 200, {
          ok: true,
          list: await store.listRoomAccess(),
          rooms: await store.listRooms(),
        });
      }

      // Admin State
      if (req.method === 'GET' && pathname === '/api/admin/state') {
        const auth = await getAuthRole(req, null, roomId);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        return sendJson(res, 200, {
          ...(await store.getAdminState(roomId)),
          role: auth.role,
          remoteToken: auth.roomToken || '',
          hasServerGeminiKey: Boolean(process.env.GEMINI_API_KEY) && (!isServerAiMasterOnly() || auth.role === 'master'),
          serverAiMasterOnly: isServerAiMasterOnly(),
          byokProviders: BYOK_PROVIDERS,
          hasBlobStorage: Boolean(process.env.BLOB_READ_WRITE_TOKEN),
        });
      }

      // Admin Control
      if (req.method === 'POST' && pathname === '/api/admin/control') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const { action } = body;

        if (action === 'next') await store.nextStep(targetRoom);
        else if (action === 'prev') await store.prevSlide(targetRoom);
        else if (action === 'goto') await store.gotoSlide(targetRoom, Number(body.index));
        else if (action === 'phase') await store.setPhase(targetRoom, body.phase);
        else if (action === 'subStep') await store.setSubStep(targetRoom, body.subStep);
        else if (action === 'toggleQr') await store.toggleQr(targetRoom, body.value);
        else if (action === 'reset') await store.resetCurrentSlide(targetRoom);
        else if (action === 'spotlight') await store.setSpotlight(targetRoom, body.msgId || null);
        else if (action === 'hideMessage') await store.toggleHideMessage(targetRoom, body.msgId, body.hidden);
        else if (action === 'burst') await store.simulateBurst(targetRoom, Number(body.count) || 30);
        else if (action === 'adjust') await store.adjustVoteHotkey(targetRoom, Number(body.optNum), Number(body.delta) || 1);
        else return sendJson(res, 400, { ok: false, message: '未知指令' });

        return sendJson(res, 200, {
          ok: true,
          state: await store.getAdminState(targetRoom),
        });
      }

      // Admin Google Sheets Hot Reload
      if (req.method === 'POST' && pathname === '/api/admin/sheet') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const deckUrl = String(body.deckUrl || body.sheetUrl || '').trim();
        const configUrl = String(body.configUrl || '').trim();
        const loaded = await loadDeckPackage({ deckUrl, configUrl });
        await store.setDeckPackage(targetRoom, loaded, { explicitLock: true });
        return sendJson(res, 200, {
          ok: true,
          count: loaded.deck.length,
          source: loaded.source,
          state: await store.getAdminState(targetRoom),
        });
      }

      // Admin Built-in Preset Switch
      if (req.method === 'POST' && pathname === '/api/admin/preset') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const loaded = await loadPreset(body.presetId);
        await store.setDeckPackage(targetRoom, loaded, { explicitLock: true });
        return sendJson(res, 200, {
          ok: true,
          count: loaded.deck.length,
          source: loaded.source,
          state: await store.getAdminState(targetRoom),
        });
      }

      // Admin Direct CSV Upload Import
      if (req.method === 'POST' && pathname === '/api/admin/upload-csv') {
        const body = await readJsonBody(req, 524288);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const loaded = loadDeckFromCsvTexts({
          deckCsv: String(body.deckCsv || ''),
          configCsv: String(body.configCsv || ''),
          sourceLabel: String(body.sourceLabel || '本機 CSV 上傳匯入'),
        });
        await store.setDeckPackage(targetRoom, loaded, { explicitLock: true });
        return sendJson(res, 200, {
          ok: true,
          count: loaded.deck.length,
          source: loaded.source,
          state: await store.getAdminState(targetRoom),
        });
      }

      // Admin Upload Slide Image / PDF Page to Vercel Blob (or local uploads)
      if (req.method === 'POST' && pathname === '/api/admin/upload-media') {
        const body = await readJsonBody(req, 4500000);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const saved = await saveDataUrlImage({
          dataUrl: body.dataUrl,
          filenamePrefix: body.filenamePrefix || 'slide',
        });
        return sendJson(res, 200, { ok: true, url: saved.url, storage: saved.storage });
      }

      // Admin Batch Visual Metaphor Prompt Generator (fast text model)
      if (req.method === 'POST' && pathname === '/api/admin/generate-prompts') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom, reqUrl);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const curState = await store.getAdminState(targetRoom);
        const byok = extractByokFromReq(req, body, auth);
        if (!byok.apiKey && !byok.allowServerFallback) {
          return sendJson(res, 400, { ok: false, message: '此房間為 BYOK 模式，請在「✨ AI 副駕駛」輸入您自己的 API Key' });
        }
        const prompts = await generateBatchImagePrompts({
          apiKey: byok.apiKey,
          slides: body.slides || [],
          styleLabel: body.styleLabel || '現代扁平向量插畫',
          bgTheme: curState.config?.bg_theme || 'DARK_NEBULA',
          primaryColor: curState.config?.primary_color || '#6366f1',
        });
        return sendJson(res, 200, { ok: true, prompts });
      }

      // Admin AI Generate Illustration (Gemini Nano Banana 2.1 -> SVG fallback -> Vercel Blob)
      if (req.method === 'POST' && pathname === '/api/admin/generate-image') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom, reqUrl);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const curState = await store.getAdminState(targetRoom);
        const byok = extractByokFromReq(req, body, auth);
        if (!byok.apiKey && !byok.allowServerFallback) {
          return sendJson(res, 400, { ok: false, message: '此房間為 BYOK 模式，請輸入您自己的 Gemini API Key 以生成插圖' });
        }
        const saved = await generateSlideIllustration({
          apiKey: byok.apiKey,
          prompt: body.prompt || '',
          title: body.title || '',
          subtitle: body.subtitle || '',
          bgTheme: curState.config?.bg_theme || 'DARK_NEBULA',
          primaryColor: curState.config?.primary_color || '#6366f1',
        });
        if (body.slideIndex !== undefined && body.slideIndex !== null) {
          await store.mutateDeck(targetRoom, {
            op: 'setSlideMedia',
            index: Number(body.slideIndex),
            mediaUrl: saved.url,
            imagePrompt: body.prompt || '',
          });
        }
        return sendJson(res, 200, {
          ok: true,
          url: saved.url,
          storage: saved.storage,
          model: saved.model || '',
          state: await store.getAdminState(targetRoom),
        });
      }

      // Admin BYOK Key Connection Test
      if (req.method === 'POST' && pathname === '/api/admin/ai-test-key') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom, reqUrl);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const byok = extractByokFromReq(req, body, auth);
        const result = await testByokConnection(byok);
        return sendJson(res, 200, result);
      }

      // Admin AI Lecture Copilot: Generate Full Interactive Deck
      if (req.method === 'POST' && pathname === '/api/admin/ai-generate-deck') {
        const body = await readJsonBody(req, 524288);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom, reqUrl);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const byok = extractByokFromReq(req, body, auth);
        const generated = await generateDeckWithAI({
          ...byok,
          topic: body.topic,
          audience: body.audience,
          durationMin: body.durationMin,
          outline: body.outline,
          slideCount: body.slideCount,
          bgTheme: body.bgTheme,
        });
        if (body.apply !== false) {
          if (generated.config) await store.updateConfig(targetRoom, generated.config);
          await store.mutateDeck(targetRoom, {
            op: 'batchSlides',
            append: false,
            sourceLabel: generated.fallback ? 'AI 副駕駛範本生成' : `AI 副駕駛 (${generated.model})`,
            slides: generated.slides,
          });
        }
        const nextState = await store.getAdminState(targetRoom);
        return sendJson(res, 200, {
          ok: true,
          model: generated.model,
          usingUserKey: Boolean(generated.usingUserKey),
          fallback: generated.fallback,
          validation: validateDeck(nextState.deckList || [], generated.slides),
          state: nextState,
        });
      }

      // Admin AI Copilot: Polish Single Slide
      if (req.method === 'POST' && pathname === '/api/admin/ai-polish-slide') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom, reqUrl);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const curState = await store.getAdminState(targetRoom);
        const idx = Number.isInteger(Number(body.index)) ? Number(body.index) : curState.idx;
        const slide = curState.deckList?.[idx];
        if (!slide) return sendJson(res, 404, { ok: false, message: '找不到目標頁面' });
        const byok = extractByokFromReq(req, body, auth);
        const polished = await polishSlideWithAI({
          ...byok,
          slide,
          instruction: body.instruction || '潤飾得更精煉生動，並補上講者提詞',
        });
        await store.mutateDeck(targetRoom, {
          op: 'upsert',
          replaceIndex: idx,
          slideData: polished.slideData,
        });
        return sendJson(res, 200, {
          ok: true,
          model: polished.model,
          usingUserKey: Boolean(polished.usingUserKey),
          fallback: polished.fallback,
          state: await store.getAdminState(targetRoom),
        });
      }

      // Admin Live AI Summary Slide (aggregates all live votes/danmaku/blessings into a closing insight slide)
      if (req.method === 'POST' && pathname === '/api/admin/ai-summary-slide') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom, reqUrl);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const report = await store.getSessionReport(targetRoom);
        const byok = extractByokFromReq(req, body, auth);
        const summary = await generateSummarySlideFromReport({ ...byok, report });
        const curState = await store.getAdminState(targetRoom);
        await store.mutateDeck(targetRoom, {
          op: 'upsert',
          afterIndex: Math.max(-1, (curState.deckList?.length || 1) - 1),
          jumpToNew: true,
          slideData: summary.slideData,
        });
        return sendJson(res, 200, {
          ok: true,
          model: summary.model,
          usingUserKey: Boolean(summary.usingUserKey),
          fallback: summary.fallback,
          state: await store.getAdminState(targetRoom),
        });
      }

      // Admin Visual Deck Editor (upsert, move, delete, batchSlides, resetBlank, setBranches, updateConfig) + dryRun validation
      if (req.method === 'POST' && pathname === '/api/admin/deck-edit') {
        const body = await readJsonBody(req, 2097152);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom, reqUrl);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const origin = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || `localhost:${port}`}`;
        if (body.dryRun && body.op !== 'updateConfig') {
          const curState = await store.getAdminState(targetRoom);
          const { updatedDeck, validation } = previewMutateDeck(curState.deckList || [], body);
          return sendJson(res, 200, {
            ok: validation.valid,
            dryRun: true,
            previewCount: updatedDeck.length,
            validation,
          });
        }
        if (body.op === 'updateConfig') {
          await store.updateConfig(targetRoom, body.config || {});
        } else {
          await store.mutateDeck(targetRoom, body);
        }
        const nextState = await store.getAdminState(targetRoom);
        const rawSlides = body.op === 'batchSlides' ? body.slides : (body.op === 'upsert' && body.slideData ? [body.slideData] : null);
        const validation = validateDeck(nextState.deckList || [], rawSlides);
        return sendJson(res, 200, {
          ok: true,
          validation,
          previewUrls: buildPreviewUrls(origin, targetRoom),
          state: nextState,
        });
      }

      // Admin Deck Rollback (Undo last deck mutation)
      if (req.method === 'POST' && pathname === '/api/admin/deck-rollback') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom, reqUrl);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const info = await store.rollbackDeck(targetRoom);
        return sendJson(res, 200, {
          ok: true,
          ...info,
          state: await store.getAdminState(targetRoom),
        });
      }

      // Room-scoped AI Agent Token Management (owner/master/demo only; agent tokens cannot mint new tokens)
      if (req.method === 'GET' && pathname === '/api/admin/agent-token') {
        const auth = await getAuthRole(req, null, roomId, reqUrl);
        if (!auth.ok || auth.role === 'agent') {
          return sendJson(res, auth.ok ? 403 : (auth.status || 401), { ok: false, message: '僅講題管理員可管理 AI Agent Token' });
        }
        return sendJson(res, 200, { ok: true, roomId, tokens: await store.listAgentTokens(roomId) });
      }

      if (req.method === 'POST' && pathname === '/api/admin/agent-token') {
        const body = await readJsonBody(req);
        const targetRoom = sanitizeRoomId(body.roomId || roomId);
        const auth = await getAuthRole(req, body, targetRoom, reqUrl);
        if (!auth.ok || auth.role === 'agent') {
          return sendJson(res, auth.ok ? 403 : (auth.status || 401), { ok: false, message: '僅講題管理員可管理 AI Agent Token' });
        }
        if (body.op === 'revoke') {
          await store.revokeAgentToken(body.token, auth.role === 'master' ? '' : targetRoom);
          return sendJson(res, 200, { ok: true, tokens: await store.listAgentTokens(targetRoom) });
        }
        const created = await store.createAgentToken(targetRoom, {
          ttlHours: body.ttlHours || 24,
          label: body.label || 'AI Agent',
        });
        return sendJson(res, 200, {
          ok: true,
          created,
          tokens: await store.listAgentTokens(targetRoom),
        });
      }

      // Public Machine-Readable AI Agent Schema
      if (req.method === 'GET' && pathname === '/api/agent/schema') {
        const origin = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || `localhost:${port}`}`;
        return sendJson(res, 200, buildAgentSchemaPayload(origin), { 'Access-Control-Allow-Origin': '*' });
      }

      // Streamable HTTP MCP Endpoint (JSON-RPC 2.0)
      if (pathname === '/api/mcp') {
        const corsHeaders = {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-agent-token, x-admin-password',
        };
        if (req.method === 'OPTIONS') {
          res.writeHead(204, corsHeaders);
          res.end();
          return;
        }
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, message: 'Use POST JSON-RPC 2.0 for /api/mcp' }, corsHeaders);
        }
        const rpc = await readJsonBody(req, 2097152);
        const id = rpc?.id ?? null;
        const method = String(rpc?.method || '');
        const params = rpc?.params || {};
        const origin = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || `localhost:${port}`}`;

        if (method === 'initialize') {
          return sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'stage-deck-interact-mcp', version: '2.0.0' },
              instructions: `StageDeckInteract MCP Server. Call get_deck first to inspect the room, use validate_deck before replace_deck if unsure, and share the returned previewUrls with the user. Full guide: ${origin}/llms.txt`,
            },
          }, corsHeaders);
        }
        if (method === 'notifications/initialized' || method === 'ping') {
          return sendJson(res, 200, { jsonrpc: '2.0', id, result: {} }, corsHeaders);
        }
        if (method === 'tools/list') {
          return sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } }, corsHeaders);
        }
        if (method === 'tools/call') {
          const toolName = String(params.name || '');
          const args = params.arguments || {};
          // Resolve target room: explicit arg > query param > room-scoped agent token's room > defaultRoom
          const cred = extractAuthCredential(req, args, reqUrl);
          let inferredRoom = args.roomId || reqUrl.searchParams.get('room') || '';
          if (!inferredRoom && cred.startsWith('sdi_ag_')) {
            const v = await store.verifyAgentToken(cred);
            if (v && v.ok) inferredRoom = v.roomId;
          }
          const targetRoom = sanitizeRoomId(inferredRoom || defaultRoom);
          const auth = await getAuthRole(req, args, targetRoom, reqUrl);
          if (!auth.ok) {
            return sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: JSON.stringify({ ok: false, status: auth.status || 401, message: auth.message }) }],
              },
            }, corsHeaders);
          }

          let out;
          if (toolName === 'get_deck') {
            const st = await store.getAdminState(targetRoom);
            out = {
              ok: true,
              roomId: targetRoom,
              config: st.config,
              total: st.total,
              historyCount: st.historyCount,
              previewUrls: buildPreviewUrls(origin, targetRoom),
              slides: st.deckList,
            };
          } else if (toolName === 'validate_deck') {
            const cur = await store.getAdminState(targetRoom);
            const { updatedDeck, validation } = previewMutateDeck(cur.deckList || [], { op: 'batchSlides', slides: args.slides || [] });
            out = { ok: validation.valid, previewCount: updatedDeck.length, validation };
          } else if (toolName === 'replace_deck') {
            await store.mutateDeck(targetRoom, {
              op: 'batchSlides',
              append: Boolean(args.append),
              sourceLabel: args.sourceLabel || 'AI Agent (MCP)',
              slides: args.slides || [],
            });
            const st = await store.getAdminState(targetRoom);
            out = {
              ok: true,
              roomId: targetRoom,
              total: st.total,
              validation: validateDeck(st.deckList || [], args.slides || []),
              previewUrls: buildPreviewUrls(origin, targetRoom),
            };
          } else if (toolName === 'upsert_slide') {
            await store.mutateDeck(targetRoom, {
              op: 'upsert',
              afterIndex: args.afterIndex,
              replaceIndex: args.replaceIndex,
              jumpToNew: args.jumpToNew !== false,
              slideData: args.slideData || {},
            });
            const st = await store.getAdminState(targetRoom);
            out = {
              ok: true,
              roomId: targetRoom,
              total: st.total,
              validation: validateDeck(st.deckList || [], args.slideData ? [args.slideData] : null),
              previewUrls: buildPreviewUrls(origin, targetRoom),
            };
          } else if (toolName === 'delete_slide') {
            await store.mutateDeck(targetRoom, { op: 'delete', index: Number(args.index), allowResetLast: true });
            const st = await store.getAdminState(targetRoom);
            out = { ok: true, roomId: targetRoom, total: st.total, previewUrls: buildPreviewUrls(origin, targetRoom) };
          } else if (toolName === 'set_branches') {
            await store.mutateDeck(targetRoom, { op: 'setBranches', index: Number(args.index), branches: args.branches || [] });
            const st = await store.getAdminState(targetRoom);
            out = { ok: true, roomId: targetRoom, validation: validateDeck(st.deckList || []), previewUrls: buildPreviewUrls(origin, targetRoom) };
          } else if (toolName === 'update_theme') {
            await store.updateConfig(targetRoom, args.config || {});
            const st = await store.getAdminState(targetRoom);
            out = { ok: true, roomId: targetRoom, config: st.config, previewUrls: buildPreviewUrls(origin, targetRoom) };
          } else if (toolName === 'rollback_deck') {
            const info = await store.rollbackDeck(targetRoom);
            const st = await store.getAdminState(targetRoom);
            out = { ok: true, roomId: targetRoom, ...info, total: st.total, previewUrls: buildPreviewUrls(origin, targetRoom) };
          } else {
            return sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `Unknown MCP tool: ${toolName}` },
            }, corsHeaders);
          }

          return sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
            },
          }, corsHeaders);
        }

        return sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unsupported MCP method: ${method}` },
        }, corsHeaders);
      }

      // Admin Export current deck as CSV
      if (req.method === 'GET' && pathname === '/api/admin/export-csv') {
        const auth = await getAuthRole(req, null, roomId, reqUrl);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const st = await store.getAdminState(roomId);
        const csv = deckToCsvText(st.deckList || []);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="deck-${roomId}.csv"`,
        });
        res.end(csv);
        return;
      }

      // Admin Export single-file .stagedeck.json backup (config + deck + stable targetSlideId branches)
      if (req.method === 'GET' && pathname === '/api/admin/export-json') {
        const auth = await getAuthRole(req, null, roomId, reqUrl);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const st = await store.getAdminState(roomId);
        const backup = {
          format: 'stagedeck-v2',
          exportedAt: new Date().toISOString(),
          roomId,
          config: st.config,
          deck: st.deckList || [],
        };
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="stagedeck-${roomId}-${new Date().toISOString().slice(0, 10)}.stagedeck.json"`,
        });
        res.end(JSON.stringify(backup, null, 2));
        return;
      }

      // Admin Post-Session Interactive Report (json | md | html)
      if (req.method === 'GET' && pathname === '/api/admin/report') {
        const auth = await getAuthRole(req, null, roomId, reqUrl);
        if (!auth.ok) {
          return sendJson(res, auth.status || 401, { ok: false, message: auth.message || '未授權' });
        }
        const report = await store.getSessionReport(roomId);
        const fmt = String(reqUrl.searchParams.get('format') || 'json').toLowerCase();
        if (fmt === 'html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(formatReportHtml(report));
          return;
        }
        if (fmt === 'md' || fmt === 'markdown') {
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="report-${roomId}.md"`,
          });
          res.end(formatReportMarkdown(report));
          return;
        }
        return sendJson(res, 200, { ok: true, report });
      }

      res.writeHead(404);
      res.end('Not Found');
    } catch (err) {
      sendJson(res, 500, { ok: false, message: err?.message || 'Internal Server Error' });
    }
  }

  return {
    port,
    defaultRoom,
    adminPassword,
    remoteToken,
    store,
    handleRequest,
    keepAliveHeartbeat,
  };
}
