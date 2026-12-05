'use strict';

const crypto = require('node:crypto');
const { WebSocket, WebSocketServer } = require('ws');

const MARKET_SYMBOLS = new Set(['BTC-USD', 'EUR-USD', 'XAU-USD']);
const QUANTITY_SCALE = 100_000_000n;
const MAX_QUANTITY = 1_000_000n * QUANTITY_SCALE;
const DEFAULT_STARTING_BALANCE = '100000.00000000';
const AUTH_TIMEOUT_MS = 5000;

class PaperTradingError extends Error {
  constructor(message, status = 400, code = 'invalid_request') {
    super(message);
    this.name = 'PaperTradingError';
    this.status = status;
    this.code = code;
  }
}

function quantityUnits(quantity) {
  const [whole, fraction = ''] = quantity.split('.');
  return BigInt(whole) * QUANTITY_SCALE + BigInt(fraction.padEnd(8, '0'));
}

function parseQuantity(value) {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
  if (!/^(?:0|[1-9]\d{0,6})(?:\.\d{1,8})?$/.test(text)) {
    throw new PaperTradingError('Quantity must be a positive number with up to 8 decimal places.');
  }
  const [whole, fraction = ''] = text.split('.');
  const units = quantityUnits(text);
  if (units <= 0n || units > MAX_QUANTITY) {
    throw new PaperTradingError('Quantity must be greater than zero and no more than 1,000,000 units.');
  }
  return { value: `${whole}.${fraction.padEnd(8, '0')}`, units };
}

function validateOrder(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new PaperTradingError('Provide an order to place.');
  }
  const symbol = typeof body.symbol === 'string' ? body.symbol.trim().toUpperCase() : '';
  const side = typeof body.side === 'string' ? body.side.trim().toUpperCase() : '';
  if (!MARKET_SYMBOLS.has(symbol)) throw new PaperTradingError('Choose a supported market.');
  if (!['BUY', 'SELL'].includes(side)) throw new PaperTradingError('Order side must be buy or sell.');
  return { symbol, side, quantity: parseQuantity(body.quantity) };
}

function createPostgresStore(database) {
  let schemaPromise;

  async function ensureSchema() {
    if (!database) {
      throw new PaperTradingError('Paper trading storage is unavailable until PostgreSQL is configured.', 503, 'storage_unavailable');
    }
    if (!schemaPromise) {
      schemaPromise = database.query(`
        CREATE TABLE IF NOT EXISTS paper_accounts (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          cash_balance NUMERIC(24, 8) NOT NULL DEFAULT ${DEFAULT_STARTING_BALANCE},
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS paper_positions (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          symbol TEXT NOT NULL CHECK (symbol IN ('BTC-USD', 'EUR-USD', 'XAU-USD')),
          quantity NUMERIC(24, 8) NOT NULL CHECK (quantity > 0),
          average_entry_price NUMERIC(24, 8) NOT NULL CHECK (average_entry_price > 0),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (user_id, symbol)
        );
        CREATE TABLE IF NOT EXISTS paper_orders (
          id UUID PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          symbol TEXT NOT NULL CHECK (symbol IN ('BTC-USD', 'EUR-USD', 'XAU-USD')),
          side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
          quantity NUMERIC(24, 8) NOT NULL CHECK (quantity > 0),
          fill_price NUMERIC(24, 8) NOT NULL CHECK (fill_price > 0),
          notional NUMERIC(24, 8) NOT NULL CHECK (notional > 0),
          price_source TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS paper_orders_user_created ON paper_orders (user_id, created_at DESC);
      `).catch(error => {
        schemaPromise = null;
        throw error;
      });
    }
    await schemaPromise;
  }

  async function ensureAccount(userId, connection = database) {
    await connection.query('INSERT INTO paper_accounts (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId]);
  }

  async function getAccount(userId) {
    await ensureSchema();
    await ensureAccount(userId);
    const [account, positions, orders] = await Promise.all([
      database.query('SELECT cash_balance::text AS "cashBalance" FROM paper_accounts WHERE user_id = $1', [userId]),
      database.query('SELECT symbol, quantity::text AS quantity, average_entry_price::text AS "averageEntryPrice" FROM paper_positions WHERE user_id = $1 ORDER BY symbol', [userId]),
      database.query('SELECT id, symbol, side, quantity::text AS quantity, fill_price::text AS "fillPrice", notional::text, price_source AS "priceSource", created_at AS "createdAt" FROM paper_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [userId]),
    ]);
    if (!account.rowCount) throw new Error('Paper account was not created.');
    return {
      currency: 'USD',
      cashBalance: account.rows[0].cashBalance,
      positions: positions.rows,
      orders: orders.rows,
    };
  }

  async function executeOrder(userId, order, market) {
    await ensureSchema();
    const connection = await database.connect();
    let transactionOpen = false;
    try {
      await connection.query('BEGIN');
      transactionOpen = true;
      await ensureAccount(userId, connection);
      const account = await connection.query('SELECT cash_balance FROM paper_accounts WHERE user_id = $1 FOR UPDATE', [userId]);
      if (!account.rowCount) throw new Error('Paper account was not created.');

      const notionalResult = await connection.query(
        'SELECT round($1::numeric * $2::numeric, 8)::text AS notional',
        [order.quantity.value, market.price]
      );
      const notional = notionalResult.rows[0].notional;

      if (order.side === 'BUY') {
        const charged = await connection.query(
          'UPDATE paper_accounts SET cash_balance = cash_balance - $2::numeric WHERE user_id = $1 AND cash_balance >= $2::numeric RETURNING cash_balance',
          [userId, notional]
        );
        if (!charged.rowCount) throw new PaperTradingError('Not enough virtual cash for this order.', 409, 'insufficient_funds');
        await connection.query(`
          INSERT INTO paper_positions (user_id, symbol, quantity, average_entry_price)
          VALUES ($1, $2, $3::numeric, $4::numeric)
          ON CONFLICT (user_id, symbol) DO UPDATE SET
            average_entry_price = round(
              (paper_positions.quantity * paper_positions.average_entry_price
                + EXCLUDED.quantity * EXCLUDED.average_entry_price)
              / (paper_positions.quantity + EXCLUDED.quantity),
              8
            ),
            quantity = paper_positions.quantity + EXCLUDED.quantity,
            updated_at = NOW()
        `, [userId, order.symbol, order.quantity.value, market.price]);
      } else {
        const position = await connection.query(
          'SELECT quantity::text AS quantity FROM paper_positions WHERE user_id = $1 AND symbol = $2 FOR UPDATE',
          [userId, order.symbol]
        );
        if (!position.rowCount || quantityUnits(position.rows[0].quantity) < order.quantity.units) {
          throw new PaperTradingError('You do not have enough virtual units to sell.', 409, 'insufficient_position');
        }
        await connection.query(
          'UPDATE paper_accounts SET cash_balance = cash_balance + $2::numeric WHERE user_id = $1',
          [userId, notional]
        );
        await connection.query(
          'UPDATE paper_positions SET quantity = quantity - $3::numeric, updated_at = NOW() WHERE user_id = $1 AND symbol = $2',
          [userId, order.symbol, order.quantity.value]
        );
        await connection.query(
          'DELETE FROM paper_positions WHERE user_id = $1 AND symbol = $2 AND quantity = 0',
          [userId, order.symbol]
        );
      }

      const inserted = await connection.query(
        'INSERT INTO paper_orders (id, user_id, symbol, side, quantity, fill_price, notional, price_source) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, symbol, side, quantity::text AS quantity, fill_price::text AS "fillPrice", notional::text, price_source AS "priceSource", created_at AS "createdAt"',
        [crypto.randomUUID(), userId, order.symbol, order.side, order.quantity.value, market.price, notional, market.source]
      );
      await connection.query('COMMIT');
      transactionOpen = false;
      return inserted.rows[0];
    } catch (error) {
      if (transactionOpen) {
        try {
          await connection.query('ROLLBACK');
        } catch (rollbackError) {
          console.error('Paper order rollback failed:', rollbackError.message);
        }
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  return { ensureSchema, getAccount, executeOrder };
}

function installPaperTrading(app, { database, jwt, jwtSecret, server, marketFeed, store, authTimeoutMs = AUTH_TIMEOUT_MS }) {
  const storage = store || createPostgresStore(database);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const authenticatedClients = new WeakSet();
  let closed = false;

  function authenticateRequest(req, res, next) {
    const match = /^Bearer\s+([^\s]+)$/i.exec(req.get('Authorization') || '');
    if (!match) return res.status(401).json({ message: 'Please sign in to use paper trading.' });
    try {
      const user = jwt.verify(match[1], jwtSecret);
      if (!user || typeof user !== 'object' || typeof user.id !== 'string' || !user.id) {
        return res.status(401).json({ message: 'Please sign in again to use paper trading.' });
      }
      req.paperUser = { id: user.id };
      return next();
    } catch {
      return res.status(401).json({ message: 'Please sign in again to use paper trading.' });
    }
  }

  function handleRequestError(res, error, fallback) {
    if (error instanceof PaperTradingError) {
      return res.status(error.status).json({ message: error.message, code: error.code });
    }
    console.error('Paper trading request failed:', error.message);
    return res.status(500).json({ message: fallback });
  }

  app.get('/api/paper/markets', authenticateRequest, (req, res) => {
    return res.json({ markets: marketFeed.getSnapshot() });
  });

  app.get('/api/paper/account', authenticateRequest, async (req, res) => {
    try {
      return res.json(await storage.getAccount(req.paperUser.id));
    } catch (error) {
      return handleRequestError(res, error, 'Unable to load your paper account.');
    }
  });

  app.post('/api/paper/orders', authenticateRequest, async (req, res) => {
    let order;
    try {
      order = validateOrder(req.body);
      const market = marketFeed.getPrice(order.symbol);
      if (!market) {
        throw new PaperTradingError('Market price is unavailable or stale. Try again when data is current.', 503, 'market_unavailable');
      }
      const filledOrder = await storage.executeOrder(req.paperUser.id, order, market);
      return res.status(201).json({
        order: filledOrder,
        account: await storage.getAccount(req.paperUser.id),
      });
    } catch (error) {
      return handleRequestError(res, error, 'Unable to place your paper order.');
    }
  });

  function onUpgrade(req, socket, head) {
    const pathname = (req.url || '').split('?')[0];
    if (pathname !== '/api/paper/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, client => wss.emit('connection', client, req));
  }

  wss.on('connection', client => {
    let authenticated = false;
    const authTimer = setTimeout(() => client.close(4401, 'Authentication required'), authTimeoutMs);
    authTimer.unref?.();
    client.send(JSON.stringify({ type: 'auth_required' }));
    client.on('close', () => clearTimeout(authTimer));
    client.on('error', error => console.error('Paper trading WebSocket error:', error.message));
    client.on('message', rawMessage => {
      let message;
      try {
        message = JSON.parse(rawMessage.toString());
      } catch {
        client.close(4400, 'Invalid message');
        return;
      }
      if (!authenticated) {
        if (message.type !== 'authenticate' || typeof message.token !== 'string') {
          client.close(4401, 'Authentication required');
          return;
        }
        try {
          const user = jwt.verify(message.token, jwtSecret);
          if (!user || typeof user !== 'object' || typeof user.id !== 'string' || !user.id) {
            client.close(4401, 'Authentication required');
            return;
          }
          authenticated = true;
          authenticatedClients.add(client);
          clearTimeout(authTimer);
          client.send(JSON.stringify({ type: 'market_snapshot', markets: marketFeed.getSnapshot() }));
        } catch {
          client.close(4401, 'Authentication required');
        }
        return;
      }
      if (message.type === 'ping') client.send(JSON.stringify({ type: 'pong' }));
    });
  });

  const broadcastMarketUpdate = market => {
    const message = JSON.stringify({ type: 'market_update', market });
    for (const client of wss.clients) {
      if (authenticatedClients.has(client) && client.readyState === WebSocket.OPEN) client.send(message);
    }
  };

  server.on('upgrade', onUpgrade);
  marketFeed.on('update', broadcastMarketUpdate);

  return {
    close() {
      if (closed) return;
      closed = true;
      server.off('upgrade', onUpgrade);
      marketFeed.off('update', broadcastMarketUpdate);
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
    wss,
  };
}

module.exports = {
  installPaperTrading,
  createPostgresStore,
  PaperTradingError,
  parseQuantity,
  validateOrder,
  MARKET_SYMBOLS,
  DEFAULT_STARTING_BALANCE,
};
