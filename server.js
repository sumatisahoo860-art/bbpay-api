const express = require('express');
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, x-api-key");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

const dbParts = ["https:", "", "bb-pay-be48b-default-rtdb.asia-southeast1.firebasedatabase", "app"];
const DB = dbParts[0] + "//" + dbParts[2] + "." + dbParts[3];

app.get('/', (req, res) => {
  res.json({ status: "BB PAY B2B Gateway API Online", version: "2.0" });
});

// 1. MERCHANT WITHDRAW -> BB PAY BUY MARKET
app.post('/api/v1/payout', async (req, res) => {
  try {
    const apiKey = req.headers['x-api-key'];
    const { merchant_order_id, amount, holder_name, account_number, ifsc, bank_name } = req.body;
    if (!apiKey || !amount || !account_number || !ifsc) return res.status(400).json({ error: "Missing required fields" });

    const mRes = await fetch(`${DB}/merchants.json`);
    const merchants = await mRes.json();
    const merchant = merchants ? Object.values(merchants).find(m => m.api_key === apiKey && m.active) : null;
    if (!merchant) return res.status(401).json({ error: "Invalid API Key" });

    const amt = parseFloat(amount);
    const rewPct = parseFloat(merchant.user_rew_pct || 3.5);
    const mchCommPct = parseFloat(merchant.comm_pct || 6.0);
    const reward = parseFloat(((amt * rewPct) / 100).toFixed(2));
    const adminProfit = parseFloat(((amt * (mchCommPct - rewPct)) / 100).toFixed(2));
    const bbOrderId = "MCH_" + Date.now();

    await fetch(`${DB}/orders/${bbOrderId}.json`, {
      method: 'PUT',
      body: JSON.stringify({
        amount: amt,
        reward: reward,
        admin_profit: adminProfit,
        status: "open",
        pay_mode: "bank",
        b_holder: holder_name || "Customer",
        b_acc: account_number,
        b_ifsc: ifsc.toUpperCase(),
        b_bank: bank_name || "Bank",
        mch_id: merchant.id,
        mch_order_id: merchant_order_id || bbOrderId,
        callback_url: merchant.webhook || ""
      })
    });

    res.json({ success: true, bb_order_id: bbOrderId, status: "OPEN_FOR_P2P", net_profit: adminProfit });
  } catch (e) {
    res.status(500).json({ error: "Server Error" });
  }
});

// 2. MERCHANT DEPOSIT -> BB PAY SELLER UPI (LOCKS SELLER BALANCE)
app.post('/api/v1/payin', async (req, res) => {
  try {
    const apiKey = req.headers['x-api-key'];
    const { merchant_order_id, amount } = req.body;
    if (!apiKey || !amount) return res.status(400).json({ error: "Missing API Key or amount" });

    const [mRes, uRes] = await Promise.all([fetch(`${DB}/merchants.json`), fetch(`${DB}/users.json`)]);
    const merchants = await mRes.json();
    const users = await uRes.json();

    const merchant = merchants ? Object.values(merchants).find(m => m.api_key === apiKey && m.active) : null;
    if (!merchant) return res.status(401).json({ error: "Invalid API Key" });

    const amt = parseFloat(amount);
    const activeSellers = users ? Object.values(users).filter(u => !u.blocked && u.sell_active && u.upi && parseFloat(u.balance || 0) >= amt) : [];
    if (activeSellers.length === 0) return res.status(503).json({ error: "No active UPI liquidity available" });

    const chosen = activeSellers[Math.floor(Math.random() * activeSellers.length)];
    const payinId = "PAYIN_" + Date.now();
    const upiUri = `upi://pay?pa=${chosen.upi}&pn=BBPAY&am=${amt.toFixed(2)}&cu=INR`;

    await fetch(`${DB}/sells/${payinId}.json`, {
      method: 'PUT',
      body: JSON.stringify({
        user_phone: chosen.phone,
        user_uid: chosen.uid,
        upi: chosen.upi,
        amount: amt,
        mch_id: merchant.id,
        mch_order_id: merchant_order_id || payinId,
        status: "pending_merchant_confirm",
        time: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) 
      })
    });

    res.json({ success: true, payin_id: payinId, upi_id: chosen.upi, upi_intent: upiUri, amount: amt });
  } catch (e) {
    res.status(500).json({ error: "Server Error" });
  }
});

// 3. CONFIRM PAYIN -> DEDUCT SELLER TOKEN & LOG 6% COMMISSION
app.post('/api/v1/payin/confirm', async (req, res) => {
  try {
    const apiKey = req.headers['x-api-key'];
    const { payin_id, utr } = req.body;
    if (!apiKey || !payin_id) return res.status(400).json({ error: "Missing payin_id" });

    const sRes = await fetch(`${DB}/sells/${payin_id}.json`);
    const sell = await sRes.json();
    if (!sell || sell.status === "paid") return res.status(400).json({ error: "Invalid or already confirmed" });

    const uRes = await fetch(`${DB}/users/${sell.user_phone}.json`);
    const user = await uRes.json();
    const newBal = Math.max(0, parseFloat(user.balance || 0) - parseFloat(sell.amount));

    await Promise.all([
      fetch(`${DB}/users/${sell.user_phone}/balance.json`, { method: 'PUT', body: JSON.stringify(newBal) }),
      fetch(`${DB}/sells/${payin_id}.json`, { method: 'PATCH', body: JSON.stringify({ status: "paid", utr: utr || "" }) })
    ]);

    res.json({ success: true, status: "CONFIRMED", deducted_token: sell.amount });
  } catch (e) {
    res.status(500).json({ error: "Server Error" });
  }
});

// 4. NOTIFY MERCHANT WEBHOOK WHEN PAYOUT APPROVED
app.post('/api/v1/notify-merchant', async (req, res) => {
  try {
    const { callback_url, merchant_order_id, status, utr, amount } = req.body;
    if (!callback_url) return res.json({ skipped: true });
    await fetch(callback_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ merchant_order_id, status, utr, amount })
    });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Callback failed" });
  }
});

app.listen(process.env.PORT || 3000, () => console.log("BB PAY Gateway API v2.0 Running"));
