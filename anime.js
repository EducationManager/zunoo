// ═══════════════════════════════════════════════════════════════════════════
//  ANIME + GACHA  (se engancha a extras.js; usa su economía y sus alias)
//
//  En extras.js, justo antes de  "// ── Punto de entrada de comandos ──"  agrega:
//
//    require('./anime.js')({ alias, syncUserCampos, guardarEcoAhora, darXp, leerDoc, guardarDoc,
//                            fmt, pick, tiempo, MONEDA, PREFIX, numDe, nombreDe, OWNER_NUM });
//
//  Datos que guarda:  doc 'gacha' (colecciones de cada usuario) y doc 'gachapool' (personajes).
// ═══════════════════════════════════════════════════════════════════════════
'use strict';

const UA = 'Mozilla/5.0 (compatible; AnimeBot/1.0)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = function registrarAnime(deps) {
  const { alias, syncUserCampos, guardarEcoAhora, darXp, leerDoc, guardarDoc, fmt, pick, tiempo, MONEDA = '🪙', PREFIX = '!', numDe, nombreDe, OWNER_NUM } = deps;

  // ── Utilidades ────────────────────────────────────────────────────────────
  const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ñ]+/g, ' ').trim();
  const recortar = (t, n) => { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };
  const limpiarSinopsis = (t) => String(t || '').replace(/\[Written by[^\]]*\]/gi, '').replace(/\(Source:[^)]*\)/gi, '').trim();
  const esOwner = (c) => !!(c.esOwnerGlobal || (OWNER_NUM && c.yo === OWNER_NUM));
  const textoSinMenciones = (c) => c.args.filter((a) => !String(a).startsWith('@')).join(' ').trim();

  async function httpJson(url, ms = 15000) {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }

  // Jikan (API pública de MyAnimeList): máx. ~3 consultas/seg → las espaciamos
  let ultJikan = 0;
  async function jikan(ruta) {
    const espera = Math.max(0, ultJikan + 450 - Date.now());
    ultJikan = Date.now() + espera;
    if (espera) await sleep(espera);
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`https://api.jikan.moe/v4${ruta}`, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
      if (r.status === 429) { await sleep(1500); continue; }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }
    throw new Error('Jikan está saturado, intenta en un momento');
  }

  async function aEspanol(texto) {
    if (!texto) return texto;
    try {
      const r = await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=es&dt=t&q=${encodeURIComponent(texto)}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
      const j = await r.json();
      return (j[0] || []).map((x) => x[0]).join('') || texto;
    } catch { return texto; }
  }

  async function enviarImg(c, url, caption, mentions = []) {
    if (url) {
      try {
        await c.sock.sendMessage(c.from, { image: { url }, caption, mentions }, { quoted: c.msg });
        return;
      } catch (e) { console.error('[anime] imagen falló:', e.message); }
    }
    await c.enviar(caption, mentions);
  }

  const seguro = (fn) => async (c) => {
    try { await fn(c); } catch (e) {
      console.error(`[anime.${c.command}]`, e);
      await c.reply(`❌ No pude completar eso ahora (${recortar(e.message || 'error', 90)}). Intenta de nuevo en un momento.`);
    }
  };

  const jidDe = (c) => c.jidReal || (c.yo ? `${c.yo}@s.whatsapp.net` : c.jid);
  const jidObjetivo = (c) => (c.objetivo
    ? (c.objetivoJid && !String(c.objetivoJid).endsWith('@lid') ? c.objetivoJid : `${c.objetivo}@s.whatsapp.net`)
    : null);

  // ═════════════════════════════════════════════════════════════════════════
  // GACHA
  // ═════════════════════════════════════════════════════════════════════════
  const COSTO_1 = 500, COSTO_10 = 4500, PITY_E = 10, PITY_L = 60, GRATIS_MS = 20 * 3600e3;
  const PAGINAS_POOL = 10; // 10 × 25 = los 250 personajes más populares de MAL

  const TIERS = {
    C: { nombre: 'Común',      emoji: '⚪', estrellas: '⭐',         venta: 80,    puntos: 1,   prob: 55 },
    R: { nombre: 'Raro',       emoji: '🔵', estrellas: '⭐⭐',       venta: 250,   puntos: 3,   prob: 29 },
    E: { nombre: 'Épico',      emoji: '🟣', estrellas: '⭐⭐⭐',     venta: 900,   puntos: 10,  prob: 12 },
    L: { nombre: 'Legendario', emoji: '🟡', estrellas: '⭐⭐⭐⭐',   venta: 3500,  puntos: 40,  prob: 3.5 },
    M: { nombre: 'Mítico',     emoji: '🔴', estrellas: '🌟🌟🌟🌟🌟', venta: 14000, puntos: 150, prob: 0.5 }
  };
  const ORDEN = ['M', 'L', 'E', 'R', 'C']; // de más raro a más común
  const rango = (t) => ORDEN.indexOf(t);

  // Lista interna por si Jikan no responde (sin imágenes). Ordenada, aprox., por popularidad.
  const FALLBACK = [
    ['Monkey D. Luffy', 'One Piece'], ['Naruto Uzumaki', 'Naruto'], ['Levi Ackerman', 'Attack on Titan'], ['Satoru Gojo', 'Jujutsu Kaisen'],
    ['Lelouch Lamperouge', 'Code Geass'], ['Light Yagami', 'Death Note'], ['Itachi Uchiha', 'Naruto'], ['Eren Yeager', 'Attack on Titan'],
    ['Goku', 'Dragon Ball'], ['Edward Elric', 'Fullmetal Alchemist'], ['Roronoa Zoro', 'One Piece'], ['Kakashi Hatake', 'Naruto'],
    ['Tanjiro Kamado', 'Demon Slayer'], ['Nezuko Kamado', 'Demon Slayer'], ['Sasuke Uchiha', 'Naruto'], ['Killua Zoldyck', 'Hunter x Hunter'],
    ['Gon Freecss', 'Hunter x Hunter'], ['Mikasa Ackerman', 'Attack on Titan'], ['Zero Two', 'Darling in the Franxx'], ['Makima', 'Chainsaw Man'],
    ['Rem', 'Re:Zero'], ['Emilia', 'Re:Zero'], ['Saitama', 'One Punch Man'], ['Ichigo Kurosaki', 'Bleach'], ['Izuku Midoriya', 'My Hero Academia'],
    ['Katsuki Bakugo', 'My Hero Academia'], ['Shoto Todoroki', 'My Hero Academia'], ['Vegeta', 'Dragon Ball'], ['Kirito', 'Sword Art Online'],
    ['Asuna Yuuki', 'Sword Art Online'], ['Spike Spiegel', 'Cowboy Bebop'], ['Violet Evergarden', 'Violet Evergarden'], ['Anya Forger', 'Spy x Family'],
    ['Loid Forger', 'Spy x Family'], ['Yor Forger', 'Spy x Family'], ['Denji', 'Chainsaw Man'], ['Power', 'Chainsaw Man'], ['Megumin', 'KonoSuba'],
    ['Aqua', 'KonoSuba'], ['Frieren', 'Frieren'], ['Hisoka Morow', 'Hunter x Hunter'], ['Kurapika', 'Hunter x Hunter'], ['Yuji Itadori', 'Jujutsu Kaisen'],
    ['Megumi Fushiguro', 'Jujutsu Kaisen'], ['Nobara Kugisaki', 'Jujutsu Kaisen'], ['Ryomen Sukuna', 'Jujutsu Kaisen'], ['Portgas D. Ace', 'One Piece'],
    ['Sanji', 'One Piece'], ['Nami', 'One Piece'], ['Nico Robin', 'One Piece'], ['Armin Arlert', 'Attack on Titan'], ['Roy Mustang', 'Fullmetal Alchemist'],
    ['Alphonse Elric', 'Fullmetal Alchemist'], ['Rukia Kuchiki', 'Bleach'], ['Zenitsu Agatsuma', 'Demon Slayer'], ['Inosuke Hashibira', 'Demon Slayer'],
    ['Giyu Tomioka', 'Demon Slayer'], ['Kyojuro Rengoku', 'Demon Slayer'], ['Rin Tohsaka', 'Fate/stay night'], ['Saber', 'Fate/stay night'],
    ['Kaguya Shinomiya', 'Kaguya-sama'], ['Hitori Gotoh', 'Bocchi the Rock!'], ['Aki Hayakawa', 'Chainsaw Man'], ['Genos', 'One Punch Man'],
    ['Subaru Natsuki', 'Re:Zero'], ['All Might', 'My Hero Academia'], ['Trunks', 'Dragon Ball'], ['Gohan', 'Dragon Ball'], ['L', 'Death Note'], ['Ryuk', 'Death Note']
  ];

  let G = null;                 // { users: { [id]: registro } }
  let pool = null;              // [{ id, nombre, img, fav, serie, tier }]
  let poolPromesa = null;
  let poolEsFallback = false;
  let poolReintento = 0;
  let timerPool = null;
  const tratos = new Map();     // intercambios pendientes: idDestino -> { de, mio, suyo, exp }

  const cargarG = () => {
    if (!G) { G = leerDoc('gacha', { users: {} }) || { users: {} }; G.users = G.users || {}; }
    return G;
  };
  const guardarG = () => guardarDoc('gacha', cargarG());
  const gu = (id) => (cargarG().users[id] = cargarG().users[id] || { chars: {}, pulls: 0, pityE: 0, pityL: 0, ultGratis: 0, fav: null, gastado: 0, vendido: 0 });
  const guVer = (id) => cargarG().users[id] || { chars: {}, pulls: 0, pityE: 0, pityL: 0, ultGratis: 0, fav: null, gastado: 0, vendido: 0 };

  // "Uzumaki, Naruto" → "Naruto Uzumaki"
  const limpiarNombre = (n) => {
    const p = String(n || '').split(',').map((s) => s.trim()).filter(Boolean);
    return p.length === 2 ? `${p[1]} ${p[0]}` : String(n || '').trim();
  };

  function asignarTiers(lista) {
    const l = [...lista].sort((a, b) => (b.fav || 0) - (a.fav || 0));
    const N = l.length;
    const nM = Math.max(1, Math.round(N * 0.03)), nL = Math.max(1, Math.round(N * 0.08)), nE = Math.round(N * 0.15), nR = Math.round(N * 0.24);
    l.forEach((x, i) => { x.tier = i < nM ? 'M' : i < nM + nL ? 'L' : i < nM + nL + nE ? 'E' : i < nM + nL + nE + nR ? 'R' : 'C'; });
    return l;
  }

  async function descargarPool() {
    const lista = [];
    for (let p = 1; p <= PAGINAS_POOL; p++) {
      try {
        const j = await jikan(`/top/characters?page=${p}&limit=25`);
        for (const x of j.data || []) {
          lista.push({ id: String(x.mal_id), nombre: limpiarNombre(x.name), img: x.images?.jpg?.image_url || null, fav: x.favorites || 0 });
        }
        if (!j.pagination?.has_next_page) break;
      } catch (e) {
        console.error(`[gacha] pool página ${p}: ${e.message}`);
        if (!lista.length) break;
      }
    }
    return lista;
  }

  function guardarPool() {
    if (poolEsFallback || !pool) return;
    clearTimeout(timerPool);
    timerPool = setTimeout(() => guardarDoc('gachapool', { t: Date.now(), lista: pool.map(({ tier, ...r }) => r) }), 2000);
  }

  async function cargarPool(forzar = false) {
    if (!forzar && pool && pool.length && !(poolEsFallback && Date.now() > poolReintento)) return pool;
    if (poolPromesa) return poolPromesa;
    poolPromesa = (async () => {
      if (!forzar) {
        const guardado = leerDoc('gachapool', {});
        if (Array.isArray(guardado?.lista) && guardado.lista.length >= 40) { poolEsFallback = false; pool = asignarTiers(guardado.lista); return pool; }
      }
      const lista = await descargarPool();
      if (lista.length >= 40) {
        poolEsFallback = false;
        pool = asignarTiers(lista);
        guardarDoc('gachapool', { t: Date.now(), lista: pool.map(({ tier, ...r }) => r) });
      } else {
        console.error('[gacha] Jikan no respondió: uso la lista interna (sin imágenes)');
        poolEsFallback = true;
        poolReintento = Date.now() + 10 * 60e3;
        pool = asignarTiers(FALLBACK.map(([nombre, serie], i) => ({ id: `f${i}`, nombre, serie, img: null, fav: 100000 - i * 1000 })));
      }
      return pool;
    })().finally(() => { poolPromesa = null; });
    return poolPromesa;
  }

  async function completarSerie(ch) {
    if (ch.serie !== undefined || !/^\d+$/.test(ch.id)) return;
    try {
      const j = await Promise.race([jikan(`/characters/${ch.id}/anime`), sleep(6000).then(() => { throw new Error('timeout'); })]);
      const lista = j.data || [];
      const e = lista.find((x) => x.role === 'Main') || lista[0];
      ch.serie = e?.anime?.title || null;
      guardarPool();
    } catch { /* se intentará la próxima vez */ }
  }

  const semana = () => Math.floor(Date.now() / (7 * 864e5));
  function banner(p) {
    const m = p.filter((x) => x.tier === 'M'), l = p.filter((x) => x.tier === 'L'), s = semana();
    return { M: m.length ? m[s % m.length] : null, L: l.length ? l[s % l.length] : null };
  }

  function elegirPonderado(tiers) {
    const total = tiers.reduce((a, t) => a + TIERS[t].prob, 0);
    let r = Math.random() * total;
    for (const t of tiers) { r -= TIERS[t].prob; if (r < 0) return t; }
    return tiers[tiers.length - 1];
  }

  // minimo: rareza mínima garantizada (ej. 'R' en la 10.ª tirada)
  function elegirTier(g, minimo = 'C') {
    g.pityE = (g.pityE || 0) + 1;
    g.pityL = (g.pityL || 0) + 1;
    let cand = ORDEN.filter((t) => rango(t) <= rango(minimo));
    if (g.pityL >= PITY_L) cand = cand.filter((t) => t === 'L' || t === 'M');
    else if (g.pityE >= PITY_E) cand = cand.filter((t) => t === 'E' || t === 'L' || t === 'M');
    const t = elegirPonderado(cand);
    if (t === 'E' || t === 'L' || t === 'M') g.pityE = 0;
    if (t === 'L' || t === 'M') g.pityL = 0;
    return t;
  }

  function darCopia(g, id, snap) {
    const e = g.chars[id];
    if (e) { e.c++; return false; }
    g.chars[id] = { c: 1, nombre: snap.nombre, tier: snap.tier, serie: snap.serie || null };
    return true;
  }
  function quitarCopia(g, id, n = 1) {
    const e = g.chars[id];
    if (!e) return 0;
    const q = Math.min(n, e.c);
    e.c -= q;
    if (e.c <= 0) { delete g.chars[id]; if (g.fav === id) g.fav = null; }
    return q;
  }

  function tirar(g, p, minimo = 'C') {
    const t = elegirTier(g, minimo);
    const b = banner(p);
    let ch = null;
    if ((t === 'L' || t === 'M') && b[t] && Math.random() < 0.5) ch = b[t]; // rate-up del banner semanal
    if (!ch) {
      let tt = t, lista = p.filter((x) => x.tier === tt);
      while (!lista.length && tt !== 'C') { tt = ORDEN[rango(tt) + 1]; lista = p.filter((x) => x.tier === tt); }
      ch = pick(lista);
    }
    const nuevo = darCopia(g, ch.id, ch);
    g.pulls++;
    return { ch, nuevo, copias: g.chars[ch.id].c };
  }

  const valorColeccion = (g) => Object.values(g.chars).reduce((a, e) => a + TIERS[e.tier].venta * e.c, 0);
  const puntosColeccion = (g) => Object.values(g.chars).reduce((a, e) => a + TIERS[e.tier].puntos, 0);

  function coincidencias(entradas, texto) {
    const t = norm(texto), palabras = t.split(' ').filter(Boolean);
    if (!palabras.length) return [];
    const exactos = entradas.filter(([, e]) => norm(e.nombre) === t);
    if (exactos.length) return exactos;
    return entradas.filter(([, e]) => { const n = norm(e.nombre); return palabras.every((w) => n.includes(w)); });
  }
  async function resolverUno(c, entradas, texto, vacio = '❌ No encontré ese personaje.') {
    const m = coincidencias(entradas, texto);
    if (!m.length) { await c.reply(vacio); return null; }
    if (m.length > 1) {
      await c.reply(`🔎 Encontré varios, sé más específico:\n\n${m.slice(0, 8).map(([, e]) => `• ${TIERS[e.tier].emoji} ${e.nombre}`).join('\n')}`);
      return null;
    }
    return m[0];
  }

  const lineaPj = (r) => `${TIERS[r.ch.tier].emoji} *${r.ch.nombre}* ${TIERS[r.ch.tier].estrellas} ${r.nuevo ? '🆕' : `(x${r.copias})`}`;

  async function ejecutarTiradas(c, n, gratis) {
    if (!pool) await c.reply('⏳ Preparando el gacha por primera vez (descargando personajes)...');
    const p = await cargarPool();
    const g = gu(c.yo), u = syncUserCampos(c.u), ahora = Date.now();
    const costo = gratis ? 0 : (n === 10 ? COSTO_10 : COSTO_1);
    if (gratis) {
      if (ahora - g.ultGratis < GRATIS_MS) return c.reply(`⏳ Ya usaste tu tirada gratis. Vuelve en *${tiempo(GRATIS_MS - (ahora - g.ultGratis))}*.`);
    } else if (u.cartera < costo) {
      return c.reply(`❌ Necesitas *${fmt(costo)}* ${MONEDA} y tienes ${fmt(u.cartera)} en la cartera.\n💡 Retira del banco con ${PREFIX}retirar o gana con ${PREFIX}daily / ${PREFIX}trabajar.`);
    }
    if (gratis) g.ultGratis = ahora;
    u.cartera -= costo; g.gastado += costo; syncUserCampos(u);

    const res = [];
    for (let i = 0; i < n; i++) {
      const sinRaroOMejor = !res.some((r) => rango(r.ch.tier) <= rango('R'));
      res.push(tirar(g, p, n === 10 && i === 9 && sinRaroOMejor ? 'R' : 'C'));
    }
    const lvl = darXp(u, n === 10 ? 40 : 6);
    guardarEcoAhora(); guardarG();

    const mejor = [...res].sort((a, b) => rango(a.ch.tier) - rango(b.ch.tier) || b.ch.fav - a.ch.fav)[0];
    await completarSerie(mejor.ch);
    if (mejor.ch.serie && g.chars[mejor.ch.id]) { g.chars[mejor.ch.id].serie = mejor.ch.serie; guardarG(); }

    const T = TIERS[mejor.ch.tier];
    const pie = `\n\n🎯 Épico+ asegurado en *${Math.max(0, PITY_E - g.pityE)}* tiradas · Legendario+ en *${Math.max(0, PITY_L - g.pityL)}*` +
      `\n${gratis ? '🎁 Tirada gratis' : `🪙 -${fmt(costo)}`} → Cartera: *${fmt(u.cartera)}* ${MONEDA}${lvl ? '\n' + lvl : ''}`;

    let texto;
    if (n === 1) {
      texto = `🎰 *GACHA ANIME*\n\n${TIERS[mejor.ch.tier].emoji} *${mejor.ch.nombre}* ${T.estrellas}\n` +
        (mejor.ch.serie ? `📺 ${mejor.ch.serie}\n` : '') +
        `💎 ${T.nombre} · ❤️ ${fmt(mejor.ch.fav || 0)} favoritos\n` +
        (mejor.nuevo ? '🆕 ¡Personaje nuevo en tu colección!' : `🔁 Repetido (tienes x${mejor.copias}) · véndelo con ${PREFIX}vendergacha`) + pie;
    } else {
      const orden = [...res].sort((a, b) => rango(a.ch.tier) - rango(b.ch.tier) || b.ch.fav - a.ch.fav);
      texto = `🎰 *GACHA ANIME x${n}*\n\n${orden.map(lineaPj).join('\n')}\n\n` +
        `🏆 Mejor: ${TIERS[mejor.ch.tier].emoji} *${mejor.ch.nombre}*${mejor.ch.serie ? ` (${mejor.ch.serie})` : ''}` + pie;
    }
    await enviarImg(c, mejor.ch.img, texto);
  }

  alias('gacha tirar roll', seguro((c) => ejecutarTiradas(c, 1, false)));
  alias('gacha10 tirar10 roll10 multi', seguro((c) => ejecutarTiradas(c, 10, false)));
  alias('gachagratis tiradagratis gratis', seguro((c) => ejecutarTiradas(c, 1, true)));

  alias('gachainfo gachamenu probabilidades', seguro(async (c) => {
    const lineas = ORDEN.map((t) => `${TIERS[t].emoji} ${TIERS[t].nombre} ${TIERS[t].estrellas} — ${TIERS[t].prob}% · vende por ${fmt(TIERS[t].venta)} ${MONEDA}`).join('\n');
    await c.reply(
      `🎰 *GACHA ANIME*\n\n💰 Precios: x1 = ${fmt(COSTO_1)} ${MONEDA} · x10 = ${fmt(COSTO_10)} ${MONEDA} (1 Raro+ asegurado)\n` +
      `🎁 Una tirada gratis cada ${tiempo(GRATIS_MS)}\n\n📊 *Probabilidades*\n${lineas}\n\n` +
      `🎯 *Pity*: Épico+ cada ${PITY_E} tiradas · Legendario+ cada ${PITY_L}\n🌟 *Banner semanal*: 50% de que tu Legendario/Mítico sea el destacado (${PREFIX}banner)\n\n` +
      `📜 *Comandos*\n${PREFIX}gacha · ${PREFIX}gacha10 · ${PREFIX}gachagratis\n${PREFIX}coleccion [@usuario] [página]\n${PREFIX}verpj <nombre> · ${PREFIX}favpj <nombre>\n` +
      `${PREFIX}vendergacha <nombre|repetidos> [cantidad|all]\n${PREFIX}regalarpj @usuario <nombre>\n${PREFIX}intercambiarpj @usuario <mío> | <suyo>\n` +
      `${PREFIX}aceptarpj · ${PREFIX}rechazarpj\n${PREFIX}gachaperfil [@usuario] · ${PREFIX}topgacha · ${PREFIX}banner`
    );
  }));

  alias('banner', seguro(async (c) => {
    const p = await cargarPool(), b = banner(p);
    const fila = (t) => (b[t] ? `${TIERS[t].emoji} *${b[t].nombre}* ${TIERS[t].estrellas}` : '—');
    await enviarImg(c, (b.M || b.L)?.img, `🌟 *BANNER SEMANAL*\n\n${fila('M')}\n${fila('L')}\n\n📈 Al sacar un ${TIERS.M.nombre} o ${TIERS.L.nombre}, hay *50%* de que sea el destacado.\n🔄 Cambia cada semana.`);
  }));

  alias('coleccion colección harem personajes', seguro(async (c) => {
    const id = c.objetivo || c.yo, g = guVer(id);
    const pagina = Math.max(1, parseInt(c.args.find((a) => /^\d+$/.test(a)) || '1', 10));
    const p = pool || await cargarPool();
    const entradas = Object.entries(g.chars).sort((a, b) => rango(a[1].tier) - rango(b[1].tier) || a[1].nombre.localeCompare(b[1].nombre));
    if (!entradas.length) return c.reply(id === c.yo ? `📚 Tu colección está vacía.\nUsa *${PREFIX}gacha* para conseguir personajes.` : `📚 ${nombreDe(id)} todavía no tiene personajes.`);
    const POR = 15, paginas = Math.ceil(entradas.length / POR), pg = Math.min(pagina, paginas);
    const conteo = ORDEN.map((t) => `${TIERS[t].emoji} ${entradas.filter(([, e]) => e.tier === t).length}`).join('  ');
    const copias = entradas.reduce((a, [, e]) => a + e.c, 0);
    const lista = entradas.slice((pg - 1) * POR, pg * POR).map(([, e]) => `${TIERS[e.tier].emoji} ${e.nombre}${e.c > 1 ? ` x${e.c}` : ''}`).join('\n');
    await c.reply(`📚 *Colección de ${nombreDe(id)}*\n\n${conteo}\n📦 ${entradas.length}/${p.length} únicos · ${copias} en total · 💰 vale ${fmt(valorColeccion(g))} ${MONEDA}\n\n${lista}\n\n📄 Página ${pg}/${paginas}${pg < paginas ? ` · ${PREFIX}coleccion ${pg + 1}` : ''}`);
  }));

  alias('verpj', seguro(async (c) => {
    const texto = textoSinMenciones(c);
    if (!texto) return c.reply(`🔎 Uso: ${PREFIX}verpj <nombre>`);
    const g = guVer(c.yo), p = await cargarPool();
    let id, snap;
    const propio = coincidencias(Object.entries(g.chars), texto);
    if (propio.length === 1) { [id, snap] = propio[0]; } else {
      const m = coincidencias(p.map((x) => [x.id, x]), texto);
      if (!m.length) return c.reply('❌ No encontré ese personaje.');
      if (m.length > 1) return c.reply(`🔎 Encontré varios, sé más específico:\n\n${m.slice(0, 8).map(([, e]) => `• ${TIERS[e.tier].emoji} ${e.nombre}`).join('\n')}`);
      [id, snap] = m[0];
    }
    const ch = p.find((x) => x.id === id) || snap;
    const tier = ch.tier || snap.tier, T = TIERS[tier];
    await completarSerie(ch);
    const tengo = g.chars[id];
    await enviarImg(c, ch.img, `${T.emoji} *${ch.nombre}* ${T.estrellas}\n${ch.serie ? `📺 ${ch.serie}\n` : ''}💎 ${T.nombre}${ch.fav ? ` · ❤️ ${fmt(ch.fav)} favoritos` : ''}\n💰 Vale ${fmt(T.venta)} ${MONEDA}\n${tengo ? `✅ Lo tienes (x${tengo.c})` : '❌ No lo tienes'}`);
  }));

  alias('favpj', seguro(async (c) => {
    const texto = textoSinMenciones(c);
    if (!texto) return c.reply(`⭐ Uso: ${PREFIX}favpj <nombre> (debe estar en tu colección)`);
    const g = gu(c.yo), m = await resolverUno(c, Object.entries(g.chars), texto, '❌ Ese personaje no está en tu colección.');
    if (!m) return;
    g.fav = m[0]; guardarG();
    await c.reply(`⭐ *${m[1].nombre}* es ahora tu personaje favorito.`);
  }));

  alias('vendergacha vendpj', seguro(async (c) => {
    const g = gu(c.yo), u = syncUserCampos(c.u);
    const args = [...c.args].filter((a) => !String(a).startsWith('@'));
    if (!args.length) return c.reply(`💱 Uso:\n${PREFIX}vendergacha <nombre> [cantidad|all]\n${PREFIX}vendergacha repetidos (vende las copias extra y conserva 1 de cada uno)`);
    let total = 0, cantidad = 0, detalle = '';
    if (/^(repetidos|duplicados|extras)$/i.test(args.join(' '))) {
      for (const [id, e] of Object.entries(g.chars)) {
        if (e.c > 1) { const n = e.c - 1; total += n * TIERS[e.tier].venta; cantidad += n; e.c = 1; }
      }
      if (!cantidad) return c.reply('ℹ️ No tienes copias repetidas para vender.');
      detalle = `${cantidad} copias repetidas`;
    } else {
      let n = 1, todo = false;
      const ult = String(args[args.length - 1]).toLowerCase();
      if (args.length > 1 && /^(all|todo|todos|\d+)$/.test(ult)) { args.pop(); if (/^\d+$/.test(ult)) n = Math.max(1, parseInt(ult, 10)); else todo = true; }
      const m = await resolverUno(c, Object.entries(g.chars), args.join(' '), '❌ Ese personaje no está en tu colección.');
      if (!m) return;
      const [id, e] = m;
      const vendidos = quitarCopia(g, id, todo ? e.c : n);
      total = vendidos * TIERS[e.tier].venta; cantidad = vendidos;
      detalle = `${vendidos}x ${TIERS[e.tier].emoji} ${e.nombre}`;
    }
    u.cartera += total; g.vendido += total; syncUserCampos(u);
    guardarEcoAhora(); guardarG();
    await c.reply(`💱 Vendiste ${detalle} por *${fmt(total)}* ${MONEDA}\n👛 Cartera: ${fmt(u.cartera)} ${MONEDA}`);
  }));

  alias('regalarpj giftpj', seguro(async (c) => {
    if (!c.objetivo) return c.reply(`🎁 Uso: ${PREFIX}regalarpj @usuario <nombre>`);
    if (c.objetivo === c.yo) return c.reply('❌ No puedes regalarte a ti mismo.');
    const texto = textoSinMenciones(c);
    if (!texto) return c.reply(`🎁 Uso: ${PREFIX}regalarpj @usuario <nombre>`);
    const g = gu(c.yo), m = await resolverUno(c, Object.entries(g.chars), texto, '❌ Ese personaje no está en tu colección.');
    if (!m) return;
    const [id, e] = m, destino = gu(c.objetivo), jidB = jidObjetivo(c);
    quitarCopia(g, id, 1); darCopia(destino, id, e); guardarG();
    await c.enviar(`🎁 @${numDe(jidDe(c))} le regaló ${TIERS[e.tier].emoji} *${e.nombre}* a @${numDe(jidB)}`, [jidDe(c), jidB]);
  }));

  alias('intercambiarpj tradepj', seguro(async (c) => {
    if (!c.objetivo || c.objetivo === c.yo) return c.reply(`🔁 Uso: ${PREFIX}intercambiarpj @usuario <tu personaje> | <su personaje>`);
    const [mioT, suyoT] = textoSinMenciones(c).split('|').map((s) => s.trim());
    if (!mioT || !suyoT) return c.reply(`🔁 Uso: ${PREFIX}intercambiarpj @usuario <tu personaje> | <su personaje>`);
    const g = gu(c.yo), o = gu(c.objetivo);
    const mio = await resolverUno(c, Object.entries(g.chars), mioT, '❌ Tu personaje no está en tu colección.');
    if (!mio) return;
    const suyo = await resolverUno(c, Object.entries(o.chars), suyoT, '❌ Esa persona no tiene ese personaje.');
    if (!suyo) return;
    tratos.set(c.objetivo, { de: c.yo, mio: mio[0], suyo: suyo[0], exp: Date.now() + 5 * 60e3 });
    const a = jidDe(c), b = jidObjetivo(c);
    await c.enviar(`🔁 @${numDe(a)} propone un intercambio a @${numDe(b)}:\n\n${TIERS[mio[1].tier].emoji} *${mio[1].nombre}* ⇄ ${TIERS[suyo[1].tier].emoji} *${suyo[1].nombre}*\n\n✅ ${PREFIX}aceptarpj · ❌ ${PREFIX}rechazarpj (5 min)`, [a, b]);
  }));

  alias('aceptarpj', seguro(async (c) => {
    const t = tratos.get(c.yo);
    if (!t || t.exp < Date.now()) { tratos.delete(c.yo); return c.reply('ℹ️ No tienes intercambios pendientes.'); }
    const emisor = gu(t.de), yo = gu(c.yo);
    const e1 = emisor.chars[t.mio], e2 = yo.chars[t.suyo];
    if (!e1 || !e2) { tratos.delete(c.yo); return c.reply('❌ El intercambio ya no es válido (alguien ya no tiene ese personaje).'); }
    const s1 = { ...e1 }, s2 = { ...e2 };
    quitarCopia(emisor, t.mio, 1); quitarCopia(yo, t.suyo, 1);
    darCopia(emisor, t.suyo, s2); darCopia(yo, t.mio, s1);
    tratos.delete(c.yo); guardarG();
    await c.reply(`✅ ¡Intercambio hecho!\n${TIERS[s1.tier].emoji} *${s1.nombre}* ⇄ ${TIERS[s2.tier].emoji} *${s2.nombre}*`);
  }));
  alias('rechazarpj', seguro(async (c) => {
    if (!tratos.delete(c.yo)) return c.reply('ℹ️ No tienes intercambios pendientes.');
    await c.reply('❌ Intercambio rechazado.');
  }));

  alias('gachaperfil', seguro(async (c) => {
    const id = c.objetivo || c.yo, g = guVer(id), p = await cargarPool();
    const unicos = Object.keys(g.chars).length;
    const fav = g.fav && g.chars[g.fav] ? g.chars[g.fav] : null;
    const favImg = fav ? p.find((x) => x.id === g.fav)?.img : null;
    const texto = `🎴 *Perfil gacha de ${nombreDe(id)}*\n\n🎰 Tiradas: ${fmt(g.pulls)}\n📚 Únicos: ${unicos}/${p.length}\n💎 Puntos: ${fmt(puntosColeccion(g))}\n💰 Valor: ${fmt(valorColeccion(g))} ${MONEDA}\n` +
      `🪙 Gastado: ${fmt(g.gastado)} · Vendido: ${fmt(g.vendido)}\n🎯 Épico+ en ${Math.max(0, PITY_E - g.pityE)} · Legendario+ en ${Math.max(0, PITY_L - g.pityL)}\n` +
      `⭐ Favorito: ${fav ? `${TIERS[fav.tier].emoji} ${fav.nombre}` : '—'}`;
    await enviarImg(c, favImg, texto);
  }));

  alias('topgacha rankinggacha', seguro(async (c) => {
    const lista = Object.entries(cargarG().users).map(([id, g]) => ({ id, pts: puntosColeccion(g), n: Object.keys(g.chars).length })).filter((x) => x.n > 0).sort((a, b) => b.pts - a.pts).slice(0, 10);
    if (!lista.length) return c.reply('📉 Todavía nadie tiene personajes.');
    const med = ['🥇', '🥈', '🥉'];
    await c.reply(`🏆 *TOP COLECCIONISTAS*\n\n${lista.map((x, i) => `${med[i] || `${i + 1}.`} ${nombreDe(x.id)} — ${fmt(x.pts)} pts (${x.n} personajes)`).join('\n')}`);
  }));

  // ── Admin del gacha ──
  alias('dargacha', seguro(async (c) => {
    if (!esOwner(c)) return c.reply('❌ Solo el dueño del bot.');
    const texto = textoSinMenciones(c);
    if (!texto) return c.reply(`Uso: ${PREFIX}dargacha @usuario <nombre del personaje>`);
    const p = await cargarPool();
    const m = await resolverUno(c, p.map((x) => [x.id, x]), texto);
    if (!m) return;
    const id = c.objetivo || c.yo;
    darCopia(gu(id), m[0], m[1]); guardarG();
    await c.reply(`✅ ${TIERS[m[1].tier].emoji} *${m[1].nombre}* agregado a ${nombreDe(id)}.`);
  }));

  alias('gachapool', seguro(async (c) => {
    if (!esOwner(c)) return c.reply('❌ Solo el dueño del bot.');
    if ((c.args[0] || '').toLowerCase() === 'actualizar') {
      await c.reply('⏳ Descargando personajes populares de MyAnimeList...');
      await cargarPool(true);
    }
    const p = await cargarPool();
    await c.reply(`🎴 *Pool del gacha*\n\nPersonajes: ${p.length}${poolEsFallback ? ' (lista interna, Jikan no respondió)' : ''}\n${ORDEN.map((t) => `${TIERS[t].emoji} ${p.filter((x) => x.tier === t).length}`).join('  ')}\n\n💡 ${PREFIX}gachapool actualizar`);
  }));

  // ═════════════════════════════════════════════════════════════════════════
  // CONSULTAS DE ANIME (Jikan / MyAnimeList)
  // ═════════════════════════════════════════════════════════════════════════
  const ESTADOS = {
    'Finished Airing': 'Finalizado', 'Currently Airing': 'En emisión', 'Not yet aired': 'Próximamente',
    Finished: 'Finalizado', Publishing: 'En publicación', 'On Hiatus': 'En pausa', Discontinued: 'Cancelado', 'Not yet published': 'Próximamente'
  };
  const estado = (s) => ESTADOS[s] || s || '—';
  const miles = (n) => (n ? fmt(n) : '—');

  alias('anime animeinfo', seguro(async (c) => {
    const q = c.q.trim();
    if (!q) return c.reply(`🎌 Uso: ${PREFIX}anime <nombre>`);
    const j = await jikan(`/anime?q=${encodeURIComponent(q)}&limit=1&sfw=true`);
    const a = j.data?.[0];
    if (!a) return c.reply('❌ No encontré ese anime.');
    const sin = recortar(limpiarSinopsis(a.synopsis), 500);
    const texto = `🎌 *${a.title}*${a.title_english && a.title_english !== a.title ? `\n_${a.title_english}_` : ''}\n\n` +
      `⭐ ${a.score || '—'} (${miles(a.scored_by)} votos) · 🏆 Rank ${a.rank ? '#' + fmt(a.rank) : '—'} · 👥 Pop. ${a.popularity ? '#' + fmt(a.popularity) : '—'}\n` +
      `📺 ${a.type || '—'} · ${a.episodes ? a.episodes + ' episodios' : 'episodios: ?'} · ${estado(a.status)}\n` +
      `📅 ${a.aired?.string || '—'}\n🎬 ${(a.studios || []).map((s) => s.name).join(', ') || '—'}\n🏷️ ${(a.genres || []).map((g) => g.name).join(', ') || '—'}\n\n` +
      `📝 ${await aEspanol(sin)}\n\n🔗 ${a.url}`;
    await enviarImg(c, a.images?.jpg?.large_image_url || a.images?.jpg?.image_url, texto);
  }));

  alias('manga mangainfo', seguro(async (c) => {
    const q = c.q.trim();
    if (!q) return c.reply(`📖 Uso: ${PREFIX}manga <nombre>`);
    const j = await jikan(`/manga?q=${encodeURIComponent(q)}&limit=1&sfw=true`);
    const m = j.data?.[0];
    if (!m) return c.reply('❌ No encontré ese manga.');
    const sin = recortar(limpiarSinopsis(m.synopsis), 500);
    const texto = `📖 *${m.title}*${m.title_english && m.title_english !== m.title ? `\n_${m.title_english}_` : ''}\n\n` +
      `⭐ ${m.score || '—'} (${miles(m.scored_by)} votos) · 🏆 Rank ${m.rank ? '#' + fmt(m.rank) : '—'}\n` +
      `📚 ${m.type || '—'} · ${m.chapters ? m.chapters + ' capítulos' : 'capítulos: ?'}${m.volumes ? ` · ${m.volumes} tomos` : ''} · ${estado(m.status)}\n` +
      `✍️ ${(m.authors || []).map((a) => a.name).join(', ') || '—'}\n🏷️ ${(m.genres || []).map((g) => g.name).join(', ') || '—'}\n\n` +
      `📝 ${await aEspanol(sin)}\n\n🔗 ${m.url}`;
    await enviarImg(c, m.images?.jpg?.large_image_url || m.images?.jpg?.image_url, texto);
  }));

  alias('personaje character animepj', seguro(async (c) => {
    const q = c.q.trim();
    if (!q) return c.reply(`🧑‍🎤 Uso: ${PREFIX}personaje <nombre>`);
    const j = await jikan(`/characters?q=${encodeURIComponent(q)}&limit=1&order_by=favorites&sort=desc`);
    const p = j.data?.[0];
    if (!p) return c.reply('❌ No encontré ese personaje.');
    let serie = null;
    try { const s = await jikan(`/characters/${p.mal_id}/anime`); serie = (s.data?.find((x) => x.role === 'Main') || s.data?.[0])?.anime?.title; } catch {}
    const sobre = recortar(String(p.about || '').replace(/\\n/g, ' ').replace(/\n+/g, ' '), 450);
    const texto = `🧑‍🎤 *${limpiarNombre(p.name)}*${p.name_kanji ? ` (${p.name_kanji})` : ''}\n` +
      `${serie ? `📺 ${serie}\n` : ''}❤️ ${fmt(p.favorites || 0)} favoritos${p.nicknames?.length ? `\n🏷️ Apodos: ${p.nicknames.slice(0, 4).join(', ')}` : ''}\n\n` +
      `${sobre ? `📝 ${await aEspanol(sobre)}\n\n` : ''}🔗 ${p.url}`;
    await enviarImg(c, p.images?.jpg?.image_url, texto);
  }));

  const FILTROS = { airing: 'airing', emision: 'airing', emisión: 'airing', popular: 'bypopularity', populares: 'bypopularity', favoritos: 'favorite', favorite: 'favorite', proximos: 'upcoming', próximos: 'upcoming', upcoming: 'upcoming' };
  const topLista = (tipo) => seguro(async (c) => {
    const f = FILTROS[(c.args[0] || '').toLowerCase()];
    const j = await jikan(`/top/${tipo}?limit=10&sfw=true${f ? `&filter=${f}` : ''}`);
    if (!j.data?.length) return c.reply('❌ No pude obtener el ranking.');
    const titulo = { airing: ' en emisión', bypopularity: ' más populares', favorite: ' favoritos', upcoming: ' próximos' }[f] || '';
    await c.reply(`🏆 *TOP ${tipo.toUpperCase()}${titulo.toUpperCase()}*\n\n${j.data.map((x, i) => `*${i + 1}.* ${x.title} — ⭐ ${x.score || '—'}${x.episodes ? ` · ${x.episodes} eps` : ''}${x.chapters ? ` · ${x.chapters} caps` : ''}`).join('\n')}\n\n💡 ${PREFIX}top${tipo} airing | popular | favoritos | proximos`);
  });
  alias('topanime', topLista('anime'));
  alias('topmanga', topLista('manga'));

  alias('temporada season animesemana', seguro(async (c) => {
    const j = await jikan('/seasons/now?limit=25&sfw=true');
    const lista = (j.data || []).sort((a, b) => (b.members || 0) - (a.members || 0)).slice(0, 10);
    if (!lista.length) return c.reply('❌ No pude obtener la temporada.');
    await c.reply(`🌸 *ANIMES DE LA TEMPORADA*\n\n${lista.map((x, i) => `*${i + 1}.* ${x.title}\n   ⭐ ${x.score || '—'} · ${x.type || '—'}${x.episodes ? ` · ${x.episodes} eps` : ''} · 🎬 ${(x.studios || []).map((s) => s.name).slice(0, 2).join(', ') || '—'}`).join('\n')}`);
  }));

  alias('animealeatorio randomanime', seguro(async (c) => {
    for (let i = 0; i < 5; i++) {
      const j = await jikan('/random/anime');
      const a = j.data;
      if (!a || /^Rx/i.test(a.rating || '') || (a.genres || []).some((g) => /hentai|erotica/i.test(g.name))) continue;
      const texto = `🎲 *${a.title}*\n\n⭐ ${a.score || '—'} · 📺 ${a.type || '—'}${a.episodes ? ` · ${a.episodes} eps` : ''} · ${estado(a.status)}\n🏷️ ${(a.genres || []).map((g) => g.name).join(', ') || '—'}\n\n📝 ${await aEspanol(recortar(limpiarSinopsis(a.synopsis), 350))}\n\n🔗 ${a.url}`;
      return enviarImg(c, a.images?.jpg?.large_image_url, texto);
    }
    await c.reply('❌ No pude elegir uno ahora, intenta otra vez.');
  }));

  // ═════════════════════════════════════════════════════════════════════════
  // IMÁGENES (waifu.pics / nekos.best)
  // ═════════════════════════════════════════════════════════════════════════
  async function imagenAnime(cat) {
    // cat: 'waifu' | 'neko' | 'husbando' | 'shinobu' | 'megumin'
    const intentos = [];
    if (cat !== 'husbando') intentos.push(async () => (await httpJson(`https://api.waifu.pics/sfw/${cat}`, 10000)).url);
    if (['waifu', 'neko', 'husbando'].includes(cat)) intentos.push(async () => (await httpJson(`https://nekos.best/api/v2/${cat}`, 10000)).results?.[0]?.url);
    let ultimo = new Error('sin respuesta');
    for (const f of intentos) { try { const u = await f(); if (u) return u; } catch (e) { ultimo = e; } }
    throw ultimo;
  }
  for (const [nombres, cat, emoji] of [['waifu', 'waifu', '💖'], ['neko', 'neko', '🐱'], ['husbando', 'husbando', '💙'], ['shinobu', 'shinobu', '🦋'], ['megumin', 'megumin', '💥']]) {
    alias(nombres, seguro(async (c) => {
      const url = await imagenAnime(cat);
      await c.sock.sendMessage(c.from, { image: { url }, caption: `${emoji} *${cat.toUpperCase()}*` }, { quoted: c.msg });
    }));
  }

  return { _test: { TIERS, ORDEN, elegirTier, asignarTiers, coincidencias, limpiarNombre, cargarPool: () => cargarPool(), tirar } };
};
