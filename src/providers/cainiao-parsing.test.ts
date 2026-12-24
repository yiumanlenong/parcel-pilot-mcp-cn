import { describe, expect, it } from "vitest";
import { cleanPickupCode, parseCainiaoPackageList, parseCainiaoTrack } from "./cainiao-parsing.js";

// Desensitized sample shaped like queryPdsPackageDataList output.
const sample = {
  ret: ["SUCCESS::调用成功"],
  data: {
    data: {
      totalPage: 1,
      packages: [
        {
          mailNo: "YT0000000000001",
          cpName: "圆通速递",
          statusDesc: "待取件",
          feature: { recommendPackageTitle: "示例商品甲" },
          packageStation: {
            pointName: "示例菜鸟驿站",
            pointAddress: "示例路1号",
            authCode: "3-2-1001"
          },
          packageItem: [{ itemTitle: "示例商品甲" }]
        },
        {
          mailNo: "SF0000000000002",
          status: "TRANSPORT",
          statusDesc: "运输中",
          cpInfo: { cpName: "顺丰速运" },
          packageItem: [{ itemTitle: "示例商品乙" }]
        },
        {
          mailNo: "JD0000000000003",
          status: "SIGN",
          packageItem: [{ itemTitle: "示例商品丙" }]
        },
        { statusDesc: "无单号应跳过" }
      ]
    }
  }
};

describe("parseCainiaoPackageList", () => {
  it("extracts pickup code, station and awaiting_pickup status", () => {
    const { packages, totalPage } = parseCainiaoPackageList(sample);
    expect(totalPage).toBe(1);
    expect(packages).toHaveLength(3);
    expect(packages[0]).toMatchObject({
      id: "cainiao-YT0000000000001",
      source: "cainiao",
      status: "awaiting_pickup",
      trackingNumber: "YT0000000000001",
      carrier: "圆通速递",
      pickupCode: "3-2-1001",
      stationName: "示例菜鸟驿站",
      stationAddress: "示例路1号"
    });
    expect(packages[1]).toMatchObject({ status: "in_transit", carrier: "顺丰速运" });
    expect(packages[2]).toMatchObject({ status: "delivered" });
  });

  it("parses real 2026-12-24 field names and hides signed authCode", () => {
    const { packages } = parseCainiaoPackageList({
      data: {
        totalPage: 1,
        packages: [
          {
            mailNo: "YT0000000000009",
            logisticsStatus: "SIGN",
            logisticsStatusDesc: "已签收",
            partnerName: "圆通速递",
            lastLogisticDetail: "示例签收详情",
            packageStation: {
              stationName: "示例驿站",
              stationDeliveryAddress: "示例路9号",
              authCode: "1-1-1009",
              showAuthCode: false
            },
            packageItem: [{ itemTitle: "示例商品丁" }]
          },
          {
            mailNo: "YD0000000000010",
            logisticsStatus: "TRANSPORT",
            logisticsStatusDesc: "运输中",
            partnerName: "韵达快递",
            lastLogisticDetail: "示例运输详情",
            packageItem: [{ itemTitle: "示例商品戊" }]
          }
        ]
      }
    });
    expect(packages[0]).toMatchObject({
      status: "delivered",
      carrier: "圆通速递",
      stationName: "示例驿站",
      stationAddress: "示例路9号",
      lastEvent: "示例签收详情"
    });
    expect(packages[0].pickupCode).toBeUndefined();
    expect(packages[1]).toMatchObject({ status: "in_transit", carrier: "韵达快递" });
  });

  it("treats placeholder pickup codes as empty", () => {
    expect(cleanPickupCode("needsms")).toBe("");
    expect(cleanPickupCode("取件码 1234")).toBe("1234");
    expect(cleanPickupCode("")).toBe("");
  });
});

describe("parseCainiaoTrack", () => {
  it("extracts carrier and trace nodes", () => {
    const track = parseCainiaoTrack({
      data: {
        data: {
          result: [
            {
              cpName: "圆通速递",
              statusDesc: "待取件",
              detailList: [
                { time: "2026-12-24 10:00:00", standerdDesc: "已到达示例菜鸟驿站" },
                { time: "2026-12-24 08:00:00", standerdDesc: "派送中" }
              ]
            }
          ]
        }
      }
    });
    expect(track.carrier).toBe("圆通速递");
    expect(track.events).toHaveLength(2);
    expect(track.events[0].description).toContain("驿站");
  });
});
