// ═══════════════════════════════════════════════════════════════════════════
//  EXTRAS: economía completa, tienda, ahorcado, antilink, noticias, tts, recordar
//  Uso en index.js:  const extras = require('./extras.js')({ leerDoc, guardarDoc, numDe, OWNER_NUM, PREFIX });
// ═══════════════════════════════════════════════════════════════════════════
module.exports = function crearExtras({ leerDoc, guardarDoc, numDe, OWNER_NUM, PREFIX = '!' }) {
  let eco = { users: {} };                       // economía (global para todos los bots)
  let ext = { grupos: {}, recordatorios: [] };   // antilink por grupo + recordatorios
  const socks = new Map();                       // botId -> sock (el último conectado)
  const juegos = new Map();                      // ahorcado por chat
  const metaCache = new Map();                   // groupMetadata en caché
  const timers = {};
  const MONEDA = '🪙';

  // ── Utilidades ────────────────────────────────────────────────────────────
  const fmt = (n) => Math.floor(n).toLocaleString('es-PY');
  const rnd = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const tiempo = (ms) => {
    const s = Math.ceil(ms / 1000), d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
    return [d && `${d}d`, h && `${h}h`, m && `${m}m`, (x || !(d || h || m)) && `${x}s`].filter(Boolean).join(' ');
  };
  const sinAcentos = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  function syncUserCampos(u) {
    if (!u || typeof u !== 'object') return u;
    const c = Math.max(0, Math.floor(Number(u.cartera ?? u.wallet ?? u.coins ?? u.saldo ?? 0) || 0));
    const b = Math.max(0, Math.floor(Number(u.banco ?? u.bank ?? 0) || 0));
    u.cartera = c;
    u.wallet = c;
    u.coins = c;
    u.saldo = c;
    u.banco = b;
    u.bank = b;
    return u;
  }

  function guardarEco() {
    clearTimeout(timers.eco);
    timers.eco = setTimeout(() => {
      if (eco?.users && typeof eco.users === 'object') {
        for (const k of Object.keys(eco.users)) syncUserCampos(eco.users[k]);
      }
      guardarDoc('economia', eco);
    }, 300);
  }

  function guardarEcoAhora() {
    clearTimeout(timers.eco);
    if (eco?.users && typeof eco.users === 'object') {
      for (const k of Object.keys(eco.users)) syncUserCampos(eco.users[k]);
    }
    guardarDoc('economia', eco);
  }

  function guardarExt() { clearTimeout(timers.ext); timers.ext = setTimeout(() => guardarDoc('extras', ext), 1500); }
  function guardarExtAhora() { clearTimeout(timers.ext); guardarDoc('extras', ext); }
  function flush() {
    clearTimeout(timers.eco); clearTimeout(timers.ext);
    if (eco?.users && typeof eco.users === 'object') {
      for (const k of Object.keys(eco.users)) syncUserCampos(eco.users[k]);
    }
    guardarDoc('economia', eco); guardarDoc('extras', ext);
  }

  const nivelDe = (xp) => Math.floor(Math.sqrt(xp / 40)) + 1;
  const xpDe = (nivel) => 40 * (nivel - 1) ** 2;

  function user(id, nombre, jid) {
    const limpioId = String(id || '').replace(/\D/g, '');
    let u = eco.users[limpioId];
    if (!u) {
      u = eco.users[limpioId] = { cartera: 200, wallet: 200, banco: 0, bank: 0, xp: 0, nivel: 1, inv: {}, racha: 0, ultDaily: 0, ultTrabajo: 0, ultCrimen: 0, ultRobo: 0, ultApuesta: 0, ultXp: 0, trebol: false, ganado: 0, perdido: 0 };
    }
    syncUserCampos(u);
    if (nombre) u.nombre = nombre;
    if (jid && !String(jid).endsWith('@lid')) u.jid = jid;
    return u;
  }
  const nombreDe = (id) => eco.users[id]?.nombre || `+${id}`;

  // ── Identidad (soporta jids @lid, subbots y grupos) ─────────────────────
  async function metaGrupo(sock, from) {
    const c = metaCache.get(from);
    if (c && Date.now() - c.t < 2 * 60 * 1000) return c.meta;
    const meta = await sock.groupMetadata(from);
    metaCache.set(from, { t: Date.now(), meta });
    return meta;
  }

  async function resolverParticipanteGrupo(sock, from, jid) {
    if (!jid || !String(from || '').endsWith('@g.us')) return null;
    try {
      const m = await metaGrupo(sock, from);
      const targetNum = numDe(jid);
      const p = (m?.participants || []).find((x) => {
        const ids = [x.id, x.lid, x.phoneNumber].filter(Boolean);
        return ids.includes(jid) || (targetNum && ids.map(numDe).includes(targetNum));
      });
      if (!p) return null;
      const telJid = p.phoneNumber || (String(p.id || '').endsWith('@s.whatsapp.net') ? p.id : '');
      const realNum = numDe(telJid || p.id || p.lid);
      const realJid = telJid
        ? `${numDe(telJid)}@s.whatsapp.net`
        : (String(p.id || '').endsWith('@s.whatsapp.net') ? p.id : `${realNum}@s.whatsapp.net`);
      return { num: realNum, jid: realJid, raw: p };
    } catch {
      return null;
    }
  }

  async function idDe(sock, from, jid) {
    if (!jid) return null;
    const part = await resolverParticipanteGrupo(sock, from, jid);
    if (part?.num) return part.num;
    if (!String(jid).endsWith('@lid')) return numDe(jid);
    return numDe(jid);
  }

  function jidEmisor(sock, msg) {
    if (msg.key.fromMe) {
      return msg.key.participantAlt || msg.key.participant || sock.user?.id || sock.user?.lid;
    }
    return msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
  }

  async function permisosGrupo(sock, from, senderJid, rawParticipant = '') {
    const meta = await metaGrupo(sock, from);
    const coincide = (p, n) => !!n && [p.id, p.lid, p.phoneNumber].filter(Boolean).map(numDe).includes(n);
    const yo = numDe(sock.user?.id), yoLid = numDe(sock.user?.lid);
    const s = numDe(senderJid), sRaw = numDe(rawParticipant);
    const sp = meta.participants.find((p) => coincide(p, s) || coincide(p, sRaw));
    const bp = meta.participants.find((p) => coincide(p, yo) || coincide(p, yoLid));
    const esOwnerGrupo = !!(s && (numDe(meta.owner) === s || sp?.admin === 'superadmin'));
    const jidKick = sp?.id || sp?.phoneNumber || senderJid;
    return { admin: !!sp?.admin || esOwnerGrupo, botAdmin: !!bp?.admin, jidKick };
  }

  // ═════════════════════════════════════════════════════════════════════════
  // ECONOMÍA
  // ═════════════════════════════════════════════════════════════════════════
  const TRABAJOS = ['programador', 'repartidor', 'cocinero', 'albañil', 'diseñador', 'taxista', 'jardinero', 'mecánico', 'streamer', 'profesor particular', 'pescador', 'barista', 'prostituta'];
  const ITEMS = {
    pala:    { precio: 800,   desc: '+20% de ganancia en !trabajar (pasivo)' },
    laptop:  { precio: 5000,  desc: '+60% de ganancia en !trabajar (pasivo)' },
    candado: { precio: 1000,  desc: 'Bloquea 1 intento de robo contra ti (se usa solo)' },
    trebol:  { precio: 1500,  desc: 'Tu próxima !apostar tiene 65% de ganar (!usar trebol)' },
    pocion:  { precio: 600,   desc: 'Reinicia el tiempo de espera de !trabajar (!usar pocion)' },
    medalla: { precio: 20000, desc: 'Decorativa: aparece en tu !perfil' }
  };
  const tiene = (u, it) => (u.inv[it] || 0) > 0;
  const quitar = (u, it, n = 1) => { u.inv[it] = (u.inv[it] || 0) - n; if (u.inv[it] <= 0) delete u.inv[it]; };
  const cantidadArg = (txt, max) => {
    const t = String(txt || '').toLowerCase();
    if (['all', 'todo', 'max'].includes(t)) return max;
    if (t === 'mitad') return Math.floor(max / 2);
    const n = Math.floor(Number(t.replace(/[.,](?=\d{3})/g, '').replace(',', '.')));
    return Number.isFinite(n) ? n : NaN;
  };

  function darXp(u, cant) {
    u.xp += cant;
    const nuevo = nivelDe(u.xp);
    if (nuevo > u.nivel) {
      const bono = nuevo * 100;
      u.nivel = nuevo;
      u.cartera += bono;
      syncUserCampos(u);
      return `🆙 ¡Subiste al *nivel ${nuevo}*! Bono: +${fmt(bono)} ${MONEDA}`;
    }
    return null;
  }

  // ═════════════════════════════════════════════════════════════════════════
  // AHORCADO
  // ═════════════════════════════════════════════════════════════════════════
  const PALABRAS = ['computadora', 'teclado', 'elefante', 'mariposa', 'chocolate', 'montana', 'biblioteca', 'guitarra', 'telefono', 'aventura', 'dinosaurio', 'astronauta', 'helicoptero', 'paraguas', 'refrigerador', 'tormenta', 'bicicleta', 'ventilador', 'pinguino', 'murcielago', 'cocodrilo', 'universo', 'pelicula', 'mochila', 'zapatilla', 'hamburguesa', 'relampago', 'tesoro', 'castillo', 'dragon', 'fantasma', 'pirata', 'submarino', 'telescopio', 'calculadora', 'microfono', 'camiseta', 'tortuga', 'jirafa', 'canguro', 'volcan', 'desierto', 'cascada', 'bosque', 'cohete', 'planeta', 'galaxia', 'estrella', 'cuaderno', 'escalera', 'ventana', 'almohada', 'zanahoria', 'sandia', 'frutilla', 'mandioca', 'empanada', 'terere', 'chipa', 'guarani', 'paraguay', 'teclas', 'servidor', 'programa', 'internet', 'videojuego', 'pantalla', 'auriculares', 'cargador', 'bateria', 'whatsapp'];
  const HORCA = [
    '  +---+\n  |   |\n      |\n      |\n      |\n      |\n=========',
    '  +---+\n  |   |\n  O   |\n      |\n      |\n      |\n=========',
    '  +---+\n  |   |\n  O   |\n  |   |\n      |\n      |\n=========',
    '  +---+\n  |   |\n  O   |\n /|   |\n      |\n      |\n=========',
    '  +---+\n  |   |\n  O   |\n /|\\  |\n      |\n      |\n=========',
    '  +---+\n  |   |\n  O   |\n /|\\  |\n /    |\n      |\n=========',
    '  +---+\n  |   |\n  O   |\n /|\\  |\n / \\  |\n      |\n========='
  ];
  const palabraVista = (j) => [...j.palabra].map((c) => (j.aciertos.has(c) ? c.toUpperCase() : '_')).join(' ');
  const estadoHorca = (j) => '```' + HORCA[6 - j.vidas] + '```\n\n' + `Palabra: *${palabraVista(j)}*\n❤️ Vidas: ${j.vidas}   ❌ Fallos: ${[...j.fallos].join(' ').toUpperCase() || '-'}`;

  // ═════════════════════════════════════════════════════════════════════════
  // NOTICIAS (RSS) y TTS
  // ═════════════════════════════════════════════════════════════════════════
  const decodificar = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, '\'').replace(/\s+/g, ' ').trim();
  function parsearRss(xml) {
    const tag = (b, t) => { const m = b.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)); return m ? decodificar(m[1]) : ''; };
    return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => ({ titulo: tag(m[1], 'title'), link: tag(m[1], 'link') })).filter((x) => x.titulo);
  }
  const cacheNoticias = new Map();
  async function traerNoticias(tema) {
    const clave = (tema || '').toLowerCase();
    const c = cacheNoticias.get(clave);
    if (c && Date.now() - c.t < 10 * 60 * 1000) return c.items;
    const urls = tema
      ? [`https://news.google.com/rss/search?q=${encodeURIComponent(tema)}&hl=es-419&gl=US&ceid=US:es-419`]
      : ['https://news.google.com/rss?hl=es-419&gl=US&ceid=US:es-419', 'https://feeds.bbci.co.uk/mundo/rss.xml'];
    for (const url of urls) {
      try {
        const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
        if (!r.ok) continue;
        const items = parsearRss(await r.text());
        if (items.length) { cacheNoticias.set(clave, { t: Date.now(), items }); return items; }
      } catch {}
    }
    return [];
  }
  const LANGS = ['es', 'en', 'pt', 'fr', 'it', 'de', 'ja', 'ko', 'ru', 'ar', 'zh', 'hi', 'tr', 'nl', 'pl'];

  // ═════════════════════════════════════════════════════════════════════════
  // RECORDATORIOS
  // ═════════════════════════════════════════════════════════════════════════
  function parseDuracion(s) {
    if (!/^(\d+[dhms])+$/i.test(s || '')) return null;
    let ms = 0;
    for (const m of s.matchAll(/(\d+)([dhms])/gi)) ms += Number(m[1]) * { d: 864e5, h: 36e5, m: 6e4, s: 1e3 }[m[2].toLowerCase()];
    return ms;
  }
  async function revisarRecordatorios() {
    const ahora = Date.now();
    const vencidos = ext.recordatorios.filter((r) => r.at <= ahora && socks.has(r.bot));
    if (!vencidos.length) return;
    ext.recordatorios = ext.recordatorios.filter((r) => !vencidos.includes(r));
    guardarExt();
    for (const r of vencidos) {
      try {
        const retraso = ahora - r.at > 60000 ? ` _(con ${tiempo(ahora - r.at)} de retraso)_` : '';
        await socks.get(r.bot).sendMessage(r.chat, { text: `⏰ @${numDe(r.jid)} *Recordatorio:* ${r.texto}${retraso}`, mentions: [r.jid] });
      } catch (e) { console.error('[recordar]', e.message); }
    }
  }

  // ═════════════════════════════════════════════════════════════════════════
  // ANTILINK + XP  (se ejecuta con CADA mensaje de texto)
  // ═════════════════════════════════════════════════════════════════════════
  const RE_LINK = /(?:https?:\/\/|www\.)\S+|(?:chat\.whatsapp\.com|wa\.me|t\.me|telegram\.me|discord\.gg|youtu\.be)\/\S+|\b[a-z0-9-]{2,}\.(?:com|net|org|io|me|gg|xyz|info|tk|ml|ly|cc|link|site|online|shop)\b\S*/i;

  async function alMensaje({ sock, msg, from, texto }) {
    try {
      if (msg.key.fromMe) return false;
      const sJid = jidEmisor(sock, msg);
      const id = await idDe(sock, from, sJid);
      if (!id) return false;

      const extMsg = msg.message?.extendedTextMessage || {};
      const textoCompleto = [
        texto,
        extMsg.text,
        extMsg.matchedText,
        extMsg.canonicalUrl,
        msg.message?.imageMessage?.caption,
        msg.message?.videoMessage?.caption
      ].filter(Boolean).join(' ');

      const g = ext.grupos[from];
      if (from.endsWith('@g.us') && g?.antilink && RE_LINK.test(textoCompleto)) {
        if (id === OWNER_NUM) return false;
        const { admin, botAdmin, jidKick } = await permisosGrupo(sock, from, sJid, msg.key.participant);
        if (admin) return false;
        if (!botAdmin) {
          console.log('[antilink] El bot no figura como admin en', from);
          return false;
        }
        try {
          await sock.sendMessage(from, { delete: msg.key });
        } catch (e) {
          console.error('[antilink delete]', e.message);
        }
        if (g.antilink === 'kick') {
          try {
            await sock.groupParticipantsUpdate(from, [jidKick], 'remove');
            await sock.sendMessage(from, { text: `🚫 @${numDe(jidKick)} fue expulsado por enviar enlaces.`, mentions: [jidKick] });
          } catch (e) {
            console.error('[antilink kick]', e.message);
            await sock.sendMessage(from, { text: `🚫 @${numDe(jidKick)} no se permiten enlaces en este grupo.`, mentions: [jidKick] });
          }
        } else {
          await sock.sendMessage(from, { text: `🚫 @${numDe(sJid)} no se permiten enlaces en este grupo.`, mentions: [sJid] });
        }
        return true;
      }

      const u = user(id, msg.pushName, sJid);
      if (Date.now() - u.ultXp > 25000) {
        u.ultXp = Date.now();
        const aviso = darXp(u, rnd(5, 15));
        guardarEco();
        if (aviso) await sock.sendMessage(from, { text: `@${numDe(sJid)} ${aviso}`, mentions: [sJid] }, { quoted: msg });
      }
    } catch (e) { console.error('[extras.alMensaje]', e.message); }
    return false;
  }

  // ═════════════════════════════════════════════════════════════════════════
  // COMANDOS
  // ═════════════════════════════════════════════════════════════════════════
  const C = {};
  const alias = (nombres, fn) => { for (const n of nombres.split(' ')) C[n] = fn; };

  alias('balance bal cartera dinero', async (c) => {
    const id = c.objetivo || c.yo;
    const u = syncUserCampos(user(id));
    await c.enviar(`💰 *Cartera de ${nombreDe(id)}*\n\n👛 Cartera: ${fmt(u.cartera)} ${MONEDA}\n🏦 Banco: ${fmt(u.banco)} ${MONEDA}\n📊 Total: *${fmt(u.cartera + u.banco)}* ${MONEDA}`);
  });

  alias('daily diario', async (c) => {
    const cd = 24 * 3600e3, u = syncUserCampos(c.u), ahora = Date.now();
    if (ahora - u.ultDaily < cd) return c.reply(`⏳ Ya reclamaste tu recompensa diaria.\nVuelve en *${tiempo(cd - (ahora - u.ultDaily))}*.`);
    u.racha = ahora - u.ultDaily < 2 * cd ? u.racha + 1 : 1;
    u.ultDaily = ahora;
    const premio = 500 + Math.min(u.racha, 30) * 50;
    u.cartera += premio;
    syncUserCampos(u);
    const lvl = darXp(u, 30);
    guardarEcoAhora();
    await c.reply(`🎁 *Recompensa diaria:* +${fmt(premio)} ${MONEDA}\n🔥 Racha: ${u.racha} día(s)${lvl ? '\n' + lvl : ''}`);
  });
  alias('prostituirme prosituta', async(c) => {
    const cd = 30 * 60e3, u = syncUserCampos(c.u), ahora = Date.now();
    if (ahora - u.ultTrabajo < cd) return c.reply(`⏳ Te duele el fundillo puedes volver en *${tiempo(cd - (ahora - u.ultTrabajo))}*.\n💡 Una poción reinicia el tiempo.`);
    u.ultTrabajo = ahora;
    let bonus = 1 + u.nivel * 0.02;
    if (tiene(u, 'laptop')) bonus += 0.7; else if (tiene(u, 'pala')) bonus += 0.4;
    const ganancia = Math.floor(rnd(150, 400) * bonus);
    u.cartera += ganancia;
    syncUserCampos(u);
    const lvl = darXp(u, 20);
    guardarEcoAhora();
    await c.reply(`🔥 Trabajaste como Prostituta/o* y ganaste *${fmt(ganancia)}* ${MONEDA}${bonus > 1.3 ? ' (con bonus de herramientas/nivel)' : ''}${lvl ? '\n' + lvl : ''}`);
  })


  alias('trabajar work chambear', async (c) => {
    const cd = 30 * 60e3, u = syncUserCampos(c.u), ahora = Date.now();
    if (ahora - u.ultTrabajo < cd) return c.reply(`⏳ Estás cansado. Puedes volver a trabajar en *${tiempo(cd - (ahora - u.ultTrabajo))}*.\n💡 Una poción reinicia el tiempo.`);
    u.ultTrabajo = ahora;
    let bonus = 1 + u.nivel * 0.02;
    if (tiene(u, 'laptop')) bonus += 0.6; else if (tiene(u, 'pala')) bonus += 0.2;
    const ganancia = Math.floor(rnd(150, 400) * bonus);
    u.cartera += ganancia;
    syncUserCampos(u);
    const lvl = darXp(u, 20);
    guardarEcoAhora();
    await c.reply(`💼 Trabajaste como *${pick(TRABAJOS)}* y ganaste *${fmt(ganancia)}* ${MONEDA}${bonus > 1.3 ? ' (con bonus de herramientas/nivel)' : ''}${lvl ? '\n' + lvl : ''}`);
  });

  alias('crimen crime', async (c) => {
    const cd = 60 * 60e3, u = syncUserCampos(c.u), ahora = Date.now();
    if (ahora - u.ultCrimen < cd) return c.reply(`🚔 La policía te vigila. Espera *${tiempo(cd - (ahora - u.ultCrimen))}*.`);
    u.ultCrimen = ahora;
    if (Math.random() < 0.5) {
      const g = rnd(300, 900); u.cartera += g; u.ganado += g; syncUserCampos(u); guardarEcoAhora();
      return c.reply(`🦹 Tu crimen salió bien: *+${fmt(g)}* ${MONEDA}`);
    }
    const p = Math.min(u.cartera, rnd(200, 500)); u.cartera -= p; u.perdido += p; syncUserCampos(u); guardarEcoAhora();
    await c.reply(`🚨 Te atraparon y pagaste una multa de *${fmt(p)}* ${MONEDA}`);
  });

  alias('apostar bet', async (c) => {
    const u = syncUserCampos(c.u), ahora = Date.now();
    const cant = cantidadArg(c.args[0], u.cartera);
    if (!c.args[0]) return c.reply(`🎰 Uso: ${PREFIX}apostar <cantidad|all|mitad>`);
    if (!(cant >= 10)) return c.reply('❌ La apuesta mínima es 10.');
    if (cant > u.cartera) return c.reply(`❌ No tienes tanto en la cartera (${fmt(u.cartera)} ${MONEDA}).`);
    if (ahora - u.ultApuesta < 8000) return c.reply('⏳ Espera unos segundos entre apuestas.');
    u.ultApuesta = ahora;
    const chance = u.trebol ? 0.65 : 0.45;
    const uso = u.trebol; u.trebol = false;
    if (Math.random() < chance) {
      u.cartera += cant; u.ganado += cant; syncUserCampos(u); guardarEcoAhora();
      return c.reply(`🎰 ¡Ganaste! *+${fmt(cant)}* ${MONEDA}${uso ? ' 🍀' : ''}\n👛 Cartera: ${fmt(u.cartera)}`);
    }
    u.cartera -= cant; u.perdido += cant; syncUserCampos(u); guardarEcoAhora();
    await c.reply(`🎰 Perdiste *${fmt(cant)}* ${MONEDA}${uso ? ' (el trébol no alcanzó 🍀)' : ''}\n👛 Cartera: ${fmt(u.cartera)}`);
  });

  alias('slots tragamonedas', async (c) => {
    const u = syncUserCampos(c.u), ahora = Date.now();
    const cant = cantidadArg(c.args[0], u.cartera);
    if (!c.args[0]) return c.reply(`🎰 Uso: ${PREFIX}slots <cantidad|all|mitad>`);
    if (!(cant >= 10)) return c.reply('❌ La apuesta mínima es 10.');
    if (cant > u.cartera) return c.reply(`❌ No tienes tanto en la cartera (${fmt(u.cartera)} ${MONEDA}).`);
    if (ahora - u.ultApuesta < 8000) return c.reply('⏳ Espera unos segundos entre apuestas.');
    u.ultApuesta = ahora;
    const S = ['🍒', '🍋', '🔔', '⭐', '💎', '7️⃣'];
    const r = [pick(S), pick(S), pick(S)];
    let mult = 0;
    if (r[0] === r[1] && r[1] === r[2]) mult = 10;
    else if (r[0] === r[1] || r[1] === r[2] || r[0] === r[2]) mult = 1.5;
    const neto = Math.floor(cant * mult) - cant;
    u.cartera += neto;
    if (neto > 0) u.ganado += neto; else u.perdido += -neto;
    syncUserCampos(u); guardarEcoAhora();
    await c.reply(`🎰 [ ${r.join(' | ')} ]\n\n${mult === 10 ? '🎉 *¡JACKPOT!*' : mult ? '✨ Par: ganas' : '💀 Nada'} → ${neto >= 0 ? '+' : ''}${fmt(neto)} ${MONEDA}\n👛 Cartera: ${fmt(u.cartera)}`);
  });

  alias('depositar dep', async (c) => {
    const u = syncUserCampos(c.u);
    const cant = cantidadArg(c.args[0], u.cartera);
    if (!c.args[0] || Number.isNaN(cant) || !(cant > 0)) {
      return c.reply(`🏦 Uso: ${PREFIX}depositar <cantidad|all|mitad> (cartera: ${fmt(u.cartera)} ${MONEDA})`);
    }
    if (cant > u.cartera) {
      return c.reply(`❌ No tienes suficiente dinero en la cartera (tienes ${fmt(u.cartera)} ${MONEDA}).`);
    }
    u.cartera -= cant;
    u.banco += cant;
    syncUserCampos(u);
    guardarEcoAhora();
    await c.reply(`🏦 Depositaste *${fmt(cant)}* ${MONEDA}.\n👛 Cartera: ${fmt(u.cartera)} ${MONEDA} | 🏦 Banco: ${fmt(u.banco)} ${MONEDA}`);
  });

  alias('retirar ret', async (c) => {
    const u = syncUserCampos(c.u);
    const cant = cantidadArg(c.args[0], u.banco);
    if (!c.args[0] || Number.isNaN(cant) || !(cant > 0)) {
      return c.reply(`🏦 Uso: ${PREFIX}retirar <cantidad|all|mitad> (banco: ${fmt(u.banco)} ${MONEDA})`);
    }
    if (cant > u.banco) {
      return c.reply(`❌ No tienes suficiente dinero en el banco (tienes ${fmt(u.banco)} ${MONEDA}).`);
    }
    u.banco -= cant;
    u.cartera += cant;
    syncUserCampos(u);
    guardarEcoAhora();
    await c.reply(`🏦 Retiraste *${fmt(cant)}* ${MONEDA}.\n👛 Cartera: ${fmt(u.cartera)} ${MONEDA} | 🏦 Banco: ${fmt(u.banco)} ${MONEDA}`);
  });

  alias('transferir dar pagar', async (c) => {
    const u = syncUserCampos(c.u);
    if (!c.objetivo) return c.reply(`💸 Uso: ${PREFIX}transferir @usuario <cantidad>`);
    if (c.objetivo === c.yo) return c.reply('❌ No puedes enviarte dinero a ti mismo.');
    const cant = cantidadArg(c.args.find((a) => /^(all|todo|mitad|\d[\d.,]*)$/i.test(a)), u.cartera);
    if (Number.isNaN(cant) || !(cant > 0)) return c.reply('❌ Indica una cantidad válida mayor a 0.');
    if (cant > u.cartera) return c.reply(`❌ No tienes suficiente dinero en tu cartera (${fmt(u.cartera)} ${MONEDA}).`);
    const t = syncUserCampos(user(c.objetivo, null, c.objetivoJid));
    u.cartera -= cant;
    t.cartera += cant;
    syncUserCampos(u);
    syncUserCampos(t);
    guardarEcoAhora();
    const jidOrigen = c.jidReal || (c.yo ? `${c.yo}@s.whatsapp.net` : c.jid);
    const jidDest = c.objetivoJid && !String(c.objetivoJid).endsWith('@lid') ? c.objetivoJid : `${c.objetivo}@s.whatsapp.net`;
    await c.enviar(
      `💸 @${numDe(jidOrigen)} le envió *${fmt(cant)}* ${MONEDA} a @${numDe(jidDest)}\n` +
      `👛 Cartera de @${numDe(jidDest)}: *${fmt(t.cartera)}* ${MONEDA}`,
      [jidOrigen, jidDest]
    );
  });

  alias('robar rob', async (c) => {
    if (!c.objetivo) return c.reply(`🥷 Uso: ${PREFIX}robar @usuario`);
    if (c.objetivo === c.yo) return c.reply('❌ No puedes robarte a ti mismo.');
    const cd = 60 * 60e3, u = syncUserCampos(c.u), ahora = Date.now();
    if (ahora - u.ultRobo < cd) return c.reply(`🥷 Estás escondido. Espera *${tiempo(cd - (ahora - u.ultRobo))}*.`);
    const t = syncUserCampos(user(c.objetivo, null, c.objetivoJid));
    if (t.cartera < 200) return c.reply('❌ Esa persona tiene muy poco en la cartera, no vale la pena.');
    u.ultRobo = ahora;
    if (tiene(t, 'candado')) {
      quitar(t, 'candado'); guardarEcoAhora();
      return c.enviar(`🔒 @${numDe(c.objetivoJid)} tenía un candado. ¡Tu robo falló y el candado se rompió!`, [c.objetivoJid]);
    }
    if (Math.random() < 0.4) {
      const botin = Math.floor(t.cartera * (rnd(10, 30) / 100));
      t.cartera -= botin; u.cartera += botin; syncUserCampos(u); syncUserCampos(t); guardarEcoAhora();
      return c.enviar(`🥷 Le robaste *${fmt(botin)}* ${MONEDA} a @${numDe(c.objetivoJid)}`, [c.objetivoJid]);
    }
    const multa = Math.min(u.cartera, rnd(100, 300)); u.cartera -= multa; syncUserCampos(u); guardarEcoAhora();
    await c.reply(`🚔 Te atraparon intentando robar y pagaste *${fmt(multa)}* ${MONEDA}.`);
  });
  alias('dardinero', async (c) => {
    if (!c.esOwnerGlobal && c.yo !== OWNER_NUM) return c.reply('❌ Solo el dueño del bot puede crear dinero.');
    const cant = Math.floor(Number(c.args.find((a) => /^\d+$/.test(a))));
    if (!(cant > 0)) return c.reply(`💸 Uso: ${PREFIX}dardinero @usuario <cantidad>\n(sin mencionar a nadie, te lo das a ti)`);
    const id = c.objetivo || c.yo;
    const t = syncUserCampos(user(id, null, c.objetivoJid));
    t.cartera += cant;
    syncUserCampos(t);
    guardarEcoAhora();
    const jidDest = c.objetivo
      ? (c.objetivoJid && !String(c.objetivoJid).endsWith('@lid') ? c.objetivoJid : `${c.objetivo}@s.whatsapp.net`)
      : c.jidReal;
    await c.enviar(`💸 Se crearon *+${fmt(cant)}* ${MONEDA} para @${numDe(jidDest)}\n👛 Cartera: *${fmt(t.cartera)}* ${MONEDA}`, [jidDest]);
  });
  alias('tienda shop', async (c) => {
    const l = Object.entries(ITEMS).map(([k, v]) => `• *${k}* — ${fmt(v.precio)} ${MONEDA}\n   ${v.desc}`).join('\n');
    await c.reply(`🛒 *TIENDA*\n\n${l}\n\n💡 ${PREFIX}comprar <item> [cantidad]\n💡 ${PREFIX}vender <item> [cantidad] (50% del precio)`);
  });
  alias('comprar buy', async (c) => {
    const it = (c.args[0] || '').toLowerCase(), n = Math.max(1, Math.floor(Number(c.args[1]) || 1));
    if (!ITEMS[it]) return c.reply(`❌ Ese item no existe. Mira la ${PREFIX}tienda.`);
    const total = ITEMS[it].precio * n, u = syncUserCampos(c.u);
    if (u.cartera < total) return c.reply(`❌ Necesitas ${fmt(total)} ${MONEDA} y tienes ${fmt(u.cartera)}.`);
    u.cartera -= total; u.inv[it] = (u.inv[it] || 0) + n; syncUserCampos(u); guardarEcoAhora();
    await c.reply(`✅ Compraste *${n}x ${it}* por ${fmt(total)} ${MONEDA}.`);
  });
  alias('vender sell', async (c) => {
    const it = (c.args[0] || '').toLowerCase(), u = syncUserCampos(c.u);
    if (!ITEMS[it] || !tiene(u, it)) return c.reply('❌ No tienes ese item.');
    const n = Math.min(u.inv[it], Math.max(1, Math.floor(Number(c.args[1]) || 1)));
    const total = Math.floor(ITEMS[it].precio * 0.5) * n;
    quitar(u, it, n); u.cartera += total; syncUserCampos(u); guardarEcoAhora();
    await c.reply(`💱 Vendiste *${n}x ${it}* por ${fmt(total)} ${MONEDA}.`);
  });
  alias('inventario inv mochila', async (c) => {
    const u = c.objetivo ? user(c.objetivo) : c.u;
    const l = Object.entries(u.inv).map(([k, v]) => `• ${k} x${v}`).join('\n');
    await c.reply(`🎒 *Inventario*\n\n${l || '(vacío)'}`);
  });
  alias('usar use', async (c) => {
    const it = (c.args[0] || '').toLowerCase(), u = c.u;
    if (!ITEMS[it] || !tiene(u, it)) return c.reply('❌ No tienes ese item.');
    if (it === 'pocion') { quitar(u, it); u.ultTrabajo = 0; guardarEcoAhora(); return c.reply('🧪 ¡Te sientes con energías! Ya puedes volver a !trabajar.'); }
    if (it === 'trebol') { if (u.trebol) return c.reply('🍀 Ya tienes un trébol activo.'); quitar(u, it); u.trebol = true; guardarEcoAhora(); return c.reply('🍀 Tu próxima apuesta tiene 65% de ganar.'); }
    await c.reply('ℹ️ Ese item es pasivo, funciona solo mientras lo tengas.');
  });

  alias('top ranking', async (c) => {
    const lista = Object.entries(eco.users).map(([id, u]) => { syncUserCampos(u); return { id, u, total: u.cartera + u.banco }; }).sort((a, b) => b.total - a.total).slice(0, 10);
    if (!lista.length) return c.reply('📉 Todavía no hay datos.');
    const medallas = ['🥇', '🥈', '🥉'];
    await c.reply(`🏆 *TOP 10 MÁS RICOS*\n\n${lista.map((x, i) => `${medallas[i] || `${i + 1}.`} ${nombreDe(x.id)} — ${fmt(x.total)} ${MONEDA} (Nv ${x.u.nivel})`).join('\n')}`);
  });

  alias('perfil nivel nivel xp', async (c) => {
    const id = c.objetivo || c.yo, u = syncUserCampos(user(id));
    const sig = xpDe(u.nivel + 1), act = xpDe(u.nivel);
    const prog = Math.min(10, Math.floor(((u.xp - act) / (sig - act)) * 10));
    await c.reply(`👤 *${nombreDe(id)}* ${tiene(u, 'medalla') ? '🏅' : ''}\n\n⭐ Nivel ${u.nivel}\n📈 XP: ${fmt(u.xp)}/${fmt(sig)}\n[${'█'.repeat(prog)}${'░'.repeat(10 - prog)}]\n\n👛 Cartera: ${fmt(u.cartera)} ${MONEDA}\n🏦 Banco: ${fmt(u.banco)} ${MONEDA}\n💰 Total: ${fmt(u.cartera + u.banco)} ${MONEDA}\n🔥 Racha daily: ${u.racha}\n📊 Ganado: ${fmt(u.ganado)} | Perdido: ${fmt(u.perdido)}`);
  });

  alias('addcoins quitarcoins reseteco', async (c) => {
    if (!c.esOwnerGlobal) return c.reply('❌ Solo el dueño principal.');
    const id = c.objetivo || c.yo, u = syncUserCampos(user(id, null, c.objetivoJid));
    if (c.command === 'reseteco') { delete eco.users[id]; guardarEcoAhora(); return c.reply('♻️ Economía de ese usuario reiniciada.'); }
    const n = Math.floor(Number(c.args.find((a) => /^\d+$/.test(a))));
    if (!(n > 0)) return c.reply(`Uso: ${PREFIX}${c.command} @usuario <cantidad>`);
    u.cartera = Math.max(0, u.cartera + (c.command === 'addcoins' ? n : -n)); syncUserCampos(u); guardarEcoAhora();
    await c.reply(`✅ Listo. Cartera actual: ${fmt(u.cartera)} ${MONEDA}`);
  });

  // ── Ahorcado ──
  alias('ahorcado hangman', async (c) => {
    let j = juegos.get(c.from);
    if (j && Date.now() - j.t > 10 * 60e3) { juegos.delete(c.from); j = null; }
    const arg = sinAcentos((c.args[0] || '').toLowerCase());
    if (!j) {
      j = { palabra: pick(PALABRAS), aciertos: new Set(), fallos: new Set(), vidas: 6, t: Date.now() };
      juegos.set(c.from, j);
      return c.reply(`🎮 *AHORCADO* (${j.palabra.length} letras)\n\n${estadoHorca(j)}\n\n✏️ Usa ${PREFIX}ahorcado <letra> o ${PREFIX}ahorcado <palabra completa>.`);
    }
    if (!arg) return c.reply(estadoHorca(j));
    j.t = Date.now();
    const gana = async () => {
      const premio = 150 + j.vidas * 50;
      c.u.cartera += premio; syncUserCampos(c.u); const lvl = darXp(c.u, 25); guardarEcoAhora(); juegos.delete(c.from);
      await c.reply(`🎉 ¡Ganaste! La palabra era *${j.palabra.toUpperCase()}*\n💰 Premio: +${fmt(premio)} ${MONEDA}${lvl ? '\n' + lvl : ''}`);
    };
    const pierde = async () => { juegos.delete(c.from); await c.reply(`💀 *¡Perdieron!* La palabra era *${j.palabra.toUpperCase()}*\n\n\`\`\`${HORCA[6]}\`\`\``); };
    if (arg.length > 1) {
      if (arg === j.palabra) { for (const ch of j.palabra) j.aciertos.add(ch); return gana(); }
      j.vidas--;
      if (j.vidas <= 0) return pierde();
      return c.reply(`❌ Esa no es la palabra.\n\n${estadoHorca(j)}`);
    }
    if (!/^[a-zñ]$/.test(arg)) return c.reply('❌ Envía una sola letra.');
    if (j.aciertos.has(arg) || j.fallos.has(arg)) return c.reply('⚠️ Esa letra ya se usó.');
    if (j.palabra.includes(arg)) {
      j.aciertos.add(arg);
      if ([...j.palabra].every((ch) => j.aciertos.has(ch))) return gana();
      return c.reply(`✅ ¡Bien!\n\n${estadoHorca(j)}`);
    }
    j.fallos.add(arg); j.vidas--;
    if (j.vidas <= 0) return pierde();
    await c.reply(`❌ Esa letra no está.\n\n${estadoHorca(j)}`);
  });
  alias('rendirse', async (c) => {
    const j = juegos.get(c.from);
    if (!j) return c.reply('ℹ️ No hay ahorcado activo.');
    juegos.delete(c.from);
    await c.reply(`🏳️ Se rindieron. La palabra era *${j.palabra.toUpperCase()}*.`);
  });

  // ── Antilink ──
  alias('antilink', async (c) => {
    if (!c.from.endsWith('@g.us')) return c.reply('⚠️ Solo funciona en grupos.');
    const { admin, botAdmin } = await permisosGrupo(c.sock, c.from, c.jid, c.msg.key.participant);
    if (!admin && !c.esOwner) return c.reply('⛔ Solo los admins del grupo pueden usar esto.');
    const modo = (c.args[0] || '').toLowerCase();
    const g = (ext.grupos[c.from] = ext.grupos[c.from] || {});
    if (modo === 'on') g.antilink = 'on';
    else if (modo === 'kick') g.antilink = 'kick';
    else if (modo === 'off') g.antilink = false;
    else return c.reply(`🔗 Antilink: *${g.antilink || 'off'}*\n\nUso: ${PREFIX}antilink on | kick | off\n• on: borra los enlaces y avisa\n• kick: borra y expulsa`);
    guardarExtAhora();
    await c.reply(`🔗 Antilink: *${g.antilink || 'off'}*${g.antilink && !botAdmin ? '\n⚠️ Necesito ser admin del grupo para borrar mensajes.' : ''}`);
  });

  // ── Noticias ──
  alias('noticias news', async (c) => {
    const tema = c.q.trim();
    await c.reply(`📰 \`Buscando noticias${tema ? ' de ' + tema : ''}...\``);
    const items = await traerNoticias(tema);
    if (!items.length) return c.reply('❌ No pude obtener noticias ahora. Intenta más tarde.');
    await c.reply(`📰 *NOTICIAS${tema ? ': ' + tema.toUpperCase() : ''}*\n\n${items.slice(0, 6).map((n, i) => `*${i + 1}.* ${n.titulo}\n🔗 ${n.link}`).join('\n\n')}`.slice(0, 3800));
  });

  // ── TTS (texto a voz) ──
  alias('tts voz', async (c) => {
    let args = [...c.args], lang = 'es';
    if (args.length > 1 && LANGS.includes(args[0].toLowerCase())) lang = args.shift().toLowerCase();
    const texto = (args.join(' ') || c.quotedTexto || '').trim();
    if (!texto) return c.reply(`🗣️ Uso: ${PREFIX}tts <texto>  o  ${PREFIX}tts en <texto>\nIdiomas: ${LANGS.join(', ')}`);
    const t = texto.slice(0, 200);
    try {
      const r = await fetch(`https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${lang}&q=${encodeURIComponent(t)}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 500) throw new Error('audio vacío');
      await c.sock.sendMessage(c.from, { audio: buf, mimetype: 'audio/mpeg', ptt: true }, { quoted: c.msg });
    } catch (e) {
      console.error('[tts]', e.message);
      await c.reply('❌ No pude generar el audio ahora.');
    }
  });

  // ── Recordatorios ──
  alias('recordar recordatorio remind', async (c) => {
    const ms = parseDuracion(c.args[0]);
    const texto = c.args.slice(1).join(' ').trim();
    if (!ms || !texto) return c.reply(`⏰ Uso: ${PREFIX}recordar <tiempo> <texto>\nEj: ${PREFIX}recordar 10m sacar la basura\nEj: ${PREFIX}recordar 1h30m reunión\n(s = segundos, m = minutos, h = horas, d = días)`);
    if (ms < 5000 || ms > 30 * 864e5) return c.reply('❌ El tiempo debe estar entre 5 segundos y 30 días.');
    if (ext.recordatorios.filter((r) => r.id === c.yo).length >= 20) return c.reply('❌ Máximo 20 recordatorios activos.');
    ext.recordatorios.push({ id: c.yo, bot: c.botId, chat: c.from, jid: c.jid, texto: texto.slice(0, 300), at: Date.now() + ms });
    guardarExt();
    await c.reply(`✅ Listo, te avisaré en *${tiempo(ms)}*.`);
  });
  alias('recordatorios misrecordatorios', async (c) => {
    const mios = ext.recordatorios.filter((r) => r.id === c.yo).sort((a, b) => a.at - b.at);
    if (!mios.length) return c.reply('⏰ No tienes recordatorios activos.');
    await c.reply(`⏰ *Tus recordatorios*\n\n${mios.map((r, i) => `*${i + 1}.* ${r.texto}\n   ⏳ en ${tiempo(Math.max(0, r.at - Date.now()))}`).join('\n\n')}\n\n💡 ${PREFIX}borrarrecordatorio <número>`);
  });
  alias('borrarrecordatorio', async (c) => {
    const mios = ext.recordatorios.filter((r) => r.id === c.yo).sort((a, b) => a.at - b.at);
    const r = mios[parseInt(c.args[0], 10) - 1];
    if (!r) return c.reply(`❌ Número inválido. Mira ${PREFIX}recordatorios.`);
    ext.recordatorios = ext.recordatorios.filter((x) => x !== r); guardarExt();
    await c.reply('🗑️ Recordatorio eliminado.');
  });
require('./anime.js')({ alias, syncUserCampos, guardarEcoAhora, darXp, leerDoc, guardarDoc, fmt, pick, tiempo, MONEDA, PREFIX, numDe, nombreDe, OWNER_NUM });
  // ── Punto de 
  async function comando({ sock, msg, from, command, args, q, reply, contenido, esOwner, esOwnerGlobal, botId }) {
    const fn = C[command];
    if (!fn) return false;
    try {
      // Refresca economía de disco por si otro módulo (como duelo.js) modificó saldos
      const discoEco = leerDoc('economia', { users: {} });
      if (discoEco?.users && typeof discoEco.users === 'object') {
        eco.users = { ...eco.users, ...discoEco.users };
      }

      const jid = jidEmisor(sock, msg);
      const yo = await idDe(sock, from, jid);
      const partYo = await resolverParticipanteGrupo(sock, from, jid);
      const jidReal = partYo?.jid || (yo ? `${yo}@s.whatsapp.net` : jid);

      const ctx = contenido?.extendedTextMessage?.contextInfo
        || Object.values(contenido || {}).find((v) => v && typeof v === 'object' && v.contextInfo)?.contextInfo;
      const objetivoCrudo = ctx?.mentionedJid?.[0] || ctx?.participant || null;
      const partObj = objetivoCrudo ? await resolverParticipanteGrupo(sock, from, objetivoCrudo) : null;
      const objetivo = objetivoCrudo ? (partObj?.num || await idDe(sock, from, objetivoCrudo)) : null;
      const objetivoJid = partObj?.jid || (objetivo ? `${objetivo}@s.whatsapp.net` : objetivoCrudo);

      const qm = ctx?.quotedMessage;
      const quotedTexto = qm?.conversation || qm?.extendedTextMessage?.text || '';
      const u = user(yo, msg.pushName, jidReal);
      const enviar = (text, mentions = []) => sock.sendMessage(from, { text, mentions }, { quoted: msg });
      await fn({ sock, msg, from, command, args, q, reply, enviar, jid, jidReal, yo, u, objetivo, objetivoJid, quotedTexto, esOwner, esOwnerGlobal, botId });
    } catch (e) {
      console.error(`[extras.${command}]`, e);
      await reply('❌ Ocurrió un error ejecutando ese comando.');
    }
    return true;
  }

  function iniciar() {
    eco = leerDoc('economia', { users: {} });
    if (!eco.users) eco.users = {};
    for (const k of Object.keys(eco.users)) syncUserCampos(eco.users[k]);
    ext = leerDoc('extras', {});
    ext.grupos = ext.grupos || {};
    ext.recordatorios = ext.recordatorios || [];
    const t = setInterval(revisarRecordatorios, 15000);
    if (t.unref) t.unref();
  }
  const registrarBot = (botId, sock) => socks.set(botId, sock);

  return { iniciar, registrarBot, alMensaje, comando, flush, _test: { parseDuracion, parsearRss, nivelDe, xpDe, RE_LINK, revisarRecordatorios, getEco: () => eco, getExt: () => ext, C } };
};
