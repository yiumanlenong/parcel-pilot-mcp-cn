import { describe, expect, it } from "vitest";
import { parseJdOrderList, parseJdTrace } from "./jd-parsing.js";

describe("jd parsing", () => {
  it("parses order list", () => {
    const { packages, total } = parseJdOrderList({ success: true, data: { totalNum: 2, orderList: [
      { orderId: "300000000001", dateSubmit: "2026-12-23 10:00:00", statusInfo: { orderStateName: "等待收货" },
        shopInfo: { shopName: "示例店" }, shipmentTypeName: "京东快递", wareList: [{ name: "示例商品" }] },
      { orderId: "300000000002", statusInfo: { orderStateName: "已完成" }, wareList: [{ name: "另一商品" }] }
    ] } });
    expect(total).toBe(2);
    expect(packages[0]).toMatchObject({ id: "jd-300000000001", status: "in_transit", title: "示例商品" });
    expect(packages[1].status).toBe("delivered");
  });
  it("parses trace with shipId, carrier, events and ETA", () => {
    const t = parseJdTrace({ success: true, data: { packages: [{
      shipId: "JDVA00000000001", thirdName: "京东快递",
      orderTrackInfoList: [
        { time: "2026-12-24 09:00:00", title: "您的订单预计12月25日24:00前送达" },
        { time: "2026-12-24 08:00:00", title: "包裹已出库" }
      ] }] } });
    expect(t.trackingNumber).toBe("JDVA00000000001");
    expect(t.carrier).toBe("京东快递");
    expect(t.events).toHaveLength(2);
    expect(t.eta).toContain("预计");
  });
});
