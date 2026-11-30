const express = require('express');
const { MongoClient } = require('mongodb');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const NODE_NAME = process.env.NODE_NAME || 'desconocido';
const MONGO_URI = process.env.MONGO_URI;
let db;

MongoClient.connect(MONGO_URI)
  .then(client => {
    db = client.db('notas_db');
    console.log(`[${NODE_NAME}] Conectado a MongoDB`);
  })
  .catch(err => console.error('Error conectando a MongoDB:', err));

app.get('/health', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ status: 'ERROR', node: NODE_NAME });
    await db.command({ ping: 1 });
    res.status(200).json({ status: 'OK', node: NODE_NAME });
  } catch (e) {
    res.status(503).json({ status: 'ERROR', node: NODE_NAME });
  }
});

app.get('/', async (req, res) => {
  const notas = await db.collection('notas').find().sort({ fecha: -1 }).toArray();
  const listaHtml = notas.map(n =>
    `<li><strong>${n.texto}</strong> — <em>Creada por: ${n.creado_por}</em> (${new Date(n.fecha).toLocaleString()})</li>`
  ).join('');

  res.send(`
    <h2>Notas en Alta Disponibilidad</h2>
    <p>Petición atendida por: <strong>${NODE_NAME}</strong></p>
    <form method="POST" action="/notas">
      <input type="text" name="texto" placeholder="Escribe una nota..." required />
      <button type="submit">Guardar nota</button>
    </form>
    <ul>${listaHtml}</ul>
  `);
});

app.post('/notas', async (req, res) => {
  const texto = req.body.texto;
  if (!texto) return res.status(400).json({ error: 'Texto requerido' });
  const doc = { texto, creado_por: NODE_NAME, fecha: new Date() };
  await db.collection('notas').insertOne(doc);
  if (req.headers.accept && req.headers.accept.includes('application/json')) {
    return res.status(201).json({ atendido_por: NODE_NAME, nota: doc });
  }
  res.redirect('/');
});

app.get('/api/notas', async (req, res) => {
  const notas = await db.collection('notas').find().sort({ fecha: -1 }).toArray();
  res.json({ atendido_por: NODE_NAME, total: notas.length, notas });
});

app.listen(3000, '0.0.0.0', () => console.log(`App escuchando en puerto 3000 (${NODE_NAME})`));
