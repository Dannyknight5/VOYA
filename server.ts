import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const app = express();
const port = Number(process.env.PORT || 3001);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

interface Transaction {
  reference: string;
  amountKobo: number;
  currency: 566;
  status: 'pending' | 'successful' | 'failed';
  createdAt: string;
  updatedAt: string;
}

const transactions = new Map<string, Transaction>();
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map((v) => v.trim()).filter(Boolean);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (allowedOrigins.length) {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'voya-api' });
});

app.post('/api/payments/initialize', (req: Request, res: Response) => {
  const { txnRef, customerName, customerEmail } = req.body ?? {};
  if (!txnRef || typeof txnRef !== 'string' || !/^VOYA-[A-Z0-9-]+$/.test(txnRef)) {
    return res.status(400).json({ error: 'A valid transaction reference is required.' });
  }
  if (!customerName || typeof customerName !== 'string') {
    return res.status(400).json({ error: 'Customer name is required.' });
  }
  if (!customerEmail || typeof customerEmail !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
    return res.status(400).json({ error: 'A valid customer email is required.' });
  }

  const merchantCode = process.env.INTERSWITCH_MERCHANT_CODE;
  const payItemId = process.env.INTERSWITCH_PAY_ITEM_ID;
  if (!merchantCode || !payItemId) {
    return res.status(503).json({
      error: 'Payment gateway is not configured on the server.',
    });
  }

  const amountKobo = Number(process.env.VOYA_FARE_AMOUNT_KOBO || '1000');
  if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) {
    return res.status(500).json({ error: 'Invalid server fare configuration.' });
  }

  const now = new Date().toISOString();
  transactions.set(txnRef, {
    reference: txnRef,
    amountKobo,
    currency: 566,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  });

  const mode = (process.env.INTERSWITCH_MODE || 'TEST').toUpperCase();
  res.json({
    merchantCode,
    payItemId,
    txnRef,
    amountKobo,
    currency: 566,
    customerName,
    customerEmail,
    mode: mode === 'LIVE' ? 'LIVE' : 'TEST',
    siteRedirectUrl: `${process.env.APP_URL || 'http://localhost:3000'}/`,
  });
});

app.post('/api/payments/verify', async (req: Request, res: Response) => {
  const { txnRef, callback } = req.body ?? {};
  if (!txnRef || typeof txnRef !== 'string') {
    return res.status(400).json({ error: 'Transaction reference is required.' });
  }

  const transaction = transactions.get(txnRef);
  if (!transaction) {
    return res.status(404).json({ error: 'Unknown transaction.' });
  }

  const mode = (process.env.INTERSWITCH_MODE || 'TEST').toUpperCase();
  if (mode === 'TEST' && process.env.INTERSWITCH_TEST_UNVERIFIED === 'true') {
    const successful = callback?.status === 'success' || callback?.responseCode === '00';
    if (!successful) {
      transaction.status = 'failed';
      transaction.updatedAt = new Date().toISOString();
      return res.status(402).json({ error: 'Payment was not successful.' });
    }
    transaction.status = 'successful';
    transaction.updatedAt = new Date().toISOString();
    return res.json({ status: 'success', reference: txnRef, amountKobo: transaction.amountKobo });
  }

  const verifyUrl = process.env.INTERSWITCH_VERIFY_URL;
  const clientId = process.env.INTERSWITCH_CLIENT_ID;
  const secretKey = process.env.INTERSWITCH_SECRET_KEY;
  const passportUrl = process.env.INTERSWITCH_PASSPORT_URL;
  if (!verifyUrl || !clientId || !secretKey || !passportUrl) {
    return res.status(503).json({ error: 'Server-side payment verification is not configured.' });
  }

  try {
    const basicCredentials = Buffer.from(`${clientId}:${secretKey}`).toString('base64');
    const tokenResponse = await fetch(passportUrl, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicCredentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({ grant_type: 'client_credentials' }),
    });
    if (!tokenResponse.ok) throw new Error(`OAuth provider returned ${tokenResponse.status}`);

    const tokenData = await tokenResponse.json() as { access_token?: string };
    if (!tokenData.access_token) throw new Error('OAuth provider did not return an access token');

    const resolvedUrl = verifyUrl
      .replace('{merchantCode}', encodeURIComponent(process.env.INTERSWITCH_MERCHANT_CODE || ''))
      .replace('{txnRef}', encodeURIComponent(txnRef))
      .replace('{amountKobo}', String(transaction.amountKobo));

    const response = await fetch(resolvedUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: 'application/json',
      },
    });
    if (!response.ok) throw new Error(`Verification provider returned ${response.status}`);

    const data = await response.json() as {
      status?: string;
      Status?: string;
      responseCode?: string;
      ResponseCode?: string;
      amount?: number;
      Amount?: number;
      currency?: number;
      MerchantReference?: string;
      transactionReference?: string;
    };
    const responseCode = data.responseCode ?? data.ResponseCode;
    const amount = data.amount ?? data.Amount;
    const merchantReference = data.MerchantReference ?? data.transactionReference;
    const successful = responseCode === '00' &&
      (!amount || amount === transaction.amountKobo) &&
      (!data.currency || data.currency === 566) &&
      (!merchantReference || merchantReference === txnRef);

    if (!successful) {
      transaction.status = 'failed';
      transaction.updatedAt = new Date().toISOString();
      return res.status(402).json({ error: 'Payment verification failed.' });
    }

    transaction.status = 'successful';
    transaction.updatedAt = new Date().toISOString();
    return res.json({ status: 'success', reference: txnRef, amountKobo: transaction.amountKobo });
  } catch (error) {
    console.error('Payment verification failed:', error);
    return res.status(502).json({ error: 'Unable to verify payment with the provider.' });
  }
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

const distDir = path.resolve(__dirname, 'dist');
app.use(express.static(distDir));
app.get('*', (_req, res) => {
  res.sendFile(path.join(distDir, 'index.html'), (error) => {
    if (error) res.status(404).end();
  });
});

app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error(error);
  res.status(500).json({ error: 'Internal server error.' });
});

app.listen(port, '0.0.0.0', () => {
  console.log(`VOYA server listening on http://0.0.0.0:${port}`);
});
