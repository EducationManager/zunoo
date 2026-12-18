'use strict';

const path = require('path');
const express = require('express');

function crearWebSubbots({
  leerDoc,
  guardarDoc,
  port = process.env.PORT || 3000,
  onRegistrarSubbot = null,
  onEliminarSubbot = null
}) {
  const app = express();
  app.use(express.json());

  function cargarDoc() {
    const doc = leerDoc ? leerDoc('subbots', { lista: [] }) : { lista: [] };
    if (!doc || typeof doc !== 'object') return { lista: [] };
    if (!Array.isArray(doc.lista)) doc.lista = [];
    return doc;
  }

  function salvarDoc(doc) {
    if (typeof guardarDoc === 'function') {
      guardarDoc('subbots', doc);
    }
  }

  app.get('/', (_req, res) => {
    res.sendFile(path.join(__dirname, 'subbots.html'));
  });

  app.get('/subbots.html', (_req, res) => {
    res.sendFile(path.join(__dirname, 'subbots.html'));
  });

  app.get('/api/subbots', (_req, res) => {
    const doc = cargarDoc();
    res.json({ ok: true, subbots: doc.lista });
  });

  app.post('/api/subbots', async (req, res) => {
    try {
      const numero = String(req.body?.numero || '').replace(/\D/g, '');
      const alias = String(req.body?.alias || '').trim().slice(0, 40);
      const metodo = req.body?.metodo === 'qr' ? 'qr' : 'code';

      if (numero.length < 7 || numero.length > 15) {
        return res.status(400).json({ ok: false, error: 'Número inválido. Usa código de país sin + ni espacios.' });
      }

      const doc = cargarDoc();
      let registro = doc.lista.find((x) => x.numero === numero);
      if (!registro) {
        registro = {
          numero,
          alias,
          metodo,
          estado: 'pendiente',
          codigo: null,
          creadoEn: Date.now()
        };
        doc.lista.push(registro);
      } else {
        if (alias) registro.alias = alias;
        registro.metodo = metodo;
        registro.estado = 'pendiente';
        registro.actualizadoEn = Date.now();
      }

      if (typeof onRegistrarSubbot === 'function') {
        const resultado = await onRegistrarSubbot(registro);
        if (resultado?.codigo) registro.codigo = resultado.codigo;
        if (resultado?.estado) registro.estado = resultado.estado;
      }

      salvarDoc(doc);

      res.json({
        ok: true,
        mensaje: `Subbot +${numero} registrado correctamente.`,
        codigo: registro.codigo || null,
        subbot: registro
      });
    } catch (err) {
      console.error('[web-subbots POST]', err);
      res.status(500).json({ ok: false, error: 'Error al registrar el subbot.' });
    }
  });

  app.delete('/api/subbots/:numero', async (req, res) => {
    try {
      const numero = String(req.params.numero || '').replace(/\D/g, '');
      const doc = cargarDoc();
      const antes = doc.lista.length;
      doc.lista = doc.lista.filter((x) => x.numero !== numero);
      salvarDoc(doc);

      if (typeof onEliminarSubbot === 'function') {
        await onEliminarSubbot(numero);
      }

      if (doc.lista.length === antes) {
        return res.status(404).json({ ok: false, error: 'Subbot no encontrado.' });
      }

      res.json({ ok: true, mensaje: `Subbot +${numero} eliminado.` });
    } catch (err) {
      console.error('[web-subbots DELETE]', err);
      res.status(500).json({ ok: false, error: 'Error al eliminar el subbot.' });
    }
  });

  const server = app.listen(port, () => {
    console.log(`[web-subbots] Panel disponible en http://localhost:${port}`);
  });

  return { app, server };
}

module.exports = crearWebSubbots;
