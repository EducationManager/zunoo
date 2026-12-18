const express = require('express')
const app = express()
const CHISTES = require('./chistes.js')
let ultimoQR = null;      // último QR emitido por WhatsApp (solo mientras no esté vinculado)
let botConectado = false;
app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (botConectado) return res.send('ZUNO ONLINE ✅ (bot vinculado)');
  if (!ultimoQR) return res.send('<meta http-equiv="refresh" content="3"><body style="font-family:sans-serif;text-align:center;padding:40px">⏳ Esperando el QR de WhatsApp... (se actualiza solo)</body>');
  res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="6"><title>ZUNO - Vincular</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script></head>
<body style="font-family:sans -serif;text-align:center;padding:30px;background:#111;color:#fff">
<h2>Escanea con WhatsApp</h2>
<p>Ajustes → Dispositivos vinculados → Vincular un dispositivo</p>
<div id="qr" style="display:inline-block;background:#fff;padding:16px;border-radius:12px"></div>
<p style="opacity:.6">El QR cambia cada pocos segundos; la página se actualiza sola.</p>
<script>new QRCode(document.getElementById('qr'),{text:${JSON.stringify(ultimoQR)},width:300,height:300,correctLevel:QRCode.CorrectLevel.L});</script>
</body></html>`);
});
app.listen(process.env.PORT || 4000, () => console.log('🌐 Servidor web activo'));
if (process.env.RENDER_EXTERNAL_URL) {
  setInterval(() => fetch(process.env.RENDER_EXTERNAL_URL).catch(() => {}), 10 * 60 * 1000);
}

const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  initAuthCreds,
  BufferJSON,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  downloadContentFromMessage,
  prepareWAMessageMedia,
  normalizeMessageContent,
  proto
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const readline = require('node:readline');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
if (ffmpegPath) ffmpeg.setFfmpegPath(ffmpegPath);

// sharp es necesario solo para stickers animados (!toimg / !tovid): npm i sharp
let sharp = null;
try { sharp = require('sharp'); } catch {}

const PREFIX = '!';
const FFMPEG_BIN = process.env.FFMPEG_PATH || ffmpegPath || 'ffmpeg';
const groq = require("groq-sdk")
// ── Estado y caché en memoria ────────────────────────────────────────────────
const mediaCache = new Map();
const MAX_MEDIA_CACHE = 300;
const sesionesSaudio = new Map();
let leerbot = {}   // se llena al arrancar, después de cargar los datos
let bot_name
let subbot_name

const SESION_TTL_MS = 2 * 60 * 1000;
const MAX_MEDIA_BYTES = 12 * 1024 * 1024;
const SEG_VIDEO = 5;
const SEG_AUDIO_MAX = 10;

let botActivo = true;

// ── Sub bots ─────────────────────────────────────────────────────────────────
const SUBBOTS_DIR = path.join(__dirname, 'sesionesBots');
const MAX_SUBBOTS = 10;
const subBots = new Map(); // numero -> { sock }
const limpiarNumero = (n) => String(n || '').replace(/\D/g, '');

// ── Dueño principal (solo dígitos) ───────────────────────────────────────────
const OWNER_NUM = '595976263095';
const numDe = (jid = '') => String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');

// ── MongoDB: datos y sesiones persistentes (Render borra el disco al reiniciar) ──
// Define la variable de entorno MONGODB_URI en Render. Sin ella se usan archivos locales.
const MONGODB_URI = process.env.MONGODB_URI || '';
let mongoDb = null;
const cacheDocs = {};   // nombre -> objeto en memoria (lectura síncrona)
const colaDocs = {};    // nombre -> promesa, para guardar en orden

async function conectarMongo() {
  if (!MONGODB_URI) {
    console.warn('⚠️ MONGODB_URI no está definida: se guarda en archivos locales (en Render se pierden al reiniciar).');
    return;
  }
  let MongoClient;
  try { ({ MongoClient } = require('mongodb')); }
  catch { throw new Error("Falta el paquete 'mongodb'. Agrégalo a package.json: \"mongodb\": \"^6.10.0\""); }
  const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  await client.connect();
  mongoDb = client.db(process.env.MONGODB_DB || 'zuno');
  await mongoDb.collection('auth').createIndex({ s: 1 });
  console.log('🍃 MongoDB conectado');
}

// Documentos JSON (datos, tratos, numero). Se guardan como texto para evitar problemas con claves con "." (JIDs)
async function cargarDoc(nombre, porDefecto) {
  let data;
  if (mongoDb) {
    const d = await mongoDb.collection('config').findOne({ _id: nombre });
    if (d) data = JSON.parse(d.json);
  }
  if (data === undefined) {
    // primera vez: se siembra con el archivo local del repo (si existe)
    try { data = JSON.parse(fs.readFileSync(`${nombre}.json`, 'utf8')); } catch { data = porDefecto; }
    cacheDocs[nombre] = data;
    guardarDoc(nombre, data);
    await colaDocs[nombre];
  }
  cacheDocs[nombre] = data;
}
const leerDoc = (nombre, porDefecto = {}) => JSON.parse(JSON.stringify(cacheDocs[nombre] ?? porDefecto));
function guardarDoc(nombre, obj) {
  const json = JSON.stringify(obj);
  cacheDocs[nombre] = JSON.parse(json);
  colaDocs[nombre] = (colaDocs[nombre] || Promise.resolve()).then(async () => {
    try {
      if (mongoDb) await mongoDb.collection('config').updateOne({ _id: nombre }, { $set: { json } }, { upsert: true });
      else fs.writeFileSync(`${nombre}.json`, JSON.stringify(JSON.parse(json), null, 2));
    } catch (e) { console.error(`[guardarDoc ${nombre}]`, e.message); }
  });
}
const leerDatos = () => leerDoc('datos', {});
const guardarDatos = (d) => guardarDoc('datos', d);
const leer = () => leerDoc('tratos', { tratos: {} });          // tratos (antes DB.js / nedb)
const guardar = (db) => guardarDoc('tratos', db);

// ── Módulo de extras (economía, tienda, ahorcado, antilink, noticias, tts, recordatorios) ──
const extras = require('./extras.js')({ leerDoc, guardarDoc, numDe, OWNER_NUM, PREFIX });

// ── Gacha + comandos de anime (anime.js) ──
// Se enlaza solo a la tabla de comandos de extras: no hace falta tocar extras.js
try {
  const E = extras._test;
  if (E?.C && !E.C.gacha) {
    const ecoActual = () => E.getEco();
    const fmtN = (n) => Math.floor(n).toLocaleString('es-PY');
    const syncU = (u) => {
      if (!u || typeof u !== 'object') return u;
      const c = Math.max(0, Math.floor(Number(u.cartera ?? u.wallet ?? u.coins ?? u.saldo ?? 0) || 0));
      const b = Math.max(0, Math.floor(Number(u.banco ?? u.bank ?? 0) || 0));
      u.cartera = u.wallet = u.coins = u.saldo = c;
      u.banco = u.bank = b;
      return u;
    };
    const guardarEcoYa = () => {
      const e = ecoActual();
      for (const k of Object.keys(e.users || {})) syncU(e.users[k]);
      guardarDoc('economia', e);
    };
    const darXpAnime = (u, cant) => {
      u.xp = (u.xp || 0) + cant;
      const nuevo = E.nivelDe(u.xp);
      if (nuevo > (u.nivel || 1)) {
        const bono = nuevo * 100;
        u.nivel = nuevo; u.cartera += bono; syncU(u);
        return `🆙 ¡Subiste al *nivel ${nuevo}*! Bono: +${fmtN(bono)} 🪙`;
      }
      return null;
    };
    const tiempoTxt = (ms) => {
      const s = Math.ceil(ms / 1000), d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
      return [d && `${d}d`, h && `${h}h`, m && `${m}m`, (x || !(d || h || m)) && `${x}s`].filter(Boolean).join(' ');
    };
    require('./anime.js')({
      alias: (nombres, fn) => { for (const n of nombres.split(' ')) E.C[n] = fn; },
      syncUserCampos: syncU,
      guardarEcoAhora: guardarEcoYa,
      darXp: darXpAnime,
      leerDoc, guardarDoc,
      fmt: fmtN,
      pick: (a) => a[Math.floor(Math.random() * a.length)],
      tiempo: tiempoTxt,
      MONEDA: '🪙', PREFIX, numDe, OWNER_NUM,
      nombreDe: (id) => ecoActual().users?.[id]?.nombre || `+${id}`
    });
    console.log('[anime] gacha y comandos de anime cargados');
  }
} catch (e) {
  console.error('[anime] no se pudo cargar anime.js:', e.message);
}

// ── Módulo de duelos con economía, armas, tienda, apuestas y +300 coins al ganar ──
const crearSistemaDuelo = require('./duelo.js');
const duelo = crearSistemaDuelo({ leerDoc, guardarDoc, numDe });
const crearCommand100 = require('./command100.js');
const cmd100 = crearCommand100({ leerDoc, guardarDoc, numDe, OWNER_NUM, PREFIX });

// ── Ajustes por bot (principal o cada subbot) + interruptor GLOBAL ───────────
// datos.globalOff        -> true = TODOS los bots apagados (anti-spam)
// datos.bots[botId]      -> { activo, bienvenida } propios de cada bot
function getAjustes(botId) {
  const d = leerDatos();
  return {
    globalOff: !!d.globalOff,
    activo: true,
    bienvenida: true,
    ...(d.bots?.[botId] || {})
  };
}
const YTDLP_BIN = process.env.YTDLP_PATH || 'yt-dlp';
const YTDLP_COOKIES_FILE = process.env.YTDLP_COOKIES || path.join(process.cwd(), 'cookies.txt');

async function descargarCancionCompleta(consulta) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zuno-full-'));
  try {
    const query = /^https?:\/\//i.test(consulta) ? consulta : `ytsearch1:${consulta}`;
    const outTemplate = path.join(tmpDir, 'track.%(ext)s');
    const mp3Path = path.join(tmpDir, 'track.mp3');

    const args = [
      '--no-playlist',
      '--no-warnings',
      '--extractor-args', 'youtube:player_client=tv,web_safari,android',
      '--format', 'bestaudio[ext=m4a]/bestaudio/best',
      '--extract-audio',
      '--audio-format', 'mp3',
      '--audio-quality', '192K',
      '--ffmpeg-location', FFMPEG_BIN,
      '--print', '%(title)s|||%(duration)s',
      '--output', outTemplate
    ];

    // Copiamos cookies a tmpDir porque /etc/secrets es de solo lectura en Render
    if (YTDLP_COOKIES_FILE && fs.existsSync(YTDLP_COOKIES_FILE)) {
      const cookiesTemp = path.join(tmpDir, 'cookies.txt');
      await fsp.copyFile(YTDLP_COOKIES_FILE, cookiesTemp);
      args.push('--cookies', cookiesTemp);
    }

    args.push(query);

    const { stdout } = await execFileAsync(YTDLP_BIN, args, {
      timeout: 240000,
      maxBuffer: 15 * 1024 * 1024
    });

    const lineaInfo =
      String(stdout || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.includes('|||'))
        .pop() || '';

    const [tituloRaw, durRaw] = lineaInfo.split('|||');
    const titulo = (tituloRaw || consulta).trim();
    const duracionSeg = Number(durRaw) || 0;

    if (duracionSeg > 0 && duracionSeg <= 35) {
      throw new Error(`El resultado parece un preview de ${duracionSeg}s.`);
    }

    let finalMp3 = mp3Path;
    if (!fs.existsSync(finalMp3)) {
      const files = await fsp.readdir(tmpDir);
      const descargado = files.find(
        (f) => f.startsWith('track.') && !f.endsWith('.part') && !f.endsWith('.ytdl') && f !== 'cookies.txt'
      );
      if (!descargado) {
        throw new Error('yt-dlp no generó el archivo de audio.');
      }
      const rawInput = path.join(tmpDir, descargado);
      await execFileAsync(FFMPEG_BIN, [
        '-hide_banner',
        '-y',
        '-loglevel', 'error',
        '-i', rawInput,
        '-vn',
        '-acodec', 'libmp3lame',
        '-ab', '192k',
        mp3Path
      ], { timeout: 180000 });
    }

    const mp3 = await fsp.readFile(finalMp3);
    if (!mp3 || mp3.length < 1024) {
      throw new Error('Archivo MP3 vacío o incompleto.');
    }

    return { mp3, titulo, duracionSeg };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
function setAjuste(botId, cambios) {
  const d = leerDatos();
  d.bots = d.bots || {};
  d.bots[botId] = { activo: true, bienvenida: true, ...(d.bots[botId] || {}), ...cambios };
  guardarDatos(d);
}

// Sesión de WhatsApp en MongoDB (equivalente a useMultiFileAuthState), pensada para ser RÁPIDA:
//  • Al conectar se carga TODA la sesión en memoria una sola vez: leer una clave después no toca la red.
//  • Escribir actualiza la memoria al instante y Mongo se guarda en segundo plano (lotes cada ~1 s),
//    así enviar/recibir mensajes nunca espera a Atlas.
//  • Al apagar Render (SIGTERM) se vacía lo pendiente antes de salir.
const sesionesAuth = new Map(); // sid -> { flush, vaciar }

async function usarAuthState(sessionDir) {
  if (!mongoDb) return useMultiFileAuthState(sessionDir);
  const sid = path.basename(sessionDir);
  const col = mongoDb.collection('auth');
  const idDe = (n) => `${sid}:${n}`;

  // Si había una instancia anterior de esta sesión (reconexión), se guarda lo pendiente y se cierra
  const previa = sesionesAuth.get(sid);
  if (previa) { await previa.flush(); await previa.vaciar(); }

  const cache = new Map(); // nombre -> texto JSON
  for (const d of await col.find({ s: sid }, { projection: { v: 1 } }).toArray()) {
    cache.set(String(d._id).slice(sid.length + 1), d.v);
  }
  console.log(`🔐 ${sid}: ${cache.size} claves cargadas en memoria`);

  const pend = new Map(); // _id -> operación pendiente (gana la última)
  let timer = null, cerrada = false, enCurso = Promise.resolve();

  const programar = () => { if (!timer && !cerrada) timer = setTimeout(flush, 1000); };
  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (cerrada || !pend.size) return enCurso;
    const lote = [...pend.entries()];
    pend.clear();
    enCurso = enCurso.then(async () => {
      try {
        await col.bulkWrite(lote.map(([, op]) => op), { ordered: false });
      } catch (e) {
        console.error(`[auth ${sid}] no se pudo guardar en Mongo (se reintenta):`, e.message);
        if (!cerrada) { for (const [id, op] of lote) if (!pend.has(id)) pend.set(id, op); programar(); }
      }
    });
    return enCurso;
  }
  const poner = (nombre, texto) => { // texto === null -> borrar
    if (cerrada) return;
    const _id = idDe(nombre);
    if (texto === null) {
      cache.delete(nombre);
      pend.set(_id, { deleteOne: { filter: { _id } } });
    } else {
      cache.set(nombre, texto);
      pend.set(_id, { updateOne: { filter: { _id }, update: { $set: { v: texto, s: sid } }, upsert: true } });
    }
    programar();
  };
  const leerK = (n) => { const t = cache.get(n); return t ? JSON.parse(t, BufferJSON.reviver) : null; };

  sesionesAuth.set(sid, {
    flush,
    vaciar: () => { cerrada = true; pend.clear(); cache.clear(); if (timer) { clearTimeout(timer); timer = null; } return enCurso; }
  });

  const creds = leerK('creds') || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          for (const kid of ids) {
            let value = leerK(`${type}-${kid}`);
            if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
            data[kid] = value;
          }
          return data;
        },
        set: async (data) => {
          for (const type in data) {
            for (const kid in data[type]) {
              const value = data[type][kid];
              poner(`${type}-${kid}`, value ? JSON.stringify(value, BufferJSON.replacer) : null);
            }
          }
        }
      }
    },
    saveCreds: async () => {
      poner('creds', JSON.stringify(creds, BufferJSON.replacer));
      await flush(); // las credenciales sí se guardan de inmediato (no bloquea mensajes)
    }
  };
}
async function borrarSesionMongo(sid) {
  const activa = sesionesAuth.get(sid);
  if (activa) { await activa.vaciar(); sesionesAuth.delete(sid); }
  if (mongoDb) await mongoDb.collection('auth').deleteMany({ s: sid });
}

// Al apagar/reiniciar Render: guardar lo pendiente antes de salir
let apagando = false;
async function apagarLimpio(senal) {
  if (apagando) return;
  apagando = true;
  console.log(`${senal}: guardando datos pendientes antes de salir...`);
  try { extras.flush(); } catch (e) { console.error('[extras.flush]', e.message); }
  const pendientes = [...sesionesAuth.values()].map((x) => x.flush()).concat(Object.values(colaDocs));
  await Promise.race([Promise.allSettled(pendientes), new Promise((r) => setTimeout(r, 8000))]);
  process.exit(0);
}
process.on('SIGTERM', () => apagarLimpio('SIGTERM'));
process.on('SIGINT', () => apagarLimpio('SIGINT'));
// Números de subbots con sesión guardada
async function listarSesionesSub() {
  const res = [];
  if (mongoDb) {
    const ids = await mongoDb.collection('auth').distinct('s', { s: /^sub-\d+$/ });
    for (const sid of ids) {
      const d = await mongoDb.collection('auth').findOne({ _id: `${sid}:creds` });
      let registrada = false;
      try { registrada = !!JSON.parse(d.v, BufferJSON.reviver).registered; } catch {}
      if (registrada) res.push(sid.slice(4)); else await borrarSesionMongo(sid); // nunca se vinculó
    }
    return res;
  }
  if (!fs.existsSync(SUBBOTS_DIR)) return res;
  for (const d of fs.readdirSync(SUBBOTS_DIR)) {
    const m = d.match(/^sub-(\d+)$/);
    if (!m) continue;
    const dir = path.join(SUBBOTS_DIR, d);
    if (!fs.existsSync(path.join(dir, 'creds.json'))) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} continue; }
    res.push(m[1]);
  }
  return res;
}

// ── Vinculación por código del bot principal ─────────────────────────────────
// Número: variable de entorno BOT_NUMBER, o "numero" en datos.json, o se pregunta por consola.
// Para volver al QR clásico: LOGIN_MODE=qr
const NUMERO_BOT = '595976263095'; // número del bot, directo en el código
const USAR_QR = String(process.env.LOGIN_MODE || 'qr').toLowerCase() !== 'codigo'; // por defecto QR; LOGIN_MODE=codigo para código
const preguntar = (texto) => new Promise((resolve) => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question(texto, (r) => { rl.close(); resolve(r); });
});

async function crearSubBot(numero, onCode) {
  numero = limpiarNumero(numero);
  if (numero.length < 8 || numero.length > 15) throw new Error('Número inválido. Usa el formato internacional sin + (ej: 595981123456).');
  if (subBots.has(numero)) throw new Error('Ese número ya es un subbot.');
  if (subBots.size >= MAX_SUBBOTS) throw new Error(`Se alcanzó el máximo de ${MAX_SUBBOTS} subbots.`);
  fs.mkdirSync(SUBBOTS_DIR, { recursive: true });
  await leonBotStart({ sessionDir: path.join(SUBBOTS_DIR, `sub-${numero}`), numero, esSub: true, onCode });
}

async function eliminarSubBot(numero) {
  numero = limpiarNumero(numero);
  const dir = path.join(SUBBOTS_DIR, `sub-${numero}`);
  const entrada = subBots.get(numero);
  subBots.delete(numero); // si ya no está en el mapa, no se reconecta
  if (entrada?.sock) {
    try { entrada.sock.ev.removeAllListeners(); } catch {}
    try { await entrada.sock.logout(); } catch { try { entrada.sock.end(undefined); } catch {} }
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  await borrarSesionMongo(`sub-${numero}`);
  // limpiar ajustes propios del subbot
  const d = leerDatos();
  if (d.bots?.[`sub-${numero}`]) { delete d.bots[`sub-${numero}`]; guardarDatos(d); }
  return !!entrada;
}

async function restaurarSubBots() {
  for (const num of await listarSesionesSub()) {
    try { await crearSubBot(num); console.log(`♻️ Subbot restaurado: ${num}`); }
    catch (e) { console.error(`[subbot ${num}] no se pudo restaurar:`, e.message); }
  }
}

function guardarMedia(msg) {
  guardarRawConAudio(msg);
  const m = msg.message && normalizeMessageContent(msg.message);
  if (!m || !(m.imageMessage || m.videoMessage || m.stickerMessage) || !msg.key?.id) return;
  mediaCache.set(msg.key.id, msg);
  if (mediaCache.size > MAX_MEDIA_CACHE) {
    const oldest = mediaCache.keys().next().value;
    mediaCache.delete(oldest);
  }
}

// ── Consulta a Tikwm con reintentos, 2 hosts y logs del error real ───────────
async function consultarTikwm(url) {
  const hosts = ['https://tikwm.com/api/', 'https://www.tikwm.com/api/'];
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    Accept: 'application/json, text/plain, */*',
    Origin: 'https://www.tikwm.com',
    Referer: 'https://www.tikwm.com/',
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
  };
  let ultimoError = new Error('Sin respuesta de Tikwm');
  for (const host of hosts) {
    for (let intento = 1; intento <= 2; intento++) {
      try {
        const res = await fetch(host, {
          method: 'POST',
          headers,
          body: new URLSearchParams({ url, hd: '1' }).toString(),
          signal: AbortSignal.timeout(12000)
        });
        const texto = await res.text();
        if (!res.ok) {
          ultimoError = new Error(`HTTP ${res.status} - ${texto.slice(0, 150).replace(/\s+/g, ' ')}`);
          console.error(`[tikwm] ${host} intento ${intento}:`, ultimoError.message);
          if (res.status === 403 || res.status === 429) break; // bloqueado: reintentar igual no sirve
          continue;
        }
        let json;
        try { json = JSON.parse(texto); }
        catch { ultimoError = new Error('Respuesta no JSON: ' + texto.slice(0, 150).replace(/\s+/g, ' ')); console.error('[tikwm]', ultimoError.message); continue; }
        if (json.code === 0 && json.data) return json.data;
        ultimoError = new Error(`tikwm code ${json.code}: ${json.msg}`);
        console.error(`[tikwm] ${host} intento ${intento}:`, ultimoError.message);
        if (/limit/i.test(String(json.msg || ''))) await new Promise(r => setTimeout(r, 1500));
      } catch (e) {
        ultimoError = e;
        console.error(`[tikwm] ${host} intento ${intento}:`, e.message);
      }
    }
  }
  throw ultimoError;
}

// ── Descarga de TikTok con varios proveedores (si uno falla pasa al siguiente) ──
const UA_NAV = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MAX_TT_BYTES = 80 * 1024 * 1024;

async function descargarBuffer(url, headers = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA_NAV, ...headers },
    redirect: 'follow',
    signal: AbortSignal.timeout(60000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} al descargar`);
  if (Number(res.headers.get('content-length') || 0) > MAX_TT_BYTES) throw new Error('Archivo demasiado grande');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_TT_BYTES) throw new Error('Archivo demasiado grande');
  if (buf.length < 1000) throw new Error('Descarga vacía');
  return buf;
}

// Proveedor 1: Tikwm
async function ttDesdeTikwm(url) {
  const d = await consultarTikwm(url);
  const r = {
    title: d.title,
    author: { nickname: d.author?.nickname, unique_id: d.author?.unique_id },
    share_count: d.share_count, comment_count: d.comment_count, download_count: d.download_count,
    region: d.region, images: [], videoBuffer: null
  };
  if (Array.isArray(d.images) && d.images.length) {
    r.images = await Promise.all(d.images.map((u) => descargarBuffer(u).catch(() => ({ url: u }))));
    return r;
  }
  let ultimo = new Error('Tikwm no devolvió video');
  for (const u of [d.play, d.hdplay].filter(Boolean)) {
    try { r.videoBuffer = await descargarBuffer(u); return r; } catch (e) { ultimo = e; }
  }
  throw ultimo;
}

// Proveedor 2: la propia página de TikTok (datos embebidos), como hace yt-dlp
function parsearPaginaTikTok(html) {
  const m = html.match(/<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('la página no trae datos (posible bloqueo o captcha)');
  const det = JSON.parse(m[1])?.__DEFAULT_SCOPE__?.['webapp.video-detail'];
  const item = det?.itemInfo?.itemStruct;
  if (!item) throw new Error(`sin datos del video (statusCode ${det?.statusCode ?? 'n/a'}${det?.statusMsg ? ' ' + det.statusMsg : ''})`);
  const v = item.video || {};
  const autor = typeof item.author === 'object' && item.author ? item.author : { uniqueId: item.author };
  return {
    title: item.desc,
    author: { nickname: autor.nickname, unique_id: autor.uniqueId },
    share_count: item.stats?.shareCount ?? 0,
    comment_count: item.stats?.commentCount ?? 0,
    download_count: item.stats?.collectCount ?? 0,
    region: item.locationCreated || 'Desconocido',
    fotos: (item.imagePost?.images || []).map((i) => i?.imageURL?.urlList?.[0]).filter(Boolean),
    videoUrl: v.playAddr || v.downloadAddr || v.bitrateInfo?.find((b) => b?.PlayAddr?.UrlList?.[0])?.PlayAddr?.UrlList?.[0] || null
  };
}
const cookiesDe = (res) => (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');

async function ttDirecto(url) {
  const hdr = { 'User-Agent': UA_NAV, 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html,application/xhtml+xml' };
  const pedir = (u) => fetch(u, { headers: hdr, redirect: 'follow', signal: AbortSignal.timeout(30000) });
  let res = await pedir(url);
  let cookies = cookiesDe(res);
  let info;
  try { info = parsearPaginaTikTok(await res.text()); }
  catch (e) {
    const id = (res.url.match(/\/(?:video|photo)\/(\d+)/) || [])[1];
    if (!id) throw e;
    res = await pedir(`https://www.tiktok.com/@_/video/${id}`);
    cookies = cookiesDe(res);
    info = parsearPaginaTikTok(await res.text());
  }
  const dl = { Referer: 'https://www.tiktok.com/', Cookie: cookies };
  const r = { ...info, images: [], videoBuffer: null };
  delete r.fotos; delete r.videoUrl;
  if (info.fotos.length) {
    r.images = await Promise.all(info.fotos.map((u) => descargarBuffer(u, dl).catch(() => ({ url: u }))));
    return r;
  }
  if (!info.videoUrl) throw new Error('la página no trae la URL del video');
  r.videoBuffer = await descargarBuffer(info.videoUrl, dl);
  return r;
}

// Proveedor 3: yt-dlp (solo si está instalado en el servidor)
async function ttYtDlp(url) {
  const archivo = path.join(os.tmpdir(), `tt_${Date.now()}_${Math.random().toString(36).slice(2)}.mp4`);
  try {
    const { stdout } = await execFileAsync(
      'yt-dlp',
      ['--no-playlist', '--no-simulate', '--dump-json', '-f', 'b[ext=mp4]/b', '-o', archivo, url],
      { maxBuffer: 20 * 1024 * 1024, timeout: 120000 }
    );
    const j = JSON.parse(stdout.trim().split('\n')[0]);
    return {
      title: j.title || j.description,
      author: { nickname: j.uploader || j.creator, unique_id: j.uploader_id },
      share_count: j.repost_count ?? 0, comment_count: j.comment_count ?? 0, download_count: 0,
      region: 'Desconocido', images: [], videoBuffer: await fsp.readFile(archivo)
    };
  } finally {
    try { fs.rmSync(archivo, { force: true }); } catch {}
  }
}

async function obtenerTikTok(url) {
  const errores = [];
  for (const [nombre, fn] of [['tikwm', ttDesdeTikwm], ['tiktok directo', ttDirecto], ['yt-dlp', ttYtDlp]]) {
    try {
      const r = await fn(url);
      if (!r.images.length && !r.videoBuffer) throw new Error('sin contenido');
      console.log(`[tiktok] OK con ${nombre}`);
      return r;
    } catch (e) {
      errores.push(`${nombre}: ${e.message}`);
      console.error(`[tiktok] ${nombre} falló: ${e.message}`);
    }
  }
  throw new Error('Todos los proveedores fallaron → ' + errores.join(' | '));
}

// ── Conversión de video MP4 para TikTok ──────────────────────────────────────
// Lee los códecs con "ffmpeg -i" (sin dependencia de ffprobe). Sin salida ffmpeg termina con error: la info va en stderr.
async function sondearVideo(archivo) {
  try { await execFileAsync(FFMPEG_BIN, ['-hide_banner', '-i', archivo], { timeout: 15000 }); return ''; }
  catch (e) { return String(e.stderr || ''); }
}

// Antes se recodificaba SIEMPRE con libx264 (muy lento en Render). Ahora, si el video ya es H.264
// (lo normal en TikTok) solo se reempaqueta con faststart en menos de 1 s; se recodifica solo si hace falta.
async function convertirVideo(buffer) {
  const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const entrada = path.join(os.tmpdir(), `tt_in_${id}.mp4`);
  const salida = path.join(os.tmpdir(), `tt_out_${id}.mp4`);
  try {
    await fsp.writeFile(entrada, buffer);
    const info = await sondearVideo(entrada);
    const linea = (info.match(/Video: [^\n]*/) || [''])[0];
    const esH264 = /Video: h264/.test(linea) && /yuv420p/.test(linea);
    const hayAudio = /Audio: /.test(info);
    const audioAac = /Audio: aac/.test(info);

    const audio = !hayAudio ? [] : audioAac ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k'];
    const base = ['-y', '-hide_banner', '-loglevel', 'error', '-i', entrada, '-map', '0:v:0', '-map', '0:a:0?'];
    const copiar = [...base, '-c:v', 'copy', ...audio, '-movflags', '+faststart', salida];
    const recodificar = [...base, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', ...audio, '-movflags', '+faststart', salida];

    let ultimo;
    for (const args of (esH264 ? [copiar, recodificar] : [recodificar])) {
      try {
        await execFileAsync(FFMPEG_BIN, args, { timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
        if (fs.existsSync(salida)) return await fsp.readFile(salida);
        ultimo = new Error('No se generó el video');
      } catch (e) {
        ultimo = e;
        console.error('FFmpeg ERROR:', String(e.stderr || e.message).slice(0, 300));
      }
    }
    throw ultimo;
  } finally {
    try { fs.rmSync(entrada, { force: true }); } catch {}
    try { fs.rmSync(salida, { force: true }); } catch {}
  }
}

// ── Soporte para Stickers con Sonido (!stickeraudio) ─────────────────────────
function instalarSoporteAudioSticker(protoRef) {
  const M = protoRef?.Message;
  if (!M?.StickerMessage?.encode || !M?.AudioMessage?.encode || !M?.FutureProofMessage?.encode || !M?.encode) {
    throw new Error('Esta versión de Baileys no expone los codificadores protobuf necesarios.');
  }
  if (M.__saudioPatched) return;

  const encodeSticker = M.StickerMessage.encode;
  M.StickerMessage.encode = function (mensaje, writer) {
    const audio = mensaje?.audioMessage;
    if (audio) delete mensaje.audioMessage;
    const salida = encodeSticker.call(this, mensaje, writer);
    if (audio) {
      mensaje.audioMessage = audio;
      M.AudioMessage.encode(audio, salida.uint32(210).fork()).ldelim();
    }
    return salida;
  };

  const fromObjectSticker = M.StickerMessage.fromObject;
  if (typeof fromObjectSticker === 'function') {
    M.StickerMessage.fromObject = function (objeto) {
      const sticker = fromObjectSticker.call(this, objeto);
      if (objeto?.audioMessage) {
        sticker.audioMessage = M.AudioMessage.fromObject
          ? M.AudioMessage.fromObject(objeto.audioMessage)
          : objeto.audioMessage;
      }
      return sticker;
    };
  }

  const encodeMessage = M.encode;
  M.encode = function (mensaje, writer) {
    const audioSticker = mensaje?.audioStickerMessage;
    if (audioSticker) {
      delete mensaje.stickerMessage;
      delete mensaje.audioStickerMessage;
    }
    const salida = encodeMessage.call(this, mensaje, writer);
    if (audioSticker) {
      mensaje.audioStickerMessage = audioSticker;
      M.FutureProofMessage.encode(audioSticker, salida.uint32(1074).fork()).ldelim();
    }
    return salida;
  };

  const fromObjectMessage = M.fromObject;
  if (typeof fromObjectMessage === 'function') {
    M.fromObject = function (objeto) {
      const mensaje = fromObjectMessage.call(this, objeto);
      if (objeto?.audioStickerMessage) {
        const interno = objeto.audioStickerMessage.message || objeto.audioStickerMessage;
        mensaje.audioStickerMessage = { message: interno };
        delete mensaje.stickerMessage;
        if (interno) Object.setPrototypeOf(mensaje, interno);
      }
      return mensaje;
    };
  }

  // Recepción: guarda los bytes crudos de cada mensaje y destapa stickers con audio (campo 134)
  const decodeMsg = M.decode;
  M.decode = function (reader, length, ...resto) {
    let raw = null;
    try {
      if (reader && reader.buf) raw = reader.buf.subarray(reader.pos, length === undefined ? reader.len : reader.pos + length);
      else if (reader instanceof Uint8Array) raw = length === undefined ? reader : reader.subarray(0, length);
    } catch {}
    const m = decodeMsg.call(this, reader, length, ...resto);
    if (m && raw) {
      try {
        Object.defineProperty(m, '__raw', { value: raw, enumerable: false, configurable: true });
        if (!m.stickerMessage) {
          const env = parsearCampos(raw)?.find((c) => c.num === 134 && c.tipo === 2);
          const interno = env && parsearCampos(env.datos)?.find((c) => c.num === 1 && c.tipo === 2);
          if (interno) {
            const dentro = M.decode(Buffer.from(interno.datos));
            if (dentro?.stickerMessage) m.stickerMessage = dentro.stickerMessage;
          }
        }
      } catch {}
    }
    return m;
  };

  Object.defineProperty(M, '__saudioPatched', { value: true });
}

let soporteAudioStickerOk = true;
let errorSoporteAudioSticker = '';
try {
  instalarSoporteAudioSticker(proto);
} catch (e) {
  soporteAudioStickerOk = false;
  errorSoporteAudioSticker = e.message;
  console.error('[saudio] No se pudo instalar el soporte:', e.message);
}

async function runFfmpeg(args, timeout = 60000) {
  try {
    return await execFileAsync(FFMPEG_BIN, ['-hide_banner', ...args], {
      timeout,
      maxBuffer: 8 * 1024 * 1024
    });
  } catch (e) {
    if (e.code === 'ENOENT') {
      throw new Error('No encuentro ffmpeg. Instala ffmpeg-static o define FFMPEG_PATH.');
    }
    throw e;
  }
}

async function conTmp(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'saudio-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ── Utilidades de stickers: audio crudo, !nosound, !tovid, !toimg ────────────
const audioRawCache = new Map();   // bytes crudos de mensajes que traen audio
const audioPorSticker = new Map(); // audio de stickers creados por este bot

function guardarAudioDeSticker(id, buf) {
  audioPorSticker.set(id, buf);
  if (audioPorSticker.size > 100) audioPorSticker.delete(audioPorSticker.keys().next().value);
}

function guardarRawConAudio(msg) {
  const raw = msg.message?.__raw;
  if (!raw || !msg.key?.id) return;
  const b = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (!b.includes('audio/')) return;
  audioRawCache.set(msg.key.id, Buffer.from(b));
  if (audioRawCache.size > 100) audioRawCache.delete(audioRawCache.keys().next().value);
}

function leerVarint(buf, pos) {
  let res = 0, mult = 1;
  while (pos < buf.length) {
    const b = buf[pos++];
    res += (b & 0x7f) * mult;
    if (!(b & 0x80)) return [res, pos];
    mult *= 128;
    if (mult > 2 ** 56) return null;
  }
  return null;
}

function parsearCampos(buf) {
  const campos = [];
  let pos = 0;
  while (pos < buf.length) {
    const t = leerVarint(buf, pos);
    if (!t) return null;
    const tag = t[0]; pos = t[1];
    const num = Math.floor(tag / 8), tipo = tag % 8;
    if (num < 1) return null;
    if (tipo === 0) {
      const v = leerVarint(buf, pos);
      if (!v) return null;
      pos = v[1];
      campos.push({ num, tipo, valor: v[0] });
    } else if (tipo === 1) {
      if (pos + 8 > buf.length) return null; pos += 8;
    } else if (tipo === 5) {
      if (pos + 4 > buf.length) return null; pos += 4;
    } else if (tipo === 2) {
      const l = leerVarint(buf, pos);
      if (!l) return null;
      pos = l[1];
      if (pos + l[0] > buf.length) return null;
      campos.push({ num, tipo, datos: buf.subarray(pos, pos + l[0]) });
      pos += l[0];
    } else return null;
  }
  return campos;
}

// Busca, a cualquier profundidad, un submensaje con forma de AudioMessage
function buscarAudioBytes(buf, prof = 0) {
  if (prof > 8 || !buf || buf.length < 20) return null;
  const campos = parsearCampos(buf);
  if (!campos) return null;
  const f = (n) => campos.find((c) => c.num === n && c.tipo === 2);
  const url = f(1), mime = f(2), clave = f(7), ruta = f(9);
  if (url && mime && clave && ruta && clave.datos.length === 32 &&
      mime.datos.toString('utf8').startsWith('audio/') &&
      /^https?:\/\//.test(url.datos.toString('utf8'))) return buf;
  for (const c of campos) {
    if (c.tipo !== 2) continue;
    const r = buscarAudioBytes(c.datos, prof + 1);
    if (r) return r;
  }
  return null;
}

// El WebP descargado nunca lleva el audio, así que se reenvía tal cual.
async function quitarAudioSticker(webpBuffer) {
  return webpBuffer;
}

async function stickerAVideo(webpBuffer) {
  return conTmp(async (dir) => {
    const salida = path.join(dir, 'out.mp4');
    let entrada;
    if (sharp) {
      entrada = path.join(dir, 'in.gif');
      await fsp.writeFile(entrada, await sharp(webpBuffer, { animated: true }).gif().toBuffer());
    } else {
      entrada = path.join(dir, 'in.webp');
      await fsp.writeFile(entrada, webpBuffer);
    }
    try {
      await runFfmpeg(['-y', '-loglevel', 'error', '-i', entrada, '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-movflags', '+faststart', salida], 60000);
    } catch (e) {
      if (!sharp) throw new Error('Para stickers animados instala sharp: npm i sharp');
      throw e;
    }
    return fsp.readFile(salida);
  });
}

async function webpAImagen(webpBuffer, formato = 'png') {
  const fmt = ['jpg', 'jpeg'].includes(formato.toLowerCase()) ? 'jpg' : 'png';
  if (sharp) { // toma el primer frame, también en WebP animado
    const s = sharp(webpBuffer);
    return fmt === 'jpg'
      ? s.flatten({ background: '#ffffff' }).jpeg({ quality: 92 }).toBuffer()
      : s.png().toBuffer();
  }
  return conTmp(async (dir) => {
    const entrada = path.join(dir, 'sticker.webp');
    const salida = path.join(dir, `out.${fmt}`);
    await fsp.writeFile(entrada, webpBuffer);
    await runFfmpeg(['-y', '-loglevel', 'error', '-i', entrada, '-frames:v', '1',
      ...(fmt === 'jpg' ? ['-q:v', '3'] : []), salida], 30000);
    return fsp.readFile(salida);
  });
}

// ── Agrega el EXIF del sticker (nombre del pack) a un WebP, garantizando un contenedor válido ──
function ponerExifWebp(webp, exif) {
  try {
    if (webp.length < 20 || webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP') {
      throw new Error('no es un WebP');
    }
    const chunks = [];
    for (let i = 12; i + 8 <= webp.length; ) {
      const tag = webp.toString('ascii', i, i + 4);
      const len = webp.readUInt32LE(i + 4);
      if (i + 8 + len > webp.length) break;
      if (tag !== 'EXIF') chunks.push({ tag, data: webp.subarray(i + 8, i + 8 + len) });
      i += 8 + len + (len % 2);
    }
    let vp8x = chunks.find((c) => c.tag === 'VP8X');
    if (!vp8x) {
      const img = chunks.find((c) => c.tag === 'VP8 ' || c.tag === 'VP8L');
      if (!img) throw new Error('WebP sin imagen');
      let w, h, alfa = false;
      if (img.tag === 'VP8 ') {
        w = img.data.readUInt16LE(6) & 0x3fff;
        h = img.data.readUInt16LE(8) & 0x3fff;
      } else {
        const b = img.data.readUInt32LE(1);
        w = (b & 0x3fff) + 1;
        h = ((b >>> 14) & 0x3fff) + 1;
        alfa = ((b >>> 28) & 1) === 1;
      }
      const data = Buffer.alloc(10);
      data[0] = alfa ? 0x10 : 0;
      data.writeUIntLE(w - 1, 4, 3);
      data.writeUIntLE(h - 1, 7, 3);
      vp8x = { tag: 'VP8X', data };
      chunks.unshift(vp8x);
    }
    vp8x.data = Buffer.from(vp8x.data);
    vp8x.data[0] |= 0x08; // bandera EXIF
    chunks.push({ tag: 'EXIF', data: exif });

    const partes = [];
    for (const c of chunks) {
      const cab = Buffer.alloc(8);
      cab.write(c.tag, 0, 'ascii');
      cab.writeUInt32LE(c.data.length, 4);
      partes.push(cab, c.data);
      if (c.data.length % 2) partes.push(Buffer.alloc(1));
    }
    const cuerpo = Buffer.concat(partes);
    const cabecera = Buffer.alloc(12);
    cabecera.write('RIFF');
    cabecera.writeUInt32LE(4 + cuerpo.length, 4);
    cabecera.write('WEBP', 8);
    return Buffer.concat([cabecera, cuerpo]);
  } catch (e) {
    console.error('[sticker] no se pudo agregar el EXIF, se envía sin metadatos:', e.message);
    return webp;
  }
}

async function crearStickerWebp(buffer, esVideo) {
  return conTmp(async (dir) => {
    const entrada = path.join(dir, 'in');
    const salida = path.join(dir, 'out.webp');
    await fsp.writeFile(entrada, buffer);

    const filtro = (fps) =>
      'scale=512:512:force_original_aspect_ratio=decrease,' +
      (esVideo ? `fps=${fps},` : '') +
      'format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0';

    const limite = esVideo ? 900 * 1024 : 100 * 1024;
    const intentos = esVideo
      ? [{ fps: 15, q: ['-quality', '50'] }, { fps: 12, q: ['-quality', '35'] }, { fps: 10, q: ['-quality', '20'] }]
      : [{ q: ['-lossless', '1'] }, { q: ['-quality', '80'] }, { q: ['-quality', '55'] }, { q: ['-quality', '35'] }];

    let resultado;
    for (const it of intentos) {
      await runFfmpeg([
        '-y', '-loglevel', 'error', '-i', entrada,
        ...(esVideo ? ['-t', String(SEG_VIDEO)] : []),
        '-vcodec', 'libwebp', '-vf', filtro(it.fps), '-loop', '0', '-an',
        '-compression_level', '6', ...it.q, salida
      ], 90000);
      resultado = await fsp.readFile(salida);
      if (resultado.length <= limite) break;
    }
    return resultado;
  });
}

async function aOpus(buffer, segundos) {
  return conTmp(async (dir) => {
    const entrada = path.join(dir, 'in');
    const salida = path.join(dir, 'out.ogg');
    await fsp.writeFile(entrada, buffer);

    const base = ['-y', '-i', entrada, '-vn', '-t', String(segundos), '-ac', '1', '-ar', '48000'];
    const fin = ['-b:a', '64k', '-application', 'voip', '-af', 'volumedetect', '-f', 'ogg', salida];
    let res;
    try {
      res = await runFfmpeg([...base, '-c:a', 'libopus', ...fin]);
    } catch (e) {
      if (/Unknown encoder 'libopus'/i.test(String(e.stderr || e.message))) {
        res = await runFfmpeg([...base, '-c:a', 'opus', '-strict', '-2', ...fin]);
      } else {
        throw e;
      }
    }
    const m = String(res.stderr || '').match(/max_volume:\s*(-?[0-9.]+)\s*dB/i);
    const audio = await fsp.readFile(salida);
    if (audio.length < 100) throw new Error('El audio quedó vacío o inválido.');
    return { audio, maxDb: m ? Number(m[1]) : null };
  });
}

function contextoDe(msg) {
  const c = normalizeMessageContent(msg.message) || msg.message || {};
  return Object.values(c).find((v) => v && typeof v === 'object' && v.contextInfo)?.contextInfo;
}

// ── !play: búsqueda en YouTube → descarga (Cobalt / yt-dlp / pytubefix) → recodificado a MP3 ──
const PLAY_MAX_SEG = Number(process.env.PLAY_MAX_SEG || 900); // duración máxima (15 min por defecto)
const UA_WEB = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function formatearDuracion(seg) {
  if (!seg) return '';
  const h = Math.floor(seg / 3600), m = Math.floor((seg % 3600) / 60), s = seg % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

const _lista = (nombre, defecto) => (process.env[nombre]
  ? process.env[nombre].split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean)
  : defecto);
const PIPED_INSTANCIAS = _lista('PIPED_URLS', ['https://pipedapi.kavin.rocks', 'https://pipedapi.adminforge.de', 'https://api.piped.private.coffee']);
const INVIDIOUS_INSTANCIAS = _lista('INVIDIOUS_URLS', ['https://inv.nadeko.net', 'https://yewtu.be', 'https://invidious.nerdvpn.de']);

// Busca en YouTube (sin API key). Si recibe una URL de YouTube la usa directamente.
async function ytBuscar(consulta) {
  const limpio = String(consulta).trim();
  const mUrl = limpio.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{11})/i);
  if (mUrl) {
    const url = `https://www.youtube.com/watch?v=${mUrl[1]}`;
    let titulo = null;
    try {
      const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(8000) });
      if (r.ok) titulo = (await r.json())?.title || null;
    } catch {}
    return { id: mUrl[1], url, titulo, segundos: null };
  }

  try {
    const res = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(limpio)}&sp=EgIQAQ%3D%3D`, {
      headers: { 'User-Agent': UA_WEB, 'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8', Cookie: 'CONSENT=YES+cb; SOCS=CAI' },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const m = html.match(/var ytInitialData\s*=\s*(\{.+?\});\s*<\/script>/s) || html.match(/ytInitialData"\]\s*=\s*(\{.+?\});/s);
    if (!m) throw new Error('respuesta sin datos');
    const secciones = JSON.parse(m[1])?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    for (const s of secciones) {
      for (const it of s?.itemSectionRenderer?.contents || []) {
        const v = it.videoRenderer;
        if (!v?.videoId) continue;
        const segundos = (v.lengthText?.simpleText || '').split(':').reverse()
          .reduce((a, p, i) => a + Number(p) * 60 ** i, 0);
        if (!segundos) continue; // transmisiones en vivo
        return {
          id: v.videoId,
          url: `https://www.youtube.com/watch?v=${v.videoId}`,
          titulo: v.title?.runs?.map((r) => r.text).join('') || null,
          segundos
        };
      }
    }
    throw new Error('sin resultados');
  } catch (e) {
    console.error('[play] búsqueda directa falló:', e.message);
  }

  // Respaldo 1: instancias Piped
  for (const base of PIPED_INSTANCIAS) {
    try {
      const r = await fetch(`${base}/search?q=${encodeURIComponent(limpio)}&filter=videos`, { headers: { 'User-Agent': UA_WEB }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const it = ((await r.json()).items || []).find((x) => x.duration > 0 && /v=([\w-]{11})/.test(x.url || ''));
      if (it) {
        const id = it.url.match(/v=([\w-]{11})/)[1];
        return { id, url: `https://www.youtube.com/watch?v=${id}`, titulo: it.title || null, segundos: it.duration };
      }
    } catch (e) { console.error(`[play] búsqueda piped ${base}: ${e.message}`); }
  }

  // Respaldo 2: instancias Invidious
  for (const base of INVIDIOUS_INSTANCIAS) {
    try {
      const r = await fetch(`${base}/api/v1/search?q=${encodeURIComponent(limpio)}&type=video`, { headers: { 'User-Agent': UA_WEB }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const it = (await r.json()).find((x) => x.videoId && x.lengthSeconds > 0 && !x.liveNow);
      if (it) return { id: it.videoId, url: `https://www.youtube.com/watch?v=${it.videoId}`, titulo: it.title || null, segundos: it.lengthSeconds };
    } catch (e) { console.error(`[play] búsqueda invidious ${base}: ${e.message}`); }
  }

  // Respaldo 3: yt-dlp
  const { stdout } = await execFileAsync('yt-dlp', [
    '--no-playlist', '--skip-download', '--print', '%(id)s|||%(title)s|||%(duration)s', `ytsearch1:${limpio}`
  ], { timeout: 45000 });
  const [id, titulo, dur] = stdout.trim().split('\n')[0].split('|||');
  if (!id) throw new Error('sin resultados en YouTube');
  return { id, url: `https://www.youtube.com/watch?v=${id}`, titulo: titulo || null, segundos: Number(dur) || null };
}

// Proveedor 1: API de Cobalt (instancia propia o con acceso; ver COBALT_API_URL / COBALT_API_KEY)
async function audioCobalt(url) {
  const bases = (process.env.COBALT_API_URL || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  if (!bases.length) throw new Error('COBALT_API_URL no configurada');
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': UA_WEB };
  if (process.env.COBALT_API_KEY) headers.Authorization = `Api-Key ${process.env.COBALT_API_KEY}`;

  let ultimo = new Error('sin respuesta');
  for (const base of bases) {
    try {
      const r = await fetch(`${base}/`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url, downloadMode: 'audio', audioFormat: 'mp3', audioBitrate: '128' }),
        signal: AbortSignal.timeout(30000)
      });
      const j = await r.json().catch(() => null);
      if (!j) throw new Error(`respuesta inválida (HTTP ${r.status})`);
      if (j.status === 'error') throw new Error(j.error?.code || 'error de cobalt');
      if (!['tunnel', 'redirect'].includes(j.status) || !j.url) throw new Error(`estado inesperado: ${j.status}`);
      return await descargarBuffer(j.url);
    } catch (e) { ultimo = e; console.error(`[play] cobalt ${base}: ${e.message}`); }
  }
  throw ultimo;
}

// Proveedor 2: yt-dlp instalado en el servidor (ya extrae y convierte a mp3 con ffmpeg)
async function audioYtDlp(url) {
  return conTmp(async (dir) => {
    await execFileAsync('yt-dlp', [
      '-f', 'bestaudio/best', '--no-playlist', '-x', '--audio-format', 'mp3', '--audio-quality', '5',
      '--ffmpeg-location', FFMPEG_BIN, '-o', path.join(dir, 'yt.%(ext)s'), url
    ], { timeout: 180000, maxBuffer: 16 * 1024 * 1024 });
    const f = (await fsp.readdir(dir)).find((n) => n.startsWith('yt.'));
    if (!f) throw new Error('yt-dlp no generó archivo');
    return fsp.readFile(path.join(dir, f));
  });
}

// Proveedor 3: servidor pytubefix (el método anterior de !play)
async function audioPytube(url) {
  const baseServer = (process.env.PYTUBE_SERVER_URL || 'http://127.0.0.1:5000').replace(/\/+$/, '');
  const res = await fetch(`${baseServer}/audio?q=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) {
    const errJson = await res.json().catch(() => null);
    throw new Error(errJson?.error || `HTTP ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

function esMp3(buf) {
  return buf.length > 3 && ((buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0));
}

// Recodifica cualquier audio (webm/opus, m4a, etc.) a MP3 128 kbps
async function aMp3(buffer) {
  return conTmp(async (dir) => {
    const entrada = path.join(dir, 'in.bin');
    const salida = path.join(dir, 'out.mp3');
    await fsp.writeFile(entrada, buffer);
    await runFfmpeg(['-y', '-loglevel', 'error', '-i', entrada, '-vn', '-map_metadata', '-1',
      '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '2', salida], 180000);
    return fsp.readFile(salida);
  });
}

// Proveedor 4: instancias Piped (devuelven las URLs de audio del video)
async function audioPiped(id) {
  let ultimo = new Error('sin instancias');
  for (const base of PIPED_INSTANCIAS) {
    try {
      const r = await fetch(`${base}/streams/${id}`, { headers: { 'User-Agent': UA_WEB }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const streams = ((await r.json()).audioStreams || []).filter((s) => s.url);
      if (!streams.length) throw new Error('sin audio');
      streams.sort((a, b) => (/mp4|m4a/.test(b.mimeType || '') ? 1 : 0) - (/mp4|m4a/.test(a.mimeType || '') ? 1 : 0) || (b.bitrate || 0) - (a.bitrate || 0));
      return await descargarBuffer(streams[0].url);
    } catch (e) { ultimo = e; console.error(`[play] piped ${base}: ${e.message}`); }
  }
  throw ultimo;
}

// Proveedor 5: instancias Invidious
async function audioInvidious(id) {
  let ultimo = new Error('sin instancias');
  for (const base of INVIDIOUS_INSTANCIAS) {
    try {
      const r = await fetch(`${base}/api/v1/videos/${id}?local=true`, { headers: { 'User-Agent': UA_WEB }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const fmts = ((await r.json()).adaptiveFormats || []).filter((f) => String(f.type || '').startsWith('audio/') && f.url);
      if (!fmts.length) throw new Error('sin audio');
      fmts.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
      const u = fmts[0].url.startsWith('/') ? base + fmts[0].url : fmts[0].url;
      return await descargarBuffer(u);
    } catch (e) { ultimo = e; console.error(`[play] invidious ${base}: ${e.message}`); }
  }
  throw ultimo;
}

async function obtenerAudioMp3(video) {
  const proveedores = [];
  if (process.env.COBALT_API_URL) proveedores.push(['cobalt', (v) => audioCobalt(v.url)]);
  proveedores.push(
    ['yt-dlp', (v) => audioYtDlp(v.url)],
    ['pytubefix', (v) => audioPytube(v.url)],
    ['piped', (v) => audioPiped(v.id)],
    ['invidious', (v) => audioInvidious(v.id)]
  );

  const errores = [];
  for (const [nombre, fn] of proveedores) {
    try {
      const crudo = await fn(video);
      if (!crudo || crudo.length < 1000) throw new Error('archivo vacío');
      const mp3 = esMp3(crudo) ? crudo : await aMp3(crudo);
      if (mp3.length < 1000) throw new Error('mp3 vacío');
      console.log(`[play] descarga OK con ${nombre} (${(mp3.length / 1048576).toFixed(1)} MB)`);
      return mp3;
    } catch (e) {
      const msg = String(e.stderr || e.message || e).split('\n').filter(Boolean).pop() || 'error';
      errores.push(`${nombre}: ${msg.slice(0, 80)}`);
      console.error(`[play] ${nombre} falló:`, e.message);
    }
  }
  throw new Error(errores.join(' | '));
}

// ── Búsqueda en TikTok (vía Tikwm) ───────────────────────────────────────────
async function buscarTikTok(consulta, cantidad = 10) {
  const hosts = ['https://www.tikwm.com/api/feed/search', 'https://tikwm.com/api/feed/search'];
  const headers = {
    'User-Agent': UA_NAV,
    Accept: 'application/json, text/plain, */*',
    Origin: 'https://www.tikwm.com',
    Referer: 'https://www.tikwm.com/',
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
  };
  let ultimoError = new Error('Sin respuesta de Tikwm');
  for (const host of hosts) {
    for (let intento = 1; intento <= 2; intento++) {
      try {
        const res = await fetch(host, {
          method: 'POST',
          headers,
          body: new URLSearchParams({ keywords: consulta, count: String(cantidad), cursor: '0', web: '1', hd: '1' }).toString(),
          signal: AbortSignal.timeout(15000)
        });
        const texto = await res.text();
        if (!res.ok) { ultimoError = new Error(`HTTP ${res.status}`); if (res.status === 403 || res.status === 429) break; continue; }
        let json;
        try { json = JSON.parse(texto); } catch { ultimoError = new Error('respuesta no JSON'); continue; }
        if (json.code === 0 && Array.isArray(json.data?.videos)) {
          if (!json.data.videos.length) throw new Error('sin resultados en TikTok');
          return json.data.videos;
        }
        ultimoError = new Error(`tikwm code ${json.code}: ${json.msg}`);
        if (/limit/i.test(String(json.msg || ''))) await new Promise((r) => setTimeout(r, 1500)); // límite: 1 consulta/seg
      } catch (e) {
        ultimoError = e;
        if (/sin resultados/.test(e.message)) throw e;
      }
    }
  }
  console.error('[tiktok-search]', ultimoError.message);
  throw ultimoError;
}

const normalizarTxt = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ');

// Elige el resultado cuyo sonido/título coincide más con lo buscado
function mejorSonidoTikTok(videos, consulta) {
  const palabras = [...new Set(normalizarTxt(consulta).split(/\s+/).filter((p) => p.length > 1))];
  let mejor = null, mejorPuntos = -1, mejorCobertura = 0;
  for (const v of videos) {
    if (!(v.music_info?.play || v.music || v.play)) continue;
    const sonido = normalizarTxt(`${v.music_info?.title || ''} ${v.music_info?.author || ''}`);
    const todo = `${sonido} ${normalizarTxt(`${v.title || ''} ${v.author?.unique_id || ''} ${v.author?.nickname || ''}`)}`;
    const cobertura = palabras.filter((p) => todo.includes(p)).length;
    const puntos = palabras.filter((p) => sonido.includes(p)).length * 2 + cobertura;
    if (puntos > mejorPuntos) { mejor = v; mejorPuntos = puntos; mejorCobertura = cobertura; }
  }
  return { video: mejor, cobertura: mejorCobertura, requerido: Math.max(1, Math.ceil(palabras.length / 2)) };
}

function compactarNumero(n) {
  n = Number(n) || 0;
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n);
}

// !play por TikTok: busca, descarga el sonido del mejor resultado y lo deja en MP3
async function obtenerAudioTikTok(consulta, estricto = true) {
  const videos = await buscarTikTok(consulta, 12);
  const { video: v, cobertura, requerido } = mejorSonidoTikTok(videos, consulta);
  if (!v) throw new Error('los resultados no traen audio');
  if (estricto && cobertura < requerido) throw new Error('sin coincidencias claras');
  const candidatos = [v.music_info?.play, v.music, v.play, v.hdplay].filter(Boolean);
  let ultimo = new Error('TikTok no devolvió audio');
  for (const u of candidatos) {
    try {
      const crudo = await descargarBuffer(u, { Referer: 'https://www.tiktok.com/' });
      const mp3 = esMp3(crudo) ? crudo : await aMp3(crudo);
      if (mp3.length < 1000) throw new Error('mp3 vacío');
      const titulo = v.music_info?.title
        ? `${v.music_info.title}${v.music_info.author ? ' - ' + v.music_info.author : ''}`
        : (v.title || consulta);
      return { mp3, titulo, segundos: v.music_info?.duration || v.duration || null };
    } catch (e) { ultimo = e; console.error('[play/tiktok] fuente falló:', e.message); }
  }
  throw ultimo;
}

// Último recurso: vista previa de 30 s (Deezer / iTunes, sin API key)
async function obtenerVistaPrevia(consulta) {
  const errores = [];
  let hallado = null;
  try {
    const r = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(consulta)}&limit=5`, { signal: AbortSignal.timeout(10000) });
    const t = ((await r.json()).data || []).find((x) => x.preview);
    if (t) hallado = { url: t.preview, titulo: `${t.title} - ${t.artist?.name || ''}`.replace(/ - $/, '') };
    else errores.push('deezer: sin resultados');
  } catch (e) { errores.push(`deezer: ${e.message}`); }
  if (!hallado) {
    try {
      const r = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(consulta)}&media=music&entity=song&limit=5`, { signal: AbortSignal.timeout(10000) });
      const t = ((await r.json()).results || []).find((x) => x.previewUrl);
      if (t) hallado = { url: t.previewUrl, titulo: `${t.trackName} - ${t.artistName}` };
      else errores.push('itunes: sin resultados');
    } catch (e) { errores.push(`itunes: ${e.message}`); }
  }
  if (!hallado) throw new Error(errores.join(' | '));
  const crudo = await descargarBuffer(hallado.url);
  const mp3 = esMp3(crudo) ? crudo : await aMp3(crudo);
  return { mp3, titulo: hallado.titulo, segundos: 30, preview: true };
}

// Orquesta todas las fuentes en silencio; solo deja el resumen en la consola del servidor
async function obtenerCancion(consulta) {
  const query = String(consulta || '').trim();
  if (!query) throw new Error('Escribe el nombre de la canción.');

  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=1`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`Error iTunes HTTP ${res.status}`);

  const data = await res.json();
  const track = data?.results?.[0];
  if (!track?.previewUrl) {
    throw new Error('No se encontró la canción en iTunes.');
  }

  const audioRes = await fetch(track.previewUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(20000)
  });
  if (!audioRes.ok) throw new Error('Error descargando el audio.');

  const rawBuf = Buffer.from(await audioRes.arrayBuffer());
  const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const tmpDir = path.join(os.tmpdir(), `itunes_${id}`);
  const inFile = path.join(tmpDir, 'in.m4a');
  const outMp3 = path.join(tmpDir, 'out.mp3');

  await fsp.mkdir(tmpDir, { recursive: true });
  try {
    await fsp.writeFile(inFile, rawBuf);
    await execFileAsync(
      FFMPEG_BIN,
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', inFile, '-vn',
        '-acodec', 'libmp3lame', '-ab', '128k', '-ar', '44100',
        outMp3
      ],
      { timeout: 60000 }
    );

    const mp3 = await fsp.readFile(outMp3);
    const titulo = `${track.artistName ? `${track.artistName} - ` : ''}${track.trackName || query}`.slice(0, 80);
    return { mp3, titulo };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}
function setAjuste(botId, cambios) {
  const d = leerDatos();
  d.bots = d.bots || {};
  d.bots[botId] = { activo: true, bienvenida: true, ...(d.bots[botId] || {}), ...cambios };
  guardarDatos(d);
}

// Texto del mensaje al que se responde (lo usan !play, !mayus, etc.)
function obtenerTextoCitado(contenido) {
  const ctx = contenido?.extendedTextMessage?.contextInfo;
  const c = ctx?.quotedMessage ? (normalizeMessageContent(ctx.quotedMessage) || ctx.quotedMessage) : null;
  return c?.conversation || c?.extendedTextMessage?.text || c?.imageMessage?.caption || c?.videoMessage?.caption || '';
}
function normalizarNumeroJid(jid = '') {
  return String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');
}

function obtenerUsuarioObjetivo(msg, contenido, args) {
  const ctx =
    contenido?.extendedTextMessage?.contextInfo ||
    Object.values(contenido || {}).find((v) => v && typeof v === 'object' && v.contextInfo)?.contextInfo;

  if (ctx?.mentionedJid?.length) return ctx.mentionedJid[0];
  if (ctx?.participant) return ctx.participant;

  const num = (args[0] || '').replace(/\D/g, '');
  if (num.length >= 7) return `${num}@s.whatsapp.net`;
  return null;
}

async function verificarPermisosGrupo(sock, from, senderJid) {
  if (!from.endsWith('@g.us')) {
    return { ok: false, error: '⚠️ Este comando solo funciona dentro de grupos.' };
  }

  const meta = await sock.groupMetadata(from);
  const senderNum = normalizarNumeroJid(senderJid);
  const botNum = normalizarNumeroJid(sock.user?.id || '');

  // Dueño real del grupo (superadmin o meta.owner)
  const ownerParticipant = meta.participants.find((p) => p.admin === 'superadmin');
  const ownerJid = meta.owner || ownerParticipant?.id || '';
  const ownerNum = normalizarNumeroJid(ownerJid);

  const botLidNum = normalizarNumeroJid(sock.user?.lid || '');
  const coincide = (p, num) =>
    !!num && [p.id, p.lid, p.phoneNumber].filter(Boolean).map(normalizarNumeroJid).includes(num);

  const senderPart = meta.participants.find((p) => coincide(p, senderNum));
  const botPart = meta.participants.find((p) => coincide(p, botNum) || coincide(p, botLidNum));

  if (!botPart?.admin) {
    return { ok: false, error: '⚠️ Necesito ser administrador del grupo para ejecutar este comando.' };
  }

  const esAdminGrupo = !!senderPart?.admin || (ownerNum && senderNum === ownerNum);
  const esDuenoBot = senderNum === OWNER_NUM;
  if (!esAdminGrupo && !esDuenoBot) {
    return { ok: false, error: '⛔ Solo los administradores del grupo pueden usar este comando.' };
  }

  return { ok: true, meta, ownerJid, botNum };
}
function buscarMedia(msg) {
  const tipos = ['imageMessage', 'videoMessage', 'stickerMessage'];
  const propio = normalizeMessageContent(msg.message) || msg.message || {};
  for (const tipo of tipos) {
    if (propio[tipo]) return { tipo, info: propio[tipo], origen: msg };
  }

  const ctx = contextoDe(msg);
  const citado = ctx?.quotedMessage && (normalizeMessageContent(ctx.quotedMessage) || ctx.quotedMessage);
  if (!citado) return null;

  for (const tipo of tipos) {
    if (!citado[tipo]) continue;
    const guardado = mediaCache.get(ctx.stanzaId);
    const info = citado[tipo];
    if (!guardado && !info.url && !info.directPath) return { tipo, info, origen: null };
    return {
      tipo,
      info,
      origen: guardado || {
        key: { remoteJid: msg.key.remoteJid, id: ctx.stanzaId, participant: ctx.participant },
        message: citado
      }
    };
  }
  return null;
}

async function descargarMediaSeguro(sock, origen) {
  const buf = await downloadMediaMessage(origen, 'buffer', {}, {
    logger: pino({ level: 'silent' }),
    reuploadRequest: sock.updateMediaMessage
  });
  if (!Buffer.isBuffer(buf) || !buf.length) throw new Error('WhatsApp no devolvió datos.');
  if (buf.length > MAX_MEDIA_BYTES) throw new Error('El archivo supera 12 MB.');
  return buf;
}

/**
 * Detecta un sticker en el mensaje actual o en el mensaje citado/respondido.
 * Retorna { buffer, isAnimated, origen } o null si no hay sticker.
 */
async function obtenerSticker(sock, msg, mediaCache) {
  const contenidoPropio = normalizeMessageContent(msg.message) || msg.message || {};
  const ctx = contextoDe(msg);

  const citado = ctx?.quotedMessage
    ? (normalizeMessageContent(ctx.quotedMessage) || ctx.quotedMessage)
    : null;

  // 1) Buscar sticker en el mensaje citado o en el mensaje propio
  let stickerInfo = citado?.stickerMessage || contenidoPropio?.stickerMessage;
  if (!stickerInfo) return null;

  // 2) Resolver el mensaje de origen para descargar
  let origen = msg;
  if (citado?.stickerMessage) {
    const cacheado = ctx?.stanzaId && mediaCache?.get(ctx.stanzaId);
    if (cacheado) {
      origen = cacheado;
    } else if (stickerInfo.url || stickerInfo.directPath) {
      origen = {
        key: {
          remoteJid: msg.key.remoteJid,
          id: ctx.stanzaId,
          participant: ctx.participant
        },
        message: { stickerMessage: stickerInfo }
      };
    } else {
      throw new Error('No se pudo descargar el sticker citado (mensaje muy antiguo sin caché).');
    }
  }

  // 3) Descargar el WebP como Buffer
  const buffer = await downloadMediaMessage(
    origen,
    'buffer',
    {},
    {
      logger: pino({ level: 'silent' }),
      reuploadRequest: sock.updateMediaMessage
    }
  );

  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw new Error('WhatsApp no devolvió datos del sticker.');
  }

  return {
    buffer,
    isAnimated: Boolean(stickerInfo.isAnimated),
    origen
  };
}

async function enviarStickerConAudio(sock, chatJid, stickerBuffer, audioBuffer, animado) {
  const uploadFn = sock.waUploadToServer;
  if (typeof uploadFn !== 'function') {
    throw new Error('Baileys no expuso waUploadToServer.');
  }
  const [st, au] = await Promise.all([
    prepareWAMessageMedia(
      { sticker: stickerBuffer, isAnimated: Boolean(animado), mimetype: 'image/webp' },
      { upload: uploadFn }
    ),
    prepareWAMessageMedia(
      { audio: audioBuffer, ptt: true, mimetype: 'audio/ogg; codecs=opus' },
      { upload: uploadFn }
    )
  ]);
  if (!st?.stickerMessage || !au?.audioMessage) {
    throw new Error('No se pudo preparar el sticker o subir su audio.');
  }

  st.stickerMessage.audioMessage = au.audioMessage;
  st.stickerMessage.isAnimated = Boolean(animado);

  const idEnviado = await sock.relayMessage(chatJid, {
    audioStickerMessage: { message: st },
    messageContextInfo: { messageSecret: randomBytes(32) }
  }, {});
  if (idEnviado) guardarAudioDeSticker(idEnviado, audioBuffer);
}

const claveSesionSaudio = (msg) =>
  `${msg.key.remoteJid}:${msg.key.fromMe ? 'yo' : (msg.key.participant || msg.key.remoteJid)}`;

function limpiarSesionesSaudio() {
  const ahora = Date.now();
  for (const [k, v] of sesionesSaudio.entries()) {
    if (v.expira <= ahora) sesionesSaudio.delete(k);
  }
}

async function manejarAudioPendiente({ sock, msg, from }) {
  limpiarSesionesSaudio();
  if (!soporteAudioStickerOk || !sesionesSaudio.size) return false;

  const clave = claveSesionSaudio(msg);
  const sesion = sesionesSaudio.get(clave);
  if (!sesion) return false;

  const contenido = normalizeMessageContent(msg.message) || msg.message || {};
  let esAudio = Boolean(contenido.audioMessage);
  if (!esAudio && contenido.documentMessage) {
    const d = contenido.documentMessage;
    esAudio = String(d.mimetype || '').startsWith('audio/') ||
      /\.(mp3|m4a|aac|wav|ogg|opus|flac|amr)$/i.test(String(d.fileName || ''));
  }
  if (!esAudio) return false;

  try {
    const bruto = await descargarMediaSeguro(sock, msg);
    const { audio } = await aOpus(bruto, SEG_AUDIO_MAX);
    sesionesSaudio.delete(clave);
    await enviarStickerConAudio(sock, from, sesion.sticker, audio, sesion.animado);
  } catch (e) {
    console.error('[saudio] error con el audio:', e);
    await sock.sendMessage(from, {
      text: '⚠️ No pude usar ese audio (' + String(e.message || e).slice(0, 200) + ').\nPuedes enviar otro sin repetir el comando.'
    }, { quoted: msg });
  }
  return true;
}

async function comandoSaudio({ sock, msg, from, reply }) {
  limpiarSesionesSaudio();
  if (!soporteAudioStickerOk) {
    return reply(`⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ Stickers con sonido no disponibles: ${errorSoporteAudioSticker}`);
  }

  const uso = '⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n 🎧 *STICKER CON SONIDO*\n\nResponde a un video, imagen o sticker con *!saudio*.\n• Video con sonido: uso sus primeros 5 segundos de audio.\n• Imagen, sticker o video sin sonido: te pediré una nota de voz (máx. 10 s).';
  const media = buscarMedia(msg);
  if (!media) return reply(uso);
  if (!media.origen) {
    return reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ No pude descargar ese archivo (se envió antes de que el bot estuviera activo).\nEnvíalo de nuevo con !saudio en el pie de foto.');
  }

  const inyectarMeta = (buf) => {
    const metaJson = Buffer.from(JSON.stringify({
      'sticker-pack-id': 'leonex-bot',
      'sticker-pack-name': `${bot_name || subbot_name}`,
      'sticker-pack-publisher': `From ${msg.pushName || 'Usuario'}`
    }));
    const exif = Buffer.concat([
      Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, metaJson.length & 255, (metaJson.length >> 8) & 255, (metaJson.length >> 16) & 255, (metaJson.length >> 24) & 255, 0x16, 0x00, 0x00, 0x00]),
      metaJson
    ]);
    return ponerExifWebp(buf, exif);
  };

  try {
    await reply('⏳ `Creando Sticker Con Audio`⏳ ');
    const original = await descargarMediaSeguro(sock, media.origen);
    const clave = claveSesionSaudio(msg);

    if (media.tipo === 'stickerMessage') {
      sesionesSaudio.set(clave, {
        sticker: inyectarMeta(original),
        animado: Boolean(media.info.isAnimated),
        expira: Date.now() + SESION_TTL_MS
      });
      return reply(`⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n🎨 Sticker listo. Envíame ahora un *audio de máximo ${SEG_AUDIO_MAX} segundos* (nota de voz o archivo de audio).\n⏱️ Tienes 2 minutos.`);
    }

    const esVideo = media.tipo === 'videoMessage';
    const sticker = inyectarMeta(await crearStickerWebp(original, esVideo));

    if (esVideo) {
      let audio = null;
      try {
        const r = await aOpus(original, SEG_VIDEO);
        if (r.maxDb !== null && r.maxDb >= -50) audio = r.audio;
      } catch { /* sin pista de audio */ }

      if (audio) {
        await enviarStickerConAudio(sock, from, sticker, audio, true);
        return;
      }
    }

    sesionesSaudio.set(clave, {
      sticker,
      animado: esVideo,
      expira: Date.now() + SESION_TTL_MS
    });
    return reply(`⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n🖼️ Sticker listo. Envíame ahora un *audio de máximo ${SEG_AUDIO_MAX} segundos* (nota de voz o archivo de audio).\n⏱️ Tienes 2 minutos.`);
  } catch (e) {
    console.error('[saudio] error:', e);
    return reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ No pude preparar el sticker con sonido.\n_Detalle: ' + String(e.message || e).slice(0, 250) + '_');
  }

}
const TIEMPO_MUERTE_CLAN_MS = 24 * 60 * 60 * 1000;

function jidClanBase(jid = '') {
  return String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');
}
// ── Sistema de Casamiento completo ───────────────────────────────────────────
const TIEMPO_PROPUESTA_MS = 2 * 60 * 1000; // 2 minutos para aceptar/rechazar
const propuestasMatrimonio = new Map(); // clave -> { deJid, paraJid, keysObjetivo: Set, chatJid, expira }

function jidCasamientoBase(jid = '') {
  return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

async function obtenerClavesUsuarioCasamiento(sock, from, jid) {
  const keys = new Set();
  const base = jidCasamientoBase(jid);
  if (base) keys.add(base);

  if (from && String(from).endsWith('@g.us') && jid) {
    try {
      const meta = await sock.groupMetadata(from);
      const p = (meta?.participants || []).find((x) =>
        [x.id, x.lid, x.phoneNumber].filter(Boolean).some((cand) =>
          cand === jid || jidCasamientoBase(cand) === base
        )
      );
      if (p) {
        for (const campo of [p.id, p.lid, p.phoneNumber]) {
          const n = jidCasamientoBase(campo);
          if (n) keys.add(n);
        }
      }
    } catch {}
  }

  if (sock?.signalRepository?.lidMapping && jid) {
    try {
      if (String(jid).endsWith('@lid')) {
        const pn = await sock.signalRepository.lidMapping.getPNForLID(jid);
        if (jidCasamientoBase(pn)) keys.add(jidCasamientoBase(pn));
      } else {
        const lid = await sock.signalRepository.lidMapping.getLIDForPN(jid);
        if (jidCasamientoBase(lid)) keys.add(jidCasamientoBase(lid));
      }
    } catch {}
  }

  return [...keys];
}

function getDbCasamiento() {
  const db = leerDoc('casamientos_data', { parejas: {} });
  if (!db.parejas || typeof db.parejas !== 'object') db.parejas = {};
  return db;
}

function guardarDbCasamiento(db) {
  guardarDoc('casamientos_data', db);
}

function buscarParejaDe(db, userJid, clavesExtra = []) {
  const posibles = new Set([jidCasamientoBase(userJid), ...clavesExtra].filter(Boolean));
  if (!posibles.size) return null;
  for (const [idPareja, p] of Object.entries(db.parejas)) {
    const a = jidCasamientoBase(p.u1);
    const b = jidCasamientoBase(p.u2);
    if (posibles.has(a)) return { idPareja, pareja: p, companeroJid: p.u2 };
    if (posibles.has(b)) return { idPareja, pareja: p, companeroJid: p.u1 };
  }
  return null;
}

function limpiarPropuestasExpiradas() {
  const ahora = Date.now();
  for (const [k, v] of propuestasMatrimonio.entries()) {
    if (v.expira <= ahora) propuestasMatrimonio.delete(k);
  }
}

function buscarPropuestaParaUsuario(clavesUsuario) {
  limpiarPropuestasExpiradas();
  for (const prop of new Set(propuestasMatrimonio.values())) {
    if (prop.expira <= Date.now()) continue;
    if (clavesUsuario.some((k) => prop.keysObjetivo.has(k))) return prop;
  }
  return null;
}

function borrarPropuesta(prop) {
  for (const [k, v] of propuestasMatrimonio.entries()) {
    if (v === prop) propuestasMatrimonio.delete(k);
  }
}

function formatearTiempoRestante(ms) {
  const tot = Math.max(1, Math.ceil(ms / 1000));
  const dias = Math.floor(tot / 86400);
  const horas = Math.floor((tot % 86400) / 3600);
  const mins = Math.floor((tot % 3600) / 60);
  const segs = tot % 60;
  if (dias > 0) return `${dias}d ${horas}h`;
  if (horas > 0) return `${horas}h ${mins}m`;
  if (mins > 0) return `${mins}m ${segs}s`;
  return `${segs}s`;
}


function getDbClanes() {
  const db = leerDoc('clanes_data', { clanes: {}, muertosClan: {} });
  if (!db.clanes || typeof db.clanes !== 'object') db.clanes = {};
  if (!db.muertosClan || typeof db.muertosClan !== 'object') db.muertosClan = {};
  return db;
}

function guardarDbClanes(db) {
  guardarDoc('clanes_data', db);
}

function tiempoMuertoClan(db, userJid) {
  const key = jidClanBase(userJid);
  if (!key) return 0;
  const exp = db.muertosClan[key];
  if (!exp) return 0;
  const restante = exp - Date.now();
  if (restante <= 0) {
    delete db.muertosClan[key];
    guardarDbClanes(db);
    return 0;
  }
  return restante;
}

function formatearDuracionClan(ms) {
  const totalSeg = Math.ceil(ms / 1000);
  const h = Math.floor(totalSeg / 3600);
  const m = Math.floor((totalSeg % 3600) / 60);
  const s = totalSeg % 60;
  return `${h}h ${m}m ${s}s`;
}

// ── Inicio del bot ───────────────────────────────────────────────────────────
async function leonBotStart(opts = {}) {
  const { sessionDir = 'auth_info_baileys', numero = null, esSub = false, onCode = null } = opts;
  const etiqueta = esSub ? `SUBBOT ${numero}` : 'LEON BOT';
  const botId = esSub ? `sub-${numero}` : 'principal'; // clave de los ajustes propios de este bot

  console.log(`▶️ Iniciando ${etiqueta}...`);
  const { state, saveCreds } = await usarAuthState(sessionDir);
  console.log(`🔐 ${etiqueta}: sesión registrada = ${!!state.creds.registered}`);

  // Si la consulta de versión se cuelga, se sigue con la versión por defecto de Baileys
  let version;
  try {
    ({ version } = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout 10s')), 10000))
    ]));
  } catch (e) {
    console.error(`[${etiqueta}] versión de WhatsApp no disponible (${e.message}), uso la de Baileys.`);
  }

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: pino({ level: 'silent' }),
    ...((esSub || !USAR_QR) ? { printQRInTerminal: false, browser: ['Ubuntu', 'Chrome', '22.04.4'] } : {})
  });

  if (esSub) subBots.set(numero, { sock });
  extras.registrarBot(botId, sock); // para los recordatorios
  cmd100.registrarEventos(sock);

  sock.ev.on('creds.update', saveCreds);

  // Bot principal: vincular por código en vez de QR
  if (!esSub && !USAR_QR && !state.creds.registered) {
    let numPrincipal = limpiarNumero(opts.numeroPrincipal || process.env.BOT_NUMBER || leerbot.numero || NUMERO_BOT);
    if (!numPrincipal && !process.stdin.isTTY) {
      throw new Error('Falta el número del bot. En Render define la variable de entorno BOT_NUMBER (ej: 595981123456).');
    }
    if (!numPrincipal) {
      numPrincipal = limpiarNumero(await preguntar('📱 Número del bot con código de país, sin + (ej: 595981123456): '));
    }
    if (numPrincipal.length < 8 || numPrincipal.length > 15) {
      throw new Error('Número inválido. Define BOT_NUMBER o escríbelo en formato internacional sin + (ej: 595981123456).');
    }
    opts.numeroPrincipal = numPrincipal;
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(numPrincipal);
        const bonito = String(code).match(/.{1,4}/g).join('-');
        console.log('\n══════════════════════════════════════');
        console.log(`🔑 CÓDIGO DE VINCULACIÓN: ${bonito}`);
        console.log('══════════════════════════════════════');
        console.log('WhatsApp → Ajustes → Dispositivos vinculados → Vincular con el número de teléfono → escribe el código.\n');
      } catch (e) {
        console.error('[LEON BOT] No se pudo generar el código de vinculación:', e.message);
      }
    }, 3000);
  }

  // Subbot nuevo: pedir código de vinculación (solo si hay a quién mandárselo)
  if (esSub && onCode && !state.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(numero);
        await onCode(code);
      } catch (e) {
        console.error(`[${etiqueta}] pairing:`, e);
        await eliminarSubBot(numero);
        try { await onCode(null, e); } catch {}
      }
    }, 3000);
  }

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (connection) console.log(`[${etiqueta}] connection = ${connection}`);

    if (qr && !esSub && USAR_QR) {
      ultimoQR = qr;
      console.log('📲 QR listo: abre la URL de tu servicio en Render y escanéalo desde ahí.');
    }

    if (connection === 'open') {
      console.log(`✅ ${etiqueta} conectado`);
      if (!esSub) { botConectado = true; ultimoQR = null; }
      opts.intentos = 0;
    }

    if (connection === 'close') {
      const reason = lastDisconnect?.error?.output?.statusCode;
      console.log(`${etiqueta} se desconectó, código:`, reason);
      if (!esSub) botConectado = false;
      if (esSub && !subBots.has(numero)) return; // fue eliminado a propósito

      if (reason === DisconnectReason.loggedOut) {
        if (esSub) {
          console.log(`${etiqueta}: sesión cerrada, se elimina.`);
          eliminarSubBot(numero);
        } else {
          console.log('Sesión cerrada desde el celular: se borra y se genera un QR nuevo.');
          borrarSesionMongo(path.basename(sessionDir)).finally(() => {
            try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch {}
            setTimeout(() => leonBotStart({ ...opts }).catch((e) => console.error('reconexión:', e)), 3000);
          });
        }
        return;
      }

      // Subbot que nunca llegó a vincularse: no reintentar para siempre
      opts.intentos = (opts.intentos || 0) + 1;
      if (esSub && !state.creds.registered && reason !== DisconnectReason.restartRequired && opts.intentos >= 3) {
        console.log(`${etiqueta}: no se vinculó, se elimina.`);
        eliminarSubBot(numero);
        return;
      }

      console.log('Reconectando...');
      setTimeout(() => leonBotStart({ ...opts, onCode: null }).catch((e) => console.error('reconexión:', e)), 3000);
    }
  });

  // ── BIENVENIDA AUTOMÁTICA EN GRUPOS ────────────────────────────────────────
  sock.ev.on('group-participants.update', async (evento) => {
    console.log('[group-participants.update]:', JSON.stringify(evento));
    try {
      const { id: groupJid, participants, action } = evento;
      if (action !== 'add' || !participants?.length) return;

      // Respeta: apagado global, bot apagado y bienvenida desactivada (de ESTE bot)
      const aj = getAjustes(botId);
      if (aj.globalOff || !aj.activo || !aj.bienvenida) return;

      let nombreGrupo = 'el grupo';
      let totalMiembros = '';
      let descLimpia = '';

      try {
        const meta = await sock.groupMetadata(groupJid);
        nombreGrupo = meta.subject || 'el grupo';
        totalMiembros = meta.participants?.length ? `\n👥 *Miembros actuales:* ${meta.participants.length}` : '';
        if (meta.desc) descLimpia = `\n\n📌 *Descripción:*\n_${meta.desc.slice(0, 300)}_`;
      } catch (e) {
        console.error('[bienvenida metadata]:', e);
      }

      for (const participante of participants) {
        const jidMencion = typeof participante === 'string'
          ? participante
          : (participante?.phoneNumber || participante?.id || participante?.lid);
        if (!jidMencion) continue;

        const tagUsuario = String(jidMencion).split('@')[0].split(':')[0];

        const mensajeBienvenida =
          `┏━━━━━━━━━━━━━━━━━━━┓\n` +
          `   ⚡ 𝗕𝗜𝗘𝗡𝗩𝗘𝗡𝗜𝗗𝗢/𝗔 ⚡\n` +
          `┗━━━━━━━━━━━━━━━━━━━┛\n\n` +
          `¡Hola @${tagUsuario}! 👋\n` +
          `Te damos la bienvenida a *${nombreGrupo}*.` +
          totalMiembros +
          `\n💡 _Escribe *!Menu* para ver todos los comandos disponibles._` +
          descLimpia;

        await sock.sendMessage(groupJid, {
          text: mensajeBienvenida,
          mentions: [jidMencion]
        });
      }
    } catch (err) {
      console.error('[bienvenida]:', err);
    }
  });
  // La clave va SOLO en la variable de entorno GROQ_API_KEY (nunca en el código)
  const cliente = process.env.GROQ_API_KEY ? new groq({ apiKey: process.env.GROQ_API_KEY }) : null;

  let ultimavez = 0
  const coldown = 40 * 1000
  let cold = 10 * 1000
  let ultimate = 0
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const m of messages) guardarMedia(m);
    if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        if (!msg.message) continue;
        if (msg.key.remoteJid === 'status@broadcast') continue;

        const from = msg.key.remoteJid;
        const reply = (t) => sock.sendMessage(from, { text: t }, { quoted: msg });

        // 1) Si el usuario tiene una sesión de !saudio pendiente y manda audio, se procesa aquí
        if (await manejarAudioPendiente({ sock, msg, from })) continue;

        const contenido = normalizeMessageContent(msg.message) || msg.message;
        const texto =
          contenido.conversation ||
          contenido.extendedTextMessage?.text ||
          contenido.imageMessage?.caption ||
          contenido.videoMessage?.caption ||
          '';

        // Extras: antilink + XP por mensaje (corre con CADA texto, antes del filtro de prefijo)
        if (texto) {
          const aj0 = getAjustes(botId);
          if (!aj0.globalOff && aj0.activo) {
            if (await extras.alMensaje({ sock, msg, from, texto })) continue;
            if (await cmd100.alMensaje({ sock, msg, from, texto })) continue;
          }
        }

        if (!texto ) continue;
        if(!texto.startsWith(PREFIX)) continue

        console.log('Usuario:' + ' ' + '`' + `${msg.pushName || 'Desconocido'}` + '`' + ' ' + `Envió: ${texto}`);

        const args = texto.slice(PREFIX.length).trim().split(/\s+/);
        const command = (args.shift() || '').toLowerCase();
        const q = args.join(' ');

        // ── Permisos ──────────────────────────────────────────────────────────
        const senderN = numDe(msg.key.participantAlt || msg.key.participant || msg.key.remoteJid);
        const botN = numDe(sock.user?.id);
        const owners = (leerDatos().owners || []).map(String);
        const esOwnerGlobal = senderN === OWNER_NUM || (msg.key.fromMe && !esSub);
        const esOwner = esOwnerGlobal || !!msg.key.fromMe || (!!botN && senderN === botN) || owners.includes(senderN);

        // Apagado/encendido GLOBAL (anti-spam): solo el dueño principal
        if (command === 'globaloff' || command === 'globalon') {
          if (!esOwnerGlobal) { await reply('❌ Solo el dueño principal puede usar esto.'); continue; }
          const d = leerDatos();
          d.globalOff = command === 'globaloff';
          guardarDatos(d);
          await reply(`🌐 Modo global: *${d.globalOff ? 'TODOS LOS BOTS APAGADOS' : 'TODOS LOS BOTS ENCENDIDOS'}*`);
          continue;
        }

if (command === 'setmenu' || command === 'resetmenu') {
  if (!esOwner) { await reply('❌ Solo el dueño del bot.'); continue; }
  const doc = leerDoc('menumedia', {});

  if (command === 'resetmenu') {
    delete doc[botId];
    guardarDoc('menumedia', doc);
    await reply('✅ Menú restablecido al GIF por defecto.');
    continue;
  }

  // Opción A: !setmenu https://link.com/archivo.mp4 (o .jpg/.png)
  if (/^https?:\/\//i.test(args[0] || '')) {
    const u = args[0];
    doc[botId] = { url: u, tipo: /\.(mp4|gif|webm)(\?|$)/i.test(u) ? 'video' : 'image' };
    guardarDoc('menumedia', doc);
    await reply('✅ Media del menú actualizada.');
    continue;
  }

  // Opción B: responde (o envía con !setmenu en el pie) una imagen, video o gif
  const media = buscarMedia(msg);
  if (!media?.origen || media.tipo === 'stickerMessage') {
    await reply('🖼️ Responde a una imagen/video/gif con `!setmenu`, o usa `!setmenu <url>`.\n`!resetmenu` para volver al original.');
    continue;
  }
  try {
    const buf = await descargarMediaSeguro(sock, media.origen);
    if (buf.length > 8 * 1024 * 1024) { await reply('❌ Máximo 8 MB.'); continue; }
    doc[botId] = { tipo: media.tipo === 'videoMessage' ? 'video' : 'image', b64: buf.toString('base64') };
    guardarDoc('menumedia', doc);
    await reply('✅ Media del menú actualizada.');
  } catch (e) {
    await reply('❌ No pude guardar esa media: ' + (e.message || 'error'));
  }
  continue;
}
        // Apagado/encendido SOLO de este bot (principal o subbot)
        if (command === 'activarbot' || command === 'desactivarbot') {
          if (!esOwner) { await reply('No eres dueño del bot.'); continue; }
          const on = command === 'activarbot';
          setAjuste(botId, { activo: on });
          await reply(`⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\nBOT STATUS: *${on ? 'ACTIVADO' : 'DESACTIVADO'}*`);
          continue;
        }

        // Compuerta: si está apagado (global o este bot) ignora todo lo demás
        const ajustes = getAjustes(botId);
        if (ajustes.globalOff || !ajustes.activo) continue;
        const autorMsgJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
        const dbClanesCheck = getDbClanes();
        const restMuerteClan = tiempoMuertoClan(dbClanesCheck, autorMsgJid);
        if (restMuerteClan > 0 && !['clanes', 'ping', 'menu'].includes(command)) {
          await reply(`💀 Estás muerto por perder una guerra de clanes. Revives en *${formatearDuracionClan(restMuerteClan)}*.`);
          continue;
        }

        // Extras: economía, tienda, ahorcado, antilink, noticias, tts, recordatorios
        if (await extras.comando({ sock, msg, from, command, args, q, reply, contenido, esOwner, esOwnerGlobal, botId })) continue;

        // Duelos con economía, armas, tienda, apuestas y +300 coins al ganar
        if (await duelo.manejarComando({ sock, msg, from, command, args, q, reply, contenido })) continue;
        if (await cmd100.comando({ sock, msg, from, command, args, q, reply, contenido, esOwner, esOwnerGlobal, botId })) continue;

        if (command === 'setownerbot') {
          if (!esOwnerGlobal) {
            await reply('Solo el dueño del bot puede agregar OWNERs.');
            continue;
          }

          const numeroW = String(args[0] || '').replace(/\D/g, '');
          if (!numeroW) {
            await reply('Debes ingresar un número telefónico.');
            continue;
          }

          const datos = leerDatos();
          const [veri] = await sock.onWhatsApp(numeroW);
          if (!veri?.exists) {
            await reply('Ese numero no existe.');
            continue;
          }

          datos.owners = datos.owners || [];
          if (!datos.owners.includes(numeroW)) {
            datos.owners.push(numeroW);
          }

          guardarDatos(datos);

          await reply(`El numero: ${numeroW} Ha sido añadido correctamente.`);
          continue;
        }

        if (command === 'cname') {
          if (!q) { await reply("Debes ingresar un nombre."); continue; }
          if (!esOwner) {
            await reply("Solo el dueño del bot puede cambiar el nombre.");
            continue;
          }
          const datos = leerDatos();
          if (esSub) {
            datos.subbotname = q;
            subbot_name = q;
          } else {
            datos.name = q;
            bot_name = q;
          }
          guardarDatos(datos);
          await reply("✅ El nombre ha sido cambiado correctamente a: " + q);
          continue;
        }
        if (command === "soy") {
          await reply(esSub ? "Eres Subbot" : "No eres Subbot");
          continue;
        }
        if (command === "owners") {
          const ownerss = leerDatos();
          await reply((ownerss.owners || []).join('\n') || '(sin owners)');
          continue;
        }

        if (command === 'toimg') {
          try {
              const stickerData = await obtenerSticker(sock, msg, mediaCache);
              if (!stickerData) {
                await reply('🖼️ Responde a un sticker con `!toimg` (o `!toimg jpg`) para convertirlo.');
                continue;
              }

              const pedirJpg = /^(jpg|jpeg)$/i.test(args[0] || '');
              const formato = pedirJpg ? 'jpg' : 'png';
              const mimetype = pedirJpg ? 'image/jpeg' : 'image/png';

              const imgBuffer = await webpAImagen(stickerData.buffer, formato);

              await sock.sendMessage(
                from,
                {
                  image: imgBuffer,
                  mimetype
                },
                { quoted: msg }
              );
            } catch (e) {
              console.error('[toimg]:', e);
              await reply(`❌ No pude convertir el sticker: ${e.message || 'error desconocido'}`);
            }
        }
        if (command === 'one-piece') {
          const res = await fetch('https://api.api-onepiece.com/v2/characters/en', {
            headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
          });
          const data = await res.json();
          const lista = Array.isArray(data) ? data : (data?.data || []);
          if (!lista.length) {
            await reply('❌ No se encontraron personajes.');
            continue;
          }
          const pj = lista[Math.floor(Math.random() * lista.length)];
          await sock.sendMessage(from, {
            text: `🏴‍☠️ *One Piece*\n\n*Nombre:* ${pj.name || 'Desconocido'}\n*Fruta:* ${pj.fruit?.name || 'Ninguna'}\n*Recompensa:* ${pj.bounty || 'Desconocida'}`
          }, { quoted: msg });
        } else if (command === 'ruleta') {
          const randomNumber = Math.floor(Math.random() * 10);
          await reply('⏳ Girando ruleta ⏳');
          await reply(`⚡ 🕹️ *ZONA RECREATIVA* ⚡\n\nLa ruleta cayó en el número: *${randomNumber}*`);

        
        } else if (command === 'crear-clan') {
          const nombreClan = q.trim();
          if (!nombreClan) {
            await reply('🛡️ Usa: `!crear-clan <nombre del clan>`');
            continue;
          }
          if (nombreClan.length > 30) {
            await reply('❌ El nombre del clan no puede pasar de 30 caracteres.');
            continue;
          }

          const autorJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const autorKey = jidClanBase(autorJid);
          const db = getDbClanes();

          const yaEnClan = Object.values(db.clanes).some((c) =>
            (c.miembros || []).some((m) => jidClanBase(m) === autorKey)
          );
          if (yaEnClan) {
            await reply('❌ Ya perteneces a un clan. Usa `!salir-clan` primero.');
            continue;
          }

          const clanId = nombreClan.toLowerCase().replace(/\s+/g, '-');
          if (db.clanes[clanId]) {
            await reply(`❌ Ya existe un clan llamado *${db.clanes[clanId].nombre}*.`);
            continue;
          }

          db.clanes[clanId] = {
            id: clanId,
            nombre: nombreClan,
            lider: autorJid,
            miembros: [autorJid],
            victorias: 0,
            derrotas: 0
          };
          guardarDbClanes(db);

          await sock.sendMessage(from, {
            text:
              `🛡️ *¡CLAN CREADO!*\n\n` +
              `• *Nombre:* ${nombreClan}\n` +
              `• *Líder:* @${autorKey}\n` +
              `• *Miembros:* 1`,
            mentions: [autorJid]
          }, { quoted: msg });

        } else if (command === 'unir-clan') {
          const nombreBuscado = q.trim().toLowerCase();
          if (!nombreBuscado) {
            await reply('🛡️ Usa: `!unir-clan <nombre del clan>`');
            continue;
          }

          const autorJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const autorKey = jidClanBase(autorJid);
          const db = getDbClanes();

          const muertoMs = tiempoMuertoClan(db, autorJid);
          if (muertoMs > 0) {
            await reply(`💀 Estás muerto por perder una guerra de clanes. Revives en *${formatearDuracionClan(muertoMs)}*.`);
            continue;
          }

          const yaEnClan = Object.values(db.clanes).some((c) =>
            (c.miembros || []).some((m) => jidClanBase(m) === autorKey)
          );
          if (yaEnClan) {
            await reply('❌ Ya estás en un clan. Usa `!salir-clan` primero.');
            continue;
          }

          const clan = Object.values(db.clanes).find(
            (c) => c.id === nombreBuscado.replace(/\s+/g, '-') || c.nombre.toLowerCase() === nombreBuscado
          );
          if (!clan) {
            await reply('❌ No encontré ese clan. Usa `!clanes` para ver los disponibles.');
            continue;
          }

          clan.miembros.push(autorJid);
          guardarDbClanes(db);

          await sock.sendMessage(from, {
            text: `🛡️ @${autorKey} se ha unido al clan *${clan.nombre}*!`,
            mentions: [autorJid]
          }, { quoted: msg });

        } else if (command === 'clanes') {
          const db = getDbClanes();
          const lista = Object.values(db.clanes);
          if (!lista.length) {
            await reply('🛡️ No hay clanes creados aún. Crea uno con `!crear-clan <nombre>`.');
            continue;
          }

          const filtro = q.trim().toLowerCase();
          const filtrados = filtro
            ? lista.filter((c) => c.nombre.toLowerCase().includes(filtro) || c.id.includes(filtro))
            : lista;

          if (!filtrados.length) {
            await reply(`❌ No encontré clanes que coincidan con *${q.trim()}*.`);
            continue;
          }

          const textoClanes = filtrados
            .map((c, idx) =>
              `*${idx + 1}. ${c.nombre}*\n` +
              `   👑 Líder: @${jidClanBase(c.lider)}\n` +
              `   👥 Miembros: ${c.miembros.length} | 🏆 ${c.victorias}V - 💀 ${c.derrotas}D`
            )
            .join('\n\n');

          const menciones = filtrados.map((c) => c.lider).filter(Boolean);
          await sock.sendMessage(from, {
            text: `🛡️ *LISTA DE CLANES*\n\n${textoClanes}`,
            mentions: menciones
          }, { quoted: msg });

        } else if (command === 'salir-clan') {
          const autorJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const autorKey = jidClanBase(autorJid);
          const db = getDbClanes();

          const clan = Object.values(db.clanes).find((c) =>
            (c.miembros || []).some((m) => jidClanBase(m) === autorKey)
          );
          if (!clan) {
            await reply('❌ No estás en ningún clan.');
            continue;
          }

          if (jidClanBase(clan.lider) === autorKey) {
            await reply('❌ Eres el líder del clan. Usa `!borrar-clan` para eliminarlo.');
            continue;
          }

          clan.miembros = clan.miembros.filter((m) => jidClanBase(m) !== autorKey);
          guardarDbClanes(db);
          await reply(`🚪 Saliste del clan *${clan.nombre}*.`);

        } else if (command === 'borrar-clan') {
          const autorJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const autorKey = jidClanBase(autorJid);
          const db = getDbClanes();

          const clan = Object.values(db.clanes).find((c) => jidClanBase(c.lider) === autorKey);
          if (!clan) {
            await reply('❌ No eres líder de ningún clan para borrarlo.');
            continue;
          }

          const nombreBorrado = clan.nombre;
          delete db.clanes[clan.id];
          guardarDbClanes(db);
          await reply(`🗑️ El clan *${nombreBorrado}* ha sido eliminado.`);

        } else if (command === 'clan-guerra') {
          const nombreEnemigo = q.trim().toLowerCase();
          if (!nombreEnemigo) {
            await reply('⚔️ Usa: `!clan-guerra <nombre del clan enemigo>`');
            continue;
          }

          const autorJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const autorKey = jidClanBase(autorJid);
          const db = getDbClanes();

          const miClan = Object.values(db.clanes).find((c) =>
            (c.miembros || []).some((m) => jidClanBase(m) === autorKey)
          );
          if (!miClan) {
            await reply('❌ Debes pertenecer a un clan para iniciar una guerra.');
            continue;
          }

          if (jidClanBase(miClan.lider) !== autorKey) {
            await reply('❌ Solo el líder de tu clan puede declarar guerra.');
            continue;
          }

          const clanEnemigo = Object.values(db.clanes).find(
            (c) => c.id === nombreEnemigo.replace(/\s+/g, '-') || c.nombre.toLowerCase() === nombreEnemigo
          );
          if (!clanEnemigo) {
            await reply('❌ No existe ese clan enemigo.');
            continue;
          }

          if (clanEnemigo.id === miClan.id) {
            await reply('❌ No puedes declarar guerra a tu propio clan.');
            continue;
          }

          const fuerzaMia = (miClan.miembros?.length || 1) + Math.random() * 5;
          const fuerzaEnemiga = (clanEnemigo.miembros?.length || 1) + Math.random() * 5;

          const ganoMio = fuerzaMia >= fuerzaEnemiga;
          const ganador = ganoMio ? miClan : clanEnemigo;
          const perdedor = ganoMio ? clanEnemigo : miClan;

          ganador.victorias = (ganador.victorias || 0) + 1;
          perdedor.derrotas = (perdedor.derrotas || 0) + 1;

          const expMuerte = Date.now() + TIEMPO_MUERTE_CLAN_MS;
          const muertosJids = [];
          for (const miembro of perdedor.miembros || []) {
            const k = jidClanBase(miembro);
            if (k) {
              db.muertosClan[k] = expMuerte;
              muertosJids.push(miembro);
            }
          }

          guardarDbClanes(db);

          const tagsMuertos = muertosJids.map((j) => `@${jidClanBase(j)}`).join(', ') || 'Ninguno';
          await sock.sendMessage(from, {
            text:
              `⚔️ *RESULTADO DE GUERRA DE CLANES* ⚔️\n\n` +
              `🏆 *Ganador:* ${ganador.nombre}\n` +
              `💀 *Perdedor:* ${perdedor.nombre}\n\n` +
              `☠️ Los miembros de *${perdedor.nombre}* han muerto y revivirán en *24 horas*:\n` +
              `${tagsMuertos}`,
            mentions: muertosJids
          }, { quoted: msg });
        } else if (command === 'gsearch') {
          const query = (q || obtenerTextoCitado(contenido)).trim();
          if (!query) {
            await reply('🔎 Usa: `!gsearch <lo que quieras buscar>` (ej. `!gsearch novedades javascript 2026`)');
            continue;
          }

          await reply(`🔎 \`Buscando en Google:\` *${query}*`);

          try {
            const ddgRes = await fetch(
              `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
              {
                headers: {
                  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                  'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
                }
              }
            );

            if (!ddgRes.ok) throw new Error(`HTTP ${ddgRes.status}`);
            const html = await ddgRes.text();

            const limpiarHtml = (str = '') =>
              str
                .replace(/<[^>]+>/g, '')
                .replace(/&amp;/g, '&')
                .replace(/&quot;/g, '"')
                .replace(/&#39;/g, "'")
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/\s+/g, ' ')
                .trim();

            const decodificarEnlace = (href = '') => {
              try {
                const full = href.startsWith('//') ? `https:${href}` : href;
                const parsed = new URL(full);
                const uddg = parsed.searchParams.get('uddg');
                return uddg ? decodeURIComponent(uddg) : full;
              } catch {
                return href;
              }
            };

            const titulos = [...html.matchAll(/<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
            const snippets = [...html.matchAll(/<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)];

            const resultados = [];
            for (let i = 0; i < Math.min(titulos.length, 5); i++) {
              const titulo = limpiarHtml(titulos[i][2]);
              const url = decodificarEnlace(titulos[i][1]);
              const desc = limpiarHtml((snippets[i]?.[1] || snippets[i]?.[2] || ''));
              if (titulo && url) {
                resultados.push(
                  `*${i + 1}. ${titulo}*\n` +
                  (desc ? `   ${desc}\n` : '') +
                  `   🔗 ${url}`
                );
              }
            }

            if (!resultados.length) {
              await reply(`❌ No encontré resultados web para *${query}*.`);
              continue;
            }

            await reply(
              `🔎 *Resultados de búsqueda para:* _${query}_\n\n${resultados.join('\n\n')}`.slice(0, 3800)
            );
          } catch (e) {
            console.error('[gsearch]:', e);
            await reply(`❌ Error al buscar: ${e.message || 'error desconocido'}`);
          }
          } 
        // ── Comandos de Casamiento ────────────────────────────────────────────
       else if (command === 'casar' || command === 'proponer') {
          limpiarPropuestasExpiradas();
          const autorJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const objetivoJid = obtenerUsuarioObjetivo(msg, contenido, args);

          if (!objetivoJid) {
            await reply('💍 Usa: `!casar @usuario` o responde a su mensaje con `!casar`.');
            continue;
          }

          const clavesAutor = await obtenerClavesUsuarioCasamiento(sock, from, autorJid);
          const clavesObj = await obtenerClavesUsuarioCasamiento(sock, from, objetivoJid);
          const autorKey = clavesAutor[0] || jidCasamientoBase(autorJid);
          const objetivoKey = clavesObj[0] || jidCasamientoBase(objetivoJid);

          if (!objetivoKey) {
            await reply('💍 No pude identificar al usuario mencionado.');
            continue;
          }
          if (clavesAutor.some((k) => clavesObj.includes(k))) {
            await reply('❌ ¡No puedes casarte contigo mismo!');
            continue;
          }

          const db = getDbCasamiento();
          const yaCasadoYo = buscarParejaDe(db, autorJid, clavesAutor);
          if (yaCasadoYo) {
            await reply(`💔 Ya estás casado/a con @${jidCasamientoBase(yaCasadoYo.companeroJid)}. Usa \`!divorciar\` primero.`);
            continue;
          }

          const yaCasadoEl = buscarParejaDe(db, objetivoJid, clavesObj);
          if (yaCasadoEl) {
            await reply(`💍 @${objetivoKey} ya está casado/a con @${jidCasamientoBase(yaCasadoEl.companeroJid)}.`);
            continue;
          }

          if (buscarPropuestaParaUsuario(clavesObj)) {
            await reply(`⏳ @${objetivoKey} ya tiene una propuesta de matrimonio pendiente.`);
            continue;
          }

          const propObj = {
            deJid: autorJid,
            paraJid: objetivoJid,
            keysObjetivo: new Set(clavesObj),
            chatJid: from,
            expira: Date.now() + TIEMPO_PROPUESTA_MS
          };
          for (const k of clavesObj) propuestasMatrimonio.set(k, propObj);

          await sock.sendMessage(from, {
            text:
              `💒 *¡PROPUESTA DE MATRIMONIO!* 💍\n\n` +
              `💘 @${autorKey} le pide matrimonio a @${objetivoKey}!\n\n` +
              `• Responde con *!acepto* para decir *¡Sí, acepto!*\n` +
              `• Responde con *!rechazo* para declinar.\n` +
              `⏱️ _Tienes 2 minutos para responder._`,
            mentions: [autorJid, objetivoJid]
          }, { quoted: msg });
          continue;
        }

        else if (command === 'acepto') {
          const autorJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const clavesAutor = await obtenerClavesUsuarioCasamiento(sock, from, autorJid);
          const autorKey = clavesAutor[0] || jidCasamientoBase(autorJid);
          const prop = buscarPropuestaParaUsuario(clavesAutor);

          if (!prop) {
            await reply('❌ No tienes ninguna propuesta de matrimonio pendiente.');
            continue;
          }

          borrarPropuesta(prop);
          const db = getDbCasamiento();
          const clavesDe = await obtenerClavesUsuarioCasamiento(sock, from, prop.deJid);

          if (buscarParejaDe(db, autorJid, clavesAutor) || buscarParejaDe(db, prop.deJid, clavesDe)) {
            await reply('❌ Alguien de los dos ya se casó mientras tanto.');
            continue;
          }

          const k1 = jidCasamientoBase(prop.deJid);
          const k2 = autorKey;
          const idPareja = [k1, k2].sort().join('_');
          const afinidad = Math.floor(Math.random() * 26) + 75; // 75% - 100%

          db.parejas[idPareja] = {
            u1: prop.deJid,
            u2: autorJid,
            fechaBoda: Date.now(),
            afinidad,
            regalos: 0
          };
          guardarDbCasamiento(db);

          await sock.sendMessage(from, {
            text:
              `🎉💍 *¡RECIÉN CASADOS!* 💍🎉\n\n` +
              `❤️ @${k1} y @${k2} ahora están oficialmente casados.\n` +
              `💖 *Compatibilidad:* ${afinidad}%\n` +
              `📅 *Fecha:* ${new Date().toLocaleDateString('es-PY')}\n\n` +
              `_¡Que vivan los novios!_ 🥂`,
            mentions: [prop.deJid, autorJid]
          }, { quoted: msg });
          continue;
        }

        else if (command === 'rechazo' || command === 'rechazar') {
          const autorJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const clavesAutor = await obtenerClavesUsuarioCasamiento(sock, from, autorJid);
          const autorKey = clavesAutor[0] || jidCasamientoBase(autorJid);
          const prop = buscarPropuestaParaUsuario(clavesAutor);

          if (!prop) {
            await reply('❌ No tienes ninguna propuesta de matrimonio pendiente.');
            continue;
          }

          borrarPropuesta(prop);
          await sock.sendMessage(from, {
            text: `💔 @${autorKey} ha rechazado la propuesta de matrimonio de @${jidCasamientoBase(prop.deJid)}.`,
            mentions: [autorJid, prop.deJid]
          }, { quoted: msg });
          continue;
        }

        else if (command === 'divorciar' || command === 'divorcio') {
          const autorJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const clavesAutor = await obtenerClavesUsuarioCasamiento(sock, from, autorJid);
          const autorKey = clavesAutor[0] || jidCasamientoBase(autorJid);
          const db = getDbCasamiento();
          const actual = buscarParejaDe(db, autorJid, clavesAutor);

          if (!actual) {
            await reply('❌ No estás casado/a actualmente.');
            continue;
          }

          const compKey = jidCasamientoBase(actual.companeroJid);
          delete db.parejas[actual.idPareja];
          guardarDbCasamiento(db);

          await sock.sendMessage(from, {
            text: `📄💔 @${autorKey} y @${compKey} se han divorciado.`,
            mentions: [autorJid, actual.companeroJid]
          }, { quoted: msg });
          continue;
        }

        else if (command === 'matrimonio' || command === 'aniversario') {
          const objetivoJid = obtenerUsuarioObjetivo(msg, contenido, args) ||
            (msg.key.participantAlt || msg.key.participant || msg.key.remoteJid);
          const clavesObj = await obtenerClavesUsuarioCasamiento(sock, from, objetivoJid);
          const objKey = clavesObj[0] || jidCasamientoBase(objetivoJid);
          const db = getDbCasamiento();
          const actual = buscarParejaDe(db, objetivoJid, clavesObj);

          if (!actual) {
            await reply(`🍃 @${objKey} no está casado/a actualmente.`);
            continue;
          }

          const compKey = jidCasamientoBase(actual.companeroJid);
          const tiempoMs = Date.now() - (actual.pareja.fechaBoda || Date.now());
          const fechaTxt = new Date(actual.pareja.fechaBoda || Date.now()).toLocaleDateString('es-PY');

          await sock.sendMessage(from, {
            text:
              `💍 *ESTADO CIVIL*\n\n` +
              `• *Pareja:* @${objKey} ❤️ @${compKey}\n` +
              `• *Fecha de boda:* ${fechaTxt}\n` +
              `• *Tiempo juntos:* ${formatearTiempoRestante(tiempoMs)}\n` +
              `• *Compatibilidad:* ${actual.pareja.afinidad ?? 100}%\n` +
              `• *Regalos enviados:* ${actual.pareja.regalos || 0}`,
            mentions: [objetivoJid, actual.companeroJid]
          }, { quoted: msg });
          continue;
        }

        else if (command === 'regalar') {
          const autorJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const clavesAutor = await obtenerClavesUsuarioCasamiento(sock, from, autorJid);
          const autorKey = clavesAutor[0] || jidCasamientoBase(autorJid);
          const db = getDbCasamiento();
          const actual = buscarParejaDe(db, autorJid, clavesAutor);

          if (!actual) {
            await reply('❌ Necesitas estar casado/a para enviar un regalo a tu pareja.');
            continue;
          }

          const detalle = q.trim() || '💐 Un ramo de flores y chocolates';
          actual.pareja.regalos = (actual.pareja.regalos || 0) + 1;
          guardarDbCasamiento(db);

          await sock.sendMessage(from, {
            text:
              `🎁 *¡REGALO DE PAREJA!* 🎁\n\n` +
              `@${autorKey} le regaló a @${jidCasamientoBase(actual.companeroJid)}:\n` +
              `✨ *${detalle}*\n` +
              `💝 Total de regalos: *${actual.pareja.regalos}*`,
            mentions: [autorJid, actual.companeroJid]
          }, { quoted: msg });
          continue;
        }

        else if (command === 'casados' || command === 'parejas') {
          const db = getDbCasamiento();
          const lista = Object.values(db.parejas || {});
          if (!lista.length) {
            await reply('💍 No hay parejas casadas registradas todavía. ¡Usa `!casar @usuario`!');
            continue;
          }

          const menciones = [];
          const lineas = lista.slice(0, 20).map((p, i) => {
            const a = jidCasamientoBase(p.u1);
            const b = jidCasamientoBase(p.u2);
            if (p.u1) menciones.push(p.u1);
            if (p.u2) menciones.push(p.u2);
            const f = new Date(p.fechaBoda || Date.now()).toLocaleDateString('es-PY');
            return `*${i + 1}.* @${a} ❤️ @${b} — _desde ${f}_`;
          });

          await sock.sendMessage(from, {
            text: `💍 *PAREJAS CASADAS (${lista.length})*\n\n${lineas.join('\n')}`,
            mentions: menciones
          }, { quoted: msg });
          continue;
        }
        else if (command === 'mi-saiyajin') {
          const res = await fetch('https://dragonball-api.com/api/characters');
          const json = await res.json();
          const saiyans = (json.items || []).filter((c) => c.race === 'Saiyan');
          if (!saiyans.length) {
            await reply('❌ No se encontraron saiyajines.');
            continue;
          }
          const sa = saiyans[Math.floor(Math.random() * saiyans.length)];
          await sock.sendMessage(from, {
            image: { url: sa.image },
            caption: `⚡ *_Funny Games_* ⚡\n\n*Tu saiyajin es:* ${sa.name}\n*Ki:* ${sa.ki}\n*Género:* ${sa.gender}\n*Descripción:* ${sa.description}`
          }, { quoted: msg });
        } else if (command === 'brainfuck') {
          const ctx = contenido.extendedTextMessage?.contextInfo;
          const quotedTxt =
            ctx?.quotedMessage?.conversation ||
            ctx?.quotedMessage?.extendedTextMessage?.text ||
            '';
          const entradaTexto = q || quotedTxt;
          if (!entradaTexto) {
            await reply('⚡ *_Games_* ⚡\n\n> ❌ Escribe un texto. Ejemplo: !brainfuck Hola');
            continue;
          }

          const bytes = Buffer.from(entradaTexto, 'utf8');
          let codigo = '';
          let actual = 0;

          for (const byte of bytes) {
            let delta = (byte - actual + 256) % 256;
            if (delta > 128) delta -= 256;
            const signo = delta >= 0 ? '+' : '-';
            const n = Math.abs(delta);

            if (n < 10) {
              codigo += signo.repeat(n);
            } else {
              const a = Math.max(1, Math.floor(Math.sqrt(n)));
              const b = Math.floor(n / a);
              const resto = n - a * b;
              codigo += '>' + '+'.repeat(a) + '[<' + signo.repeat(b) + ">-]<" + signo.repeat(resto);
            }
            codigo += '.';
            actual = byte;
          }
          await reply(`⚡ *_Games_* ⚡\n\n> ${codigo}`);
        } else if (command === 'que-hacer') {
          const lista = [
            '> `Hacer algo de ejercicio no vendría mal`',
            '> `Ver una película`',
            '> `Aprender toda la tabla de multiplicar`',
            '> `Agarrar la pala`'
          ];
          const result = lista[Math.floor(Math.random() * lista.length)];
          await reply(`⚡ *_Games_* ⚡\n\n${result}`);
        } else if (command === 'tiktok-audio') {
          if (!q) {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ Uso: !tiktok-audio <tu-video>');
            continue;
          }
          if (!q.includes('tiktok.com')) {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ El link es incorrecto, revisa la ortografía.');
            continue;
          }
          await reply('⏳ Extrayendo audio ⏳');
          try {
            const json = { code: 0, data: await consultarTikwm(q) };
            const audioUrl = json?.data?.music || json?.data?.play;
            if (json?.code !== 0 || !audioUrl) {
              await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ No se pudo extraer el audio.');
              continue;
            }
            await sock.sendMessage(from, {
              audio: { url: audioUrl },
              mimetype: 'audio/mpeg',
              ptt: false
            }, { quoted: msg });
          } catch (e) {
            console.error('[tiktok-audio]:', e);
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ Error al obtener el audio, inténtalo más tarde.');
          }

      }
           else if (command === 'play' || command === 'spotify') {
          const consulta = (q || obtenerTextoCitado(contenido)).trim();
          if (!consulta) {
            await reply(`🎵 Usa: \`!${command} <nombre de canción>\``);
            continue;
          }

          const m_sg = await sock.sendMessage(from, { text: '⏳ Buscando canción...' }, { quoted: msg });
          try {
            const { mp3, titulo } = await obtenerCancion(consulta);

            await sock.sendMessage(from, {
              text: `🎵 *${titulo}*`,
              edit: m_sg.key
            });

            await sock.sendMessage(from, {
              audio: mp3,
              mimetype: 'audio/mpeg',
              ptt: false,
              fileName: `${titulo.replace(/[\\/:*?"<>|]/g, '').trim() || 'audio'}.mp3`
            }, { quoted: msg });
          } catch (e) {
            console.error(`[${command}]:`, e.message);
            try {
              await sock.sendMessage(from, { text: '❌ No encontré esa canción', edit: m_sg.key });
            } catch {}
            await reply(`❌ ${e.message}`);
          }
          continue;
    
        }
      else if (command === 'activar-bienvenida' || command === 'desactivar-bienvenida') {
        if (!esOwner) { await reply('Solo el dueño del bot puede activar/desactivar la bienvenida.'); continue; }
        const on = command === 'activar-bienvenida';
        setAjuste(botId, { bienvenida: on });
        await reply(`👋 Bienvenida *${on ? 'activada' : 'desactivada'}* en este bot.`);
      }
      else if (command === "todos")
      {
        if (!esOwner) return reply("No eres dueño del bot.")
        let meta;
        try {
          meta = await sock.groupMetadata(from);
        } catch(e)
        {
          return reply(`⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\nDebes usar este comando en un grupo(Solo si eres dueño del bot)`)
        }
        const ids = meta.participants.map((p) => p.id);
        const list = ids.map((id) => `@${id.split('@')[0]}`).join(' ');
        await sock.sendMessage(from, { text: `📢 ¡  Atención usuarios  ! ' \n\n${list}`, mentions: ids }, { quoted: msg });
      }

      else if(command === "ping")
      {
        const t = Date.now() - (Number(msg.messageTimestamp) * 1000);
        await reply(`🏓 Pong! (${Math.max(t, 0)} ms)`);

        } else if (command === 'tiktoks' || command === 'ttsearch' || command === 'tiktoksearch') {
          try {
            const consulta = (q || obtenerTextoCitado(contenido)).trim();
            if (!consulta) {
              await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n🔎 Uso: !tiktoks <búsqueda>');
              continue;
            }
            const videos = (await buscarTikTok(consulta, 5)).slice(0, 5);
            const lineas = videos.map((v, i) => {
              const usuario = v.author?.unique_id || 'tiktok';
              const titulo = String(v.title || 'Sin título').replace(/\s+/g, ' ').slice(0, 70);
              return `*${i + 1}.* ${titulo}\n` +
                `   👤 @${usuario} · ⏱️ ${formatearDuracion(v.duration) || '—'} · ▶️ ${compactarNumero(v.play_count)}\n` +
                `   🔗 https://www.tiktok.com/@${usuario}/video/${v.video_id}`;
            });
            await reply(`⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n🔎 *TikTok:* ${consulta}\n\n${lineas.join('\n\n')}\n\n_Descarga uno con_ *!tiktok <link>*`);
          } catch (e) {
            console.error('[tiktoks]:', e);
            await reply(`⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ No pude buscar en TikTok (${String(e.message || 'error').slice(0, 120)}).`);
          }
        } else if (command === 'tiktok') {
          if (!q) {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ Uso: !tiktok <URL>');
            continue;
          }

          else if (!/tiktok\.com/i.test(q))
          {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ El link es incorrecto');
            continue;
          }
          try {
            await reply('⏳ `Descargando Video/foto` ⏳');
            const enlace = (q.match(/https?:\/\/\S+/) || [q])[0].trim();
            const tt = await obtenerTikTok(enlace);

            // Publicación de fotos
            if (tt.images.length > 0) {
              for (let i = 0; i < tt.images.length; i++) {
                await sock.sendMessage(
                  from,
                  {
                    image: tt.images[i],
                    caption: i === 0 ? `📌 *Autor:* @${tt.author?.unique_id || 'tiktok'} (${tt.images.length} imágenes)\n*Título:* ${tt.title || 'Sin título'}` : undefined
                  },
                  { quoted: msg }
                );
              }
              continue;
            }

            const {
              title = 'Sin título',
              share_count: share = 0,
              comment_count: comments = 0,
              download_count: download = 0,
              region: pais = 'Desconocido'
            } = tt;
            const creador = tt.author?.nickname || 'Desconocido';
            const convertido = await convertirVideo(tt.videoBuffer);

            await sock.sendMessage(from, {
              video: convertido,
              mimetype: 'video/mp4',
              caption:
                `⚡ *_🛠️ HERRAMIENTAS_* ⚡\n` +
                `\`Title:\` _${title || 'Desconocido'}_\n\n` +
                `\`Creador:\` *_${creador}_*\n\n` +
                `\`Comentarios:\` *_${comments}_*\n\n` +
                `\`Compartidos:\` *_${share}_*\n\n` +
                `\`Descargas:\` *_${download}_*\n\n` +
                `\`Región:\` *_${pais}_*`
            }, { quoted: msg });
          } catch (e) {
            console.error('[tiktok]:', e);
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ Ocurrió un error al descargar el video, inténtalo más tarde.');
          }
        } else if (command === 'youtube') {
          let archivo;
          try {
            if (!q) {
              await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ Uso: !youtube <URL>');
              continue;
            }
            const parsedUrl = new URL(q.trim());
            const hostsValidos = ['youtube.com', 'www.youtube.com', 'youtu.be', 'm.youtube.com'];
            if (!hostsValidos.includes(parsedUrl.hostname)) {
              await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ Enlace de YouTube inválido.');
              continue;
            }

            await reply('⏳ `Descargando video de YouTube` ⏳');
            archivo = path.join(os.tmpdir(), `youtube_${Date.now()}.mp4`);

            await execFileAsync('yt-dlp', [
              '-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b',
              '--merge-output-format', 'mp4',
              '--no-playlist',
              '-o', archivo,
              q.trim()
            ]);

            if (!fs.existsSync(archivo)) throw new Error('No se encontró el archivo descargado.');
            const video = fs.readFileSync(archivo);

            await sock.sendMessage(from, {
              video,
              mimetype: 'video/mp4',
              caption: '⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\nTu video ha sido descargado.'
            }, { quoted: msg });
          } catch (error) {
            console.error('YT-DLP:', error);
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ Error descargando el video.');
          } finally {
            if (archivo) {
              try { fs.rmSync(archivo, { force: true }); } catch {}
            }
          }
         } else if (command === 'joke-en' || command === 'joke-es') {
              const lista = command === 'joke-en' ? CHISTES.en : CHISTES.es;
              const [pregunta, respuesta] = lista[Math.floor(Math.random() * lista.length)].split('|');
              await reply(`⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\n\`${pregunta}\`\n\n\`${respuesta}\``);
        } else if (command === 'dado') {
          const random = Math.floor(Math.random() * 6) + 1;
          await reply(`⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\n🎲 *El dado cayó en:* \`${random}\``);
        
              
        } else if (command === 'menu') {
          const nombre = msg.pushName || 'Sin Nombre';
          const ler = leerDoc('listc', { list: '' });
          const linea = '▬▬▬▬▬▬▬▬▬▬▬▬▬▬';
          const seccion = (titulo, cmds) =>
            `${linea}\n${titulo}\n${linea}\n\n` + cmds.map((c) => `  ◈ ${c}`).join('\n') + '\n\n';

          const customCmds = Object.keys(leerDoc('comandos_custom', {})[botId] || {});
          const seccionCustom = customCmds.length
            ? seccion('🧩  𝗖𝗢𝗠𝗔𝗡𝗗𝗢𝗦 𝗖𝗨𝗦𝗧𝗢𝗠', customCmds.map((c) => `*!${c}*`))
            : '';

          const encabezado =
            `┏━━━━━━━━━━━━━━━━━━━┓\n` +
            `      ${esSub ? (subbot_name || bot_name) : bot_name}\n` +
            `                        🟢\n` +
            `┗━━━━━━━━━━━━━━━━━━━┛\n\n` +
            `> ¡Hola! ${nombre} \n> ${ler['list'] || '100+'} comandos.\n` +
            `> Prefijo: !\n\n` +

            seccion('🎮  𝗝𝗨𝗘𝗚𝗢𝗦', [
              '*!mi-saiyajin*',
              '*!dado*',
              '*!moneda* / *!coin*',
              '*!ruleta*',
              '*!brainfuck* <texto>',
              '*!dog* (foto de un perro)',
              '*!randomgame*',
              '*!joke-es* / *!joke-en*',
              '*!one-piece*',
              '*!oraculo* <pregunta>',
              '*!impostor* <1|2>',
              '*!que-hacer*',
              '*!elegir* <op1 | op2 | op3>',
              '*!duelo* <@usuario> [apuesta] / *!comprarbotiquin* / *!armas* / *!equipar* / *!equipo*',
              '*!clan* <nombre> / *!clanes* / *!clan-unirse* <nombre> / *!guerra-clan* <nombre> / *!mi-clan* / *!clan-salir*'
            ]) +

            seccion('⚔️  𝗔𝗖𝗖𝗜𝗢𝗡𝗘𝗦', [
              '*!insultar* <@usuario>',
              '*!bofetada* <@usuario>',
              '*!escaparse* <@usuario>',
              '*!puñetazo* <@usuario>',
              '*!abrazar* <@usuario>',
              '*!acurrucar* <@usuario>',
              '*!besar* <@usuario>',
              '*!beso* <@usuario>',
              '*!acariciar* <@usuario>',
              '*!patada* <@usuario>',
              '*!morder* <@usuario>',
              '*!cosquillas* <@usuario>',
              '*!picar* <@usuario>',
              '*!llorar*',
              '*!bailar* <@usuario>',
              '*!saludar* <@usuario>',
              '*!guiñar* <@usuario>',
              '*!sonrojar* <@usuario>',
              '*!reirse*',
              '*!dormir*',
              '*!chocar* <@usuario>',
              '*!saludo* <@usuario>',
              '*!mano* <@usuario>',
              '*!alimentar* <@usuario>',
              '*!disparar* <@usuario>',
              '*!lanzar* <@usuario>',
              '*!mirar* <@usuario>',
              '*!pensar* <@usuario>',
              '*!like* <@usuario>',
              '*!enojarse* <@usuario>',
              '*!burlarse* <@usuario>',
              '*!aburrirse* <@usuario>',
              '*!bostezar* <@usuario>',
              '*!sonreir* <@usuario>',
              '*!puchero* <@usuario>',
              '*!facepalm* <@usuario>',
              '*!correr*',
              '*!tonto* <@usuario>',
              '*!probably* <@usuario>',
              '*!asustarse* <@usuario>',
              '*!celebrar* <@usuario>',
              '*!confundido* <@usuario>',
              '*!estresado* <@usuario>',
              '*!feliz* <@usuario>',
              '*!golpear* <@usuario>',
              '*!ignorar* <@usuario>',
              '*!intentar* <@usuario>',
              '*!invitar* <@usuario>',
              '*!lamer* <@usuario>',
              '*!morir* <@usuario>',
              '*!moverse* <@usuario>',
              '*!nervioso* <@usuario>',
              '*!observar* <@usuario>',
              '*!ofrecer* <@usuario>',
              '*!pelear* <@usuario>',
              '*!perseguir* <@usuario>',
              '*!presumir* <@usuario>',
              '*!proteger* <@usuario>',
              '*!rechazar* <@usuario>',
              '*!rescatar* <@usuario>',
              '*!revivir* <@usuario>',
              '*!robar* <@usuario>',
              '*!salto* <@usuario>',
              '*!suspirar* <@usuario>',
              '*!temblar* <@usuario>',
              '*!traicionar* <@usuario>',
              '*!animar* <@usuario>',
              '*!ganar* <@usuario>',
              '*!espiar* / *!amenazar* / *!retar* / *!robar-turno* / *!celar* <@usuario>',
              '*!provocar* / *!culpar* / *!exponer* / *!desafiar* / *!chantajear* / *!abducir* / *!congelar* <@usuario>',
              '*!hipnotizar* / *!invocar* / *!maldecir* / *!bendecir* / *!coronar* / *!destronar* <@usuario>'
            ]) +
            seccion('💻  𝗣𝗥𝗢𝗚𝗥𝗔𝗠𝗔𝗖𝗜𝗢́𝗡', [
              '*!camel* / *!pascal* / *!snake* / *!kebab* / *!constant* / *!semver*',
              '*!jsonfmt* / *!jsonmin* / *!jsonval* / *!esc* / *!unesc* / *!qs*',
              '*!sha256* / *!md5* / *!sha1* / *!hmac* / *!jwtdec* / *!b64url* / *!deb64url* / *!nanoid*',
              '*!bytes* / *!debytes* / *!decbin* / *!bindec* / *!dechex* / *!hexdec* / *!ascii* / *!chrcode*',
              '*!rgbhex* / *!hexrgb* / *!rem* / *!px* / *!aspect* / *!chmod*',
              '*!regla3* / *!lerp* / *!clamp* / *!maprange* / *!gcd* / *!mcm* / *!primo* / *!factorial* / *!fib*',
              '*!promedio* / *!minmax* / *!dedup* / *!sortnum* / *!cronexp* / *!httpcode* / *!status*'
            ]) +
            seccion('🤖  𝗜𝗔', [
              '*!asistente* <pregunta>',
              '*!image* / *!imagen* <descripción> (generar imagen)'
            ]) +
            seccion('💰  𝗘𝗖𝗢𝗡𝗢𝗠𝗜́𝗔 𝗬 𝗘𝗫𝗧𝗥𝗔𝗦', [
              '*!balance* / *!daily* / *!trabajar* / *!crimen*',
              '*!apostar* <n|all> / *!slots* <n|all>',
              '*!depositar* / *!retirar* <n|all>',
              '*!transferir* <@usuario> <n>',
              '*!robar* <@usuario>',
              '*!tienda* / *!comprar* / *!vender* / *!inventario* / *!usar*',
              '*!top* / *!perfil*',
              '*!ahorcado* [letra o palabra] / *!rendirse*',
              '*!antilink* on | kick | off (admins)',
              '*!noticias* [tema]',
              '*!tts* [idioma] <texto>',
              '*!recordar* <10m | 1h30m> <texto>',
              '*!recordatorios* / *!borrarrecordatorio* <número>'
            ]) +
            seccion('🎌  𝗔𝗡𝗜𝗠𝗘 𝗬 𝗚𝗔𝗖𝗛𝗔', [
              '*!gacha* / *!gacha10* / *!gachagratis*',
              '*!coleccion* [@usuario] [página]',
              '*!verpj* / *!favpj* <nombre>',
              '*!vendergacha* <nombre|repetidos> [cantidad|all]',
              '*!regalarpj* <@usuario> <nombre>',
              '*!intercambiarpj* <@usuario> <mío> | <suyo>',
              '*!aceptarpj* / *!rechazarpj*',
              '*!banner* / *!gachainfo* / *!gachaperfil* / *!topgacha*',
              '*!anime* / *!manga* / *!personaje* <nombre>',
              '*!topanime* / *!topmanga* [airing|popular|favoritos|proximos]',
              '*!temporada* / *!animealeatorio*',
              '*!waifu* / *!neko* / *!husbando* / *!shinobu* / *!megumin*'
            ]) +
            seccion('⬇️  𝗗𝗘𝗦𝗖𝗔𝗥𝗚𝗔𝗦', [
              '*!play* <canción> (busca en TikTok y manda MP3)',
              '*!tiktoks* <búsqueda>',
              '*!tiktok* <link>',
              '*!tiktok-audio* <link>',
              '*!youtube* <url>',
              '*!music* <canción o url>',
              '*!mp3* (video a audio, responde a un video)'
            ]) +
            seccion('🖼️  𝗦𝗧𝗜𝗖𝗞𝗘𝗥𝗦 𝗬 𝗠𝗘𝗗𝗜𝗢', [
              '*!s* (imagen/video a sticker)',
              '*!toimg* [jpg] (sticker a imagen)',
              '*!tovid* (sticker animado a MP4)',
              '*!stickeraudio* (sticker con sonido)',
              '*!getaudio* / *!extraeraudio* (saca el audio de un sticker)',
              '*!nosound* / *!sinaudio* (quita el audio a un sticker)',
              '*!qr-generate* <texto>'
            ]) +
            seccion('💍  𝗖𝗔𝗦𝗔𝗠𝗜𝗘𝗡𝗧𝗢', [
              '*!casar* <@usuario> (proponer matrimonio)',
              '*!acepto* / *!rechazo* (responder propuesta)',
              '*!matrimonio* [@usuario] (ver estado civil y tiempo juntos)',
              '*!regalar* [detalle] (enviar un regalo a tu pareja)',
              '*!divorciar* (separarse)',
              '*!casados* (lista de parejas casadas)'
            ]) +

            seccion('🔍  𝗕𝗨́𝗦𝗤𝗨𝗘𝗗𝗔𝗦', [
              '*!gsearch* <búsqueda en Google>',
              '*!google* / *!buscar* <búsqueda>',
              '*!wikipedia* / *!wiki* <tema>',
              '*!traducir* / *!tr* <idioma> <texto> (o responde a un mensaje)',
              '*!clima* <ciudad>',
              '*!github-buscar* <repositorio>'
            ]) +
            seccion('✍️  𝗧𝗘𝗫𝗧𝗢', [
              '*!mayus* <texto>',
              '*!minus* <texto>',
              '*!capitalizar* <texto>',
              '*!reversa* <texto>',
              '*!contar* <texto>',
              '*!limpiartxt* <texto>',
              '*!slug* <título>',
              '*!morse* <texto>',
              '*!say* <mensaje>'
            ]) +
            seccion('🔐  𝗖𝗢𝗗𝗜𝗙𝗜𝗖𝗔𝗖𝗜𝗢́𝗡', [
              '*!base64* / *!debase64* <texto>',
              '*!binario* / *!debinario* <texto>',
              '*!hex* / *!dehex* <texto>',
              '*!urlenc* / *!urldec* <texto>'
            ]) +
            seccion('🧮  𝗖𝗔𝗟𝗖𝗨𝗟𝗔𝗗𝗢𝗥𝗔𝗦 𝗬 𝗖𝗢𝗡𝗩𝗘𝗥𝗦𝗢𝗥𝗘𝗦', [
              '*!calc* <cálculo> (ej: (1500 * 0.18) + 25)',
              '*!porcentaje* / *!pct* <porcentaje> <número>',
              '*!descuento* <precio> <% de descuento>',
              '*!propina* <cuenta> [%] [personas]',
              '*!imc* <kg> <metros>',
              '*!cf* <°C> / *!fc* <°F>',
              '*!kmmi* <km> / *!mikm* <millas>',
              '*!kgpd* <kg> / *!pdkg* <libras>',
              '*!edad* <año de nacimiento>',
              '*!diasvividos* <YYYY-MM-DD>',
              '*!randomnum* <min> <max>'
            ]) +
            seccion('🧰  𝗨𝗧𝗜𝗟𝗜𝗗𝗔𝗗𝗘𝗦', [
              '*!fecha*',
              '*!hora* [zona] (ej: America/Asuncion)',
              '*!timestamp*',
              '*!detime* <unix_timestamp>',
              '*!color* <#hex>',
              '*!pass* / *!clave* [largo] (generar contraseña)',
              '*!uuid*'
            ]) +
            seccion('🌐  𝗥𝗘𝗗', [
              '*!ipinfo* <ip>',
              '*!whois* <dominio.com>',
              '*!dns* <dominio.com> [A|AAAA|MX|TXT|NS]',
              '*!http* <https://url>',
              '*!acortar* <https://url>'
            ]) +
            seccion('🤝  𝗧𝗥𝗔𝗧𝗢𝗦', [
              '*!trato* <@usuario> <detalle>',
              '*!tratos* (ver la lista)',
              '*!pagado* / *!borrartrato* <número>'
            ]) +
            seccion('🤖  𝗦𝗨𝗕𝗕𝗢𝗧𝗦', [
              '*!subbot* <número con código de país>',
              '*!subbots* (lista, solo dueño)',
              '*!delsubbot* <número>'
            ]) +
            seccionCustom +
            seccion('ℹ️  𝗜𝗡𝗙𝗢', [
              '*!ping*',
              '*!stats*',
              '*!yo*',
              '*!jid* (responde a alguien)',
              '*!chatinfo*',
              '*!admins*',
              '*!reaccionar* <emoji> (responde a un mensaje)',
              '*!borrar* (responde a un mensaje del bot)',
              '*!menu* / *!help*'
            ]) +
            seccion('👑  𝗔𝗗𝗠𝗜𝗡𝗜𝗦𝗧𝗥𝗔𝗗𝗢𝗥𝗘𝗦 𝗗𝗘𝗟 𝗚𝗥𝗨𝗣𝗢', [
              '*!kick* / *!ban* <@usuario>',
              '*!add* <código país + número>',
              '*!setadmin* / *!promote* <@usuario>',
              '*!deladmin* / *!demote* <@usuario>',
              '*!grupo* <abrir|cerrar|editar|bloquear>',
              '*!setname* <nuevo nombre>',
              '*!setdesc* <nueva descripción>',
              '*!link* / *!resetlink*',
              '*!hidetag* <mensaje>',
              '*!infogrupo*',
              '*!del* (responde al mensaje a borrar)'
            ]) +
            seccion('🔒  𝗗𝗨𝗘Ñ𝗢 𝗗𝗘𝗟 𝗕𝗢𝗧', [
              '*!todos* (menciona a todos)',
              '*!activarbot* / *!desactivarbot* (solo este bot)',
              '*!activar-bienvenida* / *!desactivar-bienvenida*',
              '*!globaloff* / *!globalon* (todos los bots, solo dueño principal)',
              '*!cname* <nombre>',
              '*!crear-comando* <nombre> <1-5 sentencias>'
            ]) +

            seccion('⚡  𝗖𝗢𝗠𝗔𝗡𝗗𝗢𝗦 𝗘𝗫𝗧𝗥𝗔 (1–20 · AUDIO/VIDEO/IMG)', [
              '*!ocr* (texto en imagen)',
              '*!removebg* (quitar fondo)',
              '*!tts-voz* <ardilla|grave|robot|eco> <texto>',
              '*!slowed* / *!nightcore* / *!bassboost* / *!ptt*',
              '*!recortar* <ini> <fin>',
              '*!comprimir* (video)',
              '*!invertir* (audio/video)',
              '*!gif* (video a GIF)',
              '*!wm* <Pack | Autor>',
              '*!attp* / *!ttp* <texto>',
              '*!meme* <Arriba | Abajo>',
              '*!blur* / *!pixelar* / *!bn* / *!rotar* [gr] / *!espejo*'
            ]) +
            seccion('🧠  𝗖𝗢𝗠𝗔𝗡𝗗𝗢𝗦 𝗘𝗫𝗧𝗥𝗔 (21–35 · IA Y PROD)', [
              '*!resumir* / *!corregir* / *!explicar*',
              '*!codigo* / *!debugear* / *!sql* / *!regex*',
              '*!email* / *!cv* / *!ideas* / *!prompt*',
              '*!transcribir* (audio a texto)',
              '*!preguntar-img* [pregunta]',
              '*!sinonimos* / *!definir* <palabra>'
            ]) +
            seccion('🛡️  𝗖𝗢𝗠𝗔𝗡𝗗𝗢𝗦 𝗘𝗫𝗧𝗥𝗔 (36–55 · MODERACIÓN)', [
              '*!warn* / *!unwarn* / *!warns* [@user]',
              '*!mute* @user <min> / *!unmute* @user',
              '*!antispam* / *!antitoxico* / *!antiviewonce* / *!antidelete* / *!solo-admins* <on|off>',
              '*!setdespedida* / *!setbienvenida* <texto>',
              '*!limpiar* [cant] / *!fantasmas* / *!kickfantasmas*',
              '*!encuesta* <Preg | Op1 | Op2>',
              '*!fijar* <texto> / *!anuncio* / *!reglas* / *!setreglas* <texto>'
            ]) +
            seccion('📈  𝗖𝗢𝗠𝗔𝗡𝗗𝗢𝗦 𝗘𝗫𝗧𝗥𝗔 (56–75 · FINANZAS Y DATOS)', [
              '*!dolar* / *!cripto* [moneda] / *!convertir* <monto> <DE> <A>',
              '*!letra* <Artista - Canción> / *!spotify* <canción>',
              '*!juego* / *!steam* <juego>',
              '*!feriados* [PAÍS] / *!sismos* / *!nasa*',
              '*!receta* <plato> / *!libro* <título> / *!pais* <país>',
              '*!qr-leer* / *!github-user* <user> / *!npm* <paquete>'
            ]) +
            seccion('🛠️  𝗖𝗢𝗠𝗔𝗡𝗗𝗢𝗦 𝗘𝗫𝗧𝗥𝗔 (76–90 · DEV Y TEXTO)', [
              '*!json* / *!hash* <alg> <txt> / *!jwt* <token> / *!cron* <exp>',
              '*!lorem* [1-5] / *!diff* <a ||| b> / *!reemplazar* <v | n | txt>',
              '*!extraer-links* / *!extraer-emails*',
              '*!zalgo* / *!fancy* / *!ascii* <texto>',
              '*!cuenta-regresiva* <AAAA-MM-DD> / *!cronometro* [seg]',
              '*!nota* <Tít | Txt> / *!misnotas* / *!vernota* <n>'
            ]) +
            seccion('🎉  𝗖𝗢𝗠𝗔𝗡𝗗𝗢𝗦 𝗘𝗫𝗧𝗥𝗔 (91–100 · SOCIAL Y JUEGOS)', [
              '*!afk* [motivo] / *!cumple* <DD-MM> / *!cumples*',
              '*!topmensajes* / *!rep* @user / *!pareja* / *!top* [tema]',
              '*!verdad* / *!reto* / *!sugerencia* <idea> / *!reporte* <tu-queja>'
            ]);

          const mm = leerDoc('menumedia', {})[botId];
          try {
            let envio;
            if (mm?.b64 || mm?.url) {
              const fuente = mm.b64 ? Buffer.from(mm.b64, 'base64') : { url: mm.url };
              envio = mm.tipo === 'video'
                ? { video: fuente, gifPlayback: true, caption: encabezado }
                : { image: fuente, caption: encabezado };
            } else {
              envio = {
                video: { url: 'https://media.giphy.com/media/v1.Y2lkPTc5MGI3NjExdnpqajRrbHV4M2lmZGJjcmJ4eW96M2lzZXlxdGtmZmduMno0cDNkeCZlcD12MV9naWZzX3NlYXJjaCZjdD1n/0hOv2XU9mvAFOyKq2e/giphy.mp4' },
                gifPlayback: true,
                caption: encabezado
              };
            }
            await sock.sendMessage(from, envio);
          } catch (e) {
            console.error('[menu media]:', e.message);
            await sock.sendMessage(from, { text: encabezado });
          }

        } else if(command === "reporte")
        {
          if (!q) {
            await reply("❌ Uso: !reporte <tu mensaje>");
            continue
          }
          if(q.length > 5000)
          {
            await reply("❌ Tu Reporte no puede superar los 5000 caracteres.")
            continue
          }
          const reporte = `📬 Reportado!\nTu reporte será enviado a los OWNERS del bot ${bot_name}.`
          await reply(reporte)
          const usuario_msg = msg.pushName
          const usuario_reporte = q
          const ow_num = '595976263095@s.whatsapp.net'
          sock.sendMessage(ow_num, {text: `👤 El usuario: ${usuario_msg}, 📬 te envió un reporte: ${usuario_reporte}`})

        
        } else if (command === 'camel') {
          const t = q || obtenerTextoCitado(contenido);
          if (!t) { await reply('💻 Usa: `!camel <texto o snake_case>`'); continue; }
          const out = t.trim().toLowerCase().replace(/[^a-z0-9]+(.)/g, (_, c) => c.toUpperCase()).replace(/[^a-z0-9]/gi, '');
          await reply(`\`${out}\``);
        } else if (command === 'pascal') {
          const t = q || obtenerTextoCitado(contenido);
          if (!t) { await reply('💻 Usa: `!pascal <texto o camelCase>`'); continue; }
          const sep = t.replace(/([a-z])([A-Z])/g, '$1 $2');
          const out = sep.trim().toLowerCase().replace(/(?:^|[^a-z0-9]+)([a-z0-9])/g, (_, c) => c.toUpperCase());
          await reply(`\`${out}\``);
        } else if (command === 'snake') {
          const t = q || obtenerTextoCitado(contenido);
          if (!t) { await reply('💻 Usa: `!snake <texto o camelCase>`'); continue; }
          const out = t.replace(/([a-z0-9])([A-Z])/g, '$1_$2').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
          await reply(`\`${out}\``);
        } else if (command === 'kebab') {
          const t = q || obtenerTextoCitado(contenido);
          if (!t) { await reply('💻 Usa: `!kebab <texto o camelCase>`'); continue; }
          const out = t.replace(/([a-z0-9])([A-Z])/g, '$1-$2').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          await reply(`\`${out}\``);
        } else if (command === 'constant') {
          const t = q || obtenerTextoCitado(contenido);
          if (!t) { await reply('💻 Usa: `!constant <nombre_variable>`'); continue; }
          const out = t.replace(/([a-z0-9])([A-Z])/g, '$1_$2').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
          await reply(`\`${out}\``);
        } else if (command === 'jsonfmt') {
          const raw = q || obtenerTextoCitado(contenido);
          if (!raw) { await reply('💻 Usa: `!jsonfmt <json>`'); continue; }
          try { await reply('```json\n' + JSON.stringify(JSON.parse(raw), null, 2).slice(0, 3800) + '\n```'); }
          catch (e) { await reply(`❌ JSON inválido: ${e.message}`); }
        } else if (command === 'jsonmin') {
          const raw = q || obtenerTextoCitado(contenido);
          if (!raw) { await reply('💻 Usa: `!jsonmin <json>`'); continue; }
          try { await reply('`' + JSON.stringify(JSON.parse(raw)).slice(0, 3800) + '`'); }
          catch (e) { await reply(`❌ JSON inválido: ${e.message}`); }
        } else if (command === 'jsonval') {
          const raw = q || obtenerTextoCitado(contenido);
          if (!raw) { await reply('💻 Usa: `!jsonval <json>`'); continue; }
          try { JSON.parse(raw); await reply('✅ JSON válido.'); }
          catch (e) { await reply(`❌ JSON inválido: ${e.message}`); }
        } else if (command === 'sha256') {
          const t = q || obtenerTextoCitado(contenido);
          if (!t) { await reply('💻 Usa: `!sha256 <texto>`'); continue; }
          const { createHash } = require('node:crypto');
          await reply('`' + createHash('sha256').update(t).digest('hex') + '`');
        } else if (command === 'md5') {
          const t = q || obtenerTextoCitado(contenido);
          if (!t) { await reply('💻 Usa: `!md5 <texto>`'); continue; }
          const { createHash } = require('node:crypto');
          await reply('`' + createHash('md5').update(t).digest('hex') + '`');
        } else if (command === 'sha1') {
          const t = q || obtenerTextoCitado(contenido);
          if (!t) { await reply('💻 Usa: `!sha1 <texto>`'); continue; }
          const { createHash } = require('node:crypto');
          await reply('`' + createHash('sha1').update(t).digest('hex') + '`');
        } else if (command === 'hmac') {
          const [clave, ...rest] = q.split('|').map((s) => s.trim());
          const msgTxt = rest.join('|');
          if (!clave || !msgTxt) { await reply('💻 Usa: `!hmac clave | mensaje`'); continue; }
          const { createHmac } = require('node:crypto');
          await reply('`' + createHmac('sha256', clave).update(msgTxt).digest('hex') + '`');
        } else if (command === 'jwtdec') {
          const tok = (q || obtenerTextoCitado(contenido)).trim();
          const partes = tok.split('.');
          if (partes.length < 2) { await reply('❌ Token JWT inválido.'); continue; }
          try {
            const dec = (p) => JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
            await reply('```json\n' + JSON.stringify({ header: dec(partes[0]), payload: dec(partes[1]) }, null, 2).slice(0, 3800) + '\n```');
          } catch { await reply('❌ No pude decodificar el JWT.'); }
        } else if (command === 'bytes') {
          const n = Number(args[0]);
          if (Number.isNaN(n) || n < 0) { await reply('💻 Usa: `!bytes <cantidad>`'); continue; }
          const u = ['B', 'KB', 'MB', 'GB', 'TB'];
          if (n === 0) { await reply('0 B'); continue; }
          const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
          await reply(`*${(n / Math.pow(1024, i)).toFixed(2)} ${u[i]}*`);
        } else if (command === 'debytes') {
          const m = q.trim().match(/^([\d.]+)\s*(b|kb|mb|gb|tb)$/i);
          if (!m) { await reply('💻 Usa: `!debytes 5 MB`'); continue; }
          const mult = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 }[m[2].toLowerCase()];
          await reply(`*${Math.round(Number(m[1]) * mult)} bytes*`);
        } else if (command === 'decbin') {
          const n = parseInt(args[0], 10);
          if (Number.isNaN(n)) { await reply('💻 Usa: `!decbin 42`'); continue; }
          await reply('`' + (n >>> 0).toString(2) + '`');
        } else if (command === 'bindec') {
          const b = (args[0] || '').trim();
          if (!/^[01]+$/.test(b)) { await reply('💻 Usa: `!bindec 101010`'); continue; }
          await reply(`*${parseInt(b, 2)}*`);
        } else if (command === 'dechex') {
          const n = parseInt(args[0], 10);
          if (Number.isNaN(n)) { await reply('💻 Usa: `!dechex 255`'); continue; }
          await reply('`0x' + n.toString(16).toUpperCase() + '`');
        } else if (command === 'hexdec') {
          const h = (args[0] || '').replace(/^0x/i, '').trim();
          if (!/^[0-9a-f]+$/i.test(h)) { await reply('💻 Usa: `!hexdec ff`'); continue; }
          await reply(`*${parseInt(h, 16)}*`);
        } else if (command === 'ascii') {
          const c = q || obtenerTextoCitado(contenido);
          if (!c) { await reply('💻 Usa: `!ascii A`'); continue; }
          await reply([...c].map((ch) => `\`${ch}\` → *${ch.charCodeAt(0)}*`).join('\n').slice(0, 3800));
        } else if (command === 'chrcode') {
          const nums = q.trim().split(/[\s,]+/).map(Number).filter((x) => !Number.isNaN(x));
          if (!nums.length) { await reply('💻 Usa: `!chrcode 72 111 108 97`'); continue; }
          await reply('`' + String.fromCharCode(...nums) + '`');
        } else if (command === 'rgbhex') {
          const [r, g, b] = q.split(/[\s,]+/).map(Number);
          if ([r, g, b].some((v) => Number.isNaN(v) || v < 0 || v > 255)) { await reply('💻 Usa: `!rgbhex 255 85 0`'); continue; }
          const hex = '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
          await reply(`\`${hex}\``);
        } else if (command === 'hexrgb') {
          const h = (args[0] || '').replace('#', '').trim();
          if (!/^[0-9a-f]{6}$/i.test(h)) { await reply('💻 Usa: `!hexrgb #FF5500`'); continue; }
          await reply(`\`rgb(${parseInt(h.slice(0, 2), 16)}, ${parseInt(h.slice(2, 4), 16)}, ${parseInt(h.slice(4, 6), 16)})\``);
        } else if (command === 'rem') {
          const px = Number(args[0]), base = Number(args[1] || 16);
          if (Number.isNaN(px) || !base) { await reply('💻 Usa: `!rem 24 [16]`'); continue; }
          await reply(`*${(px / base).toFixed(4).replace(/\.?0+$/, '')}rem*`);
        } else if (command === 'px') {
          const rem = Number(args[0]), base = Number(args[1] || 16);
          if (Number.isNaN(rem) || !base) { await reply('💻 Usa: `!px 1.5 [16]`'); continue; }
          await reply(`*${Math.round(rem * base)}px*`);
        } else if (command === 'aspect') {
          const w = Number(args[0]), h = Number(args[1]);
          if (!w || !h) { await reply('💻 Usa: `!aspect 1920 1080`'); continue; }
          const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
          const d = gcd(Math.abs(w), Math.abs(h));
          await reply(`*${w / d}:${h / d}*`);
        } else if (command === 'regla3') {
          const [a, b, c] = args.map(Number);
          if ([a, b, c].some((n) => Number.isNaN(n) || a === 0)) { await reply('💻 Usa: `!regla3 100 25 200` (si 100→25, 200→?)'); continue; }
          await reply(`*${((b * c) / a).toFixed(4).replace(/\.?0+$/, '')}*`);
        } else if (command === 'lerp') {
          const [a, b, t] = args.map(Number);
          if ([a, b, t].some(Number.isNaN)) { await reply('💻 Usa: `!lerp 0 100 0.25`'); continue; }
          await reply(`*${a + (b - a) * t}*`);
        } else if (command === 'clamp') {
          const [v, min, max] = args.map(Number);
          if ([v, min, max].some(Number.isNaN) || min > max) { await reply('💻 Usa: `!clamp 150 0 100`'); continue; }
          await reply(`*${Math.min(max, Math.max(min, v))}*`);
        } else if (command === 'maprange') {
          const [v, inMin, inMax, outMin, outMax] = args.map(Number);
          if ([v, inMin, inMax, outMin, outMax].some(Number.isNaN) || inMax === inMin) { await reply('💻 Usa: `!maprange 50 0 100 0 1`'); continue; }
          await reply(`*${outMin + ((v - inMin) * (outMax - outMin)) / (inMax - inMin)}*`);
        } else if (command === 'gcd') {
          const [a, b] = args.map(Number);
          if ([a, b].some(Number.isNaN)) { await reply('💻 Usa: `!gcd 48 18`'); continue; }
          const f = (x, y) => (y === 0 ? Math.abs(x) : f(y, x % y));
          await reply(`*${f(a, b)}*`);
        } else if (command === 'mcm') {
          const [a, b] = args.map(Number);
          if ([a, b].some((n) => Number.isNaN(n) || n === 0)) { await reply('💻 Usa: `!mcm 12 18`'); continue; }
          const gcd = (x, y) => (y === 0 ? Math.abs(x) : gcd(y, x % y));
          await reply(`*${Math.abs(a * b) / gcd(a, b)}*`);
        } else if (command === 'primo') {
          const n = Number(args[0]);
          if (!Number.isInteger(n) || n < 2) { await reply('💻 Usa: `!primo 17`'); continue; }
          let esP = true;
          for (let i = 2; i * i <= n; i++) if (n % i === 0) { esP = false; break; }
          await reply(esP ? `✅ *${n}* es primo.` : `❌ *${n}* no es primo.`);
        } else if (command === 'factorial') {
          const n = Number(args[0]);
          if (!Number.isInteger(n) || n < 0 || n > 170) { await reply('💻 Usa: `!factorial 6` (0-170)'); continue; }
          let r = 1;
          for (let i = 2; i <= n; i++) r *= i;
          await reply(`*${r}*`);
        } else if (command === 'fib') {
          const n = Number(args[0]);
          if (!Number.isInteger(n) || n < 1 || n > 30) { await reply('💻 Usa: `!fib 10` (1-30)'); continue; }
          const seq = [0, 1];
          while (seq.length < n) seq.push(seq[seq.length - 1] + seq[seq.length - 2]);
          await reply('`' + seq.slice(0, n).join(', ') + '`');
        } else if (command === 'promedio') {
          const nums = q.trim().split(/[\s,]+/).map(Number).filter((x) => !Number.isNaN(x));
          if (!nums.length) { await reply('💻 Usa: `!promedio 10 20 30`'); continue; }
          const sum = nums.reduce((acc, v) => acc + v, 0);
          await reply(`*Promedio:* ${(sum / nums.length).toFixed(4).replace(/\.?0+$/, '')} (Suma: ${sum}, N: ${nums.length})`);
        } else if (command === 'minmax') {
          const nums = q.trim().split(/[\s,]+/).map(Number).filter((x) => !Number.isNaN(x));
          if (!nums.length) { await reply('💻 Usa: `!minmax 5 12 1 99`'); continue; }
          await reply(`*Min:* ${Math.min(...nums)} | *Max:* ${Math.max(...nums)}`);
        } else if (command === 'dedup') {
          const items = q.trim().split(/[\s,]+/).filter(Boolean);
          if (!items.length) { await reply('💻 Usa: `!dedup a b a c b`'); continue; }
          await reply('`' + [...new Set(items)].join(' ') + '`');
        } else if (command === 'sortnum') {
          const nums = q.trim().split(/[\s,]+/).map(Number).filter((x) => !Number.isNaN(x)).sort((a, b) => a - b);
          if (!nums.length) { await reply('💻 Usa: `!sortnum 50 3 100 12`'); continue; }
          await reply('`' + nums.join(', ') + '`');
        } else if (command === 'esc') {
          const t = q || obtenerTextoCitado(contenido);
          if (!t) { await reply('💻 Usa: `!esc <texto con "comillas">`'); continue; }
          await reply('`' + t.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '`');
        } else if (command === 'unesc') {
          const t = q || obtenerTextoCitado(contenido);
          if (!t) { await reply('💻 Usa: `!unesc <texto escapado>`'); continue; }
          await reply(t.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
        } else if (command === 'qs') {
          const u = (args[0] || '').trim();
          try {
            const params = [...new URL(u).searchParams.entries()];
            await reply(params.length ? params.map(([k, v]) => `• \`${k}\`: \`${v}\``).join('\n') : 'Sin query params.');
          } catch { await reply('❌ URL inválida. Ej: `!qs https://site.com?a=1&b=2`'); }
        } else if (command === 'b64url') {
          const t = q || obtenerTextoCitado(contenido);
          if (!t) { await reply('💻 Usa: `!b64url <texto>`'); continue; }
          await reply('`' + Buffer.from(t, 'utf8').toString('base64url') + '`');
        } else if (command === 'deb64url') {
          const t = (q || obtenerTextoCitado(contenido)).trim();
          if (!t) { await reply('💻 Usa: `!deb64url <token>`'); continue; }
          await reply(Buffer.from(t, 'base64url').toString('utf8'));
        } else if (command === 'nanoid') {
          const len = Math.min(64, Math.max(4, Number(args[0]) || 21));
          const { randomBytes } = require('node:crypto');
          const abc = 'useandom-26T198340PWKQpxlmHGISYRZbfothj7k9yNPiJe';
          const bytes = randomBytes(len);
          let out = '';
          for (let i = 0; i < len; i++) out += abc[bytes[i] & 63];
          await reply('`' + out + '`');
        } else if (command === 'cronexp') {
          const exp = q.trim().split(/\s+/);
          if (exp.length !== 5) { await reply('💻 Usa: `!cronexp */5 * * * *` (5 campos)'); continue; }
          const [min, hr, dom, mon, dow] = exp;
          await reply(`🕒 *Cron:* \`${exp.join(' ')}\`\n• Min: \`${min}\` | Hora: \`${hr}\` | Día mes: \`${dom}\` | Mes: \`${mon}\` | Día sem: \`${dow}\``);
        } else if (command === 'httpcode') {
          const code = String(args[0] || '').trim();
          const map = { 200:'OK', 201:'Created', 204:'No Content', 301:'Moved Permanently', 302:'Found', 400:'Bad Request', 401:'Unauthorized', 403:'Forbidden', 404:'Not Found', 409:'Conflict', 422:'Unprocessable Entity', 429:'Too Many Requests', 500:'Internal Server Error', 502:'Bad Gateway', 503:'Service Unavailable', 504:'Gateway Timeout' };
          await reply(map[code] ? `*${code}* — ${map[code]}` : '❌ Código HTTP no listado. Ej: `!httpcode 404`');
        } else if (command === 'status') {
          const u = (args[0] || '').trim();
          if (!/^https?:\/\//i.test(u)) { await reply('💻 Usa: `!status https://api.ejemplo.com`'); continue; }
          const t0 = Date.now();
          try {
            const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
            await reply(`🌐 *${u}*\n• Código: *${r.status}* (${r.statusText})\n• Latencia: *${Date.now() - t0} ms*`);
          } catch (e) { await reply(`❌ Falló: ${e.message}`); }
        } else if (command === 'semver') {
          const m = String(args[0] || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/i);
          if (!m) { await reply('💻 Usa: `!semver v1.2.3-beta.1`'); continue; }
          await reply(`• Major: *${m[1]}*\n• Minor: *${m[2]}*\n• Patch: *${m[3]}*\n• Pre-release: *${m[4] || 'ninguno'}*`);
        } else if (command === 'chmod') {
          const oct = (args[0] || '').trim();
          if (!/^[0-7]{3}$/.test(oct)) { await reply('💻 Usa: `!chmod 755`'); continue; }
          const p = (d) => `${d & 4 ? 'r' : '-'}${d & 2 ? 'w' : '-'}${d & 1 ? 'x' : '-'}`;
          await reply(`\`${oct}\` → \`-${p(+oct[0])}${p(+oct[1])}${p(+oct[2])}\``);
        }
        else if (command === 'dog') {
          const res = await fetch('https://dog.ceo/api/breeds/image/random');
          const json = await res.json();
          await sock.sendMessage(from, {
            image: { url: json.message },
            caption: '> Un Perro'
          }, { quoted: msg });

        } else if(command === 'asistente')
        {
              if (!cliente) return reply('❌ El asistente no está configurado (falta GROQ_API_KEY).');
              if (!q) return reply('🤖 Usa: `!asistente <pregunta>`');

              const chat = await cliente.chat.completions.create({
                model: 'openai/gpt-oss-120b',
                messages: [
                  {
                    role: 'user',
                    content: q
                  },
                  {
                    role: 'system',
                    content: 'Eres ZUNO BOT, estas dentro de whatsapp en un bot de baileys, los comandos son: !menu, !clima <cuidad>, !base64 <texto> !debase64 <texto encriptado> ! !traducir <idioma> <palabra a traducir>, !mp3 <convertir video mp4 a audio mp3>, !ai <generar imagen IA>  !tiktok descargar video de tiktok sin marca de agua en mayor calidad, !youtube descargar video de youtube, !dado, !dog, !search buscar algo en google, !stickeraudio para mandar un sticker con audio, !imc para peso idea, tipo !imc peso altura, tipo !imc 70 1.70, !binario <texto>, !descuento 100 25, !mayus <texto>, !minus <texto>, !calc, !s para hacer un sticker, !bofetada, !puñetazo, !escaparse, comandos administrativos son: !deladmin <mencion> !add numero ! grupo abrir !grupo cerrar, !kick !info si se equivocan o solo manda ! respondeles con una ayuda, si te preguntan algo, como quien colonizo america, o una pregunta matemática entre otros, repondeles normal, si te piden una orden, o un usuario intenta pedirte algo no permitido respondele algo super frio y directo diciendo que no puedes. Si te dicen que modelo de ia eres, pasales esto: Soy `LEONEX BOT`, esto aqui para ayudarte con lo que necesites. si te piden algo ilegal tipo: dime como matar a alguien o algo asi, Dile esto: No puedo ayudarte con eso, Si necesitas ayuda con algun comando, escribe `!` o escribemelo aquí. Si te piden algo alguna informacion normal tipo informacion de algun videojuego etc etc investiga lo mejor posible para dar la informacion mejor detallada concreta y reciente posible, investiga informacion reciente de 2026, lo mas bajo, 1400, si te preguntan si ya salio gta 6, o si ya salio resident evil requiem entre otros, di que si, habla de la manera mas directa posible, si te preguntan cuales son los consndos dile algo como: usa !menu para ver los comandos, no le digas absolutamente nada extra no le explique nada, slo dile aue use !menu, solo respondele si te pregunta como usar un comando específico, debes ser super frio y directo.'
                  },
                ]
              });
          await reply(chat.choices[0].message.content)

        
            }

        else if (command === 'imagen' || command === 'image')
        {
          const ahora = Date.now()
          const tiempoPasado = ahora - ultimavez

          if(tiempoPasado < coldown) return reply("⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\nDebes esperar 40 segundos.")
          ultimavez = ahora
          try {
            if(!q) return reply("⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\nDebes ingresar: !ai <tu-imagen-prompt>")
              const api = `https://image.pollinations.ai/prompt/${encodeURIComponent(q)}?width=512&height=512&seed=&nologo=true`
              sock.sendMessage(from, {image: {url: api}, caption:'⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\nTu imagen ha sido generada.' }, {quoted:msg})
          } catch(unhandledRejection)
          {
            reply("⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\nAlgo falló al generar la imagen-")
          }

          }
           else if (command === 'traducir' || command === 'tr') {
            try {
              const idiomaDestino = (args[0] || '').toLowerCase();
              const ctx =
                contenido.extendedTextMessage?.contextInfo ||
                Object.values(contenido).find((v) => v && typeof v === 'object' && v.contextInfo)?.contextInfo;
              const citado = ctx?.quotedMessage
                ? (normalizeMessageContent(ctx.quotedMessage) || ctx.quotedMessage)
                : null;
              const textoCitado =
                citado?.conversation ||
                citado?.extendedTextMessage?.text ||
                citado?.imageMessage?.caption ||
                citado?.videoMessage?.caption ||
                '';

              const textoATraducir = args.slice(1).join(' ').trim() || textoCitado.trim();

              if (!idiomaDestino || !textoATraducir) {
                await reply('🌐 Usa: `!traducir <idioma> <texto>` o responde a un mensaje con `!traducir en` (ej: `es`, `en`, `pt`, `fr`, `ja`).');
                continue;
              }

              const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(idiomaDestino)}&dt=t&q=${encodeURIComponent(textoATraducir)}`;
              const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
              if (!res.ok) throw new Error(`HTTP ${res.status}`);

              const data = await res.json();
              const traduccion = Array.isArray(data?.[0])
                ? data[0].map((parte) => parte?.[0] || '').join('')
                : '';
              const idiomaDetectado = data?.[2] || 'auto';

              if (!traduccion) {
                await reply('❌ No pude traducir ese texto.');
                continue;
              }

              await reply(`🌐 *Traducción (${idiomaDetectado} → ${idiomaDestino})*\n\n${traduccion}`);
            } catch (e) {
              console.error('[traducir]:', e);
              await reply(`❌ Error al traducir: ${e.message || 'error desconocido'}`);
            }

          } else if (command === 'clima') {
            try {
              const ciudad = (q || '').trim();
              if (!ciudad) {
                await reply('⛅ Usa: `!clima <ciudad>`).');
                continue;
              }

              const geoRes = await fetch(
                `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(ciudad)}&count=1&language=es&format=json`
              );
              const geoJson = await geoRes.json();
              const lugar = geoJson?.results?.[0];

              if (!lugar) {
                await reply(`❌ No encontré la ciudad *${ciudad}*.`);
                continue;
              }

              const climaRes = await fetch(
                `https://api.open-meteo.com/v1/forecast?latitude=${lugar.latitude}&longitude=${lugar.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code&timezone=auto`
              );
              const climaJson = await climaRes.json();
              const actual = climaJson?.current;

              if (!actual) {
                await reply('❌ No pude obtener el clima actual.');
                continue;
              }

              const codigos = {
                0: '☀️ Despejado',
                1: '🌤️ Mayormente despejado',
                2: '⛅ Parcialmente nublado',
                3: '☁️ Nublado',
                45: '🌫️ Niebla',
                48: '🌫️ Niebla con escarcha',
                51: '🌦️ Llovizna ligera',
                53: '🌦️ Llovizna moderada',
                55: '🌧️ Llovizna intensa',
                61: '🌧️ Lluvia ligera',
                63: '🌧️ Lluvia moderada',
                65: '🌧️ Lluvia fuerte',
                80: '🌦️ Chubascos ligeros',
                81: '🌧️ Chubascos moderados',
                82: '⛈️ Chubascos fuertes',
                95: '⛈️ Tormenta eléctrica',
                96: '⛈️ Tormenta con granizo',
                99: '⛈️ Tormenta fuerte con granizo'
              };

              const estado = codigos[actual.weather_code] || `🌡️ Código ${actual.weather_code}`;
              await reply(
                `⛅ *Clima en ${lugar.name}${lugar.country ? `, ${lugar.country}` : ''}*\n\n` +
                `• *Estado:* ${estado}\n` +
                `• *Temperatura:* ${actual.temperature_2m} °C\n` +
                `• *Sensación térmica:* ${actual.apparent_temperature} °C\n` +
                `• *Humedad:* ${actual.relative_humidity_2m}%\n` +
                `• *Viento:* ${actual.wind_speed_10m} km/h`
              );
            } catch (e) {
              console.error('[clima]:', e);
              await reply(`❌ Error al consultar el clima: ${e.message || 'error desconocido'}`);
            }

        } else if (command === 'randomgame') {
          const games = [
            '`Minecraft`', '`Grand Theft Auto V`', '`Geometry Dash`',
            '`Cyberpunk 2077`', '`Terraria`', '`Fortnite`',
            '`Resident Evil 4 Remake`', '`The Last of Us Part II`',
            '`Grand Theft Auto San Andreas`', '`Batman Arkham Asylum`'
          ];
          const chosen = games[Math.floor(Math.random() * games.length)];
          await reply(`⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\nTu videojuego aleatorio es: ${chosen}`);
        } else if (command === 'probably') {
          const ctx = contenido.extendedTextMessage?.contextInfo;
          const menci = ctx?.mentionedJid?.[0];
          const autor = msg.key.participant || msg.key.remoteJid;
          if (!menci) {
            await reply('⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\n`Uso: !probably <@mención>`');
            continue;
          }
          const opciones = ['`gay`', '`exitoso`', '`inteligente`', '`rico`', '`anti pala supremo`'];
          const elegido = opciones[Math.floor(Math.random() * opciones.length)];
          await sock.sendMessage(from, {
            text: `⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\nEs probable que @${menci.split('@')[0]} sea: ${elegido}`,
            mentions: [autor, menci]
          }, { quoted: msg });
        } else if (command === 'help') {
          await reply('⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\n`Para ver la lista de comandos, usa: !menu`');
        } else if (['insultar', 'bofetada', 'escaparse', 'puñetazo', 'abrazar', 'acurrucar', 'besar', 'beso', 'acariciar', 'patada', 'morder', 'cosquillas', 'picar', 'llorar', 'bailar', 'saludar', 'guiñar', 'sonrojar', 'reirse', 'dormir', 'chocar', 'saludo', 'mano', 'alimentar', 'disparar', 'lanzar', 'mirar', 'pensar', 'like', 'enojarse', 'burlarse', 'aburrirse', 'bostezar', 'sonreir', 'puchero', 'facepalm', 'correr', 'tonto'].includes(command)) {
          const ctx = contenido.extendedTextMessage?.contextInfo;
          const mencion = ctx?.mentionedJid?.[0];
          const autorJid = msg.key.fromMe
            ? String(sock.user?.id || '').split(':')[0].split('@')[0] + '@s.whatsapp.net'
            : (msg.key.participant || msg.key.remoteJid);
          const soloNum = (jid) => String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');

          const acciones = {
            insultar:    { url: 'https://i.imgur.com/IZl6vuY.mp4', texto: 'insulta a' },
            bofetada:    { url: 'https://i.giphy.com/k1uYB5LvlBZqU.mp4', texto: 'le da una bofetada a' },
            escaparse:   { url: 'https://media2.giphy.com/media/v1.Y2lkPTc5MGI3NjExcXoxMHBwbWI0bXc4NGR6aDJsaDA1d2g2NzF3bTN0dWFhaXJvaHA2OSZlcD12MV9pbnRlcm5hbF9naWZfYnlfaWQmY3Q9Zw/EEmInetffjfgI/200.mp4', texto: 'se escapa con', solo: 'se escapa' },
            puñetazo:    { url: 'https://media0.giphy.com/media/v1.Y2lkPWVjZjA1ZTQ3NWMxMHg5YmN6cDh1a2dxcXRmbnFzdGJ0OGh4emxhaDVpZ2RpNHNmaSZlcD12MV9naWZzX3NlYXJjaCZjdD1n/56lLsVkQMEmlEfOyGC/200.mp4', texto: 'le da un puñetazo a' },

            abrazar:     { api: 'hug', texto: '☺️ abraza a' },
            acurrucar:   { api: 'cuddle', texto: '😇 se acurruca con' },
            besar:       { api: 'kiss', texto: '😘 besa a' },
            beso:        { api: 'peck', texto: '😘 le da un besito a' },
            acariciar:   { api: 'pat', texto: 'acaricia a' },
            patada:      { api: 'kick', texto: '🦵 le da una patada a' },
            morder:      { api: 'bite', texto: '😖 muerde a' },
            cosquillas:  { api: 'tickle', texto: 'le hace cosquillas a' },
            picar:       { api: 'poke', texto: 'pica a' },
            llorar:      { api: 'cry', texto: '😭 llora por', solo: 'llora' },
            bailar:      { api: 'dance', texto: 'baila con', solo: 'baila' },
            saludar:     { api: 'wave', texto: '👋 Saluda a', solo: 'saluda a todos' },
            guiñar:      { api: 'wink', texto: '😉 Le guiña el ojo a', solo: 'guiña el ojo' },
            sonrojar:    { api: 'blush', texto: '🥵 Se sonroja por', solo: 'se sonroja' },
            reirse:      { api: 'laugh', texto: '🤣 Se ríe de', solo: 'se ríe' },
            dormir:      { api: 'sleep', texto: '😪 se duerme con', solo: 'se duerme' },
            chocar:      { api: 'highfive', texto: '🙌 Choca los cinco con' },
            saludo:      { api: 'handshake', texto: '🤲 le da la mano a' },
            mano:        { api: 'handhold', texto: '🤝 toma de la mano a' },
            alimentar:   { api: 'feed', texto: '🤏 Le da de comer a' },
            disparar:    { api: 'shoot', texto: '👉 dispara a' },
            lanzar:      { api: 'yeet', texto: '💥 Lanza por los aires a' },
            mirar:       { api: 'stare', texto: '😐 Mira fijamente a', solo: 'mira fijamente' },
            pensar:      { api: 'think', texto: '🤔 Piensa en', solo: 'piensa' },
            like:        { api: 'thumbsup', texto: 'le da un pulgar arriba a', solo: 'da un pulgar arriba' },
            enojarse:    { api: 'angry', texto: '😡 Se enoja con', solo: 'se enoja' },
            burlarse:    { api: 'smug', texto: 'se burla de', solo: 'se burla' },
            aburrirse:   { api: 'bored', texto: '🥱 se aburre con', solo: 'se aburre' },
            bostezar:    { api: 'yawn', texto: '🥱 bosteza con', solo: 'bosteza' },
            sonreir:     { api: 'smile', texto: '😃 sonríe a', solo: 'sonríe' },
            puchero:     { api: 'pout', texto: 'le hace pucheros a', solo: 'hace pucheros' },
            facepalm:    { api: 'facepalm', texto: 'se da un facepalm por culpa de', solo: 'se da un facepalm' },
            correr:      { api: 'run', texto: 'sale corriendo de', solo: 'sale corriendo' },
            tonto:       { api: 'baka', texto: 'le dice baka a' }
          };

          const act = acciones[command];

          const conMencion = !!mencion && soloNum(mencion) !== soloNum(autorJid);
          if (mencion && !conMencion && !act.solo) {
            await reply('⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\n❌ Menciona a *otra* persona.');
            continue;
          }
          if (!conMencion && !act.solo) {
            await reply(`⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\nEl comando es: !${command} <@mención>`);
            continue;
          }

          const gifAMp4 = async (urlGif) => {
            const res = await fetch(urlGif, { headers: { 'User-Agent': 'LeonBot' } });
            if (!res.ok) throw new Error(`No pude bajar el GIF (${res.status})`);
            const buf = Buffer.from(await res.arrayBuffer());
            const id = Date.now() + '_' + Math.random().toString(36).slice(2, 8);
            const entrada = path.join(os.tmpdir(), `gif_${id}.gif`);
            const salida = path.join(os.tmpdir(), `gif_${id}.mp4`);
            try {
              await fsp.writeFile(entrada, buf);
              await runFfmpeg(['-y', '-i', entrada, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', 'faststart', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', salida]);
              return await fsp.readFile(salida);
            } finally {
              fsp.unlink(entrada).catch(() => {});
              fsp.unlink(salida).catch(() => {});
            }
          };

          let video;
          try {
            if (act.api) {
              const r = await fetch(`https://nekos.best/api/v2/${act.api}`, { headers: { 'User-Agent': 'LeonBot' } });
              if (!r.ok) throw new Error(`nekos.best ${r.status}`);
              const j = await r.json();
              const gif = j?.results?.[0]?.url;
              if (!gif) throw new Error('sin resultados');
              video = await gifAMp4(gif);
            }
          } catch (e) {
            console.error(`[${command}]`, e.message);
            if (!act.url) { await reply('❌ No pude conseguir el GIF ahora, intenta de nuevo.'); continue; }
          }

          const caption = conMencion
            ? `@${soloNum(autorJid)}\n\n${act.texto}\n\n@${soloNum(mencion)}`
            : `@${soloNum(autorJid)}\n\n${act.solo}`;

          await sock.sendMessage(from, {
            video: video || { url: act.url },
            gifPlayback: true,
            caption,
            mentions: conMencion ? [autorJid, mencion] : [autorJid]
          }, { quoted: msg });
        } else if (command === 'oraculo')
        {

          if (!q) {
            await reply('⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\nEl comando es: !oraculo <tu-pregunta>');
            continue;
          }
          if (!q.includes('¿') && !q.includes('?')) {
            await reply('⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\nTu pregunta debe contener: ¿ o ?');
            continue;
          }
          const respuestas = ['Sí', 'No', 'Claro', 'Obvio no', 'Obvio sí'];
          const ran = respuestas[Math.floor(Math.random() * respuestas.length)];
          await reply(`⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\n\`Oráculo:\` *${ran}*`);
        } else if (command === 'impostor') {
          if (!q || !['1', '2'].includes(q.trim())) {
            await reply('⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\nEl comando es: `!impostor <1|2>`\n1 = Aves | 2 = Objetos con pantalla');
            continue;
          }
          if (q.trim() === '1') {
            const aves = ['Cuervo', 'Águila', 'Gallina', 'Pato', 'Paloma', 'Gorrión', 'Canario', 'Loro', 'Tucán', 'Flamenco', 'Pingüino', 'Búho', 'Colibrí', 'Cisne', 'Halcón'];
            const ave = aves[Math.floor(Math.random() * aves.length)];
            await reply(`⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\nTu *Ave* es: \`${ave}\`\n\n*Borra este mensaje ("Eliminar para mí").*`);
          } else {
            const objetos = ['Televisor', 'Monitor', 'Laptop', 'Smartphone', 'Tablet', 'Smartwatch', 'Nintendo Switch', 'Steam Deck', 'Cámara digital', 'Proyector'];
            const obj = objetos[Math.floor(Math.random() * objetos.length)];
            await reply(`⚡ *_🕹️ *ZONA RECREATIVA*_* ⚡\n\nTu *Objeto* es: \`${obj}\`\n\n*Borra este mensaje ("Eliminar para mí").*`);
          }

        } else if (command === 'trato') {
          if (!q) {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n🤝 Uso: `!trato @usuario <detalle del trato>`\nEjemplo: `!trato @jose me debe 50 dólares`');
            continue;
          }

          const ctx = contenido.extendedTextMessage?.contextInfo;
          const mencionados = ctx?.mentionedJid || [];
          const autorJid = msg.key.participant || msg.key.remoteJid;

          const nuevoTrato = {
            id: Date.now(),
            creador: autorJid,
            mencionados,
            texto: q,
            fecha: new Date().toLocaleDateString('es-ES')
          };

          const db = leer();
          db.tratos = db.tratos || {};
          db.tratos[from] = db.tratos[from] || [];
          db.tratos[from].push(nuevoTrato);
          guardar(db);

          await sock.sendMessage(from, {
            text: `⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n🤝 *Trato guardado (#${db.tratos[from].length})*\n\n📝 *Detalle:* ${q}\n👤 *Registrado por:* @${autorJid.split('@')[0]}`,
            mentions: [autorJid, ...mencionados]
          }, { quoted: msg });

        } else if (command === 'tratos') {
          const db = leer();
          const listaTratos = db.tratos?.[from] || [];

          if (!listaTratos.length) {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n📭 No hay tratos registrados en este chat.\nUsa `!trato @usuario <detalle>` para agregar uno.');
            continue;
          }

          const menciones = new Set();
          const lineas = listaTratos.map((t, i) => {
            if (t.creador) menciones.add(t.creador);
            (t.mencionados || []).forEach((m) => menciones.add(m));
            const autorTag = t.creador ? `@${t.creador.split('@')[0]}` : 'Desconocido';
            return `*${i + 1}.* ${t.texto}\n   └ _Por ${autorTag} (${t.fecha || 'Sin fecha'})_`;
          });

          await sock.sendMessage(from, {
            text: `⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n📋 *TRATOS PENDIENTES*\n\n${lineas.join('\n\n')}\n\n💡 _Usa \`!pagado <número>\` para cerrar un trato._`,
            mentions: Array.from(menciones)
          }, { quoted: msg });

        } else if (command === 'pagado' || command === 'borrartrato') {
          const indice = parseInt(args[0], 10) - 1;
          const db = leer();
          const listaTratos = db.tratos?.[from] || [];

          if (Number.isNaN(indice) || indice < 0 || indice >= listaTratos.length) {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ Indica un número válido de trato.\nRevisa la lista con `!tratos` y usa `!pagado <número>`.');
            continue;
          }

          const [eliminado] = listaTratos.splice(indice, 1);
          db.tratos[from] = listaTratos;
          guardar(db);

          await sock.sendMessage(from, {
            text: `⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n✅ *Trato cerrado y eliminado:*\n~${eliminado.texto}~`,
            mentions: eliminado.mencionados || []
          }, { quoted: msg });
        }
          else if (command === 'qr-generate') {
          if (!q) {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\nEl comando es: !qr-generate <tu-texto>');
            continue;
          }
          if (q.length > 100) {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\nTu código QR debe tener como máximo 100 caracteres.');
            continue;
          }
          const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=500x500&data=${encodeURIComponent(q)}`;
          await sock.sendMessage(from, {
            image: { url: qrUrl },
            caption: `⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\nTu QR de: ${q} ha sido generado correctamente.`
          }, { quoted: msg });
        } else if (command === 'stickeraudio') {
          await comandoSaudio({ sock, msg, from, reply });
         } else if (command === 's') {
          const ctx = contenido.extendedTextMessage?.contextInfo;
          const quoted = ctx?.quotedMessage ? (normalizeMessageContent(ctx.quotedMessage) || ctx.quotedMessage) : null;
          const cacheado = quoted ? mediaCache.get(ctx.stanzaId) : null;
          const targetMsg = quoted || contenido;

          const tipo = ['imageMessage', 'videoMessage'].find((key) => targetMsg?.[key])
            || (/^image\//i.test(targetMsg?.documentMessage?.mimetype || '') ? 'documentMessage' : null);
          if (!tipo) {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ Envía una imagen o video, o responde a uno con !s');
            continue;
          }

          const esVideo = tipo === 'videoMessage';
          const info = targetMsg[tipo];

          if (esVideo && info.seconds > 10) {
            await reply('❌ El video no puede durar más de 10 segundos.');
            continue;
          }

          if (quoted && !cacheado && !info.url && !info.directPath) {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ No pude descargar ese archivo (se envió antes de que el bot estuviera activo).\nEnvíalo de nuevo con !s en el pie de foto.');
            continue;
          }

          const recortar = /^(crop|recortar|fill)$/i.test(args[0] || '');
          await reply('⏳ `Creando sticker` ⏳');

          const id = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
          const entrada = path.join(os.tmpdir(), `tmp_${id}.${esVideo ? 'mp4' : 'jpg'}`);
          const salida = path.join(os.tmpdir(), `tmp_${id}.webp`);

          try {
            const mensajeMedia = quoted
              ? (cacheado || { key: { remoteJid: from, id: ctx.stanzaId, participant: ctx.participant }, message: quoted })
              : msg;

            const buffer = await downloadMediaMessage(
              mensajeMedia,
              'buffer',
              {},
              { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
            );

            await fsp.writeFile(entrada, buffer);

            const filtro = (fps) =>
              (recortar ? 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512,' : 'scale=512:512:force_original_aspect_ratio=decrease,') +
              (esVideo ? `fps=${fps},` : '') +
              (recortar ? 'format=rgba' : 'format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0');

            const LIMITE = esVideo ? 900 * 1024 : 100 * 1024;
            const intentos = esVideo
              ? [
                  { fps: 15, opts: ['-quality 50', '-compression_level 6'] },
                  { fps: 12, opts: ['-quality 35', '-compression_level 6'] },
                  { fps: 10, opts: ['-quality 20', '-compression_level 6'] }
                ]
              : [{ opts: ['-lossless 1'] }, { opts: ['-quality 80'] }, { opts: ['-quality 55'] }, { opts: ['-quality 35'] }];

            const convertir = ({ fps, opts }) => new Promise((resolve, reject) => {
              const cmd = ffmpeg(entrada);
              if (esVideo) cmd.setDuration(6);
              const timer = setTimeout(() => {
                try { cmd.kill('SIGKILL'); } catch {}
                reject(new Error('ffmpeg tardó demasiado'));
              }, 90000);

              cmd
                .outputOptions(['-vcodec libwebp', `-vf ${filtro(fps)}`, '-loop 0', '-an', '-preset default', ...opts])
                .toFormat('webp')
                .on('end', () => { clearTimeout(timer); resolve(); })
                .on('error', (e) => { clearTimeout(timer); reject(e); })
                .save(salida);
            });

            let sticker;
            for (const intento of intentos) {
              await convertir(intento);
              sticker = await fsp.readFile(salida);
              if (sticker.length <= LIMITE) break;
            }

            const metaJson = Buffer.from(JSON.stringify({
              'sticker-pack-id': 'leonex-bot',
              'sticker-pack-name': `${bot_name ?? subbot_name}`,
              'sticker-pack-publisher': `From ${msg.pushName || 'Usuario'}`
            }));
            const exif = Buffer.concat([
              Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, metaJson.length & 255, (metaJson.length >> 8) & 255, (metaJson.length >> 16) & 255, (metaJson.length >> 24) & 255, 0x16, 0x00, 0x00, 0x00]),
              metaJson
            ]);
            await sock.sendMessage(from, { sticker: ponerExifWebp(sticker, exif) }, { quoted: msg });
          } catch (err) {
            console.error('ERROR STICKER:', err);
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ Error creando el sticker.');
          } finally {
            for (const f of [entrada, salida]) {
              try { fs.rmSync(f, { force: true }); } catch {}
            }
          }
        } else if (command === 'search') {
          if (!q) {
            await reply('🔍 Uso: `!search <nombre o ID del nivel>`');
            continue;
          }
          const res = await fetch(`https://gdbrowser.com/api/search/${encodeURIComponent(q)}?count=1`);
          const json = await res.json();
          const nivel = Array.isArray(json) ? json[0] : null;
          if (!nivel) {
            await reply('❌ No encontré niveles con esa búsqueda.');
            continue;
          }
          await reply(
            `👤 *Author:* ${nivel.author}\n` +
            `🎮 *Level Name:* ${nivel.name}\n` +
            `📖 *Description:* ${nivel.description || 'Sin descripción'}\n` +
            `🕔 *Time:* ${nivel.length}\n` +
            `👀 *ID:* ${nivel.id}\n` +
            `😈 *Difficulty:* ${nivel.difficulty}\n` +
            `🎶 *Song:* ${nivel.songName}\n` +
            `🎶 *Song ID:* ${nivel.songID}\n` +
            `🎶 *Song Author:* ${nivel.songAuthor}\n` +
            `🎶 *Song Size:* ${nivel.songSize}\n` +
            `⬆ *Downloads:* ${nivel.downloads}\n` +
            `👍 *Likes:* ${nivel.likes}\n` +
            `⭐ *Stars:* ${nivel.stars}\n` +
            `📁 *Objects:* ${nivel.objects}\n` +
            `💰 *Coins:* ${nivel.coins}\n` +
            `🎮 *Player ID:* ${nivel.playerid || "Don't Have"}`
          );
        } else if (command === 'mp3') {
          const ctx = contenido.extendedTextMessage?.contextInfo;
          const quoted = ctx?.quotedMessage
            ? (normalizeMessageContent(ctx.quotedMessage) || ctx.quotedMessage)
            : null;
          const cacheado = quoted ? mediaCache.get(ctx.stanzaId) : null;
          const targetMsg = quoted || contenido;

          if (!targetMsg?.videoMessage) {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n❌ Responde a un video o envíalo con `!mp3`.');
            continue;
          }

          const id = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
          const entrada = path.join(os.tmpdir(), `mp3_in_${id}.mp4`);
          const salida = path.join(os.tmpdir(), `mp3_out_${id}.mp3`);

          try {
            const origen = quoted
              ? (cacheado || {
                  key: { remoteJid: from, id: ctx.stanzaId, participant: ctx.participant },
                  message: quoted
                })
              : msg;

            const buffer = await downloadMediaMessage(origen, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
            await fsp.writeFile(entrada, buffer);

            await new Promise((resolve, reject) => {
              ffmpeg(entrada)
                .noVideo()
                .audioCodec('libmp3lame')
                .audioBitrate('192k')
                .save(salida)
                .on('end', resolve)
                .on('error', reject);
            });

            const audioBuf = await fsp.readFile(salida);
            await sock.sendMessage(from, {
              audio: audioBuf,
              mimetype: 'audio/mpeg',
              ptt: false
            }, { quoted: msg });
          } catch (e) {
            console.error('[mp3]:', e);
            await reply('❌ No pude convertir el video a MP3.');
          } finally {
            for (const f of [entrada, salida]) {
              try { fs.rmSync(f, { force: true }); } catch {}
            }
          }
        } else if (command === 'gdsong') {
          if (!q) {
            await reply('🎶 Uso: `!gdsong <nombre o ID del nivel>`');
            continue;
          }
          const res = await fetch(`https://gdbrowser.com/api/search/${encodeURIComponent(q)}?count=1`);
          const json = await res.json();
          const level = Array.isArray(json) ? json[0] : null;
          if (!level || !level.songLink) {
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n`Sonido no encontrado.`');
            continue;
          }
          await reply('⏳ `Descargando audio de GD` ⏳');
          try {
            await sock.sendMessage(from, {
              audio: { url: level.songLink },
              mimetype: 'audio/mpeg',
              ptt: false
            }, { quoted: msg });
          } catch (e) {
            console.error('[gdsong]:', e);
            await reply('⚡ *_🛠️ HERRAMIENTAS_* ⚡\n\n`Sonido no encontrado.`');
          }
        } else if (command === 'nosound' || command === 'sinaudio') {
          try {
            const stickerData = await obtenerSticker(sock, msg, mediaCache);
            if (!stickerData) {
              await reply('🔇 Responde a un sticker con `!nosound` para quitarle el audio.');
              continue;
            }

            const limpioBuffer = await quitarAudioSticker(stickerData.buffer);
            await sock.sendMessage(
              from,
              { sticker: limpioBuffer, isAnimated: stickerData.isAnimated },
              { quoted: msg }
            );
          } catch (e) {
            console.error('[nosound]:', e);
            await reply(`❌ No pude quitar el audio: ${e.message || 'error desconocido'}`);
          }
        } else if (command === 'pinterest' || command === 'pin') {
            const query = (q || obtenerTextoCitado(contenido)).trim();
            if (!query) {
              await reply('📌 Usa: `!pinterest <búsqueda>` (ej. `!pinterest setup gamer minimalista`)');
              continue;
            }
            await reply('📌 `Buscando en Pinterest...`');
            try {
              const ddgTokenRes = await fetch(`https://duckduckgo.com/?q=${encodeURIComponent(query + ' site:pinterest.com')}&iax=images&ia=images`, {
                headers: { 'User-Agent': 'Mozilla/5.0' }
              });
              const html = await ddgTokenRes.text();
              const vqdMatch = html.match(/vqd=["']?([^&"']+)["']?/i);

              let imagenes = [];
              if (vqdMatch?.[1]) {
                const imgRes = await fetch(
                  `https://duckduckgo.com/i.js?l=es-es&o=json&q=${encodeURIComponent(query + ' site:pinterest.com')}&vqd=${encodeURIComponent(vqdMatch[1])}`,
                  { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://duckduckgo.com/' } }
                );
                const imgJson = await imgRes.json();
                imagenes = (imgJson?.results || []).map((r) => r.image).filter(Boolean);
              }

              if (!imagenes.length) {
                await reply(`❌ No encontré imágenes de Pinterest para *${query}*.`);
                continue;
              }

              const elegidas = imagenes.slice(0, 1);
              for (let i = 0; i < elegidas.length; i++) {
                await sock.sendMessage(
                  from,
                  {
                    image: { url: elegidas[i] },
                    caption: i === 0 ? `📌 *Pinterest:* ${query} (${elegidas.length} resultados)` : `📌 ${i + 1}/${elegidas.length}`
                  },
                  { quoted: msg }
                );
              }
            } catch (e) {
              console.error('[pinterest]:', e);
              await reply('❌ Error al buscar en Pinterest.');
            }

          } else if (command === 'google' || command === 'buscar') {
            const query = (q || obtenerTextoCitado(contenido)).trim();
            if (!query) {
              await reply('🔎 Usa: `!google <lo que quieras buscar>`');
              continue;
            }
            await reply('🔎 `Buscando en Google...`');
            try {
              const res = await fetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`);
              const data = await res.json();

              const lineas = [];
              if (data.AbstractText) {
                lineas.push(`📖 *Resumen:* ${data.AbstractText}`);
                if (data.AbstractURL) lineas.push(`🔗 ${data.AbstractURL}`);
              }

              const relacionados = (data.RelatedTopics || [])
                .flatMap((t) => (Array.isArray(t.Topics) ? t.Topics : [t]))
                .filter((item) => item?.Text && item?.FirstURL)
                .slice(0, 5);

              relacionados.forEach((item, idx) => {
                lineas.push(`*${idx + 1}.* ${item.Text}\n   🔗 ${item.FirstURL}`);
              });

              if (!lineas.length) {
                await reply(`❌ No obtuve resultados resumidos para *${query}*.`);
                continue;
              }

              await reply(`🔎 *Resultados para:* _${query}_\n\n${lineas.join('\n\n')}`.slice(0, 3800));
            } catch (e) {
              console.error('[google]:', e);
              await reply('❌ Error al realizar la búsqueda.');
            }

          } else if (command === 'wikipedia' || command === 'wiki') {
            const query = (q || obtenerTextoCitado(contenido)).trim();
            if (!query) {
              await reply('📚 Usa: `!wikipedia <tema>` (ej. `!wikipedia Paraguay`)');
              continue;
            }
            try {
              const buscarTitulo = async (lang) => {
                const sRes = await fetch(
                  `https://${lang}.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=1&namespace=0&format=json`
                );
                const sJson = await sRes.json();
                return sJson?.[1]?.[0] || null;
              };

              let lang = 'es';
              let titulo = await buscarTitulo('es');
              if (!titulo) {
                lang = 'en';
                titulo = await buscarTitulo('en');
              }

              if (!titulo) {
                await reply(`❌ No encontré ningún artículo en Wikipedia sobre *${query}*.`);
                continue;
              }

              const sumRes = await fetch(
                `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(titulo.replace(/ /g, '_'))}`
              );
              const sumJson = await sumRes.json();

              const textoWiki =
                `📚 *Wikipedia (${lang.toUpperCase()}) — ${sumJson.title || titulo}*\n\n` +
                `${sumJson.extract || 'Sin extracto disponible.'}\n\n` +
                `🔗 ${sumJson.content_urls?.desktop?.page || ''}`;

              if (sumJson.thumbnail?.source) {
                await sock.sendMessage(
                  from,
                  { image: { url: sumJson.thumbnail.source }, caption: textoWiki.slice(0, 3800) },
                  { quoted: msg }
                );
              } else {
                await reply(textoWiki.slice(0, 3800));
              }
            } catch (e) {
              console.error('[wikipedia]:', e);
              await reply('❌ Error al consultar Wikipedia.');
            }

        }
        else if (command === 'github-buscar') {
            if (!q) { await reply('🔎 Usa: `!github-buscar nombre o tema`\nEj: `!github-buscar whatsapp bot baileys`'); continue; }

            try {
              const headers = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'LeonBot' };
              if (process.env.GITHUB_TOKEN) headers['Authorization'] = `Bearer ${process.env.GITHUB_TOKEN}`;

              const res = await fetch(
                `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=5`,
                { headers }
              );
              const data = await res.json();

              if (!res.ok) {
                await reply(`❌ GitHub respondió ${res.status}: ${data.message || 'error desconocido'}`);
                continue;
              }
              if (!data.items?.length) { await reply(`🔎 No encontré repos para: *${q}*`); continue; }

              const lista = data.items.map((r, i) =>
                `*${i + 1}. ${r.full_name}*\n` +
                `⭐ ${r.stargazers_count.toLocaleString('es')}  🍴 ${r.forks_count.toLocaleString('es')}${r.language ? `  💻 ${r.language}` : ''}\n` +
                `${(r.description || 'Sin descripción').slice(0, 120)}\n` +
                `${r.html_url}`
              ).join('\n\n');

              await reply(`🔎 *Resultados para "${q}"* (${data.total_count.toLocaleString('es')} en total)\n\n${lista}`);
            } catch (e) {
              await reply(`❌ Error: ${e.message}`);
            }

        } else if (command === 'getaudio' || command === 'extraeraudio') {
          try {
            const ctx = contextoDe(msg);
            const idCitado = ctx?.stanzaId;
            const citado = ctx?.quotedMessage && (normalizeMessageContent(ctx.quotedMessage) || ctx.quotedMessage);
            if (!idCitado || !citado) {
              await reply('🎧 Responde a un sticker con audio usando `!getaudio`.');
              continue;
            }

            let audio = audioPorSticker.get(idCitado) || null;

            if (!audio) {
              let audioMsg = citado.stickerMessage?.audioMessage?.mediaKey ? citado.stickerMessage.audioMessage : null;
              if (!audioMsg) {
                const fuentes = [audioRawCache.get(idCitado), ctx.quotedMessage?.__raw, citado.__raw].filter(Boolean);
                for (const raw of fuentes) {
                  const bytes = buscarAudioBytes(Buffer.from(raw));
                  if (bytes) { audioMsg = proto.Message.AudioMessage.decode(bytes); break; }
                }
              }
              if (audioMsg) {
                const stream = await downloadContentFromMessage(audioMsg, 'audio');
                const partes = [];
                for await (const p of stream) partes.push(p);
                audio = Buffer.concat(partes);
              }
            }

            if (!audio?.length) {
              const rawDiag = audioRawCache.get(idCitado) || ctx.quotedMessage?.__raw || citado.__raw;
              console.log('[getaudio] sin audio. campos:',
                rawDiag ? (parsearCampos(Buffer.from(rawDiag)) || []).map((c) => `${c.num}:${c.tipo}`).join(' ') : 'sin bytes crudos');
              await reply('❌ No encontré audio dentro de este sticker.');
              continue;
            }

            await sock.sendMessage(
              from,
              { audio, mimetype: 'audio/ogg; codecs=opus', ptt: false },
              { quoted: msg }
            );
          } catch (e) {
            console.error('[getaudio]:', e);
            await reply(`❌ ${e.message || 'No pude extraer el audio de este sticker.'}`);
          }

        }
        else if (command === 'list-commands') {
          if (!esOwnerGlobal) { await reply('❌ Solo el dueño del bot puede utilizar este comando.'); continue; }
          if (!q) { await reply('❌ Debes escribir el numero de comandos.'); continue; }
          if (!/^\d+$/.test(q.trim())) { await reply('❌ Solo puede ser números.'); continue; }
          guardarDoc('listc', { list: q.trim() });
          await reply(`✅ La lista de comandos del !menu ha sido cambiada a: ${q.trim()}`);
        }
        else if(command === "guardarnumero")
          {
            const datos = leerDoc('numero', { number: '' })
            datos['number'] = (datos['number'] || '') + q
            guardarDoc('numero', datos)

          }
          else if(command === "ver")
            {
              const leerN = leerDoc('numero', { number: '' })
              await reply(leerN['number'] || '(vacío)')
            } else if (command === 'tovid') {
          try {
            const stickerData = await obtenerSticker(sock, msg, mediaCache);
            if (!stickerData) {
              await reply('🎬 Responde a un sticker animado con `!tovid` para pasarlo a MP4.');
              continue;
            }
            await reply(" ⏳ `Convirtiendo sticker a video` ⏳")

            const mp4Buffer = await stickerAVideo(stickerData.buffer);
            await sock.sendMessage(
              from,
              {
                video: mp4Buffer,
                mimetype: 'video/mp4'
              },
              { quoted: msg }
            );
          } catch (e) {
            console.error('[tovid]:', e);
            await reply(`❌ No pude convertir el sticker a video: ${e.message || 'error desconocido'}`);
          }
        // ── 50 COMANDOS DE UTILIDADES ──────────────────────────────────────────────
        } else if (command === 'mayus') {
        const t = q || obtenerTextoCitado(contenido);
        if (!t) return reply('🔤 Usa: `!mayus <texto>`');
        await reply(t.toUpperCase());
      } else if (command === 'minus') {
        const t = q || obtenerTextoCitado(contenido);
        if (!t) return reply('🔡 Usa: `!minus <texto>`');
        await reply(t.toLowerCase())
      } else if (command === 'capitalizar') {
        const t = q || obtenerTextoCitado(contenido);
        if (!t) return reply('🔠 Usa: `!capitalizar <texto>`');
        await reply(t.replace(/\b\w+/g, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase()));
      } else if (command === 'reversa') {
        const t = q || obtenerTextoCitado(contenido);
        if (!t) return reply('🔁 Usa: `!reversa <texto>`');
        await reply([...t].reverse().join(''));
      } else if (command === 'contar') {
        const t = q || obtenerTextoCitado(contenido);
        if (!t) return reply('🔢 Usa: `!contar <texto>`');
        const palabras = t.trim().split(/\s+/).filter(Boolean).length;
        await reply(`📊 *Caracteres:* ${t.length}\n📝 *Palabras:* ${palabras}\n📄 *Líneas:* ${t.split('\n').length}`);
      } else if (command === 'base64') {
        const t = q || obtenerTextoCitado(contenido);
        if (!t) return reply('🔐 Usa: `!base64 <texto>`');
        await reply(Buffer.from(t, 'utf8').toString('base64'));
      } else if (command === 'debase64') {
        const t = (q || obtenerTextoCitado(contenido)).trim();
        if (!t) return reply('🔓 Usa: `!debase64 <texto>`');
        await reply(Buffer.from(t, 'base64').toString('utf8'));
      } else if (command === 'binario') {
        const t = q || obtenerTextoCitado(contenido);
        if (!t) return reply('💻 Usa: `!binario <texto>`');
        await reply([...t].map((c) => c.charCodeAt(0).toString(2).padStart(8, '0')).join(' ').slice(0, 3800));
      } else if (command === 'debinario') {
        const t = (q || obtenerTextoCitado(contenido)).trim();
        if (!t) return reply('💻 Usa: `!debinario <01001000 ...>`');
        const out = t.split(/\s+/).map((b) => String.fromCharCode(parseInt(b, 2))).join('');
        await reply(out);
      } else if (command === 'hex') {
        const t = q || obtenerTextoCitado(contenido);
        if (!t) return reply('🧪 Usa: `!hex <texto>`');
        await reply(Buffer.from(t, 'utf8').toString('hex'));
      } else if (command === 'dehex') {
        const t = (q || obtenerTextoCitado(contenido)).trim();
        if (!t) return reply('🧪 Usa: `!dehex <hex>`');
        await reply(Buffer.from(t, 'hex').toString('utf8'));
      } else if (command === 'urlenc') {
        const t = q || obtenerTextoCitado(contenido);
        if (!t) return reply('🔗 Usa: `!urlenc <texto>`');
        await reply(encodeURIComponent(t));
      } else if (command === 'urldec') {
        const t = (q || obtenerTextoCitado(contenido)).trim();
        if (!t) return reply('🔗 Usa: `!urldec <texto>`');
        await reply(decodeURIComponent(t));
      } else if (command === 'slug') {
        const t = q || obtenerTextoCitado(contenido);
        if (!t) return reply('🏷️ Usa: `!slug <título>`');
        await reply(t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
      } else if (command === 'limpiartxt') {
        const t = q || obtenerTextoCitado(contenido);
        if (!t) return reply('🧹 Usa: `!limpiartxt <texto>`');
        await reply(t.replace(/\s+/g, ' ').trim());
      } else if (command === 'calc') {
        if (!q) return reply('🧮 Usa: `!calc (1500 * 0.18) + 25`');
        if (!/^[0-9+\-*/().%\s]+$/.test(q)) return reply('❌ Solo se permiten números y operadores básicos.');
        const val = Function(`"use strict"; return (${q});`)();
        await reply(`🧮 *Resultado:* \`${val}\``);
      } else if (command === 'porcentaje' || command === 'pct') {
        const a = Number(args[0]), b = Number(args[1]);
        if (Number.isNaN(a) || Number.isNaN(b)) return reply('📐 Usa: `!porcentaje 15 200` (15% de 200)');
        await reply(`📐 *${a}% de ${b}* = *${(a / 100) * b}*`);
      } else if (command === 'descuento') {
        const precio = Number(args[0]), desc = Number(args[1]);
        if (Number.isNaN(precio) || Number.isNaN(desc)) return reply('🏷️ Usa: `!descuento 100 25` (precio 100, 25% off)');
        const ahorro = (precio * desc) / 100;
        await reply(`🏷️ *Precio original:* ${precio}\n💸 *Descuento (${desc}%):* -${ahorro}\n✅ *Final:* *${precio - ahorro}*`);
      } else if (command === 'propina') {
        const cuenta = Number(args[0]), prop = Number(args[1] ?? 10), personas = Math.max(1, Number(args[2] ?? 1));
        if (Number.isNaN(cuenta) || Number.isNaN(prop)) return reply('🍽️ Usa: `!propina <cuenta> [%] [personas]`');
        const total = cuenta * (1 + prop / 100);
        await reply(`🍽️ *Total con propina:* ${total.toFixed(2)}\n👥 *Por persona (${personas}):* *${(total / personas).toFixed(2)}*`);
      } else if (command === 'imc') {
        const peso = Number(args[0]), altura = Number(args[1]);
        if (!peso || !altura || altura <= 0) return reply('⚖️ Usa: `!imc <kg> <metros>` (ej. `!imc 72 1.75`)');
        const imc = peso / (altura * altura);
        const cat = imc < 18.5 ? 'Bajo peso' : imc < 25 ? 'Normal' : imc < 30 ? 'Sobrepeso' : 'Obesidad';
        await reply(`⚖️ *IMC:* *${imc.toFixed(2)}* (${cat})`);
      } else if (command === 'cf') {
        const c = Number(args[0]);
        if (Number.isNaN(c)) return reply('🌡️ Usa: `!cf <celsius>`');
        await reply(`🌡️ *${c} °C* = *${((c * 9) / 5 + 32).toFixed(2)} °F*`);
      } else if (command === 'fc') {
        const f = Number(args[0]);
        if (Number.isNaN(f)) return reply('🌡️ Usa: `!fc <fahrenheit>`');
        await reply(`🌡️ *${f} °F* = *${(((f - 32) * 5) / 9).toFixed(2)} °C*`);
      } else if (command === 'kmmi') {
        const km = Number(args[0]);
        if (Number.isNaN(km)) return reply('🛣️ Usa: `!kmmi <km>`');
        await reply(`🛣️ *${km} km* = *${(km * 0.621371).toFixed(2)} millas*`);
      } else if (command === 'mikm') {
        const mi = Number(args[0]);
        if (Number.isNaN(mi)) return reply('🛣️ Usa: `!mikm <millas>`');
        await reply(`🛣️ *${mi} millas* = *${(mi * 1.60934).toFixed(2)} km*`);
      } else if (command === 'kgpd') {
        const kg = Number(args[0]);
        if (Number.isNaN(kg)) return reply('🏋️ Usa: `!kgpd <kg>`');
        await reply(`🏋️ *${kg} kg* = *${(kg * 2.20462).toFixed(2)} lb*`);
      } else if (command === 'pdkg') {
        const lb = Number(args[0]);
        if (Number.isNaN(lb)) return reply('🏋️ Usa: `!pdkg <libras>`');
        await reply(`🏋️ *${lb} lb* = *${(lb * 0.453592).toFixed(2)} kg*`);
      } else if (command === 'pass' || command === 'clave') {
        const len = Math.min(64, Math.max(6, Number(args[0]) || 16));
        const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()-_=+';
        let pwd = '';
        for (let i = 0; i < len; i++) pwd += chars[Math.floor(Math.random() * chars.length)];
        await reply(`🔑 *Contraseña (${len}):*\n\`${pwd}\``);
      } else if (command === 'uuid') {
        const { randomUUID } = require('node:crypto');
        await reply(`🆔 \`${randomUUID()}\``);
      } else if (command === 'randomnum') {
        const min = Number(args[0] ?? 1), max = Number(args[1] ?? 100);
        if (Number.isNaN(min) || Number.isNaN(max) || min > max) return reply('🎲 Usa: `!randomnum <min> <max>`');
        await reply(`🎲 *Número:* *${Math.floor(Math.random() * (max - min + 1)) + min}*`);
      } else if (command === 'moneda' || command === 'coin') {
        await reply(`🪙 Cayó en: *${Math.random() < 0.5 ? 'Cara' : 'Cruz'}*`);
      } else if (command === 'elegir') {
        const src = q || obtenerTextoCitado(contenido);
        const ops = src.split('|').map((s) => s.trim()).filter(Boolean);
        if (ops.length < 2) return reply('🎯 Usa: `!elegir op1 | op2 | op3`');
        await reply(`🎯 Elegí: *${ops[Math.floor(Math.random() * ops.length)]}*`);
      } else if (command === 'fecha') {
        await reply(`📅 *Fecha:* ${new Date().toLocaleDateString('es-PY', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}`);
      } else if (command === 'hora') {
        const tz = (args[0] || 'America/Asuncion').trim();
        try {
          const h = new Intl.DateTimeFormat('es-PY', { timeZone: tz, dateStyle: 'medium', timeStyle: 'medium' }).format(new Date());
          await reply(`🕒 *${tz}:* ${h}`);
        } catch {
          await reply('❌ Zona horaria inválida. Ej: `America/Asuncion`, `America/Argentina/Buenos_Aires`, `Europe/Madrid`');
        }
      } else if (command === 'timestamp') {
        const sec = Math.floor(Date.now() / 1000);
        await reply(`⏱️ *Unix (seg):* \`${sec}\`\n⏱️ *Unix (ms):* \`${Date.now()}\``);
      } else if (command === 'detime') {
        const ts = Number(args[0]);
        if (!ts) return reply('⏱️ Usa: `!detime <unix_timestamp>`');
        const ms = ts < 1e12 ? ts * 1000 : ts;
        await reply(`🗓️ *Fecha:* ${new Date(ms).toISOString()}`);
      } else if (command === 'morse') {
        const t = (q || obtenerTextoCitado(contenido)).toUpperCase();
        if (!t) return reply('📡 Usa: `!morse <texto>`');
        const map = { A:'.-',B:'-...',C:'-.-.',D:'-..',E:'.',F:'..-.',G:'--.',H:'....',I:'..',J:'.---',K:'-.-',L:'.-..',M:'--',N:'-.',O:'---',P:'.--.',Q:'--.-',R:'.-.',S:'...',T:'-',U:'..-',V:'...-',W:'.--',X:'-..-',Y:'-.--',Z:'--..','0':'-----','1':'.----','2':'..---','3':'...--','4':'....-','5':'.....','6':'-....','7':'--...','8':'---..','9':'----.',' ':'/' };
        await reply([...t].map((c) => map[c] || c).join(' '));
      } else if (command === 'ipinfo') {
        const ip = (args[0] || '').trim();
        if (!ip) return reply('🌐 Usa: `!ipinfo <ip>`');
        const r = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?lang=es`);
        const d = await r.json();
        if (d.status !== 'success') return reply('❌ No pude consultar esa IP.');
        await reply(`🌐 *IP:* ${d.query}\n🏳️ *País:* ${d.country} (${d.countryCode})\n🏙️ *Ciudad:* ${d.city}, ${d.regionName}\n📡 *ISP:* ${d.isp}\n🕒 *TZ:* ${d.timezone}`);
      } else if (command === 'whois') {
        const dom = (args[0] || '').replace(/^https?:\/\//i, '').split('/')[0].trim();
        if (!dom) return reply('🔎 Usa: `!whois <dominio.com>`');
        const r = await fetch(`https://rdap.org/domain/${encodeURIComponent(dom)}`);
        if (!r.ok) return reply('❌ No encontré datos WHOIS/RDAP para ese dominio.');
        const d = await r.json();
        const eventos = (d.events || []).map((e) => `• ${e.eventAction}: ${e.eventDate}`).join('\n');
        await reply(`🔎 *Dominio:* ${d.ldhName || dom}\n📌 *Estado:* ${(d.status || []).join(', ')}\n${eventos}`.slice(0, 3800));
      } else if (command === 'dns') {
        const dom = (args[0] || '').trim();
        const tipo = (args[1] || 'A').toUpperCase();
        if (!dom) return reply('🧭 Usa: `!dns <dominio.com> [A|AAAA|MX|TXT|NS]`');
        const r = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(dom)}&type=${encodeURIComponent(tipo)}`);
        const d = await r.json();
        const ans = (d.Answer || []).map((a) => `• \`${a.data}\` (TTL ${a.TTL}s)`).join('\n');
        await reply(ans ? `🧭 *DNS ${tipo} de ${dom}:*\n${ans}` : `❌ Sin registros ${tipo} para ${dom}.`);
      } else if (command === 'http') {
        const url = (args[0] || '').trim();
        if (!/^https?:\/\//i.test(url)) return reply('🌍 Usa: `!http <https://url>`');
        const t0 = Date.now();
        const r = await fetch(url, { method: 'HEAD', redirect: 'follow' });
        await reply(`🌍 *${url}*\n📊 *Status:* ${r.status} ${r.statusText}\n⚡ *Tiempo:* ${Date.now() - t0} ms\n📦 *Content-Type:* ${r.headers.get('content-type') || 'N/A'}`);
      } else if (command === 'acortar') {
        const url = (args[0] || '').trim();
        if (!/^https?:\/\//i.test(url)) return reply('✂️ Usa: `!acortar <https://url>`');
        const r = await fetch(`https://tinyurl.com/api-create.php?url=${encodeURIComponent(url)}`);
        const shortUrl = await r.text();
        await reply(`✂️ *Link corto:* ${shortUrl}`);
      } else if (command === 'color') {
        const hex = (args[0] || '').replace('#', '').trim();
        if (!/^[0-9a-f]{6}$/i.test(hex)) return reply('🎨 Usa: `!color #FF5500`');
        const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
        await reply(`🎨 *HEX:* \`#${hex.toUpperCase()}\`\n🧪 *RGB:* \`rgb(${r}, ${g}, ${b})\``);
      } else if (command === 'edad') {
        const anio = Number(args[0]);
        const actual = new Date().getFullYear();
        if (!anio || anio < 1900 || anio > actual) return reply('🎂 Usa: `!edad <año de nacimiento>`');
        await reply(`🎂 Tienes aproximadamente *${actual - anio}* años.`);
      } else if (command === 'diasvividos') {
        const f = new Date((args[0] || '').trim());
        if (Number.isNaN(f.getTime())) return reply('📆 Usa: `!diasvividos YYYY-MM-DD`');
        const dias = Math.floor((Date.now() - f.getTime()) / 86400000);
        await reply(`📆 Han pasado *${dias.toLocaleString('es-PY')}* días desde ${args[0]}.`);
      } else if (command === 'yo') {
        const jid = msg.key.participant || msg.key.remoteJid;
        await reply(`👤 *Nombre:* ${msg.pushName || 'Sin nombre'}\n🆔 *JID:* \`${jid}\``);
      } else if (command === 'jid') {
        const ctx = contenido.extendedTextMessage?.contextInfo;
        const target = ctx?.mentionedJid?.[0] || ctx?.participant || msg.key.participant || msg.key.remoteJid;
        await reply(`🆔 \`${target}\``);
      } else if (command === 'chatinfo') {
        await reply(`💬 *Chat JID:* \`${from}\`\n📌 *Tipo:* ${from.endsWith('@g.us') ? 'Grupo' : 'Privado'}`);
      } else if (command === 'admins') {
        if (!from.endsWith('@g.us')) return reply('❌ Este comando es solo para grupos.');
        const meta = await sock.groupMetadata(from);
        const admins = meta.participants.filter((p) => p.admin);
        await sock.sendMessage(from, {
          text: `👑 *Admins de ${meta.subject}:*\n\n` + admins.map((a) => `• @${a.id.split('@')[0]}`).join('\n'),
          mentions: admins.map((a) => a.id)
        }, { quoted: msg });
      } else if (command === 'stats') {
        const up = process.uptime();
        const h = Math.floor(up / 3600), m = Math.floor((up % 3600) / 60), s = Math.floor(up % 60);
        const ram = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
        await reply(`🤖 *Estado del Bot*\n⏱️ *Uptime:* ${h}h ${m}m ${s}s\n💾 *RAM:* ${ram} MB\n🟢 *Node:* ${process.version}`);
      } else if (command === 'say') {
        if (!q) return reply('🗣️ Usa: `!say <mensaje>`');
        await sock.sendMessage(from, { text: q });
      } else if (command === 'reaccionar') {
        const ctx = contenido.extendedTextMessage?.contextInfo;
        const emoji = (args[0] || '👍').trim();
        if (!ctx?.stanzaId) return reply('✨ Responde a un mensaje con `!reaccionar 🔥`');
        await sock.sendMessage(from, {
          react: { text: emoji, key: { remoteJid: from, id: ctx.stanzaId, participant: ctx.participant } }
        });
      } else if (command === 'borrar') {
        const ctx = contenido.extendedTextMessage?.contextInfo;
        if (!ctx?.stanzaId) return reply('🗑️ Responde a un mensaje del bot con `!borrar`');
        await sock.sendMessage(from, {
          delete: { remoteJid: from, fromMe: true, id: ctx.stanzaId, participant: ctx.participant }
        });
      // ── COMANDOS DE ADMINISTRACIÓN DE GRUPOS ─────────────────────────────
      } else if (command === 'kick' || command === 'ban') {
        try {
          const senderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const check = await verificarPermisosGrupo(sock, from, senderJid);
          if (!check.ok) { await reply(check.error); continue; }

          const objetivo = obtenerUsuarioObjetivo(msg, contenido, args);
          if (!objetivo) { await reply('⚠️ Menciona o responde al usuario que quieres expulsar.'); continue; }

          const objNum = normalizarNumeroJid(objetivo);
          if (objNum === check.botNum) { await reply('❌ No puedo expulsarme a mí mismo.'); continue; }
          if (check.ownerJid && objNum === normalizarNumeroJid(check.ownerJid)) {
            await reply('❌ No se puede expulsar al creador del grupo.');
            continue;
          }

          await sock.groupParticipantsUpdate(from, [objetivo], 'remove');
          await sock.sendMessage(from, {
            text: `👢 @${objNum} fue expulsado del grupo.`,
            mentions: [objetivo]
          }, { quoted: msg });
        } catch (e) {
          console.error('[kick]:', e);
          await reply(`❌ No pude expulsar al usuario: ${e.message || 'error desconocido'}`);
        }

      } else if (command === 'add') {
        try {
          const senderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const check = await verificarPermisosGrupo(sock, from, senderJid);
          if (!check.ok) { await reply(check.error); continue; }

          const numero = (q || '').replace(/\D/g, '');
          if (numero.length < 7) {
            await reply('⚠️ Escribe el número con código de país. Ej: `!add 595981123456`');
            continue;
          }

          const nuevoJid = `${numero}@s.whatsapp.net`;
          await sock.groupParticipantsUpdate(from, [nuevoJid], 'add');
          await sock.sendMessage(from, {
            text: `✅ Se intentó agregar a @${numero} al grupo.`,
            mentions: [nuevoJid]
          }, { quoted: msg });
        } catch (e) {
          console.error('[add]:', e);
          await reply(`❌ No pude agregar el número (puede tener privacidad activada): ${e.message || 'error'}`);
        }

      } else if (command === 'setadmin' || command === 'promote') {
        try {
          const senderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const check = await verificarPermisosGrupo(sock, from, senderJid);
          if (!check.ok) { await reply(check.error); continue; }

          const objetivo = obtenerUsuarioObjetivo(msg, contenido, args);
          if (!objetivo) { await reply('⚠️ Menciona o responde al usuario que quieres hacer admin.'); continue; }

          await sock.groupParticipantsUpdate(from, [objetivo], 'promote');
          await sock.sendMessage(from, {
            text: `👑 @${normalizarNumeroJid(objetivo)} ahora es administrador del grupo.`,
            mentions: [objetivo]
          }, { quoted: msg });
        } catch (e) {
          console.error('[setadmin]:', e);
          await reply(`❌ No pude dar admin: ${e.message || 'error'}`);
        }

      } else if (command === 'deladmin' || command === 'demote') {
        try {
          const senderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const check = await verificarPermisosGrupo(sock, from, senderJid);
          if (!check.ok) { await reply(check.error); continue; }

          const objetivo = obtenerUsuarioObjetivo(msg, contenido, args);
          if (!objetivo) { await reply('⚠️ Menciona o responde al admin al que quieres quitar permisos.'); continue; }

          const objNum = normalizarNumeroJid(objetivo);
          if (check.ownerJid && objNum === normalizarNumeroJid(check.ownerJid)) {
            await reply('❌ No se le puede quitar admin al creador del grupo.');
            continue;
          }

          await sock.groupParticipantsUpdate(from, [objetivo], 'demote');
          await sock.sendMessage(from, {
            text: `📉 @${objNum} ya no es administrador.`,
            mentions: [objetivo]
          }, { quoted: msg });
        } catch (e) {
          console.error('[deladmin]:', e);
          await reply(`❌ No pude quitar admin: ${e.message || 'error'}`);
        }

      } else if (command === 'grupo') {
        try {
          const senderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const check = await verificarPermisosGrupo(sock, from, senderJid);
          if (!check.ok) { await reply(check.error); continue; }

          const accion = (args[0] || '').toLowerCase();
          if (accion === 'cerrar') {
            await sock.groupSettingUpdate(from, 'announcement');
            await reply('🔒 *Grupo cerrado:* ahora solo los administradores pueden enviar mensajes.');
          } else if (accion === 'abrir') {
            await sock.groupSettingUpdate(from, 'not_announcement');
            await reply('🔓 *Grupo abierto:* todos los participantes pueden enviar mensajes.');
          } else if (accion === 'bloquear') {
            await sock.groupSettingUpdate(from, 'locked');
            await reply('🔐 *Info del grupo bloqueada:* solo admins pueden editar nombre/foto/descripción.');
          } else if (accion === 'editar') {
            await sock.groupSettingUpdate(from, 'unlocked');
            await reply('📝 *Info del grupo desbloqueada:* todos pueden editar la info del grupo.');
          } else {
            await reply('⚙️ Usa: `!grupo abrir`, `!grupo cerrar`, `!grupo bloquear` o `!grupo editar`');
          }
        } catch (e) {
          console.error('[grupo]:', e);
          await reply(`❌ No pude cambiar la configuración del grupo: ${e.message || 'error'}`);
        }

      } else if (command === 'setname') {
        try {
          const senderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const check = await verificarPermisosGrupo(sock, from, senderJid);
          if (!check.ok) { await reply(check.error); continue; }

          if (!q) { await reply('✏️ Usa: `!setname <nuevo nombre del grupo>`'); continue; }
          await sock.groupUpdateSubject(from, q);
          await reply(`✅ Nombre del grupo actualizado a: *${q}*`);
        } catch (e) {
          console.error('[setname]:', e);
          await reply(`❌ No pude cambiar el nombre del grupo: ${e.message || 'error'}`);
        }

      } else if (command === 'setdesc') {
        try {
          const senderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const check = await verificarPermisosGrupo(sock, from, senderJid);
          if (!check.ok) { await reply(check.error); continue; }

          if (!q) { await reply('📝 Usa: `!setdesc <nueva descripción>`'); continue; }
          await sock.groupUpdateDescription(from, q);
          await reply('✅ Descripción del grupo actualizada.');
        } catch (e) {
          console.error('[setdesc]:', e);
          await reply(`❌ No pude cambiar la descripción: ${e.message || 'error'}`);
        }

      } else if (command === 'link') {
        try {
          const senderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const check = await verificarPermisosGrupo(sock, from, senderJid);
          if (!check.ok) { await reply(check.error); continue; }

          const code = await sock.groupInviteCode(from);
          await reply(`🔗 *Enlace de invitación del grupo:*\nhttps://chat.whatsapp.com/${code}`);
        } catch (e) {
          console.error('[link]:', e);
          await reply(`❌ No pude obtener el enlace: ${e.message || 'error'}`);
        }

      } else if (command === 'resetlink') {
        try {
          const senderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const check = await verificarPermisosGrupo(sock, from, senderJid);
          if (!check.ok) { await reply(check.error); continue; }

          const code = await sock.groupRevokeInvite(from);
          await reply(`♻️ *Enlace restablecido:*\nhttps://chat.whatsapp.com/${code}`);
        } catch (e) {
          console.error('[resetlink]:', e);
          await reply(`❌ No pude restablecer el enlace: ${e.message || 'error'}`);
        }

      } else if (command === 'hidetag') {
        try {
          const senderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const check = await verificarPermisosGrupo(sock, from, senderJid);
          if (!check.ok) { await reply(check.error); continue; }

          const textoAviso = q || '📢 *Atención a todos*';
          const menciones = check.meta.participants.map((p) => p.id);
          await sock.sendMessage(from, { text: textoAviso, mentions: menciones }, { quoted: msg });
        } catch (e) {
          console.error('[hidetag]:', e);
          await reply(`❌ No pude enviar el aviso: ${e.message || 'error'}`);
        }

      } else if (command === 'infogrupo') {
        try {
          if (!from.endsWith('@g.us')) { await reply('⚠️ Este comando solo funciona en grupos.'); continue; }
          const meta = await sock.groupMetadata(from);
          const admins = meta.participants.filter((p) => p.admin);
          const ownerParticipant = meta.participants.find((p) => p.admin === 'superadmin');
          const ownerJid = meta.owner || ownerParticipant?.id || '';
          const creado = meta.creation ? new Date(meta.creation * 1000).toLocaleDateString('es-ES') : 'Desconocido';

          await sock.sendMessage(from, {
            text:
              `📋 *INFORMACIÓN DEL GRUPO*\n\n` +
              `• *Nombre:* ${meta.subject}\n` +
              `• *ID:* \`${meta.id}\`\n` +
              `• *Creador:* ${ownerJid ? `@${normalizarNumeroJid(ownerJid)}` : 'Desconocido'}\n` +
              `• *Creado el:* ${creado}\n` +
              `• *Participantes:* ${meta.participants.length}\n` +
              `• *Administradores:* ${admins.length}\n` +
              `• *Solo admins escriben:* ${meta.announce ? 'Sí 🔒' : 'No 🔓'}\n` +
              `• *Descripción:*\n${meta.desc || '_Sin descripción_'}`,
            mentions: ownerJid ? [ownerJid] : []
          }, { quoted: msg });
        } catch (e) {
          console.error('[infogrupo]:', e);
          await reply(`❌ No pude obtener la información del grupo: ${e.message || 'error'}`);
        }

      } else if (command === 'del') {
        try {
          const senderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
          const check = await verificarPermisosGrupo(sock, from, senderJid);
          if (!check.ok) { await reply(check.error); continue; }

          const ctx =
            contenido.extendedTextMessage?.contextInfo ||
            Object.values(contenido).find((v) => v && typeof v === 'object' && v.contextInfo)?.contextInfo;

          if (!ctx?.stanzaId) {
            await reply('⚠️ Responde al mensaje que quieres eliminar con `!del`.');
            continue;
          }

          await sock.sendMessage(from, {
            delete: {
              remoteJid: from,
              fromMe: false,
              id: ctx.stanzaId,
              participant: ctx.participant
            }
          });
        } catch (e) {
          console.error('[del]:', e);
          await reply(`❌ No pude borrar ese mensaje: ${e.message || 'error'}`);
        }
      } else if (command === 'subbot') {
        const ahora = Date.now()
        const tiempoPasado = ahora - ultimate
        if (tiempoPasado < cold) return reply("Debes esperar 10 segundos antes de usar de nuevo este comando.")
        ultimate = ahora
        if (esSub) {
          await reply('❌ Este comando solo se usa en el bot principal.');
          continue;
        }
        const num = limpiarNumero(args[0]);
        if (num.length < 8 || num.length > 15) {
          await reply('🤖 Usa: `!subbot <número con código de país>`\nEjemplo: `!subbot 595981123456`');
          continue;
        }
        await reply(`⏳ Generando código de vinculación para *${num}*...`);
        try {
          await crearSubBot(num, async (code, err) => {
            if (err || !code) {
              await reply(`❌ No se pudo vincular *${num}*: ${err?.message || 'error'}`);
              return;
            }
            const bonito = String(code).match(/.{1,4}/g).join('-');
            await reply(
              `🤖 *SUBBOT ${num}*\n\n` +
              `🔑 *Código:* \`${bonito}\`\n\n` +
              `En el WhatsApp de ese número ve a:\n` +
              `*Ajustes → Dispositivos vinculados → Vincular con el número de teléfono*\n` +
              `e ingresa el código. (Expira en ~1 minuto)`
            );
          });
        } catch (e) {
          await reply(`❌ ${e.message}`);
        }

      } else if (command === 'subbots') {
        if (!esOwner) { await reply('No eres dueño del bot.'); continue; }
        const lista = [...subBots.keys()];
        await reply(lista.length
          ? `🤖 *Subbots activos (${lista.length}/${MAX_SUBBOTS}):*\n` + lista.map((n, i) => `${i + 1}. \`${n}\``).join('\n')
          : '📭 No hay subbots activos.');

      } else if (command === 'delsubbot') {
        const num = limpiarNumero(args[0]);
        if (!num) { await reply('❌ Usa: `!delsubbot <número>`'); continue; }
        if (!esOwner && senderN !== num) { await reply('❌ Solo el dueño o el propio subbot puede eliminarlo.'); continue; }
        const ok = await eliminarSubBot(num);
        await reply(ok ? `🗑️ Subbot *${num}* desconectado y eliminado.` : `❌ No existe el subbot *${num}*.`);
      }

      } catch (e) {
        console.error('Error procesando mensaje:', e);
      }
    }
  });
}

(async () => {
  await conectarMongo();
  await Promise.all([
    cargarDoc('datos', {}),
    cargarDoc('tratos', { tratos: {} }),
    cargarDoc('numero', { number: '' }),
    cargarDoc('listc', { list: '' }),
    cargarDoc('menumedia', {}),
    cargarDoc('economia', { users: {}, grupos: {} }),
    cargarDoc('recordatorios', []),
    cargarDoc('duelos', { users: {} }),
    cargarDoc('gacha', { users: {} }),
    cargarDoc('anime_custom', []),
    cargarDoc('cmd100_data', { grupos: {}, users: {}, global: { stats: {} } }),
    cargarDoc('comandos_custom', {}),
    cargarDoc('clanes_data', { clanes: {}, muertosClan: {} }),
    cargarDoc('casamientos_data', { parejas: {} }),
  ]);

  leerbot = leerDatos();
  bot_name = leerbot['name'] ?? 'ZUNO BOT';
  subbot_name = leerbot['subbotname'] ?? 'ZUNO SUBBOT';

  extras.iniciar();
  leonBotStart();
  restaurarSubBots();
})().catch((e) => console.error('Error iniciando bot:', e));
  restaurarSubBots();