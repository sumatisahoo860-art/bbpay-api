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
  res.json({ status: "BB PAY B2B Gateway API Online", version: "2.1-Strict" });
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
    if (merchant.api_mode === 'sell_only') return res.status(403).json({ error: "Merchant is set to Selling Only mode" });
    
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

// 2. MERCHANT DEPOSIT -> STRICTLY ACTIVE & SELL-ALLOWED WALLET ONLY
app.post('/api/v1/payin', async (req, res) => {
  try {
    const apiKey = req.headers['x-api-key'];
    const { merchant_order_id, amount } = req.body;
    if (!apiKey || !amount) return res.status(400).json({ error: "Missing API Key or amount" });

    const [mRes, uRes, sRes, sellsRes] = await Promise.all([
      fetch(`${DB}/merchants.json`),
      fetch(`${DB}/users.json`),
      fetch(`${DB}/settings.json`),
      fetch(`${DB}/sells.json`)
    ]);
    const merchants = await mRes.json();
    const users = await uRes.json();
    const settings = (await sRes.json()) || {};
    const allSells = (await sellsRes.json()) || {};
    const toolModes = settings.wallet_tools || {};

    const merchant = merchants ? Object.values(merchants).find(m => m.api_key === apiKey && m.active) : null;
    if (!merchant) return res.status(401).json({ error: "Invalid API Key" });
    if (merchant.api_mode === 'withdraw_only') return res.status(403).json({ error: "Merchant is set to Withdraw Only mode" });
    
    const amt = parseFloat(amount);
    const eligibleWallets = [];

    if (users) {
      Object.values(users).forEach(u => {
        if (!u || u.blocked || !u.sell_active) return;
        let lockedAmt = 0;
        Object.values(allSells).forEach(s => {
          if (s && String(s.user_phone) === String(u.phone) && s.status !== 'paid' && s.status !== 'rejected' && s.status !== 'released') {
            lockedAmt += parseFloat(s.amount || 0);
          }
        });
        const availBal = parseFloat(u.balance || 0) - lockedAmt;
        if (availBal < amt) return;
        if (Array.isArray(u.wallets)) {
          u.wallets.forEach(w => {
            const mode = toolModes[w.provider] || 'both';
            if (w && w.active === true && mode !== 'buy' && mode !== 'closed' && w.upi) {
              eligibleWallets.push({ user: u, upi: w.upi, provider: w.provider });
            }
          });
        }
      });
    }
    

    if (eligibleWallets.length === 0) {
      return res.status(503).json({ error: "No active Sell UPI liquidity available right now" });
    }

    const chosenSlot = eligibleWallets[Math.floor(Math.random() * eligibleWallets.length)];
    const chosen = chosenSlot.user;
    const payinId = "PAYIN_" + Date.now();
    const upiUri = `upi://pay?pa=${chosenSlot.upi}&pn=BBPAY&am=${amt.toFixed(2)}&cu=INR`;

    await fetch(`${DB}/sells/${payinId}.json`, {
      method: 'PUT',
      body: JSON.stringify({
        user_phone: chosen.phone,
        user_uid: chosen.uid,
        upi: chosenSlot.upi,
        provider: chosenSlot.provider,
        amount: amt,
        mch_id: merchant.id,
        mch_order_id: merchant_order_id || payinId,
        status: "pending_merchant_confirm",
        time: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
      })
    });

    res.json({ success: true, payin_id: payinId, upi_id: chosenSlot.upi, upi_intent: upiUri, amount: amt });
  } catch (e) {
    res.status(500).json({ error: "Server Error" });
  }
});

// 3. CONFIRM PAYIN -> PLUG & PLAY VPS AUTO-VERIFY OR SAFE MANUAL APPROVAL
app.post('/api/v1/payin/confirm', async (req, res) => {
  try {
    const apiKey = req.headers['x-api-key'];
    const { payin_id, utr } = req.body;
    if (!apiKey || !payin_id || !utr) return res.status(400).json({ error: "Missing payin_id or UTR" });

    const [sRes, cfgRes] = await Promise.all([
      fetch(`${DB}/sells/${payin_id}.json`),
      fetch(`${DB}/settings.json`)
    ]);
    const sell = await sRes.json();
    const settings = (await cfgRes.json()) || {};
    const vpsUrl = String(settings.vps_url || '').trim();

    if (!sell || sell.status === "paid") return res.status(400).json({ error: "Invalid or already confirmed" });

    // If VPS URL is NOT configured yet -> Hold safely in pending_approval (Blocks Fake UTRs)
    if (!vpsUrl) {
      await fetch(`${DB}/sells/${payin_id}.json`, {
        method: 'PATCH',
        body: JSON.stringify({ status: "pending_approval", utr: String(utr).trim() })
      });
      return res.json({ success: true, status: "PENDING_APPROVAL", message: "UTR submitted! Waiting for Admin/VPS verification." });
    }

    // If VPS URL IS configured -> Check Seller Wallet CREDIT Statement automatically
    const stRes = await fetch(`${DB}/wallet_statements/${sell.user_phone}.json`);
    const stmts = (await stRes.json()) || {};
    const tx = Object.values(stmts).find(t => String(t.utr).trim() === String(utr).trim() && t.type === 'CREDIT');

    if (!tx || Number(tx.amount) !== Number(sell.amount)) {
      await fetch(`${DB}/sells/${payin_id}.json`, {
        method: 'PATCH',
        body: JSON.stringify({ status: "failed", utr: String(utr).trim(), fail_reason: "Invalid UTR or Amount mismatch" })
      });
      return res.status(400).json({ success: false, status: "FAILED", error: "UTR not verified in seller wallet!" });
    }

    const uRes = await fetch(`${DB}/users/${sell.user_phone}.json`);
    const user = await uRes.json();
    const newBal = Math.max(0, parseFloat(user.balance || 0) - parseFloat(sell.amount));

    await Promise.all([
      fetch(`${DB}/users/${sell.user_phone}/balance.json`, { method: 'PUT', body: JSON.stringify(newBal) }),
      fetch(`${DB}/sells/${payin_id}.json`, { method: 'PATCH', body: JSON.stringify({ status: "paid", utr: String(utr).trim() }) })
    ]);

    res.json({ success: true, status: "CONFIRMED", deducted_token: sell.amount });
  } catch (e) {
    res.status(500).json({ error: "Server Error" });
  }
});

// 4. NOTIFY MERCHANT WEBHOOK WHEN PAYOUT APPROVED (AUTO / MANUAL SWITCH)
app.post('/api/v1/notify-merchant', async (req, res) => {
  try {
    const { callback_url, merchant_order_id, status, utr, amount, order_id, force_manual } = req.body;
    if (!callback_url) return res.json({ skipped: true });

    const cfgRes = await fetch(`${DB}/settings/payout_callback_mode.json`);
    const cbMode = (await cfgRes.json()) || "auto";

    if (cbMode === "manual" && !force_manual) {
      if (order_id) {
        await fetch(`${DB}/orders/${order_id}.json`, {
          method: 'PATCH',
          body: JSON.stringify({
            callback_status: "pending",
            pending_cb_payload: { callback_url, merchant_order_id, status, utr, amount, order_id }
          })
        });
      }
      return res.json({ success: true, queued_manual: true });
    }

    await fetch(callback_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ merchant_order_id, status, utr, amount })
    });

    if (order_id) {
      await fetch(`${DB}/orders/${order_id}.json`, {
        method: 'PATCH',
        body: JSON.stringify({ callback_status: "sent" })
      });
    }
    res.json({ success: true, sent: true });
  } catch (e) {
    res.status(500).json({ error: "Callback failed" });
  }
});


app.listen(process.env.PORT || 3000, () => console.log("BB PAY Gateway API v2.1 Running"));
