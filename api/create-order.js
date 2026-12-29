import { randomUUID } from "node:crypto";

const PRICE_USDT = "7.00";
const ORDER_TTL_SECONDS = 30 * 60;

function json(res, status, body) {
  res.status(status).setHeader("Cache-Control", "no-store").json(body);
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
  if (!process.env.MARKETINO_RECEIVE_ADDRESS) return json(res, 503, { error: "Payments are not configured" });

  try {
    const orderId = `MK-${randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`;
    const order = {
      id: orderId,
      product: "International Job Seeker Kit",
      amount: PRICE_USDT,
      asset: "USDT",
      network: "TON",
      receiveAddress: process.env.MARKETINO_RECEIVE_ADDRESS,
      status: "pending",
      createdAt: Math.floor(Date.now() / 1000),
      expiresAt: Math.floor(Date.now() / 1000) + ORDER_TTL_SECONDS
    };
    const saved = await redis("set", `marketino:order:${orderId}`, JSON.stringify(order), "EX", String(ORDER_TTL_SECONDS), "NX");
    if (saved.result !== "OK") throw new Error("Could not reserve unique order ID");

    return json(res, 201, {
      orderId,
      amount: PRICE_USDT,
      asset: "USDT",
      network: "TON",
      receiveAddress: order.receiveAddress,
      memo: orderId,
      expiresAt: order.expiresAt,
      status: "pending",
      note: "Do not send until the checkout is connected to the verified payment monitor."
    });
  } catch (error) {
    return json(res, 503, { error: "Could not create an order", detail: error.message });
  }
}
