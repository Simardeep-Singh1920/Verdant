import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import pkg from 'pg';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import cron from 'node-cron';
import { body, validationResult } from 'express-validator';

dotenv.config();

const { Pool } = pkg;
const app = express();
const PORT = process.env.PORT || 5000;

// Database connection
const db = new Pool({
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'password',
  host: process.env.DB_HOST || 'localhost',
  port: 5432,
  database: process.env.DB_NAME || 'verdant',
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
});

// Middleware
app.use(helmet());
app.use(cors({ origin: process.env.FRONTEND_URL || 'http://localhost:3000', credentials: true }));
app.use(express.json());

// Rate limiting
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 100 });
app.use('/api/', limiter);

// Auth middleware
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Access denied' });
  jwt.verify(token, process.env.JWT_SECRET || 'secretkey', (err, user) => {
    if (err) return res.status(403).json({ error: 'Invalid token' });
    req.user = user;
    next();
  });
};

// Helper functions
const awardCoins = async (userId, amount, reason) => {
  await db.query('UPDATE users SET coins = coins + $1 WHERE id = $2', [amount, userId]);
  await db.query('INSERT INTO coin_transactions (user_id, amount, reason) VALUES ($1, $2, $3)', [userId, amount, reason]);
};

const enrichWithAI = (rawText, amount) => {
  const merchants = {
    'BLUETOKAI': { merchant: 'Blue Tokai Coffee', category: 'Leisure', emoji: '☕' },
    'SWIGGY': { merchant: 'Swiggy', category: 'Food', emoji: '🍛' },
    'ZEPTO': { merchant: 'Zepto', category: 'Groceries', emoji: '🛒' },
    'NETFLIX': { merchant: 'Netflix', category: 'Subscription', emoji: '🎬' },
    'AMAZON': { merchant: 'Amazon', category: 'Shopping', emoji: '📦' },
    'UBER': { merchant: 'Uber', category: 'Travel', emoji: '🚖' },
    'CULTFIT': { merchant: 'Cult.fit', category: 'Health', emoji: '🧘' }
  };
  const match = Object.keys(merchants).find(k => rawText.toUpperCase().includes(k));
  return match ? merchants[match] : { merchant: rawText.split('-')[0] || 'Unknown', category: 'Other', emoji: '💳' };
};

// ============ DATABASE INIT ============
const initDatabase = async () => {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY, phone VARCHAR(15) UNIQUE NOT NULL, email VARCHAR(255),
      password_hash TEXT NOT NULL, name VARCHAR(100), coins INTEGER DEFAULT 500,
      streak INTEGER DEFAULT 0, clarity_score INTEGER DEFAULT 500,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, last_active TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS transactions (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id),
      merchant_name VARCHAR(255), amount DECIMAL(10,2), category VARCHAR(50),
      transaction_date DATE, enriched_data JSONB, user_category VARCHAR(50),
      is_auto_tagged BOOLEAN DEFAULT false, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS subscriptions (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id),
      merchant_name VARCHAR(255), amount DECIMAL(10,2), renewal_date DATE,
      last_used DATE, is_active BOOLEAN DEFAULT true, leak_score INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS coin_transactions (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id),
      amount INTEGER, reason VARCHAR(255), created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS budget_goals (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id),
      category VARCHAR(50), monthly_budget DECIMAL(10,2), spent_so_far DECIMAL(10,2) DEFAULT 0,
      month_year DATE, UNIQUE(user_id, category, month_year)
    );
  `);
  console.log('✅ Database initialized');
};

// ============ API ENDPOINTS ============

// Register
app.post('/api/auth/register', [
  body('phone').isMobilePhone(), body('password').isLength({ min: 6 })
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: 'Invalid input' });
  const { phone, password, name, email } = req.body;
  const hashedPassword = await bcrypt.hash(password, 10);
  try {
    const result = await db.query(
      'INSERT INTO users (phone, email, password_hash, name, coins) VALUES ($1, $2, $3, $4, $5) RETURNING id, phone, name',
      [phone, email || null, hashedPassword, name || null, 500]
    );
    const token = jwt.sign({ id: result.rows[0].id, phone }, process.env.JWT_SECRET || 'secretkey', { expiresIn: '30d' });
    res.json({ success: true, user: result.rows[0], token });
  } catch (err) {
    res.status(400).json({ error: 'User already exists' });
  }
});

// Login
app.post('/api/auth/login', async (req, res) => {
  const { phone, password } = req.body;
  const result = await db.query('SELECT * FROM users WHERE phone = $1', [phone]);
  if (result.rows.length === 0) return res.status(401).json({ error: 'Invalid credentials' });
  const valid = await bcrypt.compare(password, result.rows[0].password_hash);
  if (!valid) return res.status(401).json({ error: 'Invalid credentials' });
  const token = jwt.sign({ id: result.rows[0].id, phone }, process.env.JWT_SECRET || 'secretkey', { expiresIn: '30d' });
  res.json({ success: true, user: { id: result.rows[0].id, phone: result.rows[0].phone, name: result.rows[0].name, coins: result.rows[0].coins, streak: result.rows[0].streak, clarity_score: result.rows[0].clarity_score }, token });
});

// Get Dashboard
app.get('/api/dashboard', authenticateToken, async (req, res) => {
  const user = await db.query('SELECT coins, streak, clarity_score FROM users WHERE id = $1', [req.user.id]);
  const transactions = await db.query('SELECT * FROM transactions WHERE user_id = $1 ORDER BY transaction_date DESC LIMIT 10', [req.user.id]);
  const totalSpent = await db.query('SELECT COALESCE(SUM(amount),0) as total FROM transactions WHERE user_id = $1', [req.user.id]);
  const subscriptions = await db.query('SELECT * FROM subscriptions WHERE user_id = $1 AND is_active = true', [req.user.id]);
  res.json({ user: user.rows[0], transactions: transactions.rows, totalSpent: parseFloat(totalSpent.rows[0].total), subscriptions: subscriptions.rows });
});

// Add Transaction with AI enrichment
app.post('/api/transactions', authenticateToken, async (req, res) => {
  const { merchant, amount, date, category } = req.body;
  const enriched = enrichWithAI(merchant, amount);
  const result = await db.query(
    'INSERT INTO transactions (user_id, merchant_name, amount, category, transaction_date, enriched_data, is_auto_tagged) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
    [req.user.id, merchant, amount, category || enriched.category, date || new Date().toISOString().slice(0,10), enriched, true]
  );
  await awardCoins(req.user.id, 10, 'Transaction added');
  res.json({ success: true, transaction: result.rows[0], coins_awarded: 10 });
});

// Get all transactions
app.get('/api/transactions', authenticateToken, async (req, res) => {
  const { limit = 50, category, start_date, end_date } = req.query;
  let query = 'SELECT * FROM transactions WHERE user_id = $1';
  let params = [req.user.id];
  if (category) { query += ' AND category = $2'; params.push(category); }
  if (start_date) { query += ` AND transaction_date >= $${params.length + 1}`; params.push(start_date); }
  if (end_date) { query += ` AND transaction_date <= $${params.length + 1}`; params.push(end_date); }
  query += ' ORDER BY transaction_date DESC LIMIT $' + (params.length + 1);
  params.push(limit);
  const result = await db.query(query, params);
  res.json({ transactions: result.rows });
});

// Tag transaction (P2P or manual)
app.post('/api/transactions/:id/tag', authenticateToken, async (req, res) => {
  const { category } = req.body;
  const result = await db.query('UPDATE transactions SET user_category = $1, category = $1 WHERE id = $2 AND user_id = $3 RETURNING *', [category, req.params.id, req.user.id]);
  if (result.rows.length === 0) return res.status(404).json({ error: 'Transaction not found' });
  await awardCoins(req.user.id, 100, `Tagged transaction as ${category}`);
  await db.query('UPDATE users SET clarity_score = LEAST(1000, clarity_score + 10) WHERE id = $1', [req.user.id]);
  res.json({ success: true, transaction: result.rows[0], coins_awarded: 100 });
});

// Subscriptions
app.get('/api/subscriptions', authenticateToken, async (req, res) => {
  const result = await db.query('SELECT * FROM subscriptions WHERE user_id = $1 ORDER BY renewal_date ASC', [req.user.id]);
  res.json(result.rows);
});

app.post('/api/subscriptions', authenticateToken, async (req, res) => {
  const { merchant_name, amount, renewal_date } = req.body;
  const result = await db.query('INSERT INTO subscriptions (user_id, merchant_name, amount, renewal_date, last_used) VALUES ($1, $2, $3, $4, CURRENT_DATE) RETURNING *', [req.user.id, merchant_name, amount, renewal_date]);
  res.json({ success: true, subscription: result.rows[0] });
});

app.post('/api/subscriptions/:id/pause', authenticateToken, async (req, res) => {
  const sub = await db.query('SELECT merchant_name, amount FROM subscriptions WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
  if (sub.rows.length === 0) return res.status(404).json({ error: 'Not found' });
  await db.query('UPDATE subscriptions SET is_active = false WHERE id = $1', [req.params.id]);
  await awardCoins(req.user.id, 250, `Paused subscription: ${sub.rows[0].merchant_name}`);
  res.json({ success: true, message: `Paused ${sub.rows[0].merchant_name}, saved ₹${sub.rows[0].amount}/month`, coins_awarded: 250 });
});

// Weekly review - get untagged transactions
app.get('/api/review/weekly', authenticateToken, async (req, res) => {
  const result = await db.query('SELECT * FROM transactions WHERE user_id = $1 AND user_category IS NULL AND transaction_date >= CURRENT_DATE - INTERVAL \'7 days\'', [req.user.id]);
  res.json({ pending: result.rows, count: result.rows.length });
});

// Complete weekly review
app.post('/api/review/complete', authenticateToken, async (req, res) => {
  const pending = await db.query('SELECT COUNT(*) FROM transactions WHERE user_id = $1 AND user_category IS NULL', [req.user.id]);
  if (parseInt(pending.rows[0].count) > 0) return res.status(400).json({ error: 'Please tag all transactions first' });
  await db.query('UPDATE users SET streak = streak + 1, coins = coins + 50 WHERE id = $1', [req.user.id]);
  const user = await db.query('SELECT streak, coins FROM users WHERE id = $1', [req.user.id]);
  res.json({ success: true, streak: user.rows[0].streak, coins: user.rows[0].coins, coins_awarded: 50 });
});

// Budget goals
app.get('/api/budget', authenticateToken, async (req, res) => {
  const result = await db.query('SELECT * FROM budget_goals WHERE user_id = $1', [req.user.id]);
  res.json(result.rows);
});

app.post('/api/budget', authenticateToken, async (req, res) => {
  const { category, monthly_budget } = req.body;
  const currentMonth = new Date().toISOString().slice(0, 7) + '-01';
  const result = await db.query(
    'INSERT INTO budget_goals (user_id, category, monthly_budget, month_year) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, category, month_year) DO UPDATE SET monthly_budget = EXCLUDED.monthly_budget RETURNING *',
    [req.user.id, category, monthly_budget, currentMonth]
  );
  res.json({ success: true, budget: result.rows[0] });
});

// Coin balance and history
app.get('/api/coins', authenticateToken, async (req, res) => {
  const user = await db.query('SELECT coins FROM users WHERE id = $1', [req.user.id]);
  const history = await db.query('SELECT * FROM coin_transactions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20', [req.user.id]);
  res.json({ balance: user.rows[0].coins, history: history.rows });
});

app.post('/api/coins/redeem', authenticateToken, async (req, res) => {
  const { coins } = req.body;
  if (coins < 100) return res.status(400).json({ error: 'Minimum 100 coins to redeem' });
  const user = await db.query('SELECT coins FROM users WHERE id = $1', [req.user.id]);
  if (user.rows[0].coins < coins) return res.status(400).json({ error: 'Insufficient coins' });
  await db.query('UPDATE users SET coins = coins - $1 WHERE id = $2', [coins, req.user.id]);
  await db.query('INSERT INTO coin_transactions (user_id, amount, reason) VALUES ($1, $2, $3)', [req.user.id, -coins, `Redeemed ${coins} coins`]);
  const value = (coins / 1000).toFixed(2);
  res.json({ success: true, message: `Redeemed ${coins} coins for ₹${value}`, value });
});

// Voice Assistant
app.post('/api/voice', authenticateToken, async (req, res) => {
  const { command } = req.body;
  const lower = command.toLowerCase();
  let response = '';
  let data = null;
  
  if (lower.includes('spent') || lower.includes('spending')) {
    const spent = await db.query('SELECT COALESCE(SUM(amount),0) as total FROM transactions WHERE user_id = $1', [req.user.id]);
    response = `Your total spending is ₹${Math.round(spent.rows[0].total)}.`;
    data = { total_spent: spent.rows[0].total };
  } else if (lower.includes('subscription')) {
    const subs = await db.query('SELECT merchant_name, amount FROM subscriptions WHERE user_id = $1 AND is_active = true', [req.user.id]);
    response = `You have ${subs.rows.length} active subscriptions.`;
    data = { subscriptions: subs.rows };
  } else if (lower.includes('savings')) {
    response = `Keep up the good work with your savings!`;
  } else {
    response = `Try saying "Show my spending" or "List subscriptions"`;
  }
  
  await awardCoins(req.user.id, 5, 'Voice command used');
  res.json({ response, data, coins_awarded: 5 });
});

// Forecast / AI insight
app.get('/api/forecast', authenticateToken, async (req, res) => {
  const spent = await db.query('SELECT COALESCE(SUM(amount),0) as total FROM transactions WHERE user_id = $1', [req.user.id]);
  const prediction = spent.rows[0].total > 15000 ? 'You may exceed budget this month. Consider reducing dining out.' : 'You are on track for savings this month!';
  res.json({ current_spent: spent.rows[0].total, prediction, recommendation: prediction });
});

// Scheduled tasks
cron.schedule('0 2 * * *', async () => {
  console.log('Running leak detection...');
  await db.query(`
    UPDATE subscriptions SET leak_score = leak_score + 10 
    WHERE is_active = true AND last_used < CURRENT_DATE - INTERVAL '30 days'
  `);
});

// Start server
initDatabase().then(() => {
  app.listen(PORT, () => console.log(`🚀 Verdant Backend running on port ${PORT}`));
});

export default app;