'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const store = require('../store');
const { signToken } = require('../auth');
const { badRequest, unauthorized, conflict } = require('../errors');

const router = express.Router();
const ROLES = ['customer', 'restaurant', 'rider', 'admin'];

router.post('/register', async (req, res, next) => {
  try {
    const { name, email, password, role } = req.body || {};
    if (!name || !email || !password) throw badRequest('name, email and password are required');
    if (!ROLES.includes(role)) throw badRequest('role must be one of customer, restaurant, rider, admin');
    if (typeof password !== 'string' || password.length < 6) throw badRequest('password must be at least 6 characters');
    if (!/^\S+@\S+\.\S+$/.test(email)) throw badRequest('email must be valid');
    if (store.usersByEmail.has(email.toLowerCase())) throw conflict('Email already registered');
    const passwordHash = await bcrypt.hash(password, 10);
    const user = store.createUser({ name, email, passwordHash, role });
    res.status(201).json({ user: store.publicUser(user), token: signToken(user) });
  } catch (e) { next(e); }
});

router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) throw badRequest('email and password are required');
    const id = store.usersByEmail.get(String(email).toLowerCase());
    const user = id && store.users.get(id);
    if (!user) throw unauthorized('Invalid email or password');
    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) throw unauthorized('Invalid email or password');
    res.json({ user: store.publicUser(user), token: signToken(user) });
  } catch (e) { next(e); }
});

module.exports = router;
