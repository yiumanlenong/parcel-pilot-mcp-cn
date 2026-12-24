import type { PackageEvent, PackageRecord, PackageStatus } from "../domain/types.js";

type Dict = Record<string, unknown>;
const dict = (v: unknown): Dict => (v && typeof v === "object" && !Array.isArray(v) ? (v as Dict) : {});
const list = (v: unknown): Dict[] => (Array.isArray(v) ? v.map(dict).filter((d) => Object.keys(d).length) : []);
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
const first = (s: Dict, keys: string[]): string => {
  for (const k of keys) { const v = str(s[k]); if (v) return v; }
  return "";
};

export function jdStatus(name: string): PackageStatus {
  if (/已完成|已签收|交易成功|已收货/.test(name)) return "delivered";
  if (/派送|配送中|正在配送/.test(name)) return "out_for_delivery";
  if (/待自提|待取件|已到.*站|驿站/.test(name)) return "awaiting_pickup";
  if (/等待收货|待收货|运输|已发货|出库/.test(name)) return "in_transit";
  if (/等待付款|待付款|待发货|未发货|备货/.test(name)) return "pending_shipment";
  if (/取消|退款|退货|异常/.test(name)) return "exception";
  return "unknown";
}

/** Parse pcorder_center_list response (verified shape via jd-mcp-cn 2026-12-21). */
export function parseJdOrderList(json: unknown): { packages: PackageRecord[]; total: number } {
  const data = dict(dict(json).data);
  const packages: PackageRecord[] = [];
  for (const o of list(data.orderList)) {
    const orderId = first(o, ["orderId", "order_id"]);
    if (!orderId) continue;
    const statusName = first(dict(o.statusInfo), ["orderStateName", "statusName"]) || first(o, ["orderStateName", "status"]);
    const goods = list(o.wareList);
    const title = first(goods[0] ?? {}, ["name", "wareName"]) || first(o, ["title"]) || "京东订单";
    packages.push({
      id: `jd-${orderId}`,
      source: "jd",
      title,
      status: jdStatus(statusName),
      orderId,
      carrier: first(o, ["shipmentTypeName"]) || undefined,
      lastEvent: statusName || undefined,
      lastUpdatedAt: first(o, ["dateSubmit", "submitTime"]) || undefined,
      events: [],
      raw: { statusText: statusName, shop: first(dict(o.shopInfo), ["shopName"]) }
    });
  }
  return { packages, total: Number.parseInt(str(data.totalNum), 10) || packages.length };
}

export interface JdTrace { trackingNumber?: string; carrier?: string; eta?: string; events: PackageEvent[]; }

/** Parse pcorder_center_traceMultiPackage response.
 * Fields shipId/thirdName/orderTrackInfoList per public plugin docs 2026-12-21;
 * defensive about container nesting since not yet verified with a live account. */
export function parseJdTrace(json: unknown): JdTrace {
  const root = dict(json);
  const containers: Dict[] = [root, dict(root.data), dict(dict(root.data).data), dict(root.result)];
  let shipId = "", carrier = "";
  const events: PackageEvent[] = [];
  const seen = new Set<string>();
  const visit = (node: unknown, depth: number): void => {
    if (depth > 6 || !node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach((n) => visit(n, depth + 1)); return; }
    const d = dict(node);
    if (!shipId) shipId = first(d, ["shipId", "waybillCode", "trackingNumber", "mailNo"]);
    if (!carrier) carrier = first(d, ["thirdName", "carrierName", "expressName", "companyName"]);
    for (const e of list(d.orderTrackInfoList)) {
      const desc = first(e, ["title", "content", "desc", "description", "trackContent"]);
      if (!desc) continue;
      const time = first(e, ["time", "trackTime", "date", "operateTime"]) || undefined;
      const key = `${time}|${desc}`;
      if (seen.has(key)) continue;
      seen.add(key);
      events.push({ time, description: desc, location: first(e, ["location", "place"]) || undefined });
    }
    Object.values(d).forEach((v) => visit(v, depth + 1));
  };
  containers.forEach((c) => visit(c, 0));
  // JD writes ETA into track text, e.g. 您的订单预计10月23日24:00前送达
  const etaText = events.map((e) => e.description).find((t) => /预计.*送达/.test(t));
  return { trackingNumber: shipId || undefined, carrier: carrier || undefined, eta: etaText, events };
}
