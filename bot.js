import dotenv from 'dotenv';
dotenv.config({ override: true });

// Process Crash Resilience: Catch unhandled errors and rejections to prevent bot crashes
process.on('uncaughtException', (err) => {
  const errMsg = err?.message || String(err);
  if (errMsg.includes('Over 2000 messages into the future') || errMsg.includes('Failed to decrypt')) {
    // Handled by session auto-healer
    return;
  }
  console.error('[UNCAUGHT EXCEPTION]', errMsg);
  if (err?.stack) console.error(err.stack);
});

process.on('unhandledRejection', (reason, promise) => {
  const reasonMsg = reason?.message || String(reason);
  if (reasonMsg.includes('Over 2000 messages into the future') || reasonMsg.includes('Failed to decrypt')) {
    return;
  }
  console.error('[UNHANDLED REJECTION] At:', promise, 'Reason:', reason);
});

// Libsignal session ratchet desync auto-healer & noisy debug log filters
const originalConsoleInfo = console.info.bind(console);
console.info = (...args) => {
  if (typeof args[0] === 'string' && (args[0].startsWith('Closing session:') || args[0].startsWith('Opening session:'))) {
    return;
  }
  originalConsoleInfo(...args);
};

const originalConsoleWarn = console.warn.bind(console);
console.warn = (...args) => {
  const str = typeof args[0] === 'string' ? args[0] : '';
  if (str.includes('Closing open session in favor of incoming prekey bundle') || str.includes('Failed to decrypt message')) {
    return;
  }
  originalConsoleWarn(...args);
};

const originalConsoleError = console.error.bind(console);
console.error = (...args) => {
  const fullText = args.map(a => (typeof a === 'object' ? (a?.stack || a?.message || JSON.stringify(a)) : String(a))).join(' ');
  
  // Filter noisy Signal ratchet desynchronization errors from flooding logs
  if (fullText.includes('Over 2000 messages into the future') || fullText.includes('Failed to decrypt message with any known session') || fullText.includes('Bad MAC') || fullText.includes('MessageCounterError') || fullText.includes('No matching sessions found for message')) {
    return; // Don't flood PM2 error logs
  }

  originalConsoleError(...args);
};

import { 
  makeWASocket, 
  useMultiFileAuthState, 
  fetchLatestBaileysVersion, 
  Browsers, 
  makeCacheableSignalKeyStore,
  DEFAULT_CONNECTION_CONFIG
} from '@whiskeysockets/baileys';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { exec } from 'child_process';

import { 
  botSocketRef, 
  sessionPath, 
  botState, 
  pairingState,
  setupPingTimer,
  cleanOldDownloads,
  restoreSession,
  cleanCorruptedSessions,
  getYtDlpCommand,
  sentMessageIds,
  addSentMessageId
} from './config.js';

import { startServer, notifyStatusUpdate } from './server.js';
import { handleConnectionUpdate } from './events/connection.js';
import { handleMessage } from './events/messages.js';

import { getModuleLogger } from './utils/logger.js';
import { sendHumanizedMessage } from './utils/antiBan.js';
const appLogger = getModuleLogger('bot');

const logger = pino({ level: 'warn' });
const PORT = parseInt(process.env.APP_PORT || (process.env.PORT && process.env.PORT !== '8080' ? process.env.PORT : '3000'), 10);

// Dynamic Command Loader
export const commands = new Map();

// In-memory message store for retry-receipts and quoted message lookups
export const messageStore = new Map();
export function storeMessage(key, message) {
  if (!key?.id || !message) return;
  messageStore.set(key.id, message);
  if (messageStore.size > 2000) {
    const oldestKey = messageStore.keys().next().value;
    messageStore.delete(oldestKey);
  }
}

function getCommandFiles(dir) {
  let results = [];
  if (!fs.existsSync(dir)) return results;
  const list = fs.readdirSync(dir, { withFileTypes: true });
  for (const item of list) {
    const fullPath = path.join(dir, item.name);
    if (item.isDirectory()) {
      results = results.concat(getCommandFiles(fullPath));
    } else if (item.name.endsWith('.js')) {
      results.push(fullPath);
    }
  }
  return results;
}

async function loadCommands() {
  commands.clear();
  const commandsDir = path.resolve('./commands');
  if (!fs.existsSync(commandsDir)) {
    fs.mkdirSync(commandsDir, { recursive: true });
  }

  const files = getCommandFiles(commandsDir);
  for (const filePath of files) {
    try {
      const fileUrl = pathToFileURL(filePath).href;
      const module = await import(fileUrl);
      const cmd = module.default;
      if (cmd && cmd.name) {
        commands.set(cmd.name, cmd);
        if (cmd.aliases && Array.isArray(cmd.aliases)) {
          for (const alias of cmd.aliases) {
            commands.set(alias, cmd);
          }
        }
      }
    } catch (err) {
      appLogger.error({ filePath, err: err.message }, '[LOADER] Failed to load command');
    }
  }
  appLogger.info({ count: commands.size }, `[LOADER] Loaded ${commands.size} command handlers/aliases.`);
}

// Setup keep-alive ping
setupPingTimer(botState.pingUrl);

export async function requestBotPairingCode(phoneNumber) {
  const sock = botSocketRef.current;
  if (!sock) {
    throw new Error('WhatsApp soketi henüz başlatılmadı.');
  }
  if (sock.authState?.creds?.registered) {
    throw new Error('Cihaz zaten bağlı ve kayıtlı.');
  }

  const cleanPhone = (phoneNumber || pairingState.pairingPhoneNumber || '').replace(/[^0-9]/g, '');
  if (!cleanPhone || cleanPhone.length < 10) {
    throw new Error('Geçersiz telefon numarası. Lütfen ülke koduyla birlikte girin (Örn: 905551234567).');
  }

  pairingState.isPairingMode = true;
  pairingState.pairingPhoneNumber = cleanPhone;
  botState.pairingNumber = cleanPhone;
  botState.pairingMode = true;
  botState.status = 'connecting';
  notifyStatusUpdate();

  console.log(`[PAIRING] WhatsApp eşleşme kodu isteniyor: +${cleanPhone}...`);
  const rawCode = await sock.requestPairingCode(cleanPhone);
  const formattedCode = rawCode?.match(/.{1,4}/g)?.join("-") || rawCode;

  botState.pairingCode = formattedCode;
  botState.status = 'pairing';
  botState.qrCodeUrl = null;

  console.clear();
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║             🔑 WHATSAPP EŞLEŞME KODU (PAIRING CODE)          ║');
  console.log('╠══════════════════════════════════════════════════════════════╣');
  console.log(`║  Telefon Numarası : +${cleanPhone.padEnd(39)} ║`);
  console.log(`║  Eşleşme Kodu     : \x1b[1;32m${formattedCode.padEnd(39)}\x1b[0m ║`);
  console.log('╠══════════════════════════════════════════════════════════════╣');
  console.log('║  Nasıl Bağlanılır?                                           ║');
  console.log('║  1. Telefonunuzdan WhatsApp uygulamasını açın                 ║');
  console.log('║  2. Ayarlar > Bağlı Cihazlar > Cihaz Bağla                   ║');
  console.log('║  3. "Telefon numarasıyla bağla" seçeneğine dokunun            ║');
  console.log(`║  4. Ekrana şu kodu girin: \x1b[1;33m${formattedCode}\x1b[0m                            ║`);
  console.log('╚══════════════════════════════════════════════════════════════╝\n');

  notifyStatusUpdate();
  return formattedCode;
}

async function startBot() {
  // Auto-update yt-dlp on startup in the background
  (async () => {
    const ytDlpCmd = getYtDlpCommand();
    appLogger.info({ cmd: ytDlpCmd }, `[STARTUP] Checking for yt-dlp updates`);
    exec(`"${ytDlpCmd}" -U`, (err, stdout, stderr) => {
      if (err) {
        appLogger.error({ err: err.message }, `[STARTUP] yt-dlp update failed`);
      } else {
        appLogger.info({ output: stdout.trim() }, `[STARTUP] yt-dlp update result`);
      }
    });
  })();

  restoreSession();
  cleanCorruptedSessions();
  let version = [2, 3000, 1037641644];
  try {
    const { version: latestVersion } = await fetchLatestBaileysVersion();
    version = latestVersion;
  } catch (err) {
    // Fail silent
  }

  if (botSocketRef.current) {
    try {
      botSocketRef.current.ev.removeAllListeners();
      botSocketRef.current.end?.(new Error('Reconnecting bot'));
    } catch (e) {}
    botSocketRef.current = null;
  }

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);

  const sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    makeSignalRepository: (auth) => DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth),
    logger: logger,
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: true,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 25000,
    retryRequestDelayMs: 350,
    maxMsgRetryCount: 5,
    getMessage: async (key) => {
      if (key?.id && messageStore.has(key.id)) {
        return messageStore.get(key.id);
      }
      return undefined;
    }
  });

  botSocketRef.current = sock;
  
  const originalSendMessage = sock.sendMessage.bind(sock);
  sock.sendMessage = async (...args) => {
    const [targetJid, content, options] = args;
    const result = await sendHumanizedMessage(sock, originalSendMessage, targetJid, content, options);
    if (result && result.key && result.key.id) {
      addSentMessageId(result.key.id);
      if (result.message) {
        storeMessage(result.key, result.message);
      }
    }
    console.log(`[MSG OUTGOING] Sent to: ${targetJid} | ID: ${result?.key?.id}`);
    return result;
  };

  sock.ev.on('creds.update', saveCreds);

  // Baileys alt seviye ham paket akışı & Event Buffer / Offline Queue Koruması
  let bufferFlushTimer = null;
  let offlineBatchTimer = null;
  let offlineBatchAttempts = 0;
  let lastPreKeyUploadTs = 0;

  const scheduleBufferFlush = (delayMs = 400) => {
    if (bufferFlushTimer) clearTimeout(bufferFlushTimer);
    bufferFlushTimer = setTimeout(() => {
      try {
        if (sock.ev?.isBuffering?.()) {
          sock.ev.flush();
        }
      } catch (e) {}
    }, delayMs);
  };

  if (sock.ws) {
    sock.ws.on('CB:ib,,offline_preview', (node) => {
      console.log('[OFFLINE PREVIEW]', JSON.stringify(node?.content || node?.attrs));
      // Baileys varsayılan olarak sadece 1 kez count=100 ister; 100'den fazla offline öğe varsa kuyruk tıkanır.
      // CB:ib,,offline gelene kadar ek batch iste ve buffer'ı boşalt.
      if (offlineBatchTimer) clearInterval(offlineBatchTimer);
      offlineBatchAttempts = 0;
      offlineBatchTimer = setInterval(async () => {
        offlineBatchAttempts++;
        if (offlineBatchAttempts > 50 || !sock.ws?.isOpen) {
          clearInterval(offlineBatchTimer);
          offlineBatchTimer = null;
          return;
        }
        try {
          console.log(`[OFFLINE WATCHDOG] Ek offline_batch isteniyor (deneme ${offlineBatchAttempts})...`);
          await sock.sendNode({
            tag: 'ib',
            attrs: {},
            content: [{ tag: 'offline_batch', attrs: { count: '100' } }]
          });
          scheduleBufferFlush(500);
        } catch (e) {}
      }, 3000);
      scheduleBufferFlush(1200);
    });

    sock.ws.on('CB:ib,,offline', (node) => {
      console.log('[OFFLINE COMPLETE]', JSON.stringify(node?.content || node?.attrs));
      if (offlineBatchTimer) {
        clearInterval(offlineBatchTimer);
        offlineBatchTimer = null;
      }
      scheduleBufferFlush(200);
    });

    sock.ws.on('CB:message', () => {
      // Baileys 6.7.23 createBufferedFunction bug'ına karşı her mesajdan sonra buffer'ı kesin boşalt
      scheduleBufferFlush(400);
    });

    sock.ws.on('CB:notification', (node) => {
      scheduleBufferFlush(600);
    });
  }

  sock.ev.on('connection.update', async (update) => {
    if (update.connection === 'close') {
      if (bufferFlushTimer) clearTimeout(bufferFlushTimer);
      if (offlineBatchTimer) clearInterval(offlineBatchTimer);
    }
    await handleConnectionUpdate(sock, update, startBot);
  });

  sock.ev.on('messages.upsert', async (m) => {
    console.log('[DEBUG UPSERT ARRIVED]', {
      type: m.type,
      count: m.messages ? m.messages.length : 0,
      keys: m.messages?.map(x => ({
        id: x.key?.id,
        from: x.key?.remoteJid,
        fromMe: x.key?.fromMe,
        hasMessage: Boolean(x.message),
        stub: x.messageStubType,
        stubParam: x.messageStubParameters?.[0]
      }))
    });

    for (const msg of m.messages || []) {
      // Zehirli / çözülemeyen (Invalid PreKey ID) eski mesajları kuyruktan temizle ve taze pre-key yükle
      const stubParam = msg.messageStubParameters?.[0] || '';
      if (msg.messageStubType === 2 && stubParam.includes('Invalid PreKey ID')) {
        const msgTs = Number(msg.messageTimestamp || 0);
        const ageSec = Math.floor(Date.now() / 1000) - msgTs;
        if (m.type === 'append' || ageSec > 120) {
          try {
            const ackAttrs = {
              id: msg.key.id,
              to: msg.key.fromMe ? (sock.authState?.creds?.me?.lid?.split(':')[0] + '@lid') : msg.key.remoteJid,
              class: 'message'
            };
            if (msg.key.fromMe && msg.key.remoteJid) {
              ackAttrs.recipient = msg.key.remoteJid;
            }
            if (msg.key.participant) {
              ackAttrs.participant = msg.key.participant;
            }
            await sock.sendNode({ tag: 'ack', attrs: ackAttrs });
            console.log(`[PREKEY GUARD] Çözülemeyen eski offline mesaj kuyruktan temizlendi (ack): ${msg.key.id}`);
          } catch (e) {}
        }
        // Sunucuya taze pre-key yükle (en fazla 10 dakikada bir)
        if (Date.now() - lastPreKeyUploadTs > 10 * 60 * 1000 && typeof sock.uploadPreKeys === 'function') {
          lastPreKeyUploadTs = Date.now();
          sock.uploadPreKeys().then(() => {
            console.log('[PREKEY GUARD] Sunucuya taze Pre-Key paketi yüklendi.');
          }).catch(err => {
            console.error('[PREKEY GUARD] Pre-Key yükleme hatası:', err.message);
          });
        }
      }

      if (msg?.key && msg?.message) {
        storeMessage(msg.key, msg.message);
      }
    }

    // Geçmiş/çevrimdışı senkronizasyon ('append') mesajlarına komut veya otomatik yanıt ÇALIŞTIRMA
    if (m.type === 'append') {
      return;
    }

    await handleMessage(sock, m);
  });

  sock.ev.on('messages.update', async (updates) => {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const update of updates || []) {
      if (update.update?.message && update.key) {
        storeMessage(update.key, update.update.message);
        // Sadece gerçek zaman damgası olan ve 3 dakikadan yeni mesajları işle (eski retry mesajlarını yeni gibi işleyip spam yapma)
        const ts = Number(update.update.messageTimestamp || 0);
        if (!ts || (nowSec - ts) > 180) {
          continue;
        }
        console.log('[MESSAGES.UPDATE DECRYPTED]', { id: update.key.id, from: update.key.remoteJid, keys: Object.keys(update.update.message) });
        await handleMessage(sock, {
          type: 'notify',
          messages: [{
            key: update.key,
            message: update.update.message,
            messageTimestamp: ts,
            pushName: update.update.pushName
          }]
        });
      }
    }
  });

  // Otomatik Eşleşme Kodu Talebi (Eğer pairing modu aktifse ve oturum henüz kayıtlı değilse)
  if (pairingState.isPairingMode && pairingState.pairingPhoneNumber && !state.creds?.registered) {
    setTimeout(async () => {
      try {
        if (botSocketRef.current && !botSocketRef.current.authState?.creds?.registered) {
          await requestBotPairingCode(pairingState.pairingPhoneNumber);
        }
      } catch (err) {
        console.error('[PAIRING] Otomatik eşleşme kodu alma hatası:', err.message);
      }
    }, 3000);
  }
}

// Start everything
(async () => {
  await loadCommands();
  
  // Start Express Server
  startServer(PORT, startBot);

  // Start Baileys WhatsApp Bot
  startBot().catch(err => console.error("Error starting bot:", err));

  // Run cleanup at startup and then every 15 minutes
  cleanOldDownloads();
  setInterval(cleanOldDownloads, 15 * 60 * 1000);
})();
