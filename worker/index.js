const USDT_MASTER = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";
const PRICE_USDT = "7.00";
const AMOUNT_BASE_UNITS = "7000000";
const ORDER_TTL = 1800;

function response(body, status = 200, origin = "*") {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Content-Type"
    }
  });
}
function normalizeAddress(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}
function hasMemo(value, memo) {
  if (typeof value === "string") return value === memo;
  if (Array.isArray(value)) return value.some(v => hasMemo(v, memo));
  if (value && typeof value === "object") return Object.values(value).some(v => hasMemo(v, memo));
  return false;
}
function orderKey(id) { return `order:${id}`; }

export default {
  async fetch(request, env) {
    const origin = env.SITE_ORIGIN || "*";
    if (request.method === "OPTIONS") return response({}, 204, origin);
    const url = new URL(request.url);

    if (url.pathname === "/api/health" && request.method === "GET") {
      return response({
        service: "marketino-payments",
        status: "online",
        configured: {
          ordersKv: Boolean(env.ORDERS),
          receiveAddress: Boolean(env.MARKETINO_RECEIVE_ADDRESS),
          toncenterApiKey: Boolean(env.TONCENTER_API_KEY)
        },
        paymentActivation: "disabled_until_independent_finality_verification"
      }, 200, origin);
    }

    if (url.pathname === "/api/create-order" && request.method === "POST") {
      if (!env.ORDERS || !env.MARKETINO_RECEIVE_ADDRESS) {
        return response({ error: "Payment service is not configured" }, 503, origin);
      }
      const id = `MK-${crypto.randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`;
      const now = Math.floor(Date.now() / 1000);
      const order = {
        orderId: id,
        amount: PRICE_USDT,
        amountBaseUnits: AMOUNT_BASE_UNITS,
        currency: "USDT",
        network: "TON",
        receiveAddress: normalizeAddress(env.MARKETINO_RECEIVE_ADDRESS),
        createdAt: now,
        expiresAt: now + ORDER_TTL,
        status: "pending"
      };
      await env.ORDERS.put(orderKey(id), JSON.stringify(order), { expirationTtl: ORDER_TTL });
      return response({
        orderId: id,
        amount: PRICE_USDT,
        currency: "USDT",
        network: "TON",
        receiveAddress: order.receiveAddress,
        memo: id,
        expiresAt: order.expiresAt,
        status: "pending"
      }, 201, origin);
    }

    if (url.pathname === "/api/check-order" && request.method === "POST") {
      if (!env.ORDERS || !env.TONCENTER_API_KEY) {
        return response({ error: "Payment monitoring is not configured" }, 503, origin);
      }
      let body;
      try { body = await request.json(); } catch { return response({ error: "Invalid JSON" }, 400, origin); }
      const id = typeof body.orderId === "string" ? body.orderId : "";
      if (!/^MK-[A-F0-9]{16}$/.test(id)) return response({ error: "Invalid order ID" }, 400, origin);
      const raw = await env.ORDERS.get(orderKey(id));
      if (!raw) return response({ orderId: id, status: "expired_or_not_found" }, 404, origin);
      const order = JSON.parse(raw);
      if (order.status === "review") {
        return response({ orderId: id, status: "review", message: "Transfer candidate found; payment is not approved and no file is delivered." }, 200, origin);
      }
      if (order.expiresAt < Math.floor(Date.now() / 1000)) {
        return response({ orderId: id, status: "expired" }, 200, origin);
      }

      const query = new URLSearchParams({
        owner_address: order.receiveAddress,
        direction: "in",
        jetton_master: USDT_MASTER,
        start_utime: String(order.createdAt - 60),
        limit: "100",
        sort: "desc"
      });
      const upstream = await fetch(`https://toncenter.com/api/v3/jetton/transfers?${query}`, {
        headers: { "X-API-Key": env.TONCENTER_API_KEY }
      });
      if (!upstream.ok) return response({ error: "TON transaction lookup failed" }, 502, origin);
      const data = await upstream.json();
      const transfers = Array.isArray(data.jetton_transfers) ? data.jetton_transfers : [];
      const candidate = transfers.find(tx =>
        normalizeAddress(tx.destination) === normalizeAddress(order.receiveAddress) &&
        normalizeAddress(tx.jetton_master) === USDT_MASTER &&
        String(tx.amount) === AMOUNT_BASE_UNITS &&
        tx.transaction_aborted === false &&
        hasMemo(tx.decoded_forward_payload, id)
      );
      if (!candidate) return response({ orderId: id, status: "pending" }, 200, origin);

      // Fail closed: TONCenter's indexed transfer alone is not sufficient to
      // prove sender jetton-wallet ownership and masterchain finality.
      const txHash = String(candidate.transaction_hash || "");
      if (!txHash) return response({ orderId: id, status: "pending" }, 200, origin);
      const txKey = `candidate-tx:${txHash}`;
      const alreadyUsed = await env.ORDERS.get(txKey);
      if (alreadyUsed && alreadyUsed !== id) {
        return response({ orderId: id, status: "review", message: "Transaction candidate already associated with another order." }, 200, origin);
      }
      await env.ORDERS.put(txKey, id, { expirationTtl: 60 * 60 * 24 * 30 });
      order.status = "review";
      order.candidateTxHash = txHash;
      await env.ORDERS.put(orderKey(id), JSON.stringify(order), { expirationTtl: Math.max(60, order.expiresAt - Math.floor(Date.now() / 1000)) });
      return response({
        orderId: id,
        status: "review",
        message: "Transfer candidate found. No automatic delivery until jetton-wallet ownership and masterchain finality are independently verified."
      }, 200, origin);
    }

    return response({ error: "Not found" }, 404, origin);
  }
};
