'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const store = require('./store');
const limiter = require('./middleware/rateLimit');
const { errorHandler, notFoundHandler } = require('./errors');
const dispatch = require('./dispatch');
const authRoutes = require('./routes/auth');
const orderRoutes = require('./routes/orders');
const riderRoutes = require('./routes/riders');
const paymentRoutes = require('./routes/payments');
const supportRoutes = require('./routes/support');
const evalRoutes = require('./routes/eval');
const { docsRouter, spec } = require('./routes/docs');

let started = false;
let seeded = false;

async function seed() {
  if (seeded) return;
  seeded = true;
  const seeds = [
    { name: 'Admin', email: 'admin@tomato.local', password: 'Admin123!', role: 'admin' },
    { name: 'Customer', email: 'customer@tomato.local', password: 'Customer123!', role: 'customer' },
    { name: 'Restaurant', email: 'restaurant@tomato.local', password: 'Restaurant123!', role: 'restaurant' },
    { name: 'Rider', email: 'rider@tomato.local', password: 'Rider123!', role: 'rider' },
  ];
  for (const s of seeds) {
    if (!store.usersByEmail.has(s.email)) {
      const hash = await bcrypt.hash(s.password, 10);
      store.createUser({ name: s.name, email: s.email, passwordHash: hash, role: s.role });
    }
  }
}

function createApp() {
  const app = express();

  // Payment webhook FIRST, with express.raw: HMAC verification needs the
  // exact raw body. If express.json() ran first, the raw bytes would be lost.
  app.use('/api/payments', express.raw({ type: '*/*', limit: '1mb' }), paymentRoutes);

  app.use(express.json({ limit: '1mb' }));

  app.use(limiter);

  app.get('/', (req, res) => res.json({
    service: 'Tomato Live',
    description: 'Order dispatch and live tracking backend',
    docs: '/docs', openapi: '/openapi.json', health: '/health',
  }));
  app.get('/health', (req, res) => res.json({ ok: true }));
  app.get('/openapi.json', (req, res) => res.json(spec));
  app.get('/api/openapi.json', (req, res) => res.json(spec));
  app.use('/docs', docsRouter);

  app.use('/api/auth', authRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/riders', riderRoutes);
  app.use('/api/support', supportRoutes);
  app.use('/api/eval', evalRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

function startBackground() {
  if (started) return;
  started = true;
  dispatch.startWorker();
  dispatch.startSweeper();
}

module.exports = { createApp, seed, startBackground };
