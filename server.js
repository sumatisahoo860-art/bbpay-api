const express = require('express');
const app = express();
app.use(express.json());

const DB = "https://firebasedatabase.app";

app.get('/', (req, res) => {
  res.json({ status: "BB PAY B2B Gateway API Online" });
});

app.post('/api/v1/payout', async (req, res) => {
  const apiKey = req.headers['x-api-key'];
  const { merchant_order_id, amount, holder_name, account_number, ifsc, bank_name } = req.body;
  if (!apiKey || !amount || !account_number || !ifsc) return res.status(400).json({ error: "Missing required fields" });

  const mRes = await fetch(`${DB}/merchants.json`);
  const merchants = await mRes.json();
  const merchant = merchants ? Object.values(merchants).find(m => m.api_key === apiKey && m.active) : null;
  if (!merchant) return res.status(401).json({ error: "Invalid API Key" });

  const amt = parseFloat(amount);
  const rewPct = parseFloat(merchant.user_rew_pct || 3.5);
  const reward = parseFloat(((amt * rewPct) / 100).toFixed(2));
  const bbOrderId = "MCH_" + Date.now();

  await fetch(`${DB}/orders/${bbOrderId}.json`, {
    method: 'PUT',
    body: JSON.stringify({
      amount: amt,
      reward: reward,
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

  res.json({ success: true, bb_order_id: bbOrderId, status: "OPEN_FOR_P2P" });
});

app.post('/api/v1/payin', async (req, res) => {
  const apiKey = req.headers['x-api-key'];
  const { amount } = req.body;
  if (!apiKey || !amount) return res.status(400).json({ error: "Missing API Key or amount" });

  const [mRes, uRes] = await Promise.all([fetch(`${DB}/merchants.json`), fetch(`${DB}/users.json`)]);
  const merchants = await mRes.json();
  const users = await uRes.json();

  const merchant = merchants ? Object.values(merchants).find(m => m.api_key === apiKey && m.active) : null;
  if (!merchant) return res.status(401).json({ error: "Invalid API Key" });

  const amt = parseFloat(amount);
  const activeSellers = users ? Object.values(users).filter(u => !u.blocked && u.sell_active && u.upi && parseFloat(u.balance || 0) >= amt) : [];
  if (activeSellers.length === 0) return res.status(503).json({ error: "No active UPI liquidity available right now" });

  const chosen = activeSellers[Math.floor(Math.random() * activeSellers.length)];
  const upiUri = `upi://pay?pa=${chosen.upi}&pn=BBPAY&am=${amt.toFixed(2)}&cu=INR`;

  res.json({ success: true, upi_id: chosen.upi, upi_intent: upiUri, amount: amt });
});

app.listen(process.env.PORT || 3000, () => console.log("BB PAY Gateway API Running"));
