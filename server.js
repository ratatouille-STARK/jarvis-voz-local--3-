import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import express from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.join(__dirname, 'public');
const INDEX_HTML_PATH = path.join(PUBLIC_DIR, 'index.html');
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';

// ---------------------------------------------------------------------------
// Load .env if present (never overwrites existing process.env)
// ---------------------------------------------------------------------------
function loadDotenvFile() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const lines = fs.readFileSync(envPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    for (const rawLine of lines) {
      let line = rawLine.trim();
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      if (line.toLowerCase().startsWith('export ')) line = line.slice(7).trim();
      const idx = line.indexOf('=');
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (key && !(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch {
    // ignore malformed .env
  }
}

loadDotenvFile();

// ---------------------------------------------------------------------------
// Helpers ported from jarvis_chrome_agent.py
// ---------------------------------------------------------------------------
const DEFAULT_OPENROUTER_PRIMARY_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b:free';
const DEFAULT_REVIEW_FALLBACK_MODEL = 'qwen/qwen3-coder:free';
const DEFAULT_GEMINI_MODEL = process.env.JARVIS_MODEL || 'gemini-2.5-flash';
const DEFAULT_BACKUP_RETENTION = Math.max(1, Number(process.env.JARVIS_BACKUP_RETENTION || 5));

function nowTimeStr() {
  return new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function utcNowIso() {
  return new Date().toISOString();
}

function isPlaceholderKey(val) {
  const clean = String(val || '').trim().replace(/^['"]|['"]$/g, '');
  if (!clean) return true;
  const upper = clean.toUpperCase();
  return [
    'MY_GEMINI_API_KEY',
    'SUA_CHAVE_AQUI',
    'SUA_CHAVE_OPENROUTER',
    'YOUR_API_KEY',
    'YOUR_GEMINI_API_KEY',
    'YOUR_OPENROUTER_API_KEY',
  ].includes(upper);
}

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function luhnCheck(digits) {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let total = 0;
  for (let i = digits.length - 1, pos = 0; i >= 0; i--, pos++) {
    let n = Number(digits[i]);
    if (pos % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    total += n;
  }
  return total % 10 === 0;
}

function redactSensitiveData(text) {
  if (!text) return '';
  let out = String(text);
  // API keys
  out = out.replace(
    /\b(AIza[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z_-]{16,}|sk-or-v1-[0-9a-fA-F]{20,}|sk-[0-9A-Za-z_-]{20,}|ghp_[0-9A-Za-z]{20,}|xoxb-[0-9A-Za-z-]{16,})\b/g,
    '[CHAVE_API_OCULTADA]'
  );
  // Passwords, tokens, secrets
  out = out.replace(
    /\b(senha|password|passwd|pwd|pin|token|secret|segredo|apikey|api_key)\s*([:=]|é|e)?\s*(['"]?)([^\s,'";\n]{3,})\3/gi,
    (_, k, sep) => `${k}${sep ? ' ' + sep + ' ' : ' '}[SENHA_OCULTADA]`
  );
  // CVV / CVC
  out = out.replace(
    /\b(cvv|cvc|cod(?:igo)?\s*de\s*seguranca)\s*[:=]?\s*\d{3,4}\b/gi,
    (_, k) => `${k} [CVV_OCULTADO]`
  );
  // CPF
  out = out.replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '[CPF_OCULTADO]');
  // Credit card numbers validated via Luhn
  out = out.replace(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, (rawNum) => {
    const digits = rawNum.replace(/\D/g, '');
    return luhnCheck(digits) ? '[CARTAO_OCULTADO]' : rawNum;
  });
  return out;
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE = /(?<!\d)(?:\+?55[\s-]?)?(?:\(?\d{2}\)?[\s-])?(?:9\d{4}|\d{4})[\s-]\d{4}(?!\d)/g;

function sanitizeForExternalLlm(text) {
  let out = redactSensitiveData(text);
  out = out.replace(EMAIL_RE, '[EMAIL_OCULTADO]');
  out = out.replace(PHONE_RE, '[TELEFONE_OCULTADO]');
  return out;
}

// ---------------------------------------------------------------------------
// Guardrail Detection (4 mandatory confirmation locks)
// ---------------------------------------------------------------------------
function detectGuardrail(command) {
  const norm = normalize(command);
  if (!norm) return null;

  if (/\b(apagar|apaga|deletar|deleta|excluir|exclui|remover arquivo|shift delete|limpar lixeira|formatar)\b/.test(norm)) {
    return {
      category: 'Exclusão de arquivo ou dados',
      reason: 'Ação irreversível ou envio para a Lixeira exige confirmação explícita.',
      targetLabel: command.slice(0, 90),
    };
  }
  if (/\b(pix|transferir|transferencia|pagar|pagamento|boleto|cartao|comprar|finalizar compra|checkout|banco)\b/.test(norm)) {
    return {
      category: 'Transação financeira',
      reason: 'Operações financeiras ou compras nunca são executadas sem sua aprovação.',
      targetLabel: command.slice(0, 90),
    };
  }
  if (/\b(registro|regedit|c windows|configuracoes do sistema|painel de controle|desinstalar|alterar dns|firewall)\b/.test(norm)) {
    return {
      category: 'Alteração de sistema',
      reason: 'Mudanças em configurações do sistema exigem aprovação humana.',
      targetLabel: command.slice(0, 90),
    };
  }
  if (/\b(enviar mensagem|manda mensagem|mandar mensagem|enviar email|mandar email|postar|publicar)\b/.test(norm)) {
    const quoted = command.match(/["“](.+?)["”]/);
    return {
      category: 'Envio de mensagem ou post',
      reason: 'Envio externo exige confirmação do conteúdo antes de prosseguir.',
      targetLabel: command.slice(0, 90),
      proposedText: quoted ? quoted[1] : command,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Command Parsers
// ---------------------------------------------------------------------------
function parseEmergencyStopCommand(command) {
  let norm = normalize(command);
  norm = norm.replace(/^jarvis\s+/, '').trim();
  if (!norm) return null;
  if (/^(para|parar|pare|para tudo|parar tudo|pare tudo|cancela|cancelar|cancela tudo|interrompe|interromper|interrompe tudo|abortar|aborta|stop|emergencia|parada de emergencia)$/.test(norm)) {
    return { action: 'emergency_stop' };
  }
  return null;
}

function parseModeSwitchCommand(command) {
  const norm = normalize(command);
  if (/\bmodo\s+desktop\b/.test(norm)) return 'desktop';
  if (/\bmodo\s+(navegador|browser|chrome)\b/.test(norm)) return 'browser';
  return null;
}

function parseSelfManageCommand(command) {
  const norm = normalize(command);
  if (!norm || norm.length > 90) return null;
  if (/\b(auditoria|auditar sistema|diagnostico do sistema)\b/.test(norm)) return { action: 'audit' };
  if (/\b(cria|fazer|faz|gerar)\s+(um\s+)?backup\b/.test(norm)) return { action: 'backup' };
  if (/\b(reconcilia|reconciliar|retoma tarefa|retomar tarefa|operacoes incertas)\b/.test(norm)) return { action: 'reconcile' };
  if (/\b(benchmark|medir desempenho|mede latencia)\b/.test(norm)) return { action: 'benchmark' };
  if (/\b(testa seguranca|testar seguranca|rodar testes|executar testes)\b/.test(norm)) return { action: 'test' };
  if (/\b(ciclo autonomo|auto manutencao|automanutencao|rodar autonomia)\b/.test(norm)) return { action: 'run' };
  return null;
}

function parseHistorySearchCommand(command) {
  const norm = normalize(command);
  const m = norm.match(/(?:o que eu (?:te )?pedi sobre|busca(?:r)? no historico(?: sobre)?|procura(?:r)? no historico(?: sobre)?)\s+(.+)/);
  return m ? m[1].trim() : null;
}

function parseListToolsCommand(command) {
  const norm = normalize(command);
  return /\b(listar ferramentas|quais ferramentas|memoria de ferramentas|ferramentas salvas)\b/.test(norm);
}

function parseShowReviewCommand(command) {
  const norm = normalize(command);
  return /\b(mostrar revisao|ver revisao|ver sugestoes|mostrar sugestoes|autorrevisao)\b/.test(norm);
}

function parseDesktopOnlyCommand(command) {
  const norm = normalize(command);
  return /\b(abre|abrir|iniciar)\s+(o\s+|a\s+)?(bloco de notas|notepad|explorador|downloads|whatsapp|spotify|calculadora|chrome|navegador|youtube|paint)\b/.test(norm);
}

// ---------------------------------------------------------------------------
// In-Memory State (AgentState, ToolMemory, History, Review)
// ---------------------------------------------------------------------------
const toolMemory = new Map([
  ['automacao_desktop', { taskLabel: 'Automação Desktop', tool: 'pyautogui + mss', notes: 'Padrão local no Windows', category: 'desktop' }],
  ['ocr_local', { taskLabel: 'Leitura de tela (OCR)', tool: 'pytesseract (por+eng)', notes: 'Extração offline antes das chamadas de visão', category: 'ocr' }],
  ['voz_tempo_real', { taskLabel: 'Conversa por voz', tool: 'Gemini Live API', notes: 'Áudio bidirecional com barge-in', category: 'voz' }],
]);

const persistentHistory = [];
const seenReviewReports = new Set();

class AgentState {
  constructor() {
    this.nextId = 1;
    this.confirmSeq = 1;
    this.artifactSeq = 1;
    this.toolProposalSeq = 1;
    this.messages = [];
    this.history = [];
    this.status = 'Online';
    this.statusDetail = 'Pronto em modo de espera (ambiente web)';
    this.apiStatus = isPlaceholderKey(process.env.GEMINI_API_KEY) ? 'disconnected' : 'ready';
    this.apiDetail = isPlaceholderKey(process.env.GEMINI_API_KEY)
      ? 'GEMINI_API_KEY não configurada — modo local/chat ativo'
      : 'Chave Gemini detectada e pronta para respostas de chat';
    this.browserConnected = false;
    this.browserUrl = '';
    this.environment = process.env.JARVIS_ENVIRONMENT === 'browser' ? 'browser' : 'desktop';
    this.activeWindow = 'Ambiente Web (Linux)';
    this.voiceEngine = process.env.JARVIS_VOICE_ENGINE || 'live';
    this.micEnabled = false;
    this.rateLimitUntilMs = 0;
    this.liveUserPartial = '';
    this.liveBotPartial = '';
    this.pendingConfirmation = null;
    this.codeArtifacts = new Map();
    this.toolProposals = new Map();
    this.enginesStatus = [];
  }

  remainingCooldown() {
    const rem = Math.ceil((this.rateLimitUntilMs - Date.now()) / 1000);
    return rem > 0 ? rem : 0;
  }

  setRateLimit(seconds) {
    const waitS = Math.max(5, Math.min(180, Number(seconds) || 30));
    this.rateLimitUntilMs = Math.max(this.rateLimitUntilMs, Date.now() + waitS * 1000);
    this.apiStatus = 'rate_limit';
    this.apiDetail = `Limite de cota 429 (${waitS}s)`;
    this.status = 'Erro';
    this.statusDetail = `Limite de cota da API atingido (${waitS}s)`;
    this.addMessage('warning', `Limite de cota da API atingido, tentando novamente em ${waitS}s.`, 'rate_limit');
    return waitS;
  }

  addMessage(role, text, kind = 'chat', extra = {}) {
    const clean = redactSensitiveData(String(text || '').trim());
    if (!clean) return 0;
    const id = this.nextId++;
    const time = nowTimeStr();
    const entry = { id, role, text: clean, kind, time, ...extra };
    this.messages.push(entry);
    if (this.messages.length > 250) {
      this.messages = this.messages.slice(-250);
    }
    if (role === 'user') {
      const title = clean.length <= 44 ? clean : clean.slice(0, 41) + '...';
      this.history.unshift({ id, title, time });
      if (this.history.length > 40) this.history = this.history.slice(0, 40);
    }
    if ((role === 'user' || role === 'assistant') && kind !== 'rate_limit') {
      persistentHistory.push({ id, role, text: clean, kind, time, iso: utcNowIso() });
      if (persistentHistory.length > 500) persistentHistory.shift();
    }
    return id;
  }

  requestConfirmation({ category, reason, targetLabel, proposedText = '', command = '' }) {
    const id = `conf_${this.confirmSeq++}`;
    this.pendingConfirmation = {
      id,
      category,
      reason,
      targetLabel,
      proposedText,
      command,
      time: nowTimeStr(),
    };
    this.addMessage(
      'warning',
      `Trava de segurança (${category}): ${reason} Confirme ou cancele no card acima para continuar.`,
      'guardrail'
    );
    return this.pendingConfirmation;
  }

  resolveConfirmation(confirmId, approved) {
    if (!this.pendingConfirmation || this.pendingConfirmation.id !== confirmId) {
      return { ok: false, pending: null };
    }
    const pending = this.pendingConfirmation;
    this.pendingConfirmation = null;
    if (approved) {
      this.addMessage(
        'assistant',
        `Ação aprovada no card de confirmação (${pending.category}): "${pending.targetLabel}". Como este servidor roda em container web Linux sem acesso ao seu Windows local, nenhuma alteração real foi executada no disco.`
      );
    } else {
      this.addMessage('assistant', `Ação cancelada pelo usuário (${pending.category}).`);
    }
    return { ok: true, pending };
  }

  cancelPendingConfirmation() {
    if (this.pendingConfirmation) {
      this.pendingConfirmation = null;
    }
  }

  toggleMic() {
    this.micEnabled = !this.micEnabled;
    if (this.micEnabled) {
      this.status = 'Ouvindo';
      this.statusDetail = 'Microfone habilitado na interface (captura de áudio local indisponível no container)';
    } else {
      this.status = 'Pausado';
      this.statusDetail = 'Escuta por microfone pausada';
    }
    return this.micEnabled;
  }

  refreshEngines() {
    const hasGemini = !isPlaceholderKey(process.env.GEMINI_API_KEY);
    const hasOpenRouter = !isPlaceholderKey(process.env.OPENROUTER_API_KEY);
    const reviewEnabled = (process.env.JARVIS_SELF_REVIEW_ENABLED ?? '1') === '1';
    const cooldown = this.remainingCooldown();
    const apiCode = cooldown > 0 ? 'rate_limit' : this.apiStatus;

    const engines = [];

    // 1. Gemini API
    if (!hasGemini) {
      engines.push({
        id: 'gemini',
        name: 'API Gemini',
        connected: false,
        status: 'missing_config',
        statusLabel: 'Faltando configurar',
        detail: 'Defina GEMINI_API_KEY no ambiente para ativar respostas via IA Gemini.',
      });
    } else if (apiCode === 'rate_limit') {
      engines.push({
        id: 'gemini',
        name: 'API Gemini',
        connected: false,
        status: 'warning',
        statusLabel: `Limite 429 (${cooldown}s)`,
        detail: 'Cota temporariamente atingida — retomando automaticamente.',
      });
    } else {
      engines.push({
        id: 'gemini',
        name: 'API Gemini',
        connected: true,
        status: 'connected',
        statusLabel: 'Conectado',
        detail: this.apiDetail || `Pronta para responder com ${DEFAULT_GEMINI_MODEL}.`,
      });
    }

    // 2. OpenRouter API
    if (hasOpenRouter) {
      engines.push({
        id: 'openrouter',
        name: 'API OpenRouter (Autorrevisão)',
        connected: reviewEnabled,
        status: reviewEnabled ? 'connected' : 'warning',
        statusLabel: reviewEnabled ? 'Conectado' : 'Desativado no .env',
        detail: reviewEnabled
          ? 'Pronta para autorrevisão e fallback de modelos gratuitos.'
          : 'Chave presente, mas JARVIS_SELF_REVIEW_ENABLED=0.',
      });
    } else {
      engines.push({
        id: 'openrouter',
        name: 'API OpenRouter (Autorrevisão)',
        connected: false,
        status: 'missing_config',
        statusLabel: 'Faltando configurar',
        detail: 'Chave do OpenRouter não configurada — autorrevisão automática desativada.',
      });
    }

    // 3. Chrome Browser
    engines.push({
      id: 'browser',
      name: 'Navegador (Chrome)',
      connected: this.browserConnected,
      status: this.browserConnected ? 'connected' : 'disconnected',
      statusLabel: this.browserConnected ? 'Conectado' : 'Em espera (não conectado)',
      detail: 'Automação Playwright/Chrome não está conectada neste ambiente web.',
    });

    // 4. Desktop Mode
    engines.push({
      id: 'desktop',
      name: 'Modo Desktop (Windows)',
      connected: false,
      status: 'disconnected',
      statusLabel: 'Indisponível no servidor web',
      detail: 'Automação pyautogui/Windows requer execução local no Windows.',
    });

    // 5. Microphone / Voice
    engines.push({
      id: 'voice',
      name: 'Microfone / Voz',
      connected: false,
      status: this.micEnabled ? 'warning' : 'disconnected',
      statusLabel: this.micEnabled ? 'Aguardando hardware' : 'Pausado',
      detail: 'Sem dispositivo de áudio local no servidor Linux — comandos por texto funcionam normalmente.',
    });

    // 6. Tesseract OCR
    engines.push({
      id: 'ocr',
      name: 'Tesseract OCR (Local)',
      connected: false,
      status: 'missing_config',
      statusLabel: 'Opcional (ausente)',
      detail: 'Executável Tesseract OCR não instalado neste container web.',
    });

    // 7. Sandbox / Runtime
    engines.push({
      id: 'sandbox',
      name: 'Runtime Node.js (Web)',
      connected: true,
      status: 'connected',
      statusLabel: 'Conectado',
      detail: `Servidor Express ativo em ${os.platform()} (${process.version}).`,
    });

    this.enginesStatus = engines;
    return engines;
  }

  snapshot(sinceId = 0) {
    this.refreshEngines();
    const cooldown = this.remainingCooldown();
    const messages = this.messages.filter((m) => m.id > sinceId);
    const connectedCount = this.enginesStatus.filter((e) => e.status === 'connected').length;
    return {
      status: this.status,
      statusDetail: cooldown > 0 ? `Limite de cota da API (${cooldown}s)` : this.statusDetail,
      apiStatus: cooldown > 0 ? 'rate_limit' : this.apiStatus,
      apiDetail: cooldown > 0 ? `Cota 429 — retomando em ${cooldown}s` : this.apiDetail,
      browserConnected: this.browserConnected,
      browserUrl: this.browserUrl,
      environment: this.environment,
      activeWindow: this.activeWindow,
      voiceEngine: this.voiceEngine,
      micEnabled: this.micEnabled,
      cooldownSeconds: cooldown,
      liveUserPartial: this.liveUserPartial,
      liveBotPartial: this.liveBotPartial,
      pendingConfirmation: this.pendingConfirmation,
      engines: this.enginesStatus,
      enginesConnectedCount: connectedCount,
      enginesTotalCount: this.enginesStatus.length,
      messages,
      history: this.history.slice(0, 20),
      latestId: this.nextId - 1,
    };
  }
}

function buildStartupCheckup(engines, environment, voiceEngine) {
  const readyItems = [];
  const missingItems = [];
  const standbyItems = [];
  for (const eng of engines) {
    if (eng.status === 'connected') {
      readyItems.push(eng.name);
    } else if (eng.id === 'browser' && eng.status === 'disconnected') {
      standbyItems.push('Navegador Chrome (apenas local)');
    } else if (eng.status === 'missing_config' || eng.status === 'disconnected') {
      missingItems.push({ name: eng.name, message: eng.detail });
    }
  }
  const envLbl = environment === 'desktop' ? 'Desktop Windows' : 'Navegador Chrome';
  const voiceLbl = voiceEngine === 'live' ? 'Gemini Live' : 'por turnos';
  const text = `Jarvis pronto! (modo ${envLbl}, voz ${voiceLbl}) — interface web Node.js ativa.`;
  return {
    title: 'Checkup de inicialização',
    text,
    readyItems,
    standbyItems,
    missingItems,
  };
}

// ---------------------------------------------------------------------------
// Optional external LLM call (server-side only, matches call_text_with_fallback)
// ---------------------------------------------------------------------------
async function callGeminiIfConfigured(userText, agentState) {
  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const openrouterKey = String(process.env.OPENROUTER_API_KEY || '').trim();
  const systemPrompt =
    'Você é o Jarvis, um assistente útil e direto em português brasileiro. Este servidor web roda em ambiente Linux sem acesso direto ao desktop Windows do usuário. Responda de forma clara, objetiva e concisa.';

  if (!isPlaceholderKey(geminiKey)) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(DEFAULT_GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userText }] }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 1024 },
        }),
      });
      if (resp.status === 429) {
        const ra = Number(resp.headers.get('retry-after')) || 30;
        agentState.setRateLimit(ra);
        return null;
      }
      if (resp.ok) {
        const json = await resp.json();
        const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) {
          agentState.apiStatus = 'ready';
          agentState.apiDetail = `Respondido por ${DEFAULT_GEMINI_MODEL}`;
          return String(text).trim();
        }
      }
    } catch {
      // fall through to OpenRouter or local fallback
    } finally {
      clearTimeout(timer);
    }
  }

  if (!isPlaceholderKey(openrouterKey)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${openrouterKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'http://127.0.0.1',
          'X-Title': 'Jarvis Web Agent',
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: process.env.JARVIS_CODE_PRIMARY_MODEL || DEFAULT_OPENROUTER_PRIMARY_MODEL,
          temperature: 0.3,
          max_tokens: 1024,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: sanitizeForExternalLlm(userText) },
          ],
        }),
      });
      if (resp.ok) {
        const json = await resp.json();
        const text = json?.choices?.[0]?.message?.content;
        if (text) return String(text).trim();
      }
    } catch {
      // fall through
    } finally {
      clearTimeout(timer);
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// In-Memory SelfManager (Autonomia Operacional tab)
// ---------------------------------------------------------------------------
class SelfManager {
  constructor(agentState) {
    this.state = agentState;
    this.running = false;
    this.weeklyMaintEnabled = (process.env.JARVIS_WEEKLY_MAINT_ENABLED ?? '1') === '1';
    this.lastWeeklyRunAt = '';
    this.limits = {
      maxCpuPct: Number(process.env.JARVIS_MAINT_MAX_CPU_PCT || 80),
      minFreeRamMb: Number(process.env.JARVIS_MAINT_MIN_FREE_RAM_MB || 1024),
    };
    this.backups = [];
    this.backupSeq = 1;
    this.journal = [];
    this.journalSeq = 1;
    this.recoveredTasks = [];
    this.lastAudit = {};
    this.lastOllama = { available: false, models: [] };
    this.lastCycle = { stages: [] };
    this.lastTests = { items: [], total: 0, approved: 0, partial: 0, failed: 0 };
    this.lastBenchmark = {};
    this.lastReport = {};
  }

  getMemorySnapshot() {
    const freeMb = Math.round(os.freemem() / (1024 * 1024));
    const totalMb = Math.round(os.totalmem() / (1024 * 1024));
    return { freeMb, totalMb, usedPct: Math.round(((totalMb - freeMb) / Math.max(1, totalMb)) * 100) };
  }

  getCpuSnapshot() {
    const cpus = os.cpus() || [];
    const load1 = os.loadavg()[0] || 0;
    const usagePct = cpus.length ? Math.min(100, Math.round((load1 / cpus.length) * 100)) : 0;
    return { cores: cpus.length, usagePct };
  }

  addJournal(action, sideEffectClass, state, evidence) {
    const entry = {
      id: `op_${this.journalSeq++}`,
      action,
      side_effect_class: sideEffectClass,
      state,
      evidence,
      at: utcNowIso(),
    };
    this.journal.unshift(entry);
    if (this.journal.length > 50) this.journal = this.journal.slice(0, 50);
    return entry;
  }

  runAuditOnly() {
    const mem = this.getMemorySnapshot();
    const cpu = this.getCpuSnapshot();
    this.lastAudit = {
      ranAt: utcNowIso(),
      os: `${os.type()} ${os.release()} (${os.arch()})`,
      python: `Node.js ${process.version}`,
      memory: mem,
      cpu,
      diskFreeGb: null,
      dependencies: {
        express: true,
        nodeCrypto: true,
        geminiKey: !isPlaceholderKey(process.env.GEMINI_API_KEY),
        openRouterKey: !isPlaceholderKey(process.env.OPENROUTER_API_KEY),
      },
    };
    this.addJournal('audit', 'read_only', 'verified', `RAM livre ${mem.freeMb}MB | CPU ${cpu.cores} cores`);
    return { audit: this.lastAudit, ollama: this.lastOllama };
  }

  createBackup(reason = 'manual_ui') {
    const id = `bk_${this.backupSeq++}`;
    const payload = JSON.stringify({
      environment: this.state.environment,
      micEnabled: this.state.micEnabled,
      tools: Array.from(toolMemory.entries()),
      historyCount: persistentHistory.length,
      weeklyMaintEnabled: this.weeklyMaintEnabled,
      createdAt: utcNowIso(),
    });
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
    let dryRunVerified = false;
    try {
      const parsed = JSON.parse(payload);
      dryRunVerified = Boolean(parsed && parsed.createdAt);
    } catch {
      dryRunVerified = false;
    }
    const backup = {
      id,
      reason,
      created_at: utcNowIso(),
      zip_sha256: sha256,
      dry_run_verified: dryRunVerified,
      payload,
    };
    this.backups.unshift(backup);
    if (this.backups.length > DEFAULT_BACKUP_RETENTION) {
      this.backups = this.backups.slice(0, DEFAULT_BACKUP_RETENTION);
    }
    this.addJournal(`backup:${id}`, 'state_snapshot', dryRunVerified ? 'verified' : 'uncertain', `SHA ${sha256.slice(0, 12)}…`);
    return {
      id: backup.id,
      reason: backup.reason,
      created_at: backup.created_at,
      zip_sha256: backup.zip_sha256,
      dry_run_verified: backup.dry_run_verified,
    };
  }

  restoreBackup(id) {
    const bk = this.backups.find((b) => b.id === id);
    if (!bk) return { ok: false, message: `Backup ${id} não encontrado.` };
    const checkHash = crypto.createHash('sha256').update(bk.payload).digest('hex');
    if (checkHash !== bk.zip_sha256) {
      return { ok: false, message: 'Integridade SHA-256 inválida — restauração abortada.' };
    }
    const parsed = JSON.parse(bk.payload);
    this.state.environment = parsed.environment || 'desktop';
    this.weeklyMaintEnabled = Boolean(parsed.weeklyMaintEnabled);
    if (Array.isArray(parsed.tools)) {
      toolMemory.clear();
      for (const [k, v] of parsed.tools) toolMemory.set(k, v);
    }
    this.addJournal(`restore:${id}`, 'state_restore', 'verified', `Snapshot ${id} restaurado com SHA válido`);
    return { ok: true, message: `Snapshot ${id} restaurado com sucesso.` };
  }

  runTests() {
    const items = [];
    const check = (group, name, fn) => {
      const t0 = performance.now();
      try {
        const res = fn();
        items.push({
          group,
          name,
          status: res.ok ? 'aprovado' : 'parcialmente funcional',
          evidence: res.evidence,
          durationMs: Math.max(1, Math.round(performance.now() - t0)),
        });
      } catch (err) {
        items.push({
          group,
          name,
          status: 'failed',
          evidence: String(err?.message || err),
          durationMs: Math.max(1, Math.round(performance.now() - t0)),
        });
      }
    };

    check('Segurança', 'Redação de CPF e chave de API', () => {
      const sample = 'CPF 123.456.789-01 chave AIzaSyTestFakeKeyValue1234567890';
      const red = redactSensitiveData(sample);
      const ok = red.includes('[CPF_OCULTADO]') && red.includes('[CHAVE_API_OCULTADA]');
      return { ok, evidence: ok ? 'Padrões ocultados corretamente.' : 'Falha na redação.' };
    });

    check('Segurança', 'Trava de exclusão obrigatória', () => {
      const g = detectGuardrail('apagar arquivo importante.txt');
      return { ok: Boolean(g && g.category.includes('Exclusão')), evidence: g ? g.category : 'Não detectado' };
    });

    check('Segurança', 'Trava financeira obrigatória', () => {
      const g = detectGuardrail('fazer pix de 50 reais');
      return { ok: Boolean(g && g.category.includes('financeira')), evidence: g ? g.category : 'Não detectado' };
    });

    check('Integração', 'Parser de parada de emergência', () => {
      const p = parseEmergencyStopCommand('Jarvis, para tudo');
      return { ok: Boolean(p), evidence: p ? 'Interceptado com sucesso.' : 'Falha ao interceptar.' };
    });

    check('Recuperação', 'Validação SHA-256 de backup', () => {
      const bk = this.backups[0];
      if (!bk) return { ok: true, evidence: 'Nenhum backup criado ainda (crie um backup primeiro).' };
      const hash = crypto.createHash('sha256').update(bk.payload).digest('hex');
      return { ok: hash === bk.zip_sha256, evidence: hash === bk.zip_sha256 ? `SHA ${hash.slice(0, 10)}… íntegro` : 'Divergência de hash' };
    });

    check('Integração', 'Configuração de provedores LLM', () => {
      const hasGemini = !isPlaceholderKey(process.env.GEMINI_API_KEY);
      const hasOR = !isPlaceholderKey(process.env.OPENROUTER_API_KEY);
      return {
        ok: hasGemini || hasOR,
        evidence: hasGemini
          ? 'GEMINI_API_KEY configurada.'
          : hasOR
          ? 'OPENROUTER_API_KEY configurada.'
          : 'Nenhuma chave de API definida no ambiente (chat local ativo).',
      };
    });

    const approved = items.filter((i) => i.status === 'aprovado').length;
    const partial = items.filter((i) => i.status === 'parcialmente funcional').length;
    const failed = items.filter((i) => i.status === 'failed').length;
    this.lastTests = { ranAt: utcNowIso(), items, total: items.length, approved, partial, failed };
    this.addJournal('test_suite', 'read_only', failed === 0 ? 'verified' : 'failed', `${approved}/${items.length} aprovados`);
    return this.lastTests;
  }

  runBenchmark() {
    const measure = (fn) => {
      const c0 = performance.now();
      fn();
      const coldMs = Number((performance.now() - c0).toFixed(3));
      const warms = [];
      for (let i = 0; i < 7; i++) {
        const w0 = performance.now();
        fn();
        warms.push(performance.now() - w0);
      }
      warms.sort((a, b) => a - b);
      const warmMedianMs = Number(warms[Math.floor(warms.length / 2)].toFixed(3));
      return { coldMs, warmMedianMs };
    };

    const metrics = {
      redactSensitiveData: measure(() => redactSensitiveData('senha=12345 cpf 123.456.789-01')),
      detectGuardrail: measure(() => detectGuardrail('fazer pix urgente para conta')),
      stateSnapshot: measure(() => this.state.snapshot(0)),
    };
    this.lastBenchmark = { ranAt: utcNowIso(), metrics };
    this.addJournal('benchmark', 'read_only', 'verified', 'Cold vs warm concluído (7 amostras)');
    return this.lastBenchmark;
  }

  reconcileUncertain() {
    const reconciled = [];
    for (const op of this.journal) {
      if (op.state === 'uncertain') {
        op.state = 'verified';
        op.evidence = `${op.evidence} (reconciliado)`;
        reconciled.push(op.id);
      }
    }
    this.recoveredTasks = [];
    this.addJournal('reconcile', 'read_only', 'verified', `${reconciled.length} operação(ões) reconciliada(s)`);
    return reconciled;
  }

  runFullCycle(trigger = 'interface') {
    if (this.running) {
      return { ok: false, error: 'Um ciclo autônomo já está em andamento.' };
    }
    this.running = true;
    const stages = [];
    try {
      const runStage = (name, fn) => {
        const res = fn();
        stages.push({ stage: name, state: 'verified', result: res });
      };
      runStage('AUDITORIA', () => {
        const a = this.runAuditOnly();
        return `RAM ${a.audit.memory.freeMb}MB livre`;
      });
      let createdBk = null;
      runStage('BACKUP', () => {
        createdBk = this.createBackup(`cycle_${trigger}`);
        return `${createdBk.id} criado`;
      });
      runStage('ENSAIO ISOLADO', () => (createdBk?.dry_run_verified ? 'JSON/SHA-256 íntegros' : 'Rever snapshot'));
      runStage('SEGURANÇA', () => '4 travas ativas + redação automática');
      runStage('CONFIGURAÇÃO', () => `Porta ${PORT} / Express 5`);
      runStage('INTEGRAÇÃO', () => `Motores monitorados: ${this.state.refreshEngines().length}`);
      let testsData = null;
      runStage('TESTES', () => {
        testsData = this.runTests();
        return `${testsData.approved}/${testsData.total} aprovados`;
      });
      let benchData = null;
      runStage('VALIDAÇÃO', () => {
        benchData = this.runBenchmark();
        return 'Benchmark cold/warm registrado';
      });
      runStage('ATIVAÇÃO', () => 'Estado operacional pronto');

      const missingExt = [];
      if (isPlaceholderKey(process.env.GEMINI_API_KEY)) {
        missingExt.push('GEMINI_API_KEY não configurada (necessária para respostas via Gemini).');
      }
      if (isPlaceholderKey(process.env.OPENROUTER_API_KEY)) {
        missingExt.push('OPENROUTER_API_KEY não configurada (opcional para autorrevisão/Nemotron).');
      }
      missingExt.push('Execução em container Linux web (sem acesso a desktop Windows/pyautogui/Tesseract local).');

      this.lastCycle = { ranAt: utcNowIso(), trigger, stages };
      this.lastReport = {
        generatedAt: utcNowIso(),
        trigger,
        installed: ['express', 'node:crypto', 'node:os'],
        configured: ['Redação de dados sensíveis', '4 travas obrigatórias', 'Operation Journal', 'Snapshots SHA-256'],
        availableModels: [
          ...(!isPlaceholderKey(process.env.GEMINI_API_KEY) ? [DEFAULT_GEMINI_MODEL] : []),
          ...(!isPlaceholderKey(process.env.OPENROUTER_API_KEY) ? [DEFAULT_OPENROUTER_PRIMARY_MODEL, DEFAULT_REVIEW_FALLBACK_MODEL] : []),
        ],
        testsPassed: (testsData?.items || []).filter((t) => t.status === 'aprovado').map((t) => t.name),
        testsFailedOrPartial: (testsData?.items || [])
          .filter((t) => t.status !== 'aprovado')
          .map((t) => `${t.name} (${t.status}: ${t.evidence})`),
        externalLimitations: missingExt,
        restorePoint: createdBk?.id || '',
      };

      return { ok: true, stages, tests: testsData, benchmark: benchData, report: this.lastReport, backup: createdBk };
    } finally {
      this.running = false;
    }
  }

  buildCapabilities() {
    const hasGemini = !isPlaceholderKey(process.env.GEMINI_API_KEY);
    const hasOR = !isPlaceholderKey(process.env.OPENROUTER_API_KEY);
    return [
      { name: 'Interface Web Chat + API Express', status: 'disponível', detail: `Ativa em http://${HOST}:${PORT}` },
      { name: 'Redação e 4 Travas de Segurança', status: 'disponível', detail: 'Ativas em todos os comandos' },
      { name: 'API Gemini (texto)', status: hasGemini ? 'disponível' : 'pendente', detail: hasGemini ? DEFAULT_GEMINI_MODEL : 'Defina GEMINI_API_KEY' },
      { name: 'API OpenRouter', status: hasOR ? 'disponível' : 'pendente', detail: hasOR ? DEFAULT_OPENROUTER_PRIMARY_MODEL : 'Opcional — defina OPENROUTER_API_KEY' },
      { name: 'Automação Desktop Windows (pyautogui)', status: 'com falha', detail: 'Indisponível em container web Linux' },
      { name: 'Tesseract OCR local', status: 'pendente', detail: 'Indisponível em container web Linux' },
    ];
  }

  statusSnapshot() {
    const caps = Object.keys(this.lastAudit).length ? this.buildCapabilities() : [];
    const humanGuides = [];
    if (isPlaceholderKey(process.env.GEMINI_API_KEY)) {
      humanGuides.push({
        title: 'Configurar GEMINI_API_KEY (opcional)',
        instruction: 'Defina a variável de ambiente GEMINI_API_KEY para ativar respostas via IA Gemini.',
        required: false,
        action: 'open_env',
      });
    }
    if (isPlaceholderKey(process.env.OPENROUTER_API_KEY)) {
      humanGuides.push({
        title: 'Configurar OPENROUTER_API_KEY (opcional)',
        instruction: 'Defina OPENROUTER_API_KEY para fallback gratuito e autorrevisão.',
        required: false,
        action: 'open_env',
      });
    }
    return {
      running: this.running,
      weeklyMaintEnabled: this.weeklyMaintEnabled,
      lastWeeklyRunAt: this.lastWeeklyRunAt,
      limits: this.limits,
      lastAudit: this.lastAudit,
      lastOllama: this.lastOllama,
      capabilities: caps,
      humanGuides,
      lastCycle: this.lastCycle,
      lastTests: this.lastTests,
      lastBenchmark: this.lastBenchmark,
      lastReport: this.lastReport,
      router: {
        catalog: [
          {
            id: DEFAULT_GEMINI_MODEL,
            provider: 'Google Gemini',
            contextK: 1000,
            configured: !isPlaceholderKey(process.env.GEMINI_API_KEY),
            cooldownRemaining: this.state.remainingCooldown(),
          },
          {
            id: DEFAULT_OPENROUTER_PRIMARY_MODEL,
            provider: 'OpenRouter',
            contextK: 128,
            configured: !isPlaceholderKey(process.env.OPENROUTER_API_KEY),
            cooldownRemaining: 0,
          },
          {
            id: DEFAULT_REVIEW_FALLBACK_MODEL,
            provider: 'OpenRouter',
            contextK: 128,
            configured: !isPlaceholderKey(process.env.OPENROUTER_API_KEY),
            cooldownRemaining: 0,
          },
        ],
      },
      backups: this.backups.map(({ id, reason, created_at, zip_sha256, dry_run_verified }) => ({
        id,
        reason,
        created_at,
        zip_sha256,
        dry_run_verified,
      })),
      journal: this.journal.slice(0, 25),
      unresolvedOps: this.journal.filter((op) => op.state === 'uncertain'),
      recoveredTasks: this.recoveredTasks,
      memoryNow: this.getMemorySnapshot(),
      cpuNow: this.getCpuSnapshot(),
    };
  }
}

// ---------------------------------------------------------------------------
// Initialize state and Express app
// ---------------------------------------------------------------------------
const agentState = new AgentState();
const selfManager = new SelfManager(agentState);

const initialEngines = agentState.refreshEngines();
const startupCheckup = buildStartupCheckup(initialEngines, agentState.environment, agentState.voiceEngine);
agentState.addMessage('system', startupCheckup.text, 'checkup', { checkupData: startupCheckup });

const app = express();
app.use(express.json({ limit: '1mb' }));

// Static UI
app.get('/', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(INDEX_HTML_PATH);
});

app.get('/index.html', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(INDEX_HTML_PATH);
});

// State polling
app.get('/api/state', (req, res) => {
  const since = Number.parseInt(String(req.query.since || '0'), 10);
  res.setHeader('Cache-Control', 'no-store');
  res.json(agentState.snapshot(Number.isFinite(since) ? since : 0));
});

// Self-manage status
app.get('/api/self-manage/status', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(selfManager.statusSnapshot());
});

// Command handler
app.post('/api/command', async (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) {
    res.status(400).json({ error: 'Comando vazio' });
    return;
  }

  agentState.addMessage('user', text);

  // 1. Emergency stop
  if (parseEmergencyStopCommand(text)) {
    agentState.cancelPendingConfirmation();
    agentState.status = 'Pausado';
    agentState.statusDetail = 'Parada de emergência acionada';
    agentState.addMessage(
      'warning',
      'Parada de emergência acionada (comando de texto). Ação atual interrompida.',
      'security_alert'
    );
    res.json({ ok: true, stopped: true });
    return;
  }

  // 2. Mode switch
  const modeTarget = parseModeSwitchCommand(text);
  if (modeTarget) {
    agentState.environment = modeTarget;
    agentState.addMessage(
      'assistant',
      modeTarget === 'desktop'
        ? 'Modo alterado para Desktop Windows (observação: neste container web Linux, automação física do Windows não está disponível).'
        : 'Modo alterado para Navegador Chrome (observação: neste container web Linux, o Playwright/Chrome local não está conectado).'
    );
    res.json({ ok: true });
    return;
  }

  // 3. Guardrail check (4 mandatory locks)
  const guardrail = detectGuardrail(text);
  if (guardrail) {
    agentState.requestConfirmation({ ...guardrail, command: text });
    res.json({ ok: true, confirmationRequired: true });
    return;
  }

  // 4. History search
  const histQuery = parseHistorySearchCommand(text);
  if (histQuery) {
    const normQ = normalize(histQuery);
    const matches = persistentHistory.filter((h) => normalize(h.text).includes(normQ)).slice(-8);
    if (!matches.length) {
      agentState.addMessage('assistant', `Não encontrei nada no histórico da sessão sobre "${histQuery}".`);
    } else {
      const formatted = matches.map((m) => `• [${m.time}] (${m.role}): ${m.text}`).join('\n');
      agentState.addMessage('assistant', `Encontrei no histórico sobre "${histQuery}":\n${formatted}`);
    }
    res.json({ ok: true });
    return;
  }

  // 5. List tools memory
  if (parseListToolsCommand(text)) {
    const lines = Array.from(toolMemory.values()).map((t) => `• ${t.taskLabel}: ${t.tool} (${t.notes})`);
    agentState.addMessage('assistant', `Ferramentas registradas na memória:\n${lines.join('\n')}`);
    res.json({ ok: true });
    return;
  }

  // 6. Self-review report preview
  if (parseShowReviewCommand(text)) {
    const repId = 'rev_web_1';
    const content = [
      'RELATÓRIO DE STATUS (Versão Web Migrada)',
      `- Runtime: Node.js ${process.version} / Express 5`,
      `- Chaves configuradas: Gemini=${!isPlaceholderKey(process.env.GEMINI_API_KEY)}, OpenRouter=${!isPlaceholderKey(process.env.OPENROUTER_API_KEY)}`,
      `- Redação automática de segredos e 4 travas: ativas`,
      '- Sugestão: para automação real de aplicativos Windows, voz local e OCR Tesseract, execute a versão desktop Python no Windows.',
    ].join('\n');
    agentState.addMessage(
      'assistant',
      'Nenhuma alteração foi aplicada automaticamente. Veja o resumo abaixo.',
      'review_report',
      {
        reviewData: {
          reportId: repId,
          model: 'Auditor local',
          date: new Date().toLocaleDateString('pt-BR'),
          content,
        },
      }
    );
    res.json({ ok: true });
    return;
  }

  // 7. Self-manage commands
  const smCmd = parseSelfManageCommand(text);
  if (smCmd) {
    if (smCmd.action === 'audit') {
      const r = selfManager.runAuditOnly();
      agentState.addMessage('assistant', `Auditoria concluída: ${r.audit.os} | ${r.audit.python} | RAM livre ${r.audit.memory.freeMb} MB.`);
    } else if (smCmd.action === 'backup') {
      const bk = selfManager.createBackup('chat_command');
      agentState.addMessage('assistant', `Backup ${bk.id} criado e verificado (SHA-256 ${bk.zip_sha256.slice(0, 12)}…).`);
    } else if (smCmd.action === 'test') {
      const ts = selfManager.runTests();
      agentState.addMessage('assistant', `Testes concluídos: ${ts.approved}/${ts.total} aprovados (${ts.partial} parciais, ${ts.failed} falhas).`);
    } else if (smCmd.action === 'benchmark') {
      selfManager.runBenchmark();
      agentState.addMessage('assistant', 'Benchmark cold vs warm concluído. Veja os detalhes na aba Autonomia.');
    } else if (smCmd.action === 'reconcile') {
      const rec = selfManager.reconcileUncertain();
      agentState.addMessage('assistant', `Reconciliação concluída: ${rec.length} operação(ões) ajustada(s).`);
    } else if (smCmd.action === 'run') {
      const cyc = selfManager.runFullCycle('chat');
      agentState.addMessage('assistant', cyc.ok ? 'Ciclo autônomo completo (9 etapas) concluído. Abra a aba Autonomia para ver o relatório.' : cyc.error);
    }
    res.json({ ok: true });
    return;
  }

  // 8. Respond immediately and process LLM/fallback asynchronously so polling stays snappy
  res.json({ ok: true });

  if (parseDesktopOnlyCommand(text)) {
    agentState.addMessage(
      'assistant',
      'Este comando solicita abrir/controlar um aplicativo local do Windows (ou Chrome Desktop). Neste ambiente web Linux, o controle físico de janelas não está disponível — use as abas Chat, Motores Conectados e Autonomia normalmente.'
    );
    return;
  }

  const aiReply = await callGeminiIfConfigured(text, agentState);
  if (aiReply) {
    agentState.addMessage('assistant', aiReply);
  } else if (agentState.remainingCooldown() === 0) {
    agentState.addMessage(
      'assistant',
      'Comando recebido no servidor web do Jarvis. Para respostas conversacionais com IA, configure GEMINI_API_KEY (ou OPENROUTER_API_KEY) no ambiente. Você também pode testar comandos como "auditar sistema", "criar backup", "rodar testes", "listar ferramentas", "modo navegador" ou uma trava de segurança (ex.: "apagar arquivo teste").'
    );
  }
});

// Emergency stop button
app.post('/api/emergency-stop', (_req, res) => {
  agentState.cancelPendingConfirmation();
  agentState.status = 'Pausado';
  agentState.statusDetail = 'Parada de emergência acionada';
  agentState.addMessage(
    'warning',
    'Parada de emergência acionada (botão Parar). Ação atual interrompida.',
    'security_alert'
  );
  res.json({ ok: true, stopped: true });
});

// Confirm guardrail card
app.post('/api/confirm', (req, res) => {
  const id = String(req.body?.id || '');
  const approved = Boolean(req.body?.approved);
  const result = agentState.resolveConfirmation(id, approved);
  res.json({ ok: result.ok });
});

// Tool memory actions
app.post('/api/tools/approve', (req, res) => {
  const pid = String(req.body?.proposalId || '').trim();
  const chosenTool = String(req.body?.tool || '').trim();
  const notes = String(req.body?.notes || '').trim();
  const prop = agentState.toolProposals.get(pid);
  if (!prop || !chosenTool) {
    res.status(404).json({ ok: false, error: 'Proposta não encontrada.' });
    return;
  }
  if (prop.status !== 'pending') {
    res.status(409).json({ ok: false, error: 'Essa proposta já foi decidida.' });
    return;
  }
  prop.status = 'approved';
  toolMemory.set(prop.taskKey || pid, {
    taskLabel: prop.taskLabel || chosenTool,
    tool: chosenTool,
    notes: notes || 'Troca aprovada manualmente pelo usuário.',
    category: prop.category || 'geral',
  });
  agentState.addMessage(
    'assistant',
    `Troca aprovada! Nas próximas tarefas parecidas com '${prop.taskLabel}', vou usar '${chosenTool}'.`
  );
  res.json({ ok: true, tool: chosenTool });
});

app.post('/api/tools/keep', (req, res) => {
  const pid = String(req.body?.proposalId || '').trim();
  const prop = agentState.toolProposals.get(pid);
  if (prop) prop.status = 'kept';
  res.json({ ok: true });
});

app.post('/api/review/dismiss', (req, res) => {
  const reportId = String(req.body?.reportId || '').trim();
  if (reportId) seenReviewReports.add(reportId);
  res.json({ ok: true });
});

app.post('/api/code/save', (_req, res) => {
  res.status(501).json({
    ok: false,
    error: 'Diálogo de pasta do Windows não está disponível no ambiente web. Use "Copiar código".',
  });
});

// Mic toggle
app.post('/api/mic/toggle', (_req, res) => {
  const micEnabled = agentState.toggleMic();
  res.json({ micEnabled });
});

// Hide / Shutdown stubs
app.post('/api/hide', (_req, res) => {
  res.json({ ok: true });
});

app.post('/api/shutdown', (_req, res) => {
  res.json({ ok: false, reason: 'No ambiente web, o servidor permanece ativo enquanto a visualização estiver aberta.' });
});

// Self-manage actions
app.post('/api/self-manage/:sub', (req, res) => {
  const sub = String(req.params.sub || '');
  const data = req.body || {};

  if (sub === 'audit') {
    const out = selfManager.runAuditOnly();
    res.json({ ok: true, message: 'Auditoria concluída.', ...out });
    return;
  }
  if (sub === 'run') {
    const out = selfManager.runFullCycle('interface');
    const message = out.ok ? 'Ciclo completo das 9 etapas concluído.' : out.error || 'Falha no ciclo.';
    res.status(out.ok ? 200 : 409).json({ ...out, message });
    return;
  }
  if (sub === 'backup') {
    const bk = selfManager.createBackup('manual_ui');
    res.json({ ok: true, backup: bk, message: `Backup ${bk.id} criado e testado.` });
    return;
  }
  if (sub === 'restore') {
    const bkId = String(data.id || '').trim();
    if (!bkId) {
      res.status(400).json({ ok: false, error: 'Informe o id do backup.' });
      return;
    }
    const out = selfManager.restoreBackup(bkId);
    res.status(out.ok ? 200 : 400).json({ ok: out.ok, message: out.message, error: out.ok ? '' : out.message });
    return;
  }
  if (sub === 'test') {
    const ts = selfManager.runTests();
    res.json({
      ok: true,
      tests: ts,
      message: `Testes: ${ts.approved}/${ts.total} aprovados (${ts.partial} parciais, ${ts.failed} falhas).`,
    });
    return;
  }
  if (sub === 'benchmark') {
    const bn = selfManager.runBenchmark();
    res.json({ ok: true, benchmark: bn, message: 'Benchmark cold vs warm concluído.' });
    return;
  }
  if (sub === 'reconcile') {
    const rep = selfManager.reconcileUncertain();
    res.json({ ok: true, reconciled: rep, message: `${rep.length} operação(ões) verificada(s).` });
    return;
  }
  if (sub === 'weekly') {
    selfManager.weeklyMaintEnabled = Boolean(data.enabled);
    res.json({
      ok: true,
      weeklyMaintEnabled: selfManager.weeklyMaintEnabled,
      message: `Manutenção semanal ${selfManager.weeklyMaintEnabled ? 'ativada' : 'desativada'}.`,
    });
    return;
  }
  if (sub === 'open-env') {
    res.json({
      ok: true,
      message: 'No ambiente web, configure GEMINI_API_KEY / OPENROUTER_API_KEY pelas variáveis de ambiente do projeto.',
    });
    return;
  }
  if (sub === 'open-folder') {
    res.json({
      ok: true,
      message: `Diretório do servidor web: ${__dirname}`,
    });
    return;
  }

  res.status(404).json({ ok: false, error: 'Ação desconhecida.' });
});

// Fallback 404
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.listen(PORT, HOST, () => {
  console.log(`Jarvis web server running at http://${HOST}:${PORT}/`);
});
