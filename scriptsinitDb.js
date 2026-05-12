import pkg from 'pg';
import dotenv from 'dotenv';
import bcrypt from 'bcrypt';

dotenv.config();
const { Pool } = pkg;

async function initDatabase() {
  const db = new Pool({
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'password',
    host: process.env.DB_HOST || 'localhost',
    database: process.env.DB_NAME || 'verdant',
  });

  await db.query(`
    DROP TABLE IF EXISTS coin_transactions, budget_goals, subscriptions, transactions, users CASCADE;
    
    CREATE TABLE users (
      id SERIAL PRIMARY KEY, phone VARCHAR(15) UNIQUE NOT NULL, email VARCHAR(255),
      password_hash TEXT NOT NULL, name VARCHAR(100), coins INTEGER DEFAULT 500,
      streak INTEGER DEFAULT 0, clarity_score INTEGER DEFAULT 500,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, last_active TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    
    CREATE TABLE transactions (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id),
      merchant_name VARCHAR(255), amount DECIMAL(10,2), category VARCHAR(50),
      transaction_date DATE, enriched_data JSONB, user_category VARCHAR(50),
      is_auto_tagged BOOLEAN DEFAULT false, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    
    CREATE TABLE subscriptions (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id),
      merchant_name VARCHAR(255), amount DECIMAL(10,2), renewal_date DATE,
      last_used DATE, is_active BOOLEAN DEFAULT true, leak_score INTEGER DEFAULT 0
    );
    
    CREATE TABLE coin_transactions (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id),
      amount INTEGER, reason VARCHAR(255), created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    
    CREATE TABLE budget_goals (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id),
      category VARCHAR(50), monthly_budget DECIMAL(10,2), spent_so_far DECIMAL(10,2) DEFAULT 0,
      month_year DATE, UNIQUE(user_id, category, month_year)
    );
  `);

  const hashedPassword = await bcrypt.hash('demo123', 10);
  const result = await db.query(
    'INSERT INTO users (phone, email, name, password_hash, coins, streak, clarity_score) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (phone) DO NOTHING RETURNING id',
    ['9999999999', 'demo@verdant.com', 'Demo User', hashedPassword, 1250, 9, 814]
  );
  
  if (result.rows.length > 0) {
    const userId = result.rows[0].id;
    await db.query(`
      INSERT INTO transactions (user_id, merchant_name, amount, category, transaction_date, is_auto_tagged) VALUES
      (${userId}, 'Blue Tokai Coffee', 220, 'Leisure', '2026-05-12', true),
      (${userId}, 'Swiggy', 460, 'Food', '2026-05-11', true),
      (${userId}, 'Rahul Verma (UPI)', 1500, NULL, '2026-05-10', false),
      (${userId}, 'Netflix', 649, 'Subscription', '2026-05-09', true),
      (${userId}, 'Zepto', 590, 'Groceries', '2026-05-08', true);
      
      INSERT INTO subscriptions (user_id, merchant_name, amount, renewal_date, last_used, is_active) VALUES
      (${userId}, 'Netflix', 649, '2026-05-25', '2026-04-14', true),
      (${userId}, 'Spotify', 119, '2026-06-01', '2026-05-10', true),
      (${userId}, 'Amazon Prime', 299, '2026-07-15', '2026-04-20', true);
      
      INSERT INTO coin_transactions (user_id, amount, reason) VALUES
      (${userId}, 200, 'Bank linked'), (${userId}, 100, 'P2P tagged');
    `);
  }
  
  console.log('✅ Database seeded with demo user');
  console.log('📱 Demo login: 9999999999 / demo123');
  await db.end();
}

initDatabase().catch(console.error);