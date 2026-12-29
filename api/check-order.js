import { Address } from "@ton/core";

const MASTER = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";
const REQUIRED_AMOUNT = "7000000"; // USDT has 6 decimals: 7.00 USDT

function json(res, status, body) {
  res.status(status).setHeader("Cache-Control", "no-store").json(body);
}
function rawAddress(value) {
  try { return Address.parse(value).toRawString(); } catch { return ""; }
}
function containsExactMemo(value, memo) {
  if (typeof value === "string") return value === memo;
  if (Array.isArray(value)) return value.some((item) => containsExactMemo(item, memo));
  if (value && typeof value === "object") return Object.values(value).some((item) => containsExactMemo(item, memo));
  return false;
}
async function redis(command, ...parts) {
  const base = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!base || !token) throw new Error("Order storage is not configured");
  const url = [base.replace(/\/$/, ""), command, ...parts.map(encodeURIComponent)].join("/");
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error("Order storage request failed");
  return response.json();
}

export default async function handler(req, res) {
  if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
  const orderId = typeof req.body?.orderId === "string" ? req.body.orderId : "";
  if (!/^MK-[A-F0-9]{16}$/.test(orderId)) return json(res, 400, { error: "Invalid order ID" });

  try {
    const stored = await redis("get", `marketino:order:${orderId}`);
    if (!stored.result) return json(res, 404, { error: "Order not found or expired" });
    const order = JSON.parse(stored.result);
    if (order.status === "review") return json(res, 200, { orderId, status: "review", message: "A matching transfer candidate was found; manual blockchain validation is still required." });
    if (order.expiresAt < Math.floor(Date.now() / 1000)) return json(res, 200, { orderId, status: "expired" });

    const apiKey = process.env.TONCENTER_API_KEY;
    if (!apiKey) return json(res, 503, { error: "TON monitoring is not configured" });
    const query = new URLSearchParams({
      owner_address: order.receiveAddress,
      direction: "in",
      jetton_master: MASTER,
      start_utime: String(order.createdAt - 60),
      limit: "100",
      sort: "desc"
    });
    const response = await fetch(`https://toncenter.com/api/v3/jetton/transfers?${query}`, {
      headers: { "X-API-Key": apiKey }
    });
    if (!response.ok) throw new Error("TON transaction lookup failed");
    const data = await response.json();
    const ownerRaw = rawAddress(order.receiveAddress);
    const masterRaw = rawAddress(MASTER);
    const transfers = Array.isArray(data.jetton_transfers) ? data.jetton_transfers : [];

    const candidate = transfers.find((tx) =>
      rawAddress(tx.destination) === ownerRaw &&
      rawAddress(tx.jetton_master) === masterRaw &&
      String(tx.amount) === REQUIRED_AMOUNT &&
      tx.transaction_aborted === false &&
      containsExactMemo(tx.decoded_forward_payload, orderId)
    );

    if (!candidate) return json(res, 200, { orderId, status: "pending" });

    // Deliberately fail closed: this indexed result is only a candidate.
    // Before any product delivery, verify the sender jetton-wallet/master
    // relationship and masterchain finality with a trusted TON node/provider.
    // A tx hash is recorded only to prevent accidental reuse during review.
    const txHash = String(candidate.transaction_hash || "");
    if (!txHash) return json(res, 200, { orderId, status: "pending" });

    await redis("set", `marketino:tx-candidate:${txHash}`, orderId, "NX", "EX", "2592000");
    order.status = "review";
    order.candidateTxHash = txHash;
    order.candidateFoundAt = Math.floor(Date.now() / 1000);
    await redis("set", `marketino:order:${orderId}`, JSON.stringify(order), "EX", String(Math.max(60, order.expiresAt - Math.floor(Date.now() / 1000))));
    return json(res, 200, { orderId, status: "review", message: "Transfer candidate found. No automatic delivery until finality and jetton-wallet ownership are independently verified." });
  } catch (error) {
    return json(res, 503, { error: "Could not check payment", detail: error.message });
  }
}
