const path = require('node:path');
const Datastore = require('@seald-io/nedb');

// autoload: true carga el archivo al iniciar y crea la carpeta/archivo si no existe
const tratos = new Datastore({
  filename: path.join(__dirname, 'data', 'tratos.db'),
  autoload: true
});

const usuarios = new Datastore({
  filename: path.join(__dirname, 'data', 'usuarios.db'),
  autoload: true
});

// Opcional: compactar el archivo cada cierto tiempo para limpiar registros borrados/actualizados
tratos.persistence.setAutocompactionInterval(60 * 1000);
usuarios.persistence.setAutocompactionInterval(60 * 1000);

module.exports = { tratos, usuarios };