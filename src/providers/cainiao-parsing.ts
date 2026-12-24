import type { PackageEvent, PackageRecord, PackageStatus } from "../domain/types.js";
import { toPackageStatus } from "./html-parsing.js";

type Dict = Record<string, unknown>;

function dict(value: unknown): Dict {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Dict) : {};
}

function list(value: unknown): Dict[] {
  return Array.isArray(value) ? value.map(dict).filter((d) => Object.keys(d).length > 0) : [];
}

function str(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  return "";
}

function first(source: Dict, keys: string[]): string {
  for (const key of keys) {
    const value = str(source[key]);
    if (value) return value;
  }
  return "";
}

export function cleanPickupCode(raw: string): string {
  const t = raw.replace(/取件码/g, "").trim();
  const blocked = ["", "0", "-1", "needsms", "need_sms", "null", "none", "true", "false"];
  return blocked.includes(t.toLowerCase()) ? "" : t.slice(0, 50);
}

function cainiaoStatus(rawStatus: string, pickupCode: string): PackageStatus {
  const upper = rawStatus.toUpperCase();
  if (upper === "SIGN" || rawStatus.includes("已签收")) return "delivered";
  if (pickupCode) return "awaiting_pickup";
  if (["CANCEL", "REJECT", "RETURN", "LOST"].includes(upper)) return "exception";
  if (upper === "TRANSPORT" || rawStatus.includes("运输中")) return "in_transit";
  if (upper === "DELIVERING" || rawStatus.includes("派送")) return "out_for_delivery";
  if (["WAIT_SELF_PICK", "STATION", "ARRIVED"].includes(upper)) return "awaiting_pickup";
  return toPackageStatus(rawStatus);
}

/** Parse mtop.cainiao.lpc.packageservice.queryPdsPackageDataList response. */
export function parseCainiaoPackageList(json: unknown): { packages: PackageRecord[]; totalPage: number } {
  const outer = dict(dict(json).data);
  const body = Object.keys(dict(outer.data)).length > 0 ? dict(outer.data) : outer;
  const entries = list(body.packages);
  const packages: PackageRecord[] = [];

  for (const pkg of entries) {
    const mailNo = first(pkg, ["mailNo", "mail_no"]);
    if (!mailNo) continue;
    const station = dict(pkg.packageStation);
    const feature = dict(pkg.feature);
    const items = list(pkg.packageItem);
    const firstItem = items[0] ?? {};

    let pickupCode = cleanPickupCode(
      first(station, ["authCode", "auth_code", "showPickupCode", "pickUpCode", "pickupCode"])
    );
    if (!pickupCode) {
      pickupCode = cleanPickupCode(first(feature, ["stationOrderPickUpCode", "station_order_pick_up_code"]));
    }

    // Real field names verified 2026-12-24: logisticsStatus(Desc),
    // partnerName/Code, packageStation.stationName/stationDeliveryAddress,
    // lastLogisticDetail. Signed packages keep a historical authCode with
    // showAuthCode=false; only expose pickup code when not signed.
    const rawStatus = first(pkg, ["logisticsStatusDesc", "logisticsStatus", "statusDesc", "status", "packageStatus"]);
    const status = cainiaoStatus(rawStatus, pickupCode);
    if (status === "delivered") pickupCode = "";
    const carrier =
      first(pkg, ["partnerName", "cpName", "cp_name", "companyName", "logisticsCompanyName", "expressCompanyName", "expressName", "partnerCode", "cpCode"]) ||
      first(dict(pkg.cpInfo), ["cpName", "companyName", "name", "cpCode"]) ||
      first(dict(pkg.logisticsCompany), ["name", "companyName", "cpName"]);
    const title =
      first(feature, ["recommendPackageTitle", "recommend_package_title"]) ||
      first(firstItem, ["itemTitle", "item_title"]) ||
      "快递包裹";
    const stationName = first(station, ["pointName", "point_name", "stationName", "name"]);
    const stationAddress = first(station, ["stationDeliveryAddress", "pointAddress", "stationAddress", "address", "point_address"]);
    const eta = first(pkg, ["eta", "estimatedDeliveryTime", "predictDeliveryTime"]) ||
      first(feature, ["eta", "estimatedDeliveryTime"]);
    const lastEvent = first(pkg, ["lastLogisticDetail"]) || (status === "delivered" ? "已签收" : rawStatus || undefined);

    packages.push({
      id: `cainiao-${mailNo}`,
      source: "cainiao",
      title,
      status,
      trackingNumber: mailNo,
      carrier: carrier || undefined,
      orderId: first(pkg, ["orderCode", "orderId", "tradeId"]) || undefined,
      lastEvent,
      eta: eta || undefined,
      pickupCode: pickupCode || undefined,
      stationName: stationName || undefined,
      stationAddress: stationAddress || undefined,
      events: [],
      raw: { statusText: rawStatus }
    });
  }

  const totalPage = Number.parseInt(str(body.totalPage), 10) || 1;
  return { packages, totalPage };
}

export interface CainiaoTrack {
  carrier?: string;
  statusText?: string;
  events: PackageEvent[];
}

/** Parse logisticsdetail / queryalltrace responses. */
export function parseCainiaoTrack(json: unknown): CainiaoTrack {
  const data = dict(dict(json).data);
  const payload = Object.keys(dict(data.data)).length > 0 ? dict(data.data) : data;
  const containers: Dict[] = [];
  const resultList = list(payload.result);
  if (resultList[0]) containers.push(resultList[0]);
  const resultObject = dict(payload.result);
  if (Object.keys(resultObject).length > 0) containers.push(resultObject);
  containers.push(payload, data);

  const carrier =
    containers.map((c) => first(c, ["cpName", "cp_name", "companyName", "logisticsCompanyName", "cpCode"])).find(Boolean) ||
    undefined;
  const statusText =
    containers
      .map((c) => first(c, ["statusDesc", "packageStatus", "status", "latestStatus", "logisticsStatus"]))
      .find(Boolean) || undefined;

  let events: PackageEvent[] = [];
  for (const container of containers) {
    for (const key of ["detailList", "traceList", "transitList", "traces", "routeList"]) {
      const found = list(container[key])
        .map((item) => ({
          time: first(item, ["time", "ocurrTimeStr", "occurTimeStr", "gmtCreate", "statusTime"]) || undefined,
          description: first(item, ["standerdDesc", "standardDesc", "statusDesc", "desc", "content", "description", "action", "status"]),
          location: first(item, ["location", "city", "siteName"]) || undefined
        }))
        .filter((e) => e.description);
      if (found.length > 0) {
        events = found.slice(0, 60);
        break;
      }
    }
    if (events.length > 0) break;
  }

  return { carrier, statusText, events };
}
