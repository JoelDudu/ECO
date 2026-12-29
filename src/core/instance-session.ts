import { NodeCache } from '@cacheable/node-cache';
import type {
  AnyMessageContent,
  CacheStore,
  WACallEvent,
  WAMessage,
  WAMessageKey,
} from '@whiskeysockets/baileys';
import {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidBroadcast,
  isJidGroup,
  isJidStatusBroadcast,
  makeCacheableSignalKeyStore,
  makeWASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { logger } from '../config/logger';
import {
  getInstanceMetadata,
  saveInstanceMetadata,
  useSQLiteAuthState,
} from '../database/sqlite-auth-state';
import { getQueue } from '../queue';
import { RateLimiter } from '../queue/rate-limiter';
import type {
  BaileysSocket,
  ChatMessage,
  ChatSummary,
  ConnectionStatus,
  InstanceSettings,
  InstanceState,
  StoredMessage,
  WebhookConfig,
  WebhookEvent,
} from '../types';

const RECONNECT_DELAYS_MS = [1_000, 5_000, 30_000, 300_000]; // 1s, 5s, 30s, 5min

/** Mapa de extensões de arquivo para MIME types usados no WhatsApp. */
const MIME_MAP: Record<string, string> = {
  // Documentos
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
  rar: 'application/x-rar-compressed',
  // Imagens
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  // Vídeo
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  // Áudio
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
};

/** Infere o MIME type a partir da extensão da URL. */
function inferMimeType(url: string): string {
  try {
    const ext = new URL(url).pathname.split('.').pop()?.toLowerCase() ?? '';
    return MIME_MAP[ext] ?? 'application/octet-stream';
  } catch {
    return 'application/octet-stream';
  }
}

/** Infere o nome do arquivo a partir da URL e do MIME type. */
function inferFileName(url: string, mime: string): string {
  try {
    const pathname = new URL(url).pathname;
    const name = pathname.split('/').pop()?.split('?')[0] ?? '';
    if (name?.includes('.')) return decodeURIComponent(name);
    // Sem extensão na URL: usa MIME para criar nome genérico
    const ext = Object.entries(MIME_MAP).find(([, m]) => m === mime)?.[0] ?? 'bin';
    return `arquivo.${ext}`;
  } catch {
    return 'arquivo';
  }
}

/**
 * Intercepta logs ruidosos do console gerados diretamente pela libsignal (Bad MAC temporário).
 * Durante o ciclo de reconexão ou pareamento, mensagens enviadas com chave anterior
 * falham no primeiro pacote, mas o Baileys gerencia o retry e renegociação de chaves em background.
 */
let isLibsignalSuppressed = false;
function setupLibsignalFilter(): void {
  if (isLibsignalSuppressed) return;
  isLibsignalSuppressed = true;

  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    const first =
      typeof args[0] === 'string'
        ? args[0]
        : args[0] instanceof Error
          ? args[0].message
          : String(args[0] ?? '');

    if (
      first.includes('Failed to decrypt message with any known session') ||
      first.includes('Session error:Error: Bad MAC') ||
      first.includes('Bad MAC Error: Bad MAC')
    ) {
      logger.debug(
        { context: 'libsignal' },
        'Handshake do Signal Protocol com chave anterior; Baileys solicitará retry automaticamente.',
      );
      return;
    }
    originalConsoleError(...args);
  };
}

/**
 * Extrai o texto legível e o tipo de mídia de uma mensagem WAMessage.
 */
function extractMessageText(msg: WAMessage): { text: string; mediaType?: string } {
  const m = msg.message;
  if (!m) return { text: '' };

  if (m.conversation) return { text: m.conversation };
  if (m.extendedTextMessage?.text) return { text: m.extendedTextMessage.text };
  if (m.imageMessage) return { text: m.imageMessage.caption || '📷 Foto', mediaType: 'image' };
  if (m.videoMessage) return { text: m.videoMessage.caption || '🎥 Vídeo', mediaType: 'video' };
  if (m.audioMessage) return { text: '🎵 Áudio', mediaType: 'audio' };
  if (m.documentMessage)
    return {
      text: m.documentMessage.fileName || m.documentMessage.caption || '📄 Documento',
      mediaType: 'document',
    };
  if (m.stickerMessage) return { text: '🏷️ Figurinha', mediaType: 'sticker' };
  if (m.buttonsResponseMessage?.selectedDisplayText)
    return { text: m.buttonsResponseMessage.selectedDisplayText };
  if (m.listResponseMessage?.title) return { text: m.listResponseMessage.title };
  return { text: '' };
}

/**
 * Gerencia o ciclo de vida completo de uma sessão WhatsApp isolada.
 * Cada instância possui seu próprio socket Baileys, banco SQLite e configuração de webhook.
 */
export class InstanceSession {
  readonly name: string;
  readonly createdAt: Date;

  private socket: BaileysSocket | null = null;
  private clearAuth: (() => void) | null = null;
  private closeAuthDb: (() => void) | null = null;
  private saveCreds: (() => Promise<void>) | null = null;

  private _status: ConnectionStatus = 'close';
  private _phone: string | null = null;
  private _qrCode: string | null = null;
  private _qrRaw: string | null = null;
  private _connectedAt: Date | null = null;
  private _webhook: WebhookConfig | null = null;
  private _settings: InstanceSettings = {
    rejectCalls: false,
    ignoreGroups: false,
    alwaysOnline: false,
    autoRead: false,
  };
  private _isDisconnecting = false;
  private _reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;

  /**
   * Cache de contadores de retry do Signal Protocol (E2EE).
   * Previne loops infinitos de re-tentativa quando uma mensagem não pode ser
   * descriptografada (Bad MAC). Persiste entre reconexões da mesma instância.
   */
  private readonly msgRetryCounterCache: CacheStore;

  /** Rate limiter anti-ban — 1 por instância para isolamento */
  private readonly rateLimiter: RateLimiter;

  /** Store em memória para lookup de mensagens (necessário para reações e replies) */
  private messageStore = new Map<string, StoredMessage>();

  /** Mensagens recentes do chat (armazenadas em memória para o Live Chat do Dashboard) */
  private chatMessages: ChatMessage[] = [];

  /** Listeners SSE para streaming de status em tempo real para o Dashboard */
  private sseClients = new Set<(data: string) => void>();

  constructor(name: string) {
    setupLibsignalFilter();
    this.name = name;
    this.createdAt = new Date();
    this.rateLimiter = new RateLimiter(name);
    // NodeCache adaptado ao contrato CacheStore do Baileys (Signal Protocol E2EE)
    // TTL de 1h (3600s) alinhado ao DEFAULT_CACHE_TTLS.MSG_RETRY do Baileys
    const _nc = new NodeCache({ stdTTL: 3600, useClones: false });
    this.msgRetryCounterCache = {
      get: <T>(key: string): T | undefined => _nc.get(key) as T | undefined,
      set: <T>(key: string, value: T): void => {
        _nc.set(key, value);
      },
      del: (key: string): void => {
        _nc.del(key);
      },
      flushAll: (): void => {
        _nc.flushAll();
      },
    };
  }

  // ── Getters públicos ────────────────────────────────────────────────────────

  get status(): ConnectionStatus {
    return this._status;
  }
  get phone(): string | null {
    return this._phone;
  }
  get qrCode(): string | null {
    return this._qrCode;
  }
  get qrRaw(): string | null {
    return this._qrRaw;
  }
  get webhook(): WebhookConfig | null {
    return this._webhook;
  }
  get settings(): InstanceSettings {
    return this._settings;
  }
  get isConnected(): boolean {
    return this._status === 'open' && this.socket !== null;
  }
  get rateLimiterMetrics() {
    return this.rateLimiter.getMetrics();
  }

  /** Retorna o estado completo da instância para a API REST */
  toState(): InstanceState {
    return {
      name: this.name,
      status: this._status,
      phone: this._phone,
      webhook: this._webhook,
      settings: this._settings,
      createdAt: this.createdAt.toISOString(),
      connectedAt: this._connectedAt?.toISOString() ?? null,
    };
  }

  // ── Conexão ─────────────────────────────────────────────────────────────────

  /**
   * Inicia ou reconecta o socket Baileys para esta instância.
   * Ao reiniciar o servidor, restaura a sessão do SQLite sem pedir novo QR Code.
   */
  async connect(webhook?: WebhookConfig, settings?: InstanceSettings): Promise<void> {
    if (this._isDisconnecting) return;
    if (this._status === 'open' && this.socket) return;
    if (this._status === 'connecting' && this.socket) return;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._reconnectAttempt = 0;

    if (this.socket) {
      const oldSocket = this.socket;
      this.socket = null;
      try {
        oldSocket.ev.removeAllListeners('connection.update');
        oldSocket.end(undefined);
      } catch {
        // Silencia erro ao encerrar socket prévio
      }
    }

    if (webhook) {
      this._webhook = webhook;
      saveInstanceMetadata(this.name, 'webhook', webhook);
    } else if (!this._webhook) {
      const savedWebhook = getInstanceMetadata<WebhookConfig>(this.name, 'webhook');
      if (savedWebhook) {
        this._webhook = savedWebhook;
      }
    }

    if (settings) {
      this._settings = { ...this._settings, ...settings };
      saveInstanceMetadata(this.name, 'settings', this._settings);
    } else {
      const savedSettings = getInstanceMetadata<InstanceSettings>(this.name, 'settings');
      if (savedSettings) {
        this._settings = { ...this._settings, ...savedSettings };
      }
    }

    if (this.closeAuthDb) {
      this.closeAuthDb();
      this.closeAuthDb = null;
    }

    const { state, saveCreds, clearAuth, closeDb } = await useSQLiteAuthState(this.name);
    this.saveCreds = saveCreds;
    this.clearAuth = clearAuth;
    this.closeAuthDb = closeDb;

    let version: [number, number, number] | undefined;
    try {
      const v = await fetchLatestBaileysVersion();
      version = v.version;
    } catch (err) {
      logger.warn(
        { instance: this.name, error: (err as Error).message },
        'Failed to fetch latest Baileys version from remote — using built-in default',
      );
    }

    const silentLogger = pino({ level: 'silent' });

    this.socket = makeWASocket({
      ...(version ? { version } : {}),
      logger: silentLogger,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      shouldIgnoreJid: (jid) => isJidStatusBroadcast(jid),
      // Cache compartilhado entre reconexões — previne Bad MAC por retry infinito
      msgRetryCounterCache: this.msgRetryCounterCache,
      keepAliveIntervalMs: 30_000,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, silentLogger),
      },
      getMessage: async (key: WAMessageKey) => {
        const stored = this.messageStore.get(key.id ?? '');
        return stored?.message ?? undefined;
      },
      browser: Browsers.ubuntu('Chrome'),
    });

    this.bindEvents();
    logger.info(
      { instance: this.name, version: version ?? 'default' },
      'Connecting to WhatsApp...',
    );
  }

  /**
   * Gera um Pairing Code de 8 dígitos como alternativa ao QR Code.
   * @param phoneNumber - Número no formato internacional (ex: "5511999999999")
   */
  async requestPairingCode(phoneNumber: string): Promise<string> {
    if (!this.socket) {
      throw new Error(`Instance '${this.name}' not initialized. Call connect() first.`);
    }
    const digits = phoneNumber.replace(/\D/g, '');
    const code = await this.socket.requestPairingCode(digits);
    logger.info({ instance: this.name, phoneNumber: digits }, 'Pairing code generated');
    return code;
  }

  /**
   * Desconecta graciosamente e opcionalmente limpa a sessão do banco.
   */
  async disconnect(clearSession = false): Promise<void> {
    this._isDisconnecting = true;
    this._status = 'close';
    this._reconnectAttempt = 0;
    this._qrCode = null;
    this._qrRaw = null;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.socket) {
      if (clearSession) {
        await this.socket.logout().catch(() => undefined);
      }
      this.socket.end(undefined);
      this.socket = null;
    }

    if (clearSession && this.clearAuth) {
      this.clearAuth();
      logger.info({ instance: this.name }, 'Session cleared from database');
    }

    if (this.closeAuthDb) {
      this.closeAuthDb();
      this.closeAuthDb = null;
    }

    this._isDisconnecting = false;
    this.broadcastSSE({ event: 'connection.update', status: 'close' });
    logger.info({ instance: this.name }, 'Instance disconnected');
  }

  // ── Envio de Mensagens ──────────────────────────────────────────────────────

  /** Envia uma mensagem de texto simples. */
  async sendText(jid: string, text: string): Promise<WAMessage | undefined> {
    this.assertConnected();
    await this.rateLimiter.waitForSlot();
    let result: WAMessage | undefined;
    try {
      result = await this.socket?.sendMessage(jid, { text });
    } catch (err) {
      const boom = err as { output?: { statusCode?: number }; data?: unknown; stack?: string };
      logger.error(
        {
          instance: this.name,
          jid,
          error: (err as Error).message,
          statusCode: boom?.output?.statusCode,
          data: boom?.data,
          stack: boom?.stack,
        },
        'Failed to send text message via Baileys',
      );
      throw err;
    }
    if (result?.key.id) {
      this.storeMessage(result);
      const chatMsg: ChatMessage = {
        id: result.key.id,
        remoteJid: jid,
        fromMe: true,
        pushName: 'Eu',
        text,
        mediaType: null,
        timestamp: Date.now(),
      };
      this.addChatMessage(chatMsg);
      this.broadcastSSE({ event: 'chat.message', instance: this.name, message: chatMsg });
    }
    return result;
  }

  /**
   * Envia uma mídia (imagem, vídeo, documento, sticker) a partir de uma URL.
   * Cada tipo tem seu payload tipado corretamente pelo Baileys.
   *
   * IMPORTANTE: a URL deve ser um link direto para o arquivo de mídia.
   * Links de plataformas de streaming (YouTube, Vimeo, etc.) NÃO são suportados
   * para o tipo 'video' — envie-os como mensagem de texto para gerar link preview.
   */
  async sendMedia(
    jid: string,
    options: {
      type: 'image' | 'video' | 'document' | 'sticker';
      url: string;
      caption?: string;
      filename?: string;
      mimetype?: string;
    },
  ): Promise<WAMessage | undefined> {
    this.assertConnected();

    // Bloqueia URLs de plataformas de streaming que não são arquivos diretos
    const STREAMING_HOSTS = [
      'youtube.com',
      'youtu.be',
      'vimeo.com',
      'dailymotion.com',
      'twitch.tv',
    ];
    const urlHost = (() => {
      try {
        return new URL(options.url).hostname.replace('www.', '');
      } catch {
        return '';
      }
    })();
    if (options.type === 'video' && STREAMING_HOSTS.some((h) => urlHost.endsWith(h))) {
      throw new Error(
        `URLs de streaming (${urlHost}) não são suportadas como tipo 'video'. Envie o link como mensagem de texto para gerar o link preview automático do WhatsApp.`,
      );
    }

    // Monta o payload correto por tipo — necessário pelo sistema de tipos discriminados do Baileys
    let content: AnyMessageContent;

    switch (options.type) {
      case 'image':
        content = {
          image: { url: options.url },
          ...(options.caption !== undefined && { caption: options.caption }),
        };
        break;
      case 'video':
        content = {
          video: { url: options.url },
          ...(options.caption !== undefined && { caption: options.caption }),
        };
        break;
      case 'document': {
        // Infere mimetype e nome do arquivo a partir da extensão da URL quando não informados
        const inferredMime = inferMimeType(options.url);
        const inferredName = inferFileName(options.url, inferredMime);
        content = {
          document: { url: options.url },
          fileName: options.filename ?? inferredName,
          mimetype: options.mimetype ?? inferredMime,
          ...(options.caption !== undefined && { caption: options.caption }),
        };
        break;
      }
      case 'sticker':
        content = { sticker: { url: options.url } };
        break;
    }

    await this.rateLimiter.waitForSlot();
    const result = await this.socket?.sendMessage(jid, content);
    if (result?.key.id) this.storeMessage(result);
    return result;
  }

  /**
   * Envia um áudio como Voice Note PTT (microfone azul).
   */
  async sendAudio(jid: string, url: string, ptt = true): Promise<WAMessage | undefined> {
    this.assertConnected();
    await this.rateLimiter.waitForSlot();
    const result = await this.socket?.sendMessage(jid, {
      audio: { url },
      mimetype: 'audio/mp4',
      ptt,
    });
    if (result?.key.id) this.storeMessage(result);
    return result;
  }

  /** Envia uma localização geográfica. */
  async sendLocation(
    jid: string,
    latitude: number,
    longitude: number,
    name?: string,
  ): Promise<WAMessage | undefined> {
    this.assertConnected();
    await this.rateLimiter.waitForSlot();
    const result = await this.socket?.sendMessage(jid, {
      location: { degreesLatitude: latitude, degreesLongitude: longitude, name: name ?? '' },
    });
    if (result?.key.id) this.storeMessage(result);
    return result;
  }

  /** Envia uma reação (emoji) a uma mensagem existente. */
  async sendReaction(
    jid: string,
    messageId: string,
    emoji: string,
  ): Promise<WAMessage | undefined> {
    this.assertConnected();
    const result = await this.socket?.sendMessage(jid, {
      react: { text: emoji, key: { id: messageId, remoteJid: jid } },
    });
    return result;
  }

  /** Marca mensagens como lidas. */
  async markAsRead(jid: string, messageIds: string[]): Promise<void> {
    this.assertConnected();
    await this.socket?.readMessages(
      messageIds.map((id) => ({ id, remoteJid: jid, fromMe: false })),
    );
  }

  /**
   * Resolve o JID correto do WhatsApp para um número de telefone.
   * Trata variações de 8/9 dígitos no Brasil automaticamente.
   */
  async resolveJid(phone: string): Promise<string> {
    this.assertConnected();
    let digits = phone.replace(/\D/g, '').replace(/@s\.whatsapp\.net/, '');

    if (!digits.startsWith('55') && (digits.length === 10 || digits.length === 11)) {
      digits = `55${digits}`;
    }

    if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
      const ddd = digits.slice(2, 4);
      const with9 = digits.length === 13 ? digits : `55${ddd}9${digits.slice(4)}`;
      const without9 = digits.length === 13 ? `55${ddd}${digits.slice(5)}` : digits;

      const candidates = [`${with9}@s.whatsapp.net`, `${without9}@s.whatsapp.net`] as const;
      try {
        const results = await this.socket?.onWhatsApp(candidates[0], candidates[1]);
        // Fix TS18048: results pode ser undefined
        const valid = (results ?? []).find((r) => r.exists);
        if (valid?.jid) return valid.jid;
        logger.warn(
          { instance: this.name, phone, candidates, resultsCount: (results ?? []).length },
          'onWhatsApp returned no existing JID — falling back to raw JID',
        );
      } catch (err) {
        const boom = err as { output?: { statusCode?: number }; data?: unknown };
        logger.warn(
          {
            instance: this.name,
            phone,
            candidates,
            error: (err as Error).message,
            statusCode: boom?.output?.statusCode,
            data: boom?.data,
          },
          'onWhatsApp lookup failed in resolveJid — falling back to raw JID',
        );
      }
    }

    return `${digits}@s.whatsapp.net`;
  }

  // ── Webhook ─────────────────────────────────────────────────────────────────

  /** Atualiza a configuração de webhook em tempo real sem reiniciar a instância. */
  setWebhook(config: WebhookConfig): void {
    this._webhook = config;
    saveInstanceMetadata(this.name, 'webhook', config);
    logger.info(
      { instance: this.name, url: config.url, enabled: config.enabled, events: config.events },
      'Webhook updated',
    );
  }

  // ── Configurações de Comportamento ──────────────────────────────────────────

  /** Atualiza as configurações de comportamento da instância em tempo real. */
  setSettings(config: Partial<InstanceSettings>): void {
    this._settings = { ...this._settings, ...config };
    saveInstanceMetadata(this.name, 'settings', this._settings);

    if (this._settings.alwaysOnline && this.isConnected) {
      void this.socket?.sendPresenceUpdate('available').catch(() => undefined);
    }

    logger.info({ instance: this.name, settings: this._settings }, 'Instance settings updated');
  }

  // ── SSE (Server-Sent Events) para Dashboard ──────────────────────────────────

  /** Registra um cliente SSE para streaming de eventos em tempo real. */
  addSSEClient(send: (data: string) => void): () => void {
    this.sseClients.add(send);
    send(JSON.stringify({ event: 'connection.update', status: this._status, phone: this._phone }));
    return () => this.sseClients.delete(send);
  }

  // ── Privados ────────────────────────────────────────────────────────────────

  private assertConnected(): void {
    if (!this.isConnected) {
      throw new Error(`Instance '${this.name}' is not connected (status: ${this._status})`);
    }
  }

  private storeMessage(msg: WAMessage): void {
    if (msg.key.id) {
      this.messageStore.set(msg.key.id, {
        key: msg.key,
        message: msg.message,
        timestamp: Date.now(),
      });
      if (this.messageStore.size > 500) {
        const firstKey = this.messageStore.keys().next().value;
        if (firstKey) this.messageStore.delete(firstKey);
      }
    }
  }

  private broadcastSSE(data: Record<string, unknown>): void {
    const payload = JSON.stringify(data);
    for (const send of this.sseClients) {
      try {
        send(payload);
      } catch {
        /* cliente desconectado */
      }
    }
  }

  // ── Live Chat (Dashboard) ───────────────────────────────────────────────────

  /** Adiciona uma mensagem ao histórico recente do chat */
  addChatMessage(chatMsg: ChatMessage): void {
    this.chatMessages.push(chatMsg);
    if (this.chatMessages.length > 1000) {
      this.chatMessages.shift();
    }
  }

  /** Retorna a lista resumida de conversas recentes */
  getRecentChats(): ChatSummary[] {
    const map = new Map<string, { lastMsg: ChatMessage; name: string }>();

    for (const msg of this.chatMessages) {
      const jid = msg.remoteJid;
      const existing = map.get(jid);
      let name = existing?.name;
      if (!name && msg.pushName && !msg.fromMe) name = msg.pushName;
      if (!name) {
        const phone = jid.split('@')[0] ?? jid;
        name = phone.length > 8 ? `+${phone}` : jid;
      }

      map.set(jid, { lastMsg: msg, name });
    }

    const chats: ChatSummary[] = [];
    for (const [jid, data] of map.entries()) {
      chats.push({
        jid,
        name: data.name,
        lastMessage: data.lastMsg.text,
        timestamp: data.lastMsg.timestamp,
      });
    }

    return chats.sort((a, b) => b.timestamp - a.timestamp);
  }

  /** Retorna as mensagens de uma conversa específica */
  getChatMessages(jid: string): ChatMessage[] {
    return this.chatMessages
      .filter((m) => m.remoteJid === jid)
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  /** Vincula todos os eventos do socket Baileys ao ciclo de vida da instância. */
  private bindEvents(): void {
    if (!this.socket) return;
    const currentSocket = this.socket;

    currentSocket.ev.on('creds.update', async () => {
      if (this.saveCreds) await this.saveCreds();
    });

    currentSocket.ev.on('connection.update', async (update) => {
      if (this.socket !== currentSocket) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this._qrRaw = qr;
        this._qrCode = await QRCode.toDataURL(qr);
        this._status = 'connecting';
        this.broadcastSSE({ event: 'qr.update', qr: this._qrCode, instance: this.name });
        logger.info({ instance: this.name }, 'QR Code generated — waiting for scan');
        await this.dispatchWebhook('qrcode.updated', { qr: this._qrCode, raw: qr });
      }

      if (connection === 'open') {
        this._status = 'open';
        this._qrCode = null;
        this._qrRaw = null;
        this._reconnectAttempt = 0;
        this._connectedAt = new Date();
        this._phone = this.socket?.user?.id?.split(':')[0] ?? null;
        this.broadcastSSE({ event: 'connection.update', status: 'open', phone: this._phone });
        logger.info({ instance: this.name, phone: this._phone }, '✅ WhatsApp connected');

        // Sincroniza pre-keys Signal com o servidor do WhatsApp.
        // Essencial após QR Code pairing — previne "Bad MAC" em mensagens recebidas.
        if (typeof this.socket?.uploadPreKeysToServerIfRequired === 'function') {
          this.socket
            .uploadPreKeysToServerIfRequired()
            .then(() =>
              logger.info({ instance: this.name }, '🔑 Signal pre-keys synced with WhatsApp'),
            )
            .catch((err: Error) =>
              logger.warn(
                { instance: this.name, error: err.message },
                'Failed to upload pre-keys (non-fatal)',
              ),
            );
        }

        await this.dispatchWebhook('connection.open', { phone: this._phone });

        if (this._settings.alwaysOnline) {
          void this.socket?.sendPresenceUpdate('available').catch(() => undefined);
        }
      }

      if (connection === 'close') {
        const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output
          ?.statusCode;
        const isReplaced = statusCode === DisconnectReason.connectionReplaced;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const shouldReconnect = !isLoggedOut && !isReplaced;

        this._status = 'close';
        this._qrCode = null;
        this._qrRaw = null;
        this.broadcastSSE({ event: 'connection.update', status: 'close', statusCode });

        if (shouldReconnect && !this._isDisconnecting) {
          let delay: number;

          if (statusCode === DisconnectReason.restartRequired) {
            // Handshake pós-leitura de QR Code ou rotação de chaves — reconexão imediata
            delay = 500;
            this._reconnectAttempt = 0;
            logger.info(
              { instance: this.name },
              'Restart required by WhatsApp — completing handshake immediately',
            );
          } else if (this._phone) {
            delay =
              RECONNECT_DELAYS_MS[
                Math.min(this._reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)
              ] ?? 300_000;
            this._reconnectAttempt++;
          } else {
            delay = 5_000;
            this._reconnectAttempt++;
          }

          logger.warn(
            { instance: this.name, attempt: this._reconnectAttempt, delayMs: delay, statusCode },
            `Connection closed. Reconnecting in ${delay / 1000}s...`,
          );
          if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => void this.connect(), delay);
        } else if (isLoggedOut) {
          logger.warn({ instance: this.name }, 'Logged out — session cleared');
          if (this.clearAuth) this.clearAuth();
          await this.dispatchWebhook('connection.logout', {});
        } else if (isReplaced) {
          logger.warn(
            { instance: this.name },
            'Connection replaced: another session connected to this WhatsApp account. Pausing auto-reconnect to avoid session conflict and ban.',
          );
          await this.dispatchWebhook('connection.replaced', {
            message: 'Another session connected to this WhatsApp account.',
          });
        }
      }
    });

    currentSocket.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        if (!msg.message) continue;
        const msgType = Object.keys(msg.message)[0] ?? '';
        if (
          [
            'protocolMessage',
            'senderKeyDistributionMessage',
            'keyTransparencyUpdateMessage',
          ].includes(msgType)
        )
          continue;
        if (isJidBroadcast(msg.key.remoteJid ?? '')) continue;

        const remoteJid = msg.key.remoteJid ?? '';
        const isGroup = isJidGroup(remoteJid);

        // Ignora grupos se configurado
        if (this._settings.ignoreGroups && isGroup) {
          continue;
        }

        // Marca mensagem recebida como lida automaticamente se configurado
        if (this._settings.autoRead && !msg.key.fromMe && msg.key.id) {
          try {
            await currentSocket.readMessages([msg.key]);
          } catch {
            // Silencia caso socket esteja ocupado
          }
        }

        this.storeMessage(msg);

        // Registra mensagem no Live Chat
        const content = extractMessageText(msg);
        const chatMsg: ChatMessage = {
          id: msg.key.id || Math.random().toString(),
          remoteJid,
          fromMe: Boolean(msg.key.fromMe),
          pushName: msg.pushName || null,
          text: content.text,
          mediaType: content.mediaType || null,
          timestamp:
            typeof msg.messageTimestamp === 'number' ? msg.messageTimestamp * 1000 : Date.now(),
        };
        this.addChatMessage(chatMsg);
        this.broadcastSSE({ event: 'chat.message', instance: this.name, message: chatMsg });

        await this.dispatchWebhook('message.received', {
          key: msg.key,
          message: msg.message,
          pushName: msg.pushName,
          isGroup,
          timestamp: msg.messageTimestamp,
        });
      }
    });

    currentSocket.ev.on('call', async (calls: WACallEvent[]) => {
      if (this.socket !== currentSocket) return;

      for (const call of calls) {
        if (call.status === 'offer') {
          await this.dispatchWebhook('call.received', call);

          if (this._settings.rejectCalls) {
            try {
              await currentSocket.rejectCall(call.id, call.from);
              logger.info({ instance: this.name, from: call.from }, 'Call rejected automatically');

              if (this._settings.callRejectMessage) {
                const target = call.from.includes('@') ? call.from : `${call.from}@s.whatsapp.net`;
                await this.sendText(target, this._settings.callRejectMessage);
              }
            } catch (err) {
              logger.warn(
                { instance: this.name, from: call.from, error: (err as Error).message },
                'Failed to reject call',
              );
            }
          }
        }
      }
    });

    currentSocket.ev.on('messages.update', async (updates) => {
      for (const update of updates) {
        if (update.update.status !== undefined) {
          await this.dispatchWebhook('message.status', {
            key: update.key,
            status: update.update.status,
          });
        }
      }
    });
  }

  /**
   * Enfileira um evento de webhook para despacho com retentativas automáticas.
   * O queue driver (memory/redis) garante entrega confiável ao sistema do cliente.
   */
  private async dispatchWebhook(event: string, data: unknown): Promise<void> {
    if (!this._webhook?.enabled || !this._webhook.url) return;

    // Filtro de eventos ativos: se configurado, envia apenas os selecionados
    if (this._webhook.events && this._webhook.events.length > 0) {
      const isAllowed =
        this._webhook.events.includes(event as WebhookEvent) ||
        (event.startsWith('connection.') && this._webhook.events.includes('connection.update'));
      if (!isAllowed) return;
    }

    const payload = {
      event,
      instance: this.name,
      sender: this._phone,
      data,
      timestamp: Math.floor(Date.now() / 1000),
    };

    try {
      await getQueue().enqueueWebhook({
        instance: this.name,
        event,
        url: this._webhook.url,
        payload,
      });
      logger.debug({ instance: this.name, event }, 'Webhook enqueued');
    } catch (err) {
      // Fallback direto se a fila falhar (ex: Redis indisponível)
      logger.warn(
        { instance: this.name, event, error: (err as Error).message },
        'Queue unavailable — dispatching webhook directly',
      );
      void fetch(this._webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'ECO-Gateway/0.1.0' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined);
    }
  }
}
