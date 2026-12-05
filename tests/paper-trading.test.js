'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter, once } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');
const { MarketFeed } = require('../market-feed');
const { installPaperTrading, parseQuantity, validateOrder } = require('../paper-trading');

const jwtSecret = 'paper-trading-test-secret';

function createStore() {
  const calls = [];
  return {
    calls,
    async getAccount(userId) {
      return {
        currency: 'USD',
        cashBalance: '100000.00000000',
        positions: [],
        orders: [],
        userId,
      };
    },
    async executeOrder(userId, order, market) {
      calls.push({ userId, order, market });
      return {
        id: 'test-order',
        symbol: order.symbol,
        side: order.side,
        quantity: order.quantity.value,
        fillPrice: market.price,
        notional: '600.00000000',
        priceSource: market.source,
        createdAt: new Date().toISOString(),
      };
    },
  };
}

async function createHarness(t, { publishBitcoinPrice = true } = {}) {
  const app = express();
  app.use(express.json());
  const server = http.createServer(app);
  const marketFeed = new MarketFeed({ random: () => 0.5 });
  if (publishBitcoinPrice) marketFeed.publish('BTC-USD', '60000', 'Coinbase public feed');
  const store = createStore();
  const paperTrading = installPaperTrading(app, {
    database: null,
    jwt,
    jwtSecret,
    server,
    marketFeed,
    store,
    authTimeoutMs: 100,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const token = jwt.sign({ id: 'user-123' }, jwtSecret, { expiresIn: '1h' });

  t.after(async () => {
    paperTrading.close();
    if (server.listening) await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  });

  return { baseUrl, token, server, marketFeed, store };
}

test('quantity and market-order validation rejects invalid values', () => {
  assert.equal(parseQuantity('0.25').value, '0.25000000');
  assert.throws(() => parseQuantity('0'), /greater than zero/);
  assert.throws(() => parseQuantity('1e3'), /positive number/);
  assert.throws(() => parseQuantity('1.123456789'), /positive number/);
  assert.throws(() => validateOrder({ symbol: 'AAPL', side: 'BUY', quantity: '1' }), /supported market/);
  assert.throws(() => validateOrder({ symbol: 'BTC-USD', side: 'LIMIT', quantity: '1' }), /buy or sell/);
});

test('paper account and order routes require a valid signed-in token', async t => {
  const { baseUrl, token, store } = await createHarness(t);
  const unauthorized = await fetch(`${baseUrl}/api/paper/account`);
  assert.equal(unauthorized.status, 401);

  const invalid = await fetch(`${baseUrl}/api/paper/account`, {
    headers: { Authorization: `Bearer ${jwt.sign({ id: 'user-123' }, 'wrong-secret')}` },
  });
  assert.equal(invalid.status, 401);

  const account = await fetch(`${baseUrl}/api/paper/account`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(account.status, 200);
  assert.equal((await account.json()).cashBalance, '100000.00000000');

  const response = await fetch(`${baseUrl}/api/paper/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol: 'BTC-USD', side: 'buy', quantity: '0.01' }),
  });
  assert.equal(response.status, 201);
  const data = await response.json();
  assert.equal(data.order.fillPrice, '60000.00000000');
  assert.equal(data.order.priceSource, 'Coinbase public feed');
  assert.equal(store.calls.length, 1);
  assert.equal(store.calls[0].userId, 'user-123');
});

test('paper orders fail closed when live market data is unavailable', async t => {
  const { baseUrl, token, store } = await createHarness(t, { publishBitcoinPrice: false });
  const response = await fetch(`${baseUrl}/api/paper/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol: 'BTC-USD', side: 'BUY', quantity: '0.01' }),
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'market_unavailable');
  assert.equal(store.calls.length, 0);
});

test('market WebSocket authenticates before sending snapshots or price updates', async t => {
  const { baseUrl, token, marketFeed } = await createHarness(t);
  const wsUrl = baseUrl.replace(/^http/, 'ws') + '/api/paper/ws';
  const anonymous = new WebSocket(wsUrl);
  const anonymousClosed = once(anonymous, 'close');
  await once(anonymous, 'open');
  const [closeCode] = await anonymousClosed;
  assert.equal(closeCode, 4401);

  const client = new WebSocket(wsUrl);
  const authRequiredMessage = once(client, 'message');
  await once(client, 'open');
  const [authRequired] = await authRequiredMessage;
  assert.equal(JSON.parse(authRequired.toString()).type, 'auth_required');
  const snapshotMessage = once(client, 'message');
  client.send(JSON.stringify({ type: 'authenticate', token }));
  const [snapshot] = await snapshotMessage;
  assert.equal(JSON.parse(snapshot.toString()).type, 'market_snapshot');

  const updateMessage = once(client, 'message');
  marketFeed.publish('EUR-USD', '1.081', 'Simulated demo');
  const [update] = await updateMessage;
  const payload = JSON.parse(update.toString());
  assert.equal(payload.type, 'market_update');
  assert.equal(payload.market.source, 'Simulated demo');
  const clientClosed = once(client, 'close');
  client.close();
  await clientClosed;
});

test('Coinbase messages update only the supported live symbol', () => {
  const feed = new MarketFeed();
  assert.equal(feed.handleCoinbaseMessage(JSON.stringify({
    type: 'ticker', product_id: 'BTC-USD', price: '61234.56',
  })), true);
  assert.equal(feed.getPrice('BTC-USD').price, '61234.56000000');
  assert.equal(feed.handleCoinbaseMessage(JSON.stringify({
    type: 'ticker', product_id: 'ETH-USD', price: '3000',
  })), false);
  assert.equal(feed.getPrice('ETH-USD'), null);
});

test('Twelve Data subscribes to supported markets and publishes valid prices', () => {
  class MockWebSocket extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.sent = [];
    }

    send(message) {
      this.sent.push(JSON.parse(message));
    }

    close() {
      this.emit('close');
    }
  }

  const feed = new MarketFeed({ WebSocketImpl: MockWebSocket, twelveDataApiKey: 'test-key' });
  const updates = [];
  feed.on('update', market => updates.push(market));
  assert.equal(feed.getPrice('EUR-USD'), null);
  assert.equal(feed.getPrice('XAU-USD'), null);
  feed.start();
  const connection = feed.connection;
  assert.equal(new URL(connection.url).searchParams.get('apikey'), 'test-key');
  connection.emit('open');
  assert.deepEqual(connection.sent, [{
    action: 'subscribe',
    params: { symbols: 'BTC/USD,EUR/USD,XAU/USD' },
  }]);

  assert.equal(feed.handleTwelveDataMessage(JSON.stringify({
    event: 'price', symbol: 'EUR/USD', price: '1.0842',
  })), true);
  assert.equal(feed.getPrice('EUR-USD').price, '1.08420000');
  assert.equal(feed.getPrice('EUR-USD').source, 'Twelve Data');
  assert.equal(updates[0].symbol, 'EUR-USD');
  assert.equal(feed.handleTwelveDataMessage(JSON.stringify({
    event: 'price', symbol: 'USD/JPY', price: '150.25',
  })), false);
  assert.equal(feed.handleTwelveDataMessage(JSON.stringify({
    event: 'price', symbol: 'BTC/USD', price: 'not-a-price',
  })), false);
  feed.stop();
});
