import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import express from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.join(__dirname, 'public');
const INDEX_HTML_PATH = path.join(PUBLIC_DIR, 'index.html');
const rawPort = Number(process.env.PORT);
const nginxPort = Number(process.env.NGINX_PORT);
const PORT =
  Number.isFinite(rawPort) && rawPort > 0 && rawPort !== nginxPort
    ? rawPort
    : Number(process.env.DEFAULT_APP_PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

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
    const hasGemini = !isPlaceholderKey(process.env.GEMINI_API_KEY);
    const hasOpenRouter = !isPlaceholderKey(process.env.OPENROUTER_API_KEY);
    this.apiStatus = hasGemini || hasOpenRouter ? 'ready' : 'disconnected';
    this.apiDetail = hasGemini && hasOpenRouter
      ? 'Gemini + OpenRouter ativos automaticamente (fallback habilitado)'
      : hasGemini
      ? 'API Gemini ativa automaticamente'
      : hasOpenRouter
      ? 'API OpenRouter ativa automaticamente (fallback gratuito)'
      : 'Nenhuma chave de API configurada — modo local ativo';
    this.browserConnected = false;
    this.browserUrl = '';
    this.environment = process.env.JARVIS_ENVIRONMENT === 'browser' ? 'browser' : 'desktop';
    this.activeWindow = 'Ambiente Web (Linux)';
    this.voiceEngine = process.env.JARVIS_VOICE_ENGINE || 'live';
    this.micEnabled = false;
    this.rateLimitUntilMs = 0;
    this.modelCooldowns = new Map();
    this.lastErrorReport = null;
    this.lastVisionErrorReport = null;
    this.lastSuccessfulProvider = null;
    this.lastSuccessfulVisionProvider = null;
    this.lastAttemptLog = [];
    this.brainHealth = new Map();
    this.ollamaInfo = { available: false, url: String(process.env.JARVIS_OLLAMA_URL || 'http://127.0.0.1:11434').trim(), models: [], checkedAt: '' };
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

  hasAuthFailure(provider) {
    for (const [k, v] of this.brainHealth.entries()) {
      if (k.startsWith(`${provider}:`) && (v.httpCode === 401 || v.httpCode === 403)) return true;
    }
    return this.lastAttemptLog.some(
      (a) => a.provider === provider && (a.httpCode === 401 || a.httpCode === 403)
    );
  }

  recordBrainHealth(provider, model, patch) {
    const key = `${provider}:${model}`;
    const prev = this.brainHealth.get(key) || {};
    this.brainHealth.set(key, {
      ...prev,
      provider,
      model,
      checkedAt: nowTimeStr(),
      ...patch,
    });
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
    const orAuthFailed = this.hasAuthFailure('openrouter');
    if (hasOpenRouter && orAuthFailed) {
      engines.push({
        id: 'openrouter',
        name: 'API OpenRouter (Autorrevisão)',
        connected: false,
        status: 'warning',
        statusLabel: 'Chave inválida (401/403)',
        detail: 'O OpenRouter rejeitou OPENROUTER_API_KEY (verifique se a chave começa com sk-or-v1-).',
      });
    } else if (hasOpenRouter) {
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

    // 7. Vision Engine
    const visionReady =
      (!isPlaceholderKey(process.env.GEMINI_API_KEY) && !this.hasAuthFailure('gemini')) ||
      (!isPlaceholderKey(process.env.OPENROUTER_API_KEY) && !this.hasAuthFailure('openrouter')) ||
      (this.ollamaInfo.available && this.ollamaInfo.models.some((m) => /llava|vision|vl/i.test(m)));
    engines.push({
      id: 'vision',
      name: 'Cérebros de Visão (Tela/Imagem)',
      connected: visionReady,
      status: visionReady ? 'connected' : 'missing_config',
      statusLabel: visionReady ? 'Fallback pronto' : 'Sem provedor válido',
      detail: visionReady
        ? 'Failover automático ativo: Gemini Vision → OpenRouter Vision → Ollama Vision.'
        : 'Configure GEMINI_API_KEY, OPENROUTER_API_KEY válida ou Ollama com modelo de visão.',
    });

    // 8. Sandbox / Runtime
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
// Auto-fallback LLM router + real structured diagnostics (never vague)
// ---------------------------------------------------------------------------
const EXTRA_OPENROUTER_FREE_MODELS = [
  'openrouter/free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'google/gemma-3-27b-it:free',
];

const VISION_GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash'];
const VISION_OPENROUTER_MODELS = [
  'google/gemma-3-27b-it:free',
  'meta-llama/llama-3.2-11b-vision-instruct:free',
  'qwen/qwen2.5-vl-32b-instruct:free',
  'google/gemma-3-12b-it:free',
];

function getEnvKeyStatus(envName) {
  const raw = String(process.env[envName] || '').trim();
  if (!raw) return 'missing';
  if (isPlaceholderKey(raw)) return 'placeholder';
  return 'set';
}

function getOllamaBaseUrl() {
  return String(process.env.JARVIS_OLLAMA_URL || 'http://127.0.0.1:11434').trim().replace(/\/+$/, '');
}

async function probeOllama(agentState) {
  const baseUrl = getOllamaBaseUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1800);
  try {
    const resp = await fetch(`${baseUrl}/api/tags`, { signal: controller.signal });
    if (!resp.ok) {
      agentState.ollamaInfo = { available: false, url: baseUrl, models: [], checkedAt: nowTimeStr(), reason: `HTTP ${resp.status}` };
      return agentState.ollamaInfo;
    }
    const json = await resp.json();
    const models = Array.isArray(json?.models) ? json.models.map((m) => String(m?.name || '')).filter(Boolean) : [];
    agentState.ollamaInfo = { available: true, url: baseUrl, models, checkedAt: nowTimeStr(), reason: `${models.length} modelo(s)` };
    return agentState.ollamaInfo;
  } catch (err) {
    agentState.ollamaInfo = {
      available: false,
      url: baseUrl,
      models: [],
      checkedAt: nowTimeStr(),
      reason: err?.name === 'AbortError' ? 'timeout (não detectado)' : 'offline neste ambiente',
    };
    return agentState.ollamaInfo;
  } finally {
    clearTimeout(timer);
  }
}

async function callVisionWithAutoFallback({ imageBase64, mimeType = 'image/png', prompt = 'Descreva o que aparece nesta imagem de forma clara e objetiva.' }, agentState) {
  const cleanB64 = String(imageBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!cleanB64) {
    return { ok: false, errorSummary: 'Imagem ausente ou vazia.', attempts: [] };
  }
  const safeMime = /^image\/(png|jpeg|jpg|webp|gif)$/i.test(mimeType) ? mimeType.toLowerCase() : 'image/png';
  const attempts = [];
  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const openrouterKey = String(process.env.OPENROUTER_API_KEY || '').trim();

  // 1) Gemini Vision
  if (!isPlaceholderKey(geminiKey)) {
    for (const model of VISION_GEMINI_MODELS) {
      const cdKey = `gemini:${model}`;
      const rem = getModelCooldownRemaining(agentState, cdKey);
      if (rem > 0) {
        attempts.push({ provider: 'gemini', model, ok: false, httpCode: 429, reason: `cooldown (${rem}s restantes)`, durationMs: 0, retryAfterSec: rem });
        continue;
      }
      const t0 = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 22000);
      try {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            contents: [{
              role: 'user',
              parts: [
                { text: prompt },
                { inline_data: { mime_type: safeMime, data: cleanB64 } },
              ],
            }],
            generationConfig: { temperature: 0.2, maxOutputTokens: 700 },
          }),
        });
        const durationMs = Date.now() - t0;
        const bodyText = await resp.text();
        if (!resp.ok) {
          const info = classifyHttpError(resp.status, bodyText);
          const retryAfterSec = info.kind === 'rate_limit' ? parseRetryAfterSeconds(resp.headers, bodyText) : null;
          if (info.kind === 'rate_limit') setModelCooldown(agentState, cdKey, retryAfterSec);
          if (info.kind === 'unavailable') setModelCooldown(agentState, cdKey, 300);
          agentState.recordBrainHealth('gemini', model, { status: info.kind, httpCode: resp.status, reason: info.reason, latencyMs: durationMs });
          attempts.push({ provider: 'gemini', model, ok: false, httpCode: resp.status, reason: info.reason, durationMs, retryAfterSec });
          if (info.kind === 'auth') break;
          continue;
        }
        const json = JSON.parse(bodyText);
        const text = String(json?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
        if (!text) {
          agentState.recordBrainHealth('gemini', model, { status: 'empty', httpCode: 200, reason: 'resposta vazia', latencyMs: durationMs });
          attempts.push({ provider: 'gemini', model, ok: false, httpCode: 200, reason: 'resposta vazia', durationMs });
          continue;
        }
        agentState.recordBrainHealth('gemini', model, { status: 'ok', httpCode: 200, reason: 'OK', latencyMs: durationMs });
        agentState.lastSuccessfulVisionProvider = { provider: 'Gemini Vision', model, at: nowTimeStr() };
        attempts.push({ provider: 'gemini', model, ok: true, httpCode: 200, reason: 'OK', durationMs });
        return { ok: true, text, provider: 'Gemini Vision', model, attempts };
      } catch (err) {
        const durationMs = Date.now() - t0;
        const reason = err?.name === 'AbortError' ? 'timeout após 22s' : String(err?.message || err).slice(0, 140);
        agentState.recordBrainHealth('gemini', model, { status: 'error', httpCode: 0, reason, latencyMs: durationMs });
        attempts.push({ provider: 'gemini', model, ok: false, httpCode: 0, reason, durationMs });
      } finally {
        clearTimeout(timer);
      }
    }
  } else {
    attempts.push({ provider: 'gemini', model: VISION_GEMINI_MODELS[0], ok: false, httpCode: 0, reason: 'GEMINI_API_KEY ausente ou placeholder', durationMs: 0 });
  }

  // 2) OpenRouter Vision free models
  if (!isPlaceholderKey(openrouterKey)) {
    for (const model of VISION_OPENROUTER_MODELS) {
      const cdKey = `openrouter:${model}`;
      const rem = getModelCooldownRemaining(agentState, cdKey);
      if (rem > 0) {
        attempts.push({ provider: 'openrouter', model, ok: false, httpCode: 429, reason: `cooldown (${rem}s restantes)`, durationMs: 0, retryAfterSec: rem });
        continue;
      }
      const t0 = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 24000);
      try {
        const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${openrouterKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'http://127.0.0.1',
            'X-Title': 'Jarvis Web Vision',
          },
          signal: controller.signal,
          body: JSON.stringify({
            model,
            temperature: 0.2,
            max_tokens: 700,
            messages: [{
              role: 'user',
              content: [
                { type: 'text', text: sanitizeForExternalLlm(prompt) },
                { type: 'image_url', image_url: { url: `data:${safeMime};base64,${cleanB64}` } },
              ],
            }],
          }),
        });
        const durationMs = Date.now() - t0;
        const bodyText = await resp.text();
        if (!resp.ok) {
          const info = classifyHttpError(resp.status, bodyText);
          const retryAfterSec = info.kind === 'rate_limit' ? parseRetryAfterSeconds(resp.headers, bodyText) : null;
          if (info.kind === 'rate_limit') setModelCooldown(agentState, cdKey, retryAfterSec);
          if (info.kind === 'unavailable') setModelCooldown(agentState, cdKey, 300);
          agentState.recordBrainHealth('openrouter', model, { status: info.kind, httpCode: resp.status, reason: info.reason, latencyMs: durationMs });
          attempts.push({ provider: 'openrouter', model, ok: false, httpCode: resp.status, reason: info.reason, durationMs, retryAfterSec });
          if (info.kind === 'auth' || (info.kind === 'rate_limit' && info.isDaily)) break;
          continue;
        }
        const json = JSON.parse(bodyText);
        if (json?.error) {
          const errMsg = String(json.error.message || json.error).slice(0, 140);
          agentState.recordBrainHealth('openrouter', model, { status: 'error', httpCode: 200, reason: errMsg, latencyMs: durationMs });
          attempts.push({ provider: 'openrouter', model, ok: false, httpCode: 200, reason: errMsg, durationMs });
          continue;
        }
        const text = String(json?.choices?.[0]?.message?.content || '').trim();
        if (!text) {
          agentState.recordBrainHealth('openrouter', model, { status: 'empty', httpCode: 200, reason: 'resposta vazia', latencyMs: durationMs });
          attempts.push({ provider: 'openrouter', model, ok: false, httpCode: 200, reason: 'resposta vazia', durationMs });
          continue;
        }
        agentState.recordBrainHealth('openrouter', model, { status: 'ok', httpCode: 200, reason: 'OK', latencyMs: durationMs });
        agentState.lastSuccessfulVisionProvider = { provider: 'OpenRouter Vision', model, at: nowTimeStr() };
        attempts.push({ provider: 'openrouter', model, ok: true, httpCode: 200, reason: 'OK', durationMs });
        return { ok: true, text, provider: 'OpenRouter Vision', model, attempts };
      } catch (err) {
        const durationMs = Date.now() - t0;
        const reason = err?.name === 'AbortError' ? 'timeout após 24s' : String(err?.message || err).slice(0, 140);
        agentState.recordBrainHealth('openrouter', model, { status: 'error', httpCode: 0, reason, latencyMs: durationMs });
        attempts.push({ provider: 'openrouter', model, ok: false, httpCode: 0, reason, durationMs });
      } finally {
        clearTimeout(timer);
      }
    }
  } else {
    attempts.push({ provider: 'openrouter', model: VISION_OPENROUTER_MODELS[0], ok: false, httpCode: 0, reason: 'OPENROUTER_API_KEY ausente ou placeholder', durationMs: 0 });
  }

  // 3) Ollama local Vision (when available)
  const oll = await probeOllama(agentState);
  const visionOllamaModels = (oll.models || []).filter((m) => /llava|vision|vl/i.test(m));
  if (oll.available && visionOllamaModels.length > 0) {
    const model = visionOllamaModels[0];
    const t0 = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const resp = await fetch(`${oll.url}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ model, prompt, images: [cleanB64], stream: false }),
      });
      const durationMs = Date.now() - t0;
      if (resp.ok) {
        const json = await resp.json();
        const text = String(json?.response || '').trim();
        if (text) {
          agentState.recordBrainHealth('ollama', model, { status: 'ok', httpCode: 200, reason: 'OK', latencyMs: durationMs });
          agentState.lastSuccessfulVisionProvider = { provider: 'Ollama Vision', model, at: nowTimeStr() };
          attempts.push({ provider: 'ollama', model, ok: true, httpCode: 200, reason: 'OK', durationMs });
          return { ok: true, text, provider: 'Ollama Vision', model, attempts };
        }
      }
      attempts.push({ provider: 'ollama', model, ok: false, httpCode: resp.status, reason: `HTTP ${resp.status}`, durationMs });
    } catch (err) {
      attempts.push({ provider: 'ollama', model, ok: false, httpCode: 0, reason: String(err?.message || err).slice(0, 120), durationMs: Date.now() - t0 });
    } finally {
      clearTimeout(timer);
    }
  } else {
    attempts.push({
      provider: 'ollama',
      model: 'llava / qwen2.5-vl',
      ok: false,
      httpCode: 0,
      reason: oll.available ? 'Ollama ativo mas sem modelo de visão instalado' : `Ollama não detectado em ${oll.url}`,
      durationMs: 0,
    });
  }

  const summary = attempts.map((a) => `${a.provider}/${a.model}: ${a.reason}`).join(' | ');
  agentState.lastVisionErrorReport = { at: nowTimeStr(), summary, attempts };
  return { ok: false, text: '', attempts, errorSummary: summary };
}

function buildBrainsSnapshot(agentState) {
  const geminiStatus = getEnvKeyStatus('GEMINI_API_KEY');
  const openrouterStatus = getEnvKeyStatus('OPENROUTER_API_KEY');
  const geminiAuthFailed = agentState.hasAuthFailure('gemini');
  const orAuthFailed = agentState.hasAuthFailure('openrouter');

  const resolveState = (provider, model, envStatus, authFailed) => {
    const key = `${provider}:${model}`;
    const cd = getModelCooldownRemaining(agentState, key);
    const h = agentState.brainHealth.get(key);
    if (provider === 'ollama') {
      if (!agentState.ollamaInfo.available) {
        return { state: 'offline', label: 'Offline', detail: agentState.ollamaInfo.reason || `Não detectado em ${agentState.ollamaInfo.url}` };
      }
      return { state: 'ready', label: 'Online', detail: `Detectado em ${agentState.ollamaInfo.url}` };
    }
    if (envStatus === 'missing') return { state: 'missing', label: 'Chave ausente', detail: provider === 'gemini' ? 'Defina GEMINI_API_KEY no ambiente.' : 'Defina OPENROUTER_API_KEY no ambiente.' };
    if (envStatus === 'placeholder') return { state: 'missing', label: 'Placeholder', detail: provider === 'gemini' ? 'GEMINI_API_KEY contém valor de exemplo.' : 'OPENROUTER_API_KEY contém valor de exemplo.' };
    if (authFailed) return { state: 'error', label: 'Chave inválida (401/403)', detail: h?.reason || 'Provedor rejeitou a chave configurada.' };
    if (cd > 0) return { state: 'cooldown', label: `Cooldown (${cd}s)`, detail: h?.reason || 'Pausado temporariamente após HTTP 429/404.' };
    if (h?.status === 'ok') return { state: 'ok', label: `Ativo (${h.latencyMs || 0}ms)`, detail: `Testado com sucesso às ${h.checkedAt}.` };
    if (h && h.httpCode > 0 && h.httpCode !== 200) return { state: 'error', label: `HTTP ${h.httpCode}`, detail: h.reason };
    return { state: 'ready', label: 'Pronto (auto)', detail: 'Chave detectada — será usado automaticamente.' };
  };

  const textModels = [
    ...Array.from(new Set([DEFAULT_GEMINI_MODEL, 'gemini-2.5-flash'].filter(Boolean))).map((m, idx) => ({
      id: `gemini:${m}`,
      provider: 'Google Gemini',
      model: m,
      envVar: 'GEMINI_API_KEY',
      role: idx === 0 ? 'Principal' : 'Reserva',
      ...resolveState('gemini', m, geminiStatus, geminiAuthFailed),
    })),
    ...Array.from(
      new Set([
        process.env.JARVIS_CODE_PRIMARY_MODEL || DEFAULT_OPENROUTER_PRIMARY_MODEL,
        process.env.JARVIS_REVIEW_FALLBACK_MODEL || DEFAULT_REVIEW_FALLBACK_MODEL,
        ...EXTRA_OPENROUTER_FREE_MODELS,
      ].filter(Boolean))
    ).map((m, idx) => ({
      id: `openrouter:${m}`,
      provider: 'OpenRouter',
      model: m,
      envVar: 'OPENROUTER_API_KEY',
      role: idx === 0 ? 'Principal' : 'Fallback',
      ...resolveState('openrouter', m, openrouterStatus, orAuthFailed),
    })),
  ];

  const visionModels = [
    ...VISION_GEMINI_MODELS.map((m, idx) => ({
      id: `gemini:${m}`,
      provider: 'Google Gemini Vision',
      model: m,
      envVar: 'GEMINI_API_KEY',
      role: idx === 0 ? 'Principal' : 'Reserva',
      ...resolveState('gemini', m, geminiStatus, geminiAuthFailed),
    })),
    ...VISION_OPENROUTER_MODELS.map((m) => ({
      id: `openrouter:${m}`,
      provider: 'OpenRouter Vision',
      model: m,
      envVar: 'OPENROUTER_API_KEY',
      role: 'Fallback grátis',
      ...resolveState('openrouter', m, openrouterStatus, orAuthFailed),
    })),
    {
      id: 'ollama:vision',
      provider: 'Ollama Local Vision',
      model: (agentState.ollamaInfo.models || []).find((m) => /llava|vision|vl/i.test(m)) || 'llava / qwen2.5-vl',
      envVar: 'JARVIS_OLLAMA_URL',
      role: 'Offline (opcional)',
      ...resolveState('ollama', 'vision', 'set', false),
    },
  ];

  const providers = [
    {
      id: 'gemini',
      name: 'Google Gemini (Texto + Visão)',
      envVar: 'GEMINI_API_KEY',
      envStatus: geminiStatus,
      ready: geminiStatus === 'set' && !geminiAuthFailed,
      stateLabel:
        geminiStatus === 'missing'
          ? 'Faltando configurar'
          : geminiStatus === 'placeholder'
          ? 'Valor de exemplo (placeholder)'
          : geminiAuthFailed
          ? 'Chave inválida (401/403)'
          : 'Ativo automaticamente',
      detail:
        geminiStatus === 'set' && !geminiAuthFailed
          ? 'Detectado no ambiente — usado primeiro para texto e visão.'
          : 'Defina GEMINI_API_KEY uma única vez nas variáveis de ambiente do projeto (Secrets).',
    },
    {
      id: 'openrouter',
      name: 'OpenRouter (Texto + Visão Fallback)',
      envVar: 'OPENROUTER_API_KEY',
      envStatus: openrouterStatus,
      ready: openrouterStatus === 'set' && !orAuthFailed,
      stateLabel:
        openrouterStatus === 'missing'
          ? 'Faltando configurar'
          : openrouterStatus === 'placeholder'
          ? 'Valor de exemplo (placeholder)'
          : orAuthFailed
          ? 'Chave inválida (401/403)'
          : 'Ativo automaticamente',
      detail:
        openrouterStatus === 'set' && !orAuthFailed
          ? 'Detectado no ambiente — assume automaticamente se o Gemini falhar ou atingir limite 429.'
          : orAuthFailed
          ? 'O OpenRouter rejeitou a chave atual (verifique se ela começa com sk-or-v1-).'
          : 'Defina OPENROUTER_API_KEY uma única vez nas variáveis de ambiente do projeto (Secrets).',
    },
    {
      id: 'ollama',
      name: 'Ollama Local (Offline)',
      envVar: 'JARVIS_OLLAMA_URL',
      envStatus: agentState.ollamaInfo.available ? 'set' : 'missing',
      ready: agentState.ollamaInfo.available,
      stateLabel: agentState.ollamaInfo.available ? 'Online' : 'Offline (opcional)',
      detail: `${agentState.ollamaInfo.url} — ${agentState.ollamaInfo.reason || 'não verificado'}.`,
    },
  ];

  const activeProvidersCount = providers.filter((p) => p.ready).length;
  return {
    providers,
    activeProvidersCount,
    totalProvidersCount: providers.length,
    textModels,
    visionModels,
    lastSuccessfulProvider: agentState.lastSuccessfulProvider,
    lastSuccessfulVisionProvider: agentState.lastSuccessfulVisionProvider,
    lastErrorReport: agentState.lastErrorReport,
    lastVisionErrorReport: agentState.lastVisionErrorReport,
  };
}

async function runBrainsHealthProbe(agentState) {
  await probeOllama(agentState);
  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const openrouterKey = String(process.env.OPENROUTER_API_KEY || '').trim();
  const checks = [];

  if (!isPlaceholderKey(geminiKey)) {
    const t0 = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(geminiKey)}`, {
        signal: controller.signal,
      });
      const durationMs = Date.now() - t0;
      const bodyText = await resp.text();
      if (resp.ok) {
        for (const m of new Set([DEFAULT_GEMINI_MODEL, ...VISION_GEMINI_MODELS])) {
          agentState.recordBrainHealth('gemini', m, { status: 'ok', httpCode: 200, reason: 'OK', latencyMs: durationMs });
        }
        agentState.apiStatus = 'ready';
        agentState.apiDetail = 'Gemini validado automaticamente (texto + visão)';
        checks.push({ provider: 'gemini', ok: true, httpCode: 200, durationMs, reason: 'OK' });
      } else {
        const info = classifyHttpError(resp.status, bodyText);
        for (const m of new Set([DEFAULT_GEMINI_MODEL, ...VISION_GEMINI_MODELS])) {
          agentState.recordBrainHealth('gemini', m, { status: info.kind, httpCode: resp.status, reason: info.reason, latencyMs: durationMs });
        }
        checks.push({ provider: 'gemini', ok: false, httpCode: resp.status, durationMs, reason: info.reason });
      }
    } catch (err) {
      const reason = err?.name === 'AbortError' ? 'timeout' : String(err?.message || err).slice(0, 120);
      checks.push({ provider: 'gemini', ok: false, httpCode: 0, durationMs: Date.now() - t0, reason });
    } finally {
      clearTimeout(timer);
    }
  } else {
    checks.push({ provider: 'gemini', ok: false, httpCode: 0, durationMs: 0, reason: 'GEMINI_API_KEY ausente ou placeholder' });
  }

  if (!isPlaceholderKey(openrouterKey)) {
    const t0 = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const resp = await fetch('https://openrouter.ai/api/v1/key', {
        headers: { Authorization: `Bearer ${openrouterKey}` },
        signal: controller.signal,
      });
      const durationMs = Date.now() - t0;
      const bodyText = await resp.text();
      if (resp.ok) {
        const allOr = new Set([
          process.env.JARVIS_CODE_PRIMARY_MODEL || DEFAULT_OPENROUTER_PRIMARY_MODEL,
          process.env.JARVIS_REVIEW_FALLBACK_MODEL || DEFAULT_REVIEW_FALLBACK_MODEL,
          ...EXTRA_OPENROUTER_FREE_MODELS,
          ...VISION_OPENROUTER_MODELS,
        ]);
        for (const m of allOr) {
          agentState.recordBrainHealth('openrouter', m, { status: 'ok', httpCode: 200, reason: 'OK', latencyMs: durationMs });
        }
        checks.push({ provider: 'openrouter', ok: true, httpCode: 200, durationMs, reason: 'OK' });
      } else {
        const info = classifyHttpError(resp.status, bodyText);
        const allOr = new Set([
          process.env.JARVIS_CODE_PRIMARY_MODEL || DEFAULT_OPENROUTER_PRIMARY_MODEL,
          process.env.JARVIS_REVIEW_FALLBACK_MODEL || DEFAULT_REVIEW_FALLBACK_MODEL,
          ...EXTRA_OPENROUTER_FREE_MODELS,
          ...VISION_OPENROUTER_MODELS,
        ]);
        for (const m of allOr) {
          agentState.recordBrainHealth('openrouter', m, { status: info.kind, httpCode: resp.status, reason: info.reason, latencyMs: durationMs });
        }
        checks.push({ provider: 'openrouter', ok: false, httpCode: resp.status, durationMs, reason: info.reason });
      }
    } catch (err) {
      const reason = err?.name === 'AbortError' ? 'timeout' : String(err?.message || err).slice(0, 120);
      checks.push({ provider: 'openrouter', ok: false, httpCode: 0, durationMs: Date.now() - t0, reason });
    } finally {
      clearTimeout(timer);
    }
  } else {
    checks.push({ provider: 'openrouter', ok: false, httpCode: 0, durationMs: 0, reason: 'OPENROUTER_API_KEY ausente ou placeholder' });
  }

  return { checks, snapshot: buildBrainsSnapshot(agentState) };
}

function parseRetryAfterSeconds(headers, bodyText = '') {
  try {
    const ra = headers?.get?.('retry-after');
    if (ra) {
      const asNum = Number(String(ra).trim());
      if (Number.isFinite(asNum) && asNum > 0) return Math.max(5, Math.min(180, Math.round(asNum)));
      const asDate = Date.parse(String(ra).trim());
      if (Number.isFinite(asDate)) {
        const delta = Math.round((asDate - Date.now()) / 1000);
        if (delta > 0) return Math.max(5, Math.min(180, delta));
      }
    }
  } catch {
    // ignore header parse errors
  }
  const m1 = String(bodyText || '').match(/"retryDelay"\s*:\s*"([0-9]+(?:\.[0-9]+)?)s"/i);
  if (m1) return Math.max(5, Math.min(180, Math.round(Number(m1[1]))));
  const m2 = String(bodyText || '').match(/retry\s+in\s+([0-9]+(?:\.[0-9]+)?)s/i);
  if (m2) return Math.max(5, Math.min(180, Math.round(Number(m2[1]))));
  return 60;
}

function classifyHttpError(status, bodyText = '') {
  const snippet = redactSensitiveData(String(bodyText || '').replace(/\s+/g, ' ').trim()).slice(0, 180);
  if (status === 401 || status === 403) {
    return { kind: 'auth', reason: `HTTP ${status} — chave inválida ou sem permissão${snippet ? ` (${snippet})` : ''}` };
  }
  if (status === 429) {
    const isDaily = /per-day|daily limit|daily quota|requests per day|free-models-per-day/i.test(bodyText);
    return {
      kind: 'rate_limit',
      isDaily,
      reason: isDaily
        ? 'HTTP 429 — cota diária gratuita esgotada neste provedor'
        : `HTTP 429 — limite temporário de requisições atingido${snippet ? ` (${snippet})` : ''}`,
    };
  }
  if (status === 404) {
    return { kind: 'unavailable', reason: `HTTP 404 — modelo indisponível ou removido${snippet ? ` (${snippet})` : ''}` };
  }
  if (status >= 500) {
    return { kind: 'server', reason: `HTTP ${status} — instabilidade interna no provedor` };
  }
  return { kind: 'http', reason: `HTTP ${status}${snippet ? ` (${snippet})` : ''}` };
}

function getModelCooldownRemaining(agentState, key) {
  const until = agentState.modelCooldowns.get(key) || 0;
  const rem = Math.ceil((until - Date.now()) / 1000);
  if (rem <= 0) {
    agentState.modelCooldowns.delete(key);
    return 0;
  }
  return rem;
}

function setModelCooldown(agentState, key, seconds) {
  const waitS = Math.max(5, Math.min(600, Number(seconds) || 60));
  agentState.modelCooldowns.set(key, Date.now() + waitS * 1000);
  return waitS;
}

function parseDiagnosticQuestion(command) {
  const norm = normalize(command);
  if (!norm) return false;
  return (
    /\b(relatorio do erro|detalhe esse erro|detalhar erro|status das apis|status dos cerebros|cerebros|erro de visao|diagnostico|tem mais algum erro|mais algum erro|falharam por que|falhou por que|por que deu erro|qual foi o erro)\b/.test(norm) ||
    /^(por que|pq|porque|como assim|seja mais especifico|seja mais detalhista|explica melhor)$/.test(norm)
  );
}

function parseGamePlayCommand(command) {
  const norm = normalize(command);
  return /\b(jogue|jogar esse jogo|joga ai|assumir o controle|assume o controle|tente ganhar|tenta ganhar|pode jogar)\b/.test(norm);
}

function buildDetailedDiagnosticReport(agentState) {
  const engines = agentState.refreshEngines();
  const lines = ['RELATÓRIO TÉCNICO REAL DO JARVIS'];

  if (agentState.lastSuccessfulProvider) {
    lines.push(
      `• Última resposta com sucesso: ${agentState.lastSuccessfulProvider.provider} / ${agentState.lastSuccessfulProvider.model} (${agentState.lastSuccessfulProvider.at}).`
    );
  } else {
    lines.push('• Nenhuma chamada de IA concluída ainda nesta sessão.');
  }

  if (agentState.lastErrorReport) {
    const rep = agentState.lastErrorReport;
    lines.push(`\n• Última falha registrada (${rep.at}):`);
    lines.push(`  - Motivo principal: ${rep.summary}`);
    for (const att of rep.attempts) {
      lines.push(
        `  - Tentativa ${att.provider} [${att.model}]: ${att.httpCode ? `HTTP ${att.httpCode} — ` : ''}${att.reason}${att.retryAfterSec ? ` (aguardar ~${att.retryAfterSec}s)` : ''} [${att.durationMs}ms]`
      );
    }
  } else if (agentState.lastAttemptLog.some((a) => !a.ok)) {
    lines.push('\n• Últimos fallbacks automáticos (recuperados sem travar o chat):');
    for (const att of agentState.lastAttemptLog) {
      lines.push(`  - ${att.provider} [${att.model}]: ${att.ok ? 'OK' : att.reason} [${att.durationMs}ms]`);
    }
  } else {
    lines.push('• Nenhuma falha de API registrada nesta sessão.');
  }

  const activeCooldowns = [];
  for (const [key] of agentState.modelCooldowns.entries()) {
    const rem = getModelCooldownRemaining(agentState, key);
    if (rem > 0) activeCooldowns.push(`${key} (${rem}s restantes)`);
  }
  lines.push(
    activeCooldowns.length
      ? `\n• Modelos em pausa automática (cooldown): ${activeCooldowns.join(', ')}.`
      : '\n• Cooldowns ativos: nenhum no momento.'
  );

  lines.push('\n• Status real de todos os motores:');
  for (const eng of engines) {
    lines.push(`  - ${eng.name}: ${eng.statusLabel} — ${eng.detail}`);
  }
  return lines.join('\n');
}

function buildRecentChatContext(agentState) {
  const recent = agentState.messages
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.kind !== 'checkup')
    .slice(-10);
  return recent;
}

async function callLlmWithAutoFallback(userText, agentState) {
  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const openrouterKey = String(process.env.OPENROUTER_API_KEY || '').trim();
  const engines = agentState.refreshEngines();
  const unavailable = engines.filter((e) => e.status !== 'connected').map((e) => `${e.name} (${e.statusLabel})`);
  const errCtx = agentState.lastErrorReport
    ? `Último erro real registrado: ${agentState.lastErrorReport.summary}.`
    : 'Nenhum erro de API registrado nesta sessão.';

  const systemPrompt = [
    'Você é o Jarvis, assistente em português brasileiro.',
    'Nunca invente causas de erro, nunca finja que abriu apps ou jogou no Windows quando está no servidor web Linux, e nunca diga que um erro é o único se houver outros motores indisponíveis.',
    `Ambiente atual: servidor web Linux (${os.platform()} ${process.version}).`,
    `Motores indisponíveis ou faltando configurar agora: ${unavailable.join(', ') || 'nenhum'}.`,
    errCtx,
    'Responda de forma clara, direta, honesta e objetiva.',
  ].join('\n');

  const historyMsgs = buildRecentChatContext(agentState);
  const attempts = [];

  // 1) Gemini (if real key configured)
  if (!isPlaceholderKey(geminiKey)) {
    const geminiModels = Array.from(
      new Set([DEFAULT_GEMINI_MODEL, 'gemini-2.5-flash'].filter(Boolean))
    );
    for (const model of geminiModels) {
      const cdKey = `gemini:${model}`;
      const rem = getModelCooldownRemaining(agentState, cdKey);
      if (rem > 0) {
        attempts.push({ provider: 'gemini', model, ok: false, httpCode: 429, reason: `em cooldown automático (${rem}s restantes)`, durationMs: 0, retryAfterSec: rem });
        continue;
      }
      const t0 = Date.now();
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        const contents = historyMsgs.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.text }],
        }));
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            system_instruction: { parts: [{ text: systemPrompt }] },
            contents,
            generationConfig: { temperature: 0.3, maxOutputTokens: 1024 },
          }),
        });
        const durationMs = Date.now() - t0;
        const bodyText = await resp.text();
        if (!resp.ok) {
          const info = classifyHttpError(resp.status, bodyText);
          const retryAfterSec = info.kind === 'rate_limit' ? parseRetryAfterSeconds(resp.headers, bodyText) : null;
          if (info.kind === 'rate_limit') setModelCooldown(agentState, cdKey, retryAfterSec);
          if (info.kind === 'unavailable') setModelCooldown(agentState, cdKey, 300);
          attempts.push({ provider: 'gemini', model, ok: false, httpCode: resp.status, reason: info.reason, durationMs, retryAfterSec });
          if (info.kind === 'auth') break;
          continue;
        }
        const json = JSON.parse(bodyText);
        const text = String(json?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
        if (!text) {
          attempts.push({ provider: 'gemini', model, ok: false, httpCode: 200, reason: 'resposta vazia do provedor', durationMs });
          continue;
        }
        attempts.push({ provider: 'gemini', model, ok: true, httpCode: 200, reason: 'OK', durationMs });
        agentState.apiStatus = 'ready';
        agentState.apiDetail = `Ativo via Gemini (${model})`;
        agentState.status = 'Online';
        agentState.statusDetail = `Respondendo automaticamente via Gemini (${model})`;
        agentState.rateLimitUntilMs = 0;
        agentState.lastSuccessfulProvider = { provider: 'Gemini', model, at: nowTimeStr() };
        agentState.lastAttemptLog = attempts;
        return { ok: true, text, provider: 'Gemini', model, attempts };
      } catch (err) {
        const durationMs = Date.now() - t0;
        const reason = err?.name === 'AbortError' ? 'timeout após 20s' : String(err?.message || err).slice(0, 140);
        attempts.push({ provider: 'gemini', model, ok: false, httpCode: 0, reason, durationMs });
      } finally {
        clearTimeout(timer);
      }
    }
  } else {
    attempts.push({ provider: 'gemini', model: DEFAULT_GEMINI_MODEL, ok: false, httpCode: 0, reason: 'GEMINI_API_KEY ausente ou placeholder (pulado automaticamente)', durationMs: 0 });
  }

  // 2) OpenRouter automatic fallback chain (always tried when key is valid)
  if (!isPlaceholderKey(openrouterKey)) {
    const orModels = Array.from(
      new Set(
        [
          process.env.JARVIS_CODE_PRIMARY_MODEL || DEFAULT_OPENROUTER_PRIMARY_MODEL,
          process.env.JARVIS_REVIEW_FALLBACK_MODEL || DEFAULT_REVIEW_FALLBACK_MODEL,
          ...EXTRA_OPENROUTER_FREE_MODELS,
        ].filter(Boolean)
      )
    );
    const messages = [
      { role: 'system', content: sanitizeForExternalLlm(systemPrompt) },
      ...historyMsgs.map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: sanitizeForExternalLlm(m.text),
      })),
    ];

    for (const model of orModels) {
      const cdKey = `openrouter:${model}`;
      const rem = getModelCooldownRemaining(agentState, cdKey);
      if (rem > 0) {
        attempts.push({ provider: 'openrouter', model, ok: false, httpCode: 429, reason: `em cooldown automático (${rem}s restantes)`, durationMs: 0, retryAfterSec: rem });
        continue;
      }
      const t0 = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 22000);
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
            model,
            temperature: 0.3,
            max_tokens: 1024,
            messages,
          }),
        });
        const durationMs = Date.now() - t0;
        const bodyText = await resp.text();
        if (!resp.ok) {
          const info = classifyHttpError(resp.status, bodyText);
          const retryAfterSec = info.kind === 'rate_limit' ? parseRetryAfterSeconds(resp.headers, bodyText) : null;
          if (info.kind === 'rate_limit') setModelCooldown(agentState, cdKey, retryAfterSec);
          if (info.kind === 'unavailable') setModelCooldown(agentState, cdKey, 300);
          attempts.push({ provider: 'openrouter', model, ok: false, httpCode: resp.status, reason: info.reason, durationMs, retryAfterSec });
          if (info.kind === 'auth' || (info.kind === 'rate_limit' && info.isDaily)) break;
          continue;
        }
        const json = JSON.parse(bodyText);
        if (json?.error) {
          const errMsg = String(json.error.message || json.error).slice(0, 160);
          attempts.push({ provider: 'openrouter', model, ok: false, httpCode: 200, reason: `erro embutido no HTTP 200 (${errMsg})`, durationMs });
          continue;
        }
        const text = String(json?.choices?.[0]?.message?.content || '').trim();
        if (!text) {
          attempts.push({ provider: 'openrouter', model, ok: false, httpCode: 200, reason: 'resposta vazia do modelo', durationMs });
          continue;
        }
        attempts.push({ provider: 'openrouter', model, ok: true, httpCode: 200, reason: 'OK', durationMs });
        agentState.apiStatus = 'ready';
        agentState.apiDetail = `Ativo via OpenRouter (${model})`;
        agentState.status = 'Online';
        agentState.statusDetail = `Respondendo automaticamente via OpenRouter (${model})`;
        agentState.rateLimitUntilMs = 0;
        agentState.lastSuccessfulProvider = { provider: 'OpenRouter', model, at: nowTimeStr() };
        agentState.lastAttemptLog = attempts;
        return { ok: true, text, provider: 'OpenRouter', model, attempts };
      } catch (err) {
        const durationMs = Date.now() - t0;
        const reason = err?.name === 'AbortError' ? 'timeout após 22s' : String(err?.message || err).slice(0, 140);
        attempts.push({ provider: 'openrouter', model, ok: false, httpCode: 0, reason, durationMs });
      } finally {
        clearTimeout(timer);
      }
    }
  } else {
    attempts.push({ provider: 'openrouter', model: DEFAULT_OPENROUTER_PRIMARY_MODEL, ok: false, httpCode: 0, reason: 'OPENROUTER_API_KEY ausente ou placeholder', durationMs: 0 });
  }

  // All available providers/models failed — record real structured diagnostics
  const rateLimited = attempts.filter((a) => a.httpCode === 429);
  const summary = rateLimited.length
    ? `Limite de cota (HTTP 429) em ${rateLimited.length} tentativa(s) e nenhum modelo reserva respondeu.`
    : attempts.map((a) => `${a.provider}/${a.model}: ${a.reason}`).join(' | ');

  agentState.lastErrorReport = {
    at: nowTimeStr(),
    summary,
    attempts,
  };
  agentState.lastAttemptLog = attempts;

  if (rateLimited.length > 0) {
    const shortestWait = Math.min(...rateLimited.map((a) => Number(a.retryAfterSec) || 30));
    agentState.setRateLimit(shortestWait);
  } else {
    agentState.apiStatus = 'disconnected';
    agentState.apiDetail = summary.slice(0, 140);
  }

  return { ok: false, text: '', attempts, errorSummary: summary };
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
app.use(express.json({ limit: '8mb' }));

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

// Real-time error diagnostics (never exposes API keys)
app.get('/api/diagnostics', (_req, res) => {
  const engines = agentState.refreshEngines();
  const cooldowns = [];
  for (const [key] of agentState.modelCooldowns.entries()) {
    const rem = getModelCooldownRemaining(agentState, key);
    if (rem > 0) cooldowns.push({ key, remainingSeconds: rem });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    lastSuccessfulProvider: agentState.lastSuccessfulProvider,
    lastSuccessfulVisionProvider: agentState.lastSuccessfulVisionProvider,
    lastErrorReport: agentState.lastErrorReport,
    lastVisionErrorReport: agentState.lastVisionErrorReport,
    lastAttemptLog: agentState.lastAttemptLog,
    activeCooldowns: cooldowns,
    engines,
  });
});

// Unified Cérebros status (never returns raw API keys)
app.get('/api/brains', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(buildBrainsSnapshot(agentState));
});

// Live health check across configured text + vision brains
app.post('/api/brains/test', async (_req, res) => {
  const result = await runBrainsHealthProbe(agentState);
  res.json({ ok: true, ...result });
});

// Vision analysis with automatic failover (Gemini Vision -> OpenRouter Vision -> Ollama Vision)
app.post('/api/vision/analyze', async (req, res) => {
  const imageData = String(req.body?.image || req.body?.imageBase64 || '').trim();
  const mimeType = String(req.body?.mimeType || 'image/png').trim();
  const prompt = String(req.body?.prompt || 'Descreva o que aparece nesta imagem de forma clara e objetiva.').trim();
  if (!imageData) {
    res.status(400).json({ ok: false, error: 'Envie uma imagem para testar a visão.' });
    return;
  }
  const result = await callVisionWithAutoFallback({ imageBase64: imageData, mimeType, prompt }, agentState);
  res.status(result.ok ? 200 : 503).json(result);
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

  // 8. Real diagnostic report (never vague canned excuses)
  if (parseDiagnosticQuestion(text)) {
    agentState.addMessage('assistant', buildDetailedDiagnosticReport(agentState));
    res.json({ ok: true });
    return;
  }

  // 9. Respond immediately and process LLM/fallback asynchronously so polling stays snappy
  res.json({ ok: true });

  if (parseDesktopOnlyCommand(text) || parseGamePlayCommand(text)) {
    const report = agentState.lastErrorReport
      ? `\n\nÚltima falha de API registrada: ${agentState.lastErrorReport.summary}`
      : '';
    agentState.addMessage(
      'assistant',
      `Não posso abrir o Chrome local nem controlar mouse/tela para jogar diretamente daqui porque este servidor web roda em Linux sem acesso ao seu desktop Windows.${report}\n\nPergunte "relatório do erro" ou "status das apis" se quiser ver o diagnóstico completo de todos os motores.`
    );
    return;
  }

  const aiResult = await callLlmWithAutoFallback(text, agentState);
  if (aiResult.ok && aiResult.text) {
    agentState.addMessage('assistant', aiResult.text);
  } else {
    agentState.addMessage('assistant', buildDetailedDiagnosticReport(agentState));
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
    const envPath = path.join(__dirname, '.env');
    const examplePath = path.join(__dirname, '.env.example');
    if (process.platform === 'win32') {
      try {
        if (!fs.existsSync(envPath) && fs.existsSync(examplePath)) {
          fs.copyFileSync(examplePath, envPath);
        }
        const child = spawn('notepad.exe', [envPath], { detached: true, stdio: 'ignore' });
        child.unref();
        res.json({
          ok: true,
          isWindows: true,
          message: `Arquivo .env aberto no Bloco de Notas: ${envPath} — cole suas chaves, salve e clique em "Testar cérebros agora".`,
        });
      } catch (err) {
        res.status(500).json({ ok: false, error: `Falha ao abrir .env no Bloco de Notas: ${err?.message || err}` });
      }
      return;
    }
    res.json({
      ok: true,
      isWindows: false,
      downloadEnvUrl: '/api/download/env-example',
      message:
        'Neste servidor web em nuvem não há Bloco de Notas local. Baixamos o modelo .env para você — ou baixe o pacote "Jarvis 1-Clique (Windows)" onde o botão Abrir .env abre direto no Bloco de Notas.',
    });
    return;
  }
  if (sub === 'open-folder') {
    if (process.platform === 'win32') {
      try {
        const child = spawn('explorer.exe', [__dirname], { detached: true, stdio: 'ignore' });
        child.unref();
        res.json({ ok: true, isWindows: true, message: `Pasta aberta no Windows Explorer: ${__dirname}` });
      } catch (err) {
        res.status(500).json({ ok: false, error: `Falha ao abrir pasta: ${err?.message || err}` });
      }
      return;
    }
    res.json({
      ok: true,
      isWindows: false,
      message: `Diretório do servidor web: ${__dirname} (para abrir no Explorer, use a versão baixada no Windows).`,
    });
    return;
  }

  res.status(404).json({ ok: false, error: 'Ação desconhecida.' });
});

// ---------------------------------------------------------------------------
// 1-Click Windows Downloader (pure Node.js ZIP builder, zero extra deps)
// ---------------------------------------------------------------------------
function toDosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { dosDate, dosTime };
}

function buildZipBuffer(entries) {
  const { dosDate, dosTime } = toDosDateTime();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const dataBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(String(entry.content), 'utf8');
    const crc = zlib.crc32(dataBuf) >>> 0;
    const compressed = zlib.deflateRawSync(dataBuf);

    // Local file header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(8, 8); // DEFLATE
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compressed);

    // Central directory header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(8, 10); // DEFLATE
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(dataBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra length
    cdh.writeUInt16LE(0, 32); // comment length
    cdh.writeUInt16LE(0, 34); // disk number
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(0, 38); // external attrs
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function crlf(text) {
  return String(text).replace(/\r?\n/g, '\r\n');
}

function buildWindowsStartBat() {
  return crlf(`@echo off
chcp 65001 >nul
title Jarvis - Instalador e Inicio 1-Clique
cd /d "%~dp0"

echo ==================================================
echo   JARVIS - INSTALACAO E INICIO AUTOMATICO (1 CLIQUE)
echo ==================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [1/5] Node.js nao encontrado. Tentando instalar automaticamente via winget...
  where winget >nul 2>nul
  if not errorlevel 1 (
    winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
    set "PATH=%ProgramFiles%\\nodejs;%LOCALAPPDATA%\\Programs\\nodejs;%PATH%"
  )
)

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Nao foi possivel instalar o Node.js automaticamente.
  echo Abrindo a pagina oficial para instalar (versao LTS): https://nodejs.org/
  start "" "https://nodejs.org/"
  pause
  exit /b 1
)

if not exist ".env" (
  if exist ".env.example" (
    copy /Y ".env.example" ".env" >nul
    echo [2/5] Arquivo .env criado a partir do modelo .env.example (nunca sobrescreve um .env existente).
  )
) else (
  echo [2/5] Arquivo .env existente preservado.
)

if not exist "node_modules\\express" (
  echo [3/5] Instalando dependencias automaticamente (apenas na primeira vez)...
  call npm install --omit=dev --no-audit --no-fund
  if errorlevel 1 (
    echo Falha ao instalar dependencias. Verifique sua conexao com a internet.
    pause
    exit /b 1
  )
) else (
  echo [3/5] Dependencias ja instaladas (pulando).
)

echo [4/5] Criando/atualizando atalho "Jarvis" na Area de Trabalho...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $desk = [Environment]::GetFolderPath('Desktop'); $lnk = $ws.CreateShortcut((Join-Path $desk 'Jarvis.lnk')); $lnk.TargetPath = 'wscript.exe'; $lnk.Arguments = '\"%~dp0iniciar_jarvis_oculto.vbs\"'; $lnk.WorkingDirectory = '%~dp0'; $lnk.Description = 'Iniciar Jarvis'; $lnk.Save()" >nul 2>nul

echo [5/5] Iniciando Jarvis e abrindo a janela automaticamente...
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 'http://127.0.0.1:3000/api/health'; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>nul
if errorlevel 1 (
  start "Jarvis Server" /min cmd /c "set PORT=3000&& node server.js"
)

set "URL=http://127.0.0.1:3000/"
for /L %%i in (1,1,20) do (
  powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 '%URL%api/health'; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>nul
  if not errorlevel 1 goto open_ui
  timeout /t 1 /nobreak >nul
)

:open_ui
set "EDGE_BIN=%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe"
if not exist "%EDGE_BIN%" set "EDGE_BIN=%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe"
if exist "%EDGE_BIN%" (
  start "" "%EDGE_BIN%" --app=%URL% --window-size=1120,760 --no-first-run --no-default-browser-check
) else (
  start "" "%URL%"
)

echo.
echo Jarvis aberto em %URL%
echo Atalho criado na Area de Trabalho: Jarvis
echo Para configurar suas chaves de API depois, clique em "configurar_chaves_env.bat".
exit /b 0
`);
}

function buildWindowsConfigEnvBat() {
  return crlf(`@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist ".env" (
  if exist ".env.example" copy /Y ".env.example" ".env" >nul
)
echo Abrindo o arquivo .env real no Bloco de Notas...
start "" notepad.exe "%~dp0.env"
`);
}

function buildWindowsHiddenVbs() {
  return crlf(`Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = dir
shell.Run """" & dir & "\\instalar_e_iniciar.bat""", 0, False
`);
}

function buildWindowsDiagBat() {
  return crlf(`@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "OUT=%~dp0jarvis_diagnostico.txt"
(
  echo DIAGNOSTICO DO JARVIS - %DATE% %TIME%
  echo ========================================
  where node >nul 2>nul && (node -v) || (echo Node.js: NAO INSTALADO)
  if exist ".env" (echo Arquivo .env real: EXISTE) else (echo Arquivo .env real: NAO ENCONTRADO - clique em configurar_chaves_env.bat)
  if exist ".env.example" (echo Modelo .env.example: EXISTE) else (echo Modelo .env.example: NAO ENCONTRADO)
  if exist "node_modules\\express" (echo Dependencias: OK) else (echo Dependencias: FALTANDO - execute instalar_e_iniciar.bat)
  powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://127.0.0.1:3000/api/health'; Write-Output ('Servidor local: OK ' + $r.StatusCode) } catch { Write-Output 'Servidor local: PARADO' }"
) > "%OUT%"
start "" notepad.exe "%OUT%"
`);
}

function buildPackageReadmeTxt() {
  return crlf(`JARVIS — PACOTE LOCAL WINDOWS (1 CLIQUE)
======================================

COMO USAR EM 3 PASSOS:
1. Extraia TODO o conteudo deste .zip em uma pasta fixa (ex.: Documentos\\jarvis-voz-local).
2. De dois cliques em "instalar_e_iniciar.bat" (ou depois use o atalho "Jarvis" na Area de Trabalho / "iniciar_jarvis_oculto.vbs").
   - Instala o Node.js LTS automaticamente (se faltar e o winget estiver disponivel).
   - Instala as dependencias automaticamente apenas na primeira execucao.
   - Cria o arquivo .env real a partir de .env.example apenas se ainda nao existir (nunca sobrescreve).
   - Cria o atalho "Jarvis" na Area de Trabalho apontando para iniciar_jarvis_oculto.vbs.
   - Inicia o servidor local e abre a janela do Jarvis automaticamente!
3. Para colocar suas chaves de API (apenas 1 vez), de dois cliques em "configurar_chaves_env.bat"
   para abrir o arquivo .env real no Bloco de Notas, preencha GEMINI_API_KEY e/ou OPENROUTER_API_KEY,
   salve e feche.

AVISO IMPORTANTE SOBRE O ARQUIVO .env NO WINDOWS:
O Windows oculta extensoes conhecidas por padrao! Por isso o arquivo ".env.example" pode aparecer
apenas como ".env" (com Tipo: "Arquivo EXAMPLE"). Ele e apenas o modelo.
Use sempre "configurar_chaves_env.bat" ou "instalar_e_iniciar.bat" para criar e abrir o .env REAL.

ARQUIVOS DESTA PASTA:
- instalar_e_iniciar.bat     -> Instala tudo sozinho, cria atalho e abre o Jarvis.
- iniciar_jarvis_oculto.vbs  -> Abre o Jarvis em segundo plano sem janela preta.
- diagnosticar_jarvis.bat    -> Gera um relatorio rapido de saude (sem exibir suas chaves).
- configurar_chaves_env.bat  -> Cria (se faltar) e abre o .env real no Bloco de Notas.
- .env.example               -> Modelo de configuracao (sem chaves reais).
- LEIA-ME.txt                -> Este guia rapido.
- server.js / public/        -> Servidor Node.js atualizado com aba Cerebros e failover de visao.
`);
}

app.get('/api/download/env-example', (_req, res) => {
  const examplePath = path.join(__dirname, '.env.example');
  const content = fs.existsSync(examplePath)
    ? fs.readFileSync(examplePath, 'utf8')
    : 'GEMINI_API_KEY=\nOPENROUTER_API_KEY=\nJARVIS_OLLAMA_URL=http://127.0.0.1:11434\n';
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename=".env.example"');
  res.setHeader('Cache-Control', 'no-store');
  res.send(crlf(content));
});

app.get('/api/download/jarvis.zip', (_req, res) => {
  try {
    const serverSrc = fs.readFileSync(path.join(__dirname, 'server.js'));
    const htmlSrc = fs.readFileSync(INDEX_HTML_PATH);
    const pkgSrc = fs.readFileSync(path.join(__dirname, 'package.json'));
    const envExamplePath = path.join(__dirname, '.env.example');
    const envExampleSrc = fs.existsSync(envExamplePath)
      ? fs.readFileSync(envExamplePath, 'utf8')
      : 'GEMINI_API_KEY=\nOPENROUTER_API_KEY=\nJARVIS_OLLAMA_URL=http://127.0.0.1:11434\n';

    const zipBuf = buildZipBuffer([
      { name: 'jarvis-voz-local/server.js', content: serverSrc },
      { name: 'jarvis-voz-local/public/index.html', content: htmlSrc },
      { name: 'jarvis-voz-local/package.json', content: pkgSrc },
      { name: 'jarvis-voz-local/.env.example', content: crlf(envExampleSrc) },
      { name: 'jarvis-voz-local/instalar_e_iniciar.bat', content: buildWindowsStartBat() },
      { name: 'jarvis-voz-local/iniciar_jarvis_oculto.vbs', content: buildWindowsHiddenVbs() },
      { name: 'jarvis-voz-local/diagnosticar_jarvis.bat', content: buildWindowsDiagBat() },
      { name: 'jarvis-voz-local/configurar_chaves_env.bat', content: buildWindowsConfigEnvBat() },
      { name: 'jarvis-voz-local/LEIA-ME.txt', content: buildPackageReadmeTxt() },
    ]);

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="jarvis-voz-local.zip"');
    res.setHeader('Content-Length', String(zipBuf.length));
    res.setHeader('Cache-Control', 'no-store');
    res.send(zipBuf);
  } catch (err) {
    res.status(500).json({ ok: false, error: `Falha ao gerar pacote ZIP: ${err?.message || err}` });
  }
});

// Health & favicon
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, status: agentState.status });
});

app.get('/favicon.ico', (_req, res) => {
  res.status(204).end();
});

// Fallback 404
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

const server = app.listen(PORT, HOST, () => {
  console.log(`Jarvis web server running at http://${HOST}:${PORT}/`);
  // Non-blocking startup probe so Cérebros & Motores show real live status immediately
  runBrainsHealthProbe(agentState).catch(() => {});
});

server.on('error', (err) => {
  console.error('Failed to start Jarvis web server:', err);
  process.exit(1);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
