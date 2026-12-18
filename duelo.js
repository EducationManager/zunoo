'use strict';

/**
 * Sistema de Duelos con:
 * - Interfaz de barras azules (🟦 / ⬜)
 * - Menciones reales (@usuario) y JIDs correctos en retos, turnos, ataques, curas y resultados
 * - Lectura/escritura fresca de economía (si ganas dinero con !trabajar en medio del duelo y compras botiquines, toma el saldo real)
 * - +300 coins de recompensa base para el ganador
 */

const ARMAS = {
  puno: {
    id: 'puno',
    nombre: 'Puños de Acero',
    emoji: '🥊',
    precio: 0,
    danoMin: 14,
    danoMax: 22,
    criticoProb: 0.12,
    criticoMult: 1.5,
    descripcion: 'Arma inicial gratuita. Equilibrada y confiable.'
  },
  espada: {
    id: 'espada',
    nombre: 'Espada Flamígera',
    emoji: '⚔️',
    precio: 450,
    danoMin: 22,
    danoMax: 32,
    criticoProb: 0.18,
    criticoMult: 1.6,
    descripcion: 'Buen daño base y probabilidad crítica decente.'
  },
  arco: {
    id: 'arco',
    nombre: 'Arco Cazador',
    emoji: '🏹',
    precio: 700,
    danoMin: 20,
    danoMax: 36,
    criticoProb: 0.28,
    criticoMult: 1.75,
    descripcion: 'Alta probabilidad de golpe crítico.'
  },
  martillo: {
    id: 'martillo',
    nombre: 'Martillo Titán',
    emoji: '🔨',
    precio: 1100,
    danoMin: 30,
    danoMax: 44,
    criticoProb: 0.15,
    criticoMult: 1.65,
    descripcion: 'Golpes pesados devastadores.'
  },
  guadana: {
    id: 'guadana',
    nombre: 'Guadaña Abisal',
    emoji: '🗡️',
    precio: 1800,
    danoMin: 36,
    danoMax: 52,
    criticoProb: 0.25,
    criticoMult: 1.85,
    descripcion: 'Arma letal de alto nivel.'
  }
};

const BOTIQUINES = {
  venda: {
    id: 'venda',
    nombre: 'Venda Rápida',
    emoji: '🩹',
    precio: 120,
    cura: 25,
    descripcion: 'Recupera +25 HP en tu turno.'
  },
  botiquin: {
    id: 'botiquin',
    nombre: 'Botiquín Médico',
    emoji: '🩺',
    precio: 260,
    cura: 45,
    descripcion: 'Recupera +45 HP en tu turno.'
  },
  elixir: {
    id: 'elixir',
    nombre: 'Elixir Vital',
    emoji: '🧪',
    precio: 500,
    cura: 75,
    descripcion: 'Recupera +75 HP en tu turno.'
  }
};

const PRECIO_BOTIQUIN_DEFECTO = 260;
const CURA_BOTIQUIN_DEFECTO = 45;
const RECOMPENSA_VICTORIA = 300;
const COOLDOWN_DUELO_MS = 15 * 1000;
const TIEMPO_RETO_MS = 60 * 1000;

function crearSistemaDuelo({ leerDoc, guardarDoc, numDe }) {
  const retosPendientes = new Map();
  const duelosActivos = new Map();
  const cooldowns = new Map();

  const normNum = (jidOrNum = '') => {
    if (typeof numDe === 'function') {
      const n = numDe(jidOrNum);
      if (n) return String(n);
    }
    return String(jidOrNum || '').split('@')[0].split(':')[0].replace(/\D/g, '');
  };

  const tagNum = (num = '') => `@${String(num || '').replace(/\D/g, '')}`;

  const toJid = (num = '') => `${String(num || '').replace(/\D/g, '')}@s.whatsapp.net`;

  function barraAzul(hp, maxHp = 100, bloques = 10) {
    const seguroMax = Math.max(1, Number(maxHp || 100));
    const seguroHp = Math.max(0, Math.min(seguroMax, Number(hp || 0)));
    const llenos = seguroHp === 0 ? 0 : Math.max(1, Math.round((seguroHp / seguroMax) * bloques));
    const vacios = Math.max(0, bloques - llenos);
    return `${'🟦'.repeat(llenos)}${'⬜'.repeat(vacios)}`;
  }

  function getEconDoc() {
    const raw = leerDoc('economia', { users: {} });
    if (!raw || typeof raw !== 'object') return { users: {} };
    if (!raw.users || typeof raw.users !== 'object') raw.users = {};
    return raw;
  }

  function asegurarUsuario(doc, num) {
    const limpio = normNum(num);
    if (!doc.users[limpio]) {
      doc.users[limpio] = {
        wallet: 0,
        bank: 0,
        xp: 0,
        armas: ['puno'],
        armaEquipada: 'puno',
        botiquines: {
          venda: 0,
          botiquin: 1,
          elixir: 0
        },
        duelosGanados: 0,
        duelosPerdidos: 0
      };
    }

    const u = doc.users[limpio];
    const saldoAlternativo = Number(u.saldo ?? u.coins ?? u.balance ?? 0);
    if (typeof u.wallet !== 'number' || Number.isNaN(u.wallet)) {
      u.wallet = Number.isFinite(saldoAlternativo) ? Math.max(0, saldoAlternativo) : 0;
    } else if (u.wallet === 0 && saldoAlternativo > 0) {
      u.wallet = saldoAlternativo;
    }

    if (typeof u.bank !== 'number' || Number.isNaN(u.bank)) u.bank = 0;
    if (typeof u.xp !== 'number' || Number.isNaN(u.xp)) u.xp = 0;
    if (!Array.isArray(u.armas) || !u.armas.length) u.armas = ['puno'];
    if (!u.armas.includes('puno')) u.armas.unshift('puno');
    if (!u.armaEquipada || !ARMAS[u.armaEquipada]) u.armaEquipada = 'puno';
    if (!u.botiquines || typeof u.botiquines !== 'object') {
      u.botiquines = { venda: 0, botiquin: 1, elixir: 0 };
    } else {
      u.botiquines.venda = Number(u.botiquines.venda || 0);
      u.botiquines.botiquin = Number(u.botiquines.botiquin || 0);
      u.botiquines.elixir = Number(u.botiquines.elixir || 0);
    }
    if (typeof u.duelosGanados !== 'number') u.duelosGanados = 0;
    if (typeof u.duelosPerdidos !== 'number') u.duelosPerdidos = 0;

    return u;
  }

  function totalBotiquines(u) {
    const b = u?.botiquines || {};
    return Number(b.venda || 0) + Number(b.botiquin || 0) + Number(b.elixir || 0);
  }

  function limpiarDueloChat(chatJid) {
    const d = duelosActivos.get(chatJid);
    if (d?.timer) clearTimeout(d.timer);
    duelosActivos.delete(chatJid);

    const r = retosPendientes.get(chatJid);
    if (r?.timer) clearTimeout(r.timer);
    retosPendientes.delete(chatJid);
  }

  function formatearEstadoDuelo(duelo) {
    const p1 = duelo.p1;
    const p2 = duelo.p2;
    const turnoActual = duelo[duelo.turno];
    return (
      `⚔️ *DUELO EN CURSO* ⚔️\n` +
      (duelo.apuesta > 0
        ? `💰 *Apuesta:* $${duelo.apuesta.toLocaleString('es-PY')} coins\n`
        : `🎮 *Modo:* Amistoso (+$${RECOMPENSA_VICTORIA} premio)\n`) +
      `\n${p1.arma.emoji} *${tagNum(p1.num)}*\n` +
      `${barraAzul(p1.hp, p1.maxHp)} *${Math.max(0, p1.hp)}/${p1.maxHp} HP* | 🩺 ${p1.botiquines}\n` +
      `\n${p2.arma.emoji} *${tagNum(p2.num)}*\n` +
      `${barraAzul(p2.hp, p2.maxHp)} *${Math.max(0, p2.hp)}/${p2.maxHp} HP* | 🩺 ${p2.botiquines}\n` +
      `\n👉 *Turno de:* ${tagNum(turnoActual.num)}\n` +
      `Usa: *!atacar*, *!curar* (o *!botiquin*), *!esquivar* o *!rendirse*`
    );
  }

  async function finalizarDuelo(sock, chatJid, duelo, ganadorKey, motivo = '') {
    limpiarDueloChat(chatJid);

    const perdedorKey = ganadorKey === 'p1' ? 'p2' : 'p1';
    const ganador = duelo[ganadorKey];
    const perdedor = duelo[perdedorKey];
    const apuesta = Number(duelo.apuesta || 0);

    const doc = getEconDoc();
    const uGanador = asegurarUsuario(doc, ganador.num);
    const uPerdedor = asegurarUsuario(doc, perdedor.num);

    let cobradoPerdedor = 0;
    if (apuesta > 0) {
      cobradoPerdedor = Math.min(Number(uPerdedor.wallet || 0), apuesta);
      uPerdedor.wallet = Math.max(0, Number(uPerdedor.wallet || 0) - cobradoPerdedor);
      uPerdedor.coins = uPerdedor.wallet;
      uPerdedor.saldo = uPerdedor.wallet;

      uGanador.wallet = Number(uGanador.wallet || 0) + apuesta + cobradoPerdedor + RECOMPENSA_VICTORIA;
    } else {
      uGanador.wallet = Number(uGanador.wallet || 0) + RECOMPENSA_VICTORIA;
    }

    uGanador.coins = uGanador.wallet;
    uGanador.saldo = uGanador.wallet;

    const xpGanada = 35 + Math.min(65, Math.floor(apuesta / 20));
    uGanador.duelosGanados += 1;
    uGanador.xp += xpGanada;

    uPerdedor.duelosPerdidos += 1;
    uPerdedor.xp += 10;

    guardarDoc('economia', doc);

    cooldowns.set(ganador.num, Date.now());
    cooldowns.set(perdedor.num, Date.now());

    const totalGanado = apuesta > 0
      ? (apuesta + cobradoPerdedor + RECOMPENSA_VICTORIA)
      : RECOMPENSA_VICTORIA;

    const texto =
      `🏆 *¡DUELO TERMINADO!* 🏆\n` +
      (motivo ? `_${motivo}_\n\n` : '\n') +
      `🥇 *Ganador:* ${tagNum(ganador.num)} (${ganador.arma.emoji} ${ganador.arma.nombre})\n` +
      `${barraAzul(ganador.hp, ganador.maxHp)} *${Math.max(0, ganador.hp)}/${ganador.maxHp} HP*\n` +
      `💀 *Derrotado:* ${tagNum(perdedor.num)} (${perdedor.arma.emoji} ${perdedor.arma.nombre})\n` +
      `${barraAzul(perdedor.hp, perdedor.maxHp)} *${Math.max(0, perdedor.hp)}/${perdedor.maxHp} HP*\n` +
      `\n🎁 *Premio por victoria:* +$${RECOMPENSA_VICTORIA.toLocaleString('es-PY')} coins\n` +
      (apuesta > 0
        ? `💰 *Apuesta cobrada:* +$${(apuesta + cobradoPerdedor).toLocaleString('es-PY')}\n` +
          `🤑 *Total recibido:* *+$${totalGanado.toLocaleString('es-PY')} coins*\n` +
          `💳 *Saldo actual del ganador:* $${Number(uGanador.wallet).toLocaleString('es-PY')} coins`
        : `🎮 *Duelo amistoso* — Total recibido: *+$${RECOMPENSA_VICTORIA.toLocaleString('es-PY')} coins*\n` +
          `💳 *Saldo actual del ganador:* $${Number(uGanador.wallet).toLocaleString('es-PY')} coins`) +
      `\n✨ *XP ganado:* +${xpGanada} XP para el ganador`;

    await sock.sendMessage(chatJid, {
      text,
      mentions: [ganador.jid, perdedor.jid]
    });
  }

  function programarTimeoutTurno(sock, chatJid, duelo) {
    if (duelo.timer) clearTimeout(duelo.timer);
    duelo.timer = setTimeout(async () => {
      const actual = duelosActivos.get(chatJid);
      if (!actual || actual.id !== duelo.id) return;
      const activoKey = actual.turno;
      const ganadorKey = activoKey === 'p1' ? 'p2' : 'p1';
      await finalizarDuelo(
        sock,
        chatJid,
        actual,
        ganadorKey,
        `${tagNum(actual[activoKey].num)} tardó demasiado en actuar.`
      );
    }, 90 * 1000);
  }

  async function iniciarDueloDesdeReto(sock, chatJid, reto, reply) {
    retosPendientes.delete(chatJid);
    if (reto.timer) clearTimeout(reto.timer);

    const doc = getEconDoc();
    const u1 = asegurarUsuario(doc, reto.p1Num);
    const u2 = asegurarUsuario(doc, reto.p2Num);
    const apuesta = Number(reto.apuesta || 0);

    if (apuesta > 0) {
      if (Number(u1.wallet) < apuesta) {
        return reply(`❌ ${tagNum(reto.p1Num)} ya no tiene $${apuesta.toLocaleString('es-PY')} coins para la apuesta.`);
      }
      if (Number(u2.wallet) < apuesta) {
        return reply(`❌ ${tagNum(reto.p2Num)} ya no tiene $${apuesta.toLocaleString('es-PY')} coins para la apuesta.`);
      }
      u1.wallet -= apuesta;
      u1.coins = u1.wallet;
      u1.saldo = u1.wallet;
      guardarDoc('economia', doc);
    }

    const arma1 = ARMAS[u1.armaEquipada] || ARMAS.puno;
    const arma2 = ARMAS[u2.armaEquipada] || ARMAS.puno;

    const nuevoDuelo = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      chatJid,
      apuesta,
      turno: 'p1',
      timer: null,
      p1: {
        num: reto.p1Num,
        jid: reto.p1Jid,
        hp: 100,
        maxHp: 100,
        arma: arma1,
        botiquines: totalBotiquines(u1),
        esquivando: false
      },
      p2: {
        num: reto.p2Num,
        jid: reto.p2Jid,
        hp: 100,
        maxHp: 100,
        arma: arma2,
        botiquines: totalBotiquines(u2),
        esquivando: false
      }
    };

    duelosActivos.set(chatJid, nuevoDuelo);
    programarTimeoutTurno(sock, chatJid, nuevoDuelo);

    await sock.sendMessage(chatJid, {
      text:
        `🔥 *¡EL DUELO HA COMENZADO!* 🔥\n\n` +
        `${arma1.emoji} ${tagNum(nuevoDuelo.p1.num)} (*${arma1.nombre}*)\n` +
        `          VS\n` +
        `${arma2.emoji} ${tagNum(nuevoDuelo.p2.num)} (*${arma2.nombre}*)\n` +
        (apuesta > 0
          ? `\n💰 *Pozo en juego:* $${apuesta.toLocaleString('es-PY')} coins\n`
          : `\n🎁 *Premio al ganador:* +$${RECOMPENSA_VICTORIA} coins\n`) +
        `\n${formatearEstadoDuelo(nuevoDuelo)}`,
      mentions: [nuevoDuelo.p1.jid, nuevoDuelo.p2.jid]
    });
  }

  function resolverObjetivo(msg, contenido, args, esPrivado, from) {
    const ctx =
      contenido?.extendedTextMessage?.contextInfo ||
      Object.values(contenido || {}).find((v) => v && typeof v === 'object' && v.contextInfo)?.contextInfo;

    if (Array.isArray(ctx?.mentionedJid) && ctx.mentionedJid.length > 0) {
      return ctx.mentionedJid[0];
    }
    if (ctx?.participant) {
      return ctx.participant;
    }

    for (const a of args || []) {
      const digits = String(a || '').replace(/\D/g, '');
      if (digits.length >= 7 && digits.length <= 15) {
        return toJid(digits);
      }
    }

    if (esPrivado) {
      return from;
    }

    return null;
  }

  async function manejarComando({ sock, msg, from, command, args = [], q = '', reply, contenido = {} }) {
    const cmd = String(command || '').toLowerCase();
    const comandosDuelo = [
      'duelo', 'retar', 'aceptar', 'rechazar',
      'atacar', 'pegar', 'golpear',
      'curar', 'botiquin', 'comprarbotiquin', 'comprabotiquin',
      'esquivar', 'rendirse', 'estadoduelo',
      'armas', 'tiendaarmas', 'comprararma', 'equipar', 'equipo'
    ];

    if (!comandosDuelo.includes(cmd)) return false;

    const esPrivado = !String(from || '').endsWith('@g.us');
    const botJidLimpio = sock.user?.id
      ? `${String(sock.user.id).split(':')[0].split('@')[0]}@s.whatsapp.net`
      : '';

    const autorJid = msg.key.fromMe
      ? (botJidLimpio || msg.key.participant || from)
      : (esPrivado ? from : (msg.key.participant || msg.key.participantAlt || from));

    const autorNum = normNum(msg.key.participantAlt || autorJid);

    if (cmd === 'armas' || cmd === 'tiendaarmas') {
      const doc = getEconDoc();
      const u = asegurarUsuario(doc, autorNum);
      guardarDoc('economia', doc);

      const lineas = Object.values(ARMAS).map((a) => {
        const tiene = u.armas.includes(a.id);
        const equipada = u.armaEquipada === a.id;
        const estado = equipada ? '✅ *EQUIPADA*' : (tiene ? '🎒 *En mochila*' : `💵 $${a.precio.toLocaleString('es-PY')}`);
        return `${a.emoji} *${a.nombre}* (\`${a.id}\`) — ${estado}\n   ⚔️ Daño: ${a.danoMin}-${a.danoMax} | 💥 Crit: ${Math.round(a.criticoProb * 100)}%\n   _${a.descripcion}_`;
      });

      await reply(
        `⚔️ *ARSENAL DE DUELOS* ⚔️\n` +
        `💳 *Tu saldo:* $${Number(u.wallet).toLocaleString('es-PY')} coins\n\n` +
        `${lineas.join('\n\n')}\n\n` +
        `• Comprar: *!comprararma <id>*\n` +
        `• Equipar: *!equipar <id>*\n` +
        `• Comprar botiquín: *!comprarbotiquin [venda|botiquin|elixir]*`
      );
      return true;
    }

    if (cmd === 'comprararma') {
      const idArma = String(args[0] || '').toLowerCase().trim();
      const arma = ARMAS[idArma];
      if (!arma) {
        await reply(`❌ Arma no encontrada. Usa *!armas* para ver los IDs (\`espada\`, \`arco\`, \`martillo\`, \`guadana\`).`);
        return true;
      }

      const doc = getEconDoc();
      const u = asegurarUsuario(doc, autorNum);

      if (u.armas.includes(arma.id)) {
        u.armaEquipada = arma.id;
        guardarDoc('economia', doc);
        await reply(`✅ Ya tenías *${arma.emoji} ${arma.nombre}* y ahora la tienes equipada.`);
        return true;
      }

      const saldoActual = Number(u.wallet || 0);
      if (saldoActual < arma.precio) {
        await reply(
          `❌ No tienes suficiente dinero para *${arma.nombre}*.\n` +
          `• *Precio:* $${arma.precio.toLocaleString('es-PY')} coins\n` +
          `• *Tu saldo:* $${saldoActual.toLocaleString('es-PY')} coins`
        );
        return true;
      }

      u.wallet = saldoActual - arma.precio;
      u.coins = u.wallet;
      u.saldo = u.wallet;
      u.armas.push(arma.id);
      u.armaEquipada = arma.id;
      guardarDoc('economia', doc);

      await reply(
        `🎉 ¡Compraste y equipaste *${arma.emoji} ${arma.nombre}* por *$${arma.precio.toLocaleString('es-PY')} coins*!\n` +
        `💳 *Saldo restante:* $${Number(u.wallet).toLocaleString('es-PY')} coins`
      );
      return true;
    }

    if (cmd === 'equipar') {
      const idArma = String(args[0] || '').toLowerCase().trim();
      const arma = ARMAS[idArma];
      if (!arma) {
        await reply('❌ Especifica un arma válida. Ejemplo: *!equipar espada*');
        return true;
      }

      const doc = getEconDoc();
      const u = asegurarUsuario(doc, autorNum);
      if (!u.armas.includes(arma.id)) {
        await reply(`❌ No posees *${arma.nombre}*. Cómprala con *!comprararma ${arma.id}*.`);
        return true;
      }

      u.armaEquipada = arma.id;
      guardarDoc('economia', doc);
      await reply(`⚔️ Equipaste *${arma.emoji} ${arma.nombre}*.`);
      return true;
    }

    if (cmd === 'equipo') {
      const doc = getEconDoc();
      const u = asegurarUsuario(doc, autorNum);
      const arma = ARMAS[u.armaEquipada] || ARMAS.puno;
      guardarDoc('economia', doc);

      await reply(
        `🛡️ *TU EQUIPO DE DUELO* 🛡️\n\n` +
        `• *Arma equipada:* ${arma.emoji} ${arma.nombre} (${arma.danoMin}-${arma.danoMax} DMG)\n` +
        `• *Armas:* ${u.armas.map((id) => ARMAS[id]?.nombre || id).join(', ')}\n` +
        `• *Botiquines:* 🩹 Venda x${u.botiquines.venda} (+25 HP) | 🩺 Botiquín x${u.botiquines.botiquin} (+45 HP) | 🧪 Elixir x${u.botiquines.elixir} (+75 HP)\n` +
        `• *Duelos ganados:* ${u.duelosGanados} | *Perdidos:* ${u.duelosPerdidos}\n` +
        `• *Saldo:* $${Number(u.wallet).toLocaleString('es-PY')} coins`
      );
      return true;
    }

    if (cmd === 'comprarbotiquin' || cmd === 'comprabotiquin') {
      const tipoArg = String(args[0] || 'botiquin').toLowerCase().trim();
      const cantidadArg = Math.max(1, Math.min(20, parseInt(args[1] || '1', 10) || 1));

      const item = BOTIQUINES[tipoArg] || {
        id: 'botiquin',
        nombre: 'Botiquín Médico',
        emoji: '🩺',
        precio: PRECIO_BOTIQUIN_DEFECTO,
        cura: CURA_BOTIQUIN_DEFECTO
      };

      const costoTotal = item.precio * cantidadArg;
      const doc = getEconDoc();
      const u = asegurarUsuario(doc, autorNum);
      const saldoActual = Number(u.wallet || 0);

      if (saldoActual < costoTotal) {
        await reply(
          `❌ No tienes suficiente dinero para comprar *${cantidadArg}x ${item.nombre}*.\n` +
          `• *Costo:* $${costoTotal.toLocaleString('es-PY')} coins\n` +
          `• *Tu saldo actual:* $${saldoActual.toLocaleString('es-PY')} coins\n` +
          `💡 _Tip: Usa *!trabajar* o *!daily* para ganar coins y vuelve a intentar._`
        );
        return true;
      }

      u.wallet = saldoActual - costoTotal;
      u.coins = u.wallet;
      u.saldo = u.wallet;
      u.botiquines[item.id] = Number(u.botiquines[item.id] || 0) + cantidadArg;
      guardarDoc('economia', doc);

      const dueloActivo = duelosActivos.get(from);
      if (dueloActivo) {
        for (const key of ['p1', 'p2']) {
          if (dueloActivo[key].num === autorNum) {
            dueloActivo[key].botiquines = totalBotiquines(u);
          }
        }
      }

      await reply(
        `✅ Compraste *${cantidadArg}x ${item.emoji} ${item.nombre}* (+${item.cura} HP c/u) por *$${costoTotal.toLocaleString('es-PY')} coins*.\n` +
        `💳 *Saldo restante:* $${Number(u.wallet).toLocaleString('es-PY')} coins`
      );
      return true;
    }

    if (cmd === 'aceptar') {
      const reto = retosPendientes.get(from);
      if (!reto) {
        await reply('❌ No hay ningún reto de duelo pendiente en este chat.');
        return true;
      }
      if (reto.p2Num !== autorNum) {
        await sock.sendMessage(from, {
          text: `❌ Este reto es para ${tagNum(reto.p2Num)}.`,
          mentions: [reto.p2Jid]
        });
        return true;
      }
      await iniciarDueloDesdeReto(sock, from, reto, reply);
      return true;
    }

    if (cmd === 'rechazar') {
      const reto = retosPendientes.get(from);
      if (!reto) {
        await reply('❌ No hay ningún reto de duelo pendiente en este chat.');
        return true;
      }
      if (reto.p2Num !== autorNum && reto.p1Num !== autorNum) {
        await reply('❌ No participas en este reto.');
        return true;
      }
      retosPendientes.delete(from);
      if (reto.timer) clearTimeout(reto.timer);

      await sock.sendMessage(from, {
        text: `🏳️ El reto entre ${tagNum(reto.p1Num)} y ${tagNum(reto.p2Num)} fue cancelado/rechazado.`,
        mentions: [reto.p1Jid, reto.p2Jid]
      });
      return true;
    }

    if (cmd === 'duelo' || cmd === 'retar') {
      if (duelosActivos.has(from)) {
        await reply('⚔️ Ya hay un duelo activo en este chat. Termina el actual primero.');
        return true;
      }
      if (retosPendientes.has(from)) {
        await reply('⏳ Ya hay un reto pendiente en este chat. Usa *!aceptar* o *!rechazar*.');
        return true;
      }

      const cd = cooldowns.get(autorNum) || 0;
      const restanteCd = COOLDOWN_DUELO_MS - (Date.now() - cd);
      if (restanteCd > 0) {
        await reply(`⏱️ Espera *${Math.ceil(restanteCd / 1000)}s* antes de volver a batirte en duelo.`);
        return true;
      }

      const objetivoJid = resolverObjetivo(msg, contenido, args, esPrivado, from);
      const objetivoNum = normNum(objetivoJid);

      if (!objetivoNum) {
        await reply('⚔️ Menciona a un rival o indica su número: *!duelo @usuario [apuesta]*');
        return true;
      }

      const botNum = normNum(sock.user?.id || '');
      if (objetivoNum === autorNum || (esPrivado && objetivoNum === botNum && !msg.key.fromMe)) {
        await reply('❌ No puedes pelear contra ti mismo.');
        return true;
      }

      let apuesta = 0;
      for (const a of args) {
        const limpio = String(a || '').replace(/[^0-9]/g, '');
        if (!limpio) continue;
        if (limpio === objetivoNum) continue;
        const n = parseInt(limpio, 10);
        if (!Number.isNaN(n) && n > 0) {
          apuesta = n;
          break;
        }
      }

      const doc = getEconDoc();
      const u1 = asegurarUsuario(doc, autorNum);
      const u2 = asegurarUsuario(doc, objetivoNum);
      guardarDoc('economia', doc);

      const objetivoRealJid = toJid(objetivoNum);

      if (apuesta > 0) {
        if (Number(u1.wallet) < apuesta) {
          await reply(`❌ No tienes suficientes coins para apostar *$${apuesta.toLocaleString('es-PY')}* (saldo: $${Number(u1.wallet).toLocaleString('es-PY')}).`);
          return true;
        }
        if (Number(u2.wallet) < apuesta) {
          await sock.sendMessage(from, {
            text: `❌ ${tagNum(objetivoNum)} no tiene *$${apuesta.toLocaleString('es-PY')} coins* para aceptar esa apuesta.`,
            mentions: [objetivoRealJid]
          });
          return true;
        }
      }

      const reto = {
        p1Num: autorNum,
        p1Jid: autorJid,
        p2Num: objetivoNum,
        p2Jid: objetivoRealJid,
        apuesta,
        timer: setTimeout(() => {
          if (retosPendientes.has(from)) {
            retosPendientes.delete(from);
            sock.sendMessage(from, { text: '⌛ El reto de duelo expiró por falta de respuesta.' }).catch(() => {});
          }
        }, TIEMPO_RETO_MS)
      };

      retosPendientes.set(from, reto);

      await sock.sendMessage(from, {
        text:
          `⚔️ *¡DESAFÍO DE DUELO!* ⚔️\n\n` +
          `${tagNum(autorNum)} ha retado a ${tagNum(objetivoNum)}!\n` +
          (apuesta > 0
            ? `💰 *Apuesta:* $${apuesta.toLocaleString('es-PY')} coins\n`
            : `🎮 *Duelo amistoso*\n`) +
          `🎁 *Premio al ganador:* +$${RECOMPENSA_VICTORIA} coins\n\n` +
          `Escribe *!aceptar* para pelear o *!rechazar* para declinar (60s).`,
        mentions: [autorJid, objetivoRealJid]
      });
      return true;
    }

    const dueloActivo = duelosActivos.get(from);
    if (!dueloActivo) {
      if (['atacar', 'pegar', 'golpear', 'curar', 'botiquin', 'esquivar', 'rendirse', 'estadoduelo'].includes(cmd)) {
        await reply('ℹ️ No hay ningún duelo activo en este chat.');
        return true;
      }
      return false;
    }

    if (cmd === 'estadoduelo') {
      await sock.sendMessage(from, {
        text: formatearEstadoDuelo(dueloActivo),
        mentions: [dueloActivo.p1.jid, dueloActivo.p2.jid]
      });
      return true;
    }

    const jugadorKey = dueloActivo.p1.num === autorNum ? 'p1' : (dueloActivo.p2.num === autorNum ? 'p2' : null);
    if (!jugadorKey) {
      await reply('❌ No eres participante de este duelo.');
      return true;
    }

    const rivalKey = jugadorKey === 'p1' ? 'p2' : 'p1';
    const jugador = dueloActivo[jugadorKey];
    const rival = dueloActivo[rivalKey];

    if (cmd === 'rendirse') {
      await finalizarDuelo(sock, from, dueloActivo, rivalKey, `${tagNum(jugador.num)} se rindió del combate.`);
      return true;
    }

    if (dueloActivo.turno !== jugadorKey) {
      await sock.sendMessage(from, {
        text: `⏳ No es tu turno. Le toca a ${tagNum(dueloActivo[dueloActivo.turno].num)}.`,
        mentions: [dueloActivo[dueloActivo.turno].jid]
      });
      return true;
    }

    if (cmd === 'atacar' || cmd === 'pegar' || cmd === 'golpear') {
      const base = jugador.arma.danoMin + Math.floor(Math.random() * (jugador.arma.danoMax - jugador.arma.danoMin + 1));
      const esCritico = Math.random() < jugador.arma.criticoProb;
      let dano = esCritico ? Math.round(base * jugador.arma.criticoMult) : base;

      let textoRival = '';
      if (rival.esquivando) {
        const falloEsquiva = Math.random() < 0.55;
        rival.esquivando = false;
        if (falloEsquiva) {
          dano = 0;
          textoRival = `💨 ¡${tagNum(rival.num)} esquivó el ataque por completo!`;
        } else {
          dano = Math.max(1, Math.round(dano * 0.4));
          textoRival = `🛡️ ${tagNum(rival.num)} intentó esquivar y redujo el golpe.`;
        }
      }

      rival.hp = Math.max(0, rival.hp - dano);

      if (rival.hp <= 0) {
        await sock.sendMessage(from, {
          text:
            `${jugador.arma.emoji} ${tagNum(jugador.num)} atacó con *${jugador.arma.nombre}*` +
            `${esCritico ? ' 💥 *¡CRÍTICO!* ' : ' '}infligiendo *${dano} DMG* a ${tagNum(rival.num)}!`,
          mentions: [jugador.jid, rival.jid]
        });
        await finalizarDuelo(sock, from, dueloActivo, jugadorKey);
        return true;
      }

      dueloActivo.turno = rivalKey;
      programarTimeoutTurno(sock, from, dueloActivo);

      await sock.sendMessage(from, {
        text:
          `${jugador.arma.emoji} ${tagNum(jugador.num)} usó *${jugador.arma.nombre}*` +
          `${esCritico ? ' 💥 *¡GOLPE CRÍTICO!* ' : ' '}y causó *${dano} DMG* a ${tagNum(rival.num)}.\n` +
          (textoRival ? `${textoRival}\n` : '') +
          `\n${formatearEstadoDuelo(dueloActivo)}`,
        mentions: [jugador.jid, rival.jid]
      });
      return true;
    }

    if (cmd === 'curar' || cmd === 'botiquin') {
      const doc = getEconDoc();
      const u = asegurarUsuario(doc, autorNum);

      let curado = 0;
      let usadoNombre = '';
      if (Number(u.botiquines.elixir || 0) > 0) {
        u.botiquines.elixir -= 1;
        curado = BOTIQUINES.elixir.cura;
        usadoNombre = `${BOTIQUINES.elixir.emoji} ${BOTIQUINES.elixir.nombre}`;
      } else if (Number(u.botiquines.botiquin || 0) > 0) {
        u.botiquines.botiquin -= 1;
        curado = BOTIQUINES.botiquin.cura;
        usadoNombre = `${BOTIQUINES.botiquin.emoji} ${BOTIQUINES.botiquin.nombre}`;
      } else if (Number(u.botiquines.venda || 0) > 0) {
        u.botiquines.venda -= 1;
        curado = BOTIQUINES.venda.cura;
        usadoNombre = `${BOTIQUINES.venda.emoji} ${BOTIQUINES.venda.nombre}`;
      }

      if (!curado) {
        await reply(
          `❌ No tienes botiquines en tu inventario.\n` +
          `💳 *Tu saldo actual:* $${Number(u.wallet).toLocaleString('es-PY')} coins\n` +
          `Cómpralos con *!comprarbotiquin* (o *!comprarbotiquin venda*).`
        );
        return true;
      }

      guardarDoc('economia', doc);

      const hpAntes = jugador.hp;
      jugador.hp = Math.min(jugador.maxHp, jugador.hp + curado);
      jugador.botiquines = totalBotiquines(u);
      const recuperadoReal = jugador.hp - hpAntes;

      dueloActivo.turno = rivalKey;
      programarTimeoutTurno(sock, from, dueloActivo);

      await sock.sendMessage(from, {
        text:
          `🩺 ${tagNum(jugador.num)} usó *${usadoNombre}* y recuperó *+${recuperadoReal} HP*.\n\n` +
          `${formatearEstadoDuelo(dueloActivo)}`,
        mentions: [jugador.jid, rival.jid]
      });
      return true;
    }

    if (cmd === 'esquivar') {
      jugador.esquivando = true;
      dueloActivo.turno = rivalKey;
      programarTimeoutTurno(sock, from, dueloActivo);

      await sock.sendMessage(from, {
        text:
          `💨 ${tagNum(jugador.num)} se preparó para *ESQUIVAR* el próximo ataque.\n\n` +
          `${formatearEstadoDuelo(dueloActivo)}`,
        mentions: [jugador.jid, rival.jid]
      });
      return true;
    }

    return false;
  }

  return {
    manejarComando,
    finalizarDuelo,
    ARMAS,
    BOTIQUINES,
    RECOMPENSA_VICTORIA
  };
}

module.exports = crearSistemaDuelo;
