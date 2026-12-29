import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { canonicalUnit, findMetric, parseSensor } from "../src/agencies.ts";
import { AustralianWaterProvider, hydstraTime, ProviderError, toHydstraTime, type FetchLike } from "../src/provider.ts";

// Real agency responses recorded on 2026-12-29 (CC BY 4.0: © State of Victoria
// (DEECA); © The State of Queensland). Latest points are 16:00 AEST = 06:00 UTC.
const FIXTURES = join(import.meta.dirname, "fixtures");
const fixture = (name: string) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));
const RECORDED_NOW = new Date("2026-12-29T07:00:00Z");

const ROUTES: Record<string, string> = {
  "VIC|get_ts_traces|405200|100.00": "vic-405200-level",
  "VIC|get_ts_traces|405200|450.00": "vic-405200-temperature",
  "VIC|get_variable_list|405200|": "vic-405200-variables",
  "QLD|get_ts_traces|143001C|100.00": "qld-143001C-level",
  "QLD|get_ts_traces|143001C|905.00": "qld-143001C-overdue",
  "QLD|get_ts_traces|143001C|300.00": "qld-143001C-battery",
  "QLD|get_variable_list|143001C|": "qld-143001C-variables",
  "QLD|get_ts_traces|999999Z|100.00": "qld-unknown-site",
};

function fakeFetch(edit: (key: string, body: any) => any = (_k, b) => b): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchLike = async (url) => {
    const agency = url.includes("water.vic.gov.au") ? "VIC" : "QLD";
    const request = JSON.parse(decodeURIComponent(url.split("?")[1]!));
    const key = `${agency}|${request.function}|${request.params.site_list}|${request.params.varfrom ?? ""}`;
    calls.push(key);
    const name = ROUTES[key];
    const body = name
      ? fixture(name)
      : { error_num: 0, licence: agency === "QLD" ? "CC_40_BY" : undefined, return: { traces: [{ error_num: 125, error_msg: "No variables" }] } };
    return new Response(JSON.stringify(edit(key, body)), { status: 200 });
  };
  return { fetch, calls };
}

async function refusal(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProviderError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("answers from the agency, with provenance", () => {
  it("Victoria: Goulburn River at Murchison water level", async () => {
    const provider = new AustralianWaterProvider(fakeFetch().fetch, () => RECORDED_NOW);
    const a = await provider.query("VIC 405200", "water level");

    expect(a).toMatchObject({
      sensor: "VIC 405200",
      metric: "water level",
      value: 0.913,
      unit: "m",
      observed_at: "2026-12-29T06:00:00.000Z",
      station: { id: "405200", name: "GOULBURN RIVER @ MURCHISON (McPhee's Rest)", state: "Victoria", utc_offset_hours: 10 },
      quality: { code: 3, audited: false },
      integrity: { telemetry_overdue: null, logger_battery_v: null },
      age_seconds: 3600,
      licence: "CC BY 4.0",
    });
    expect(a.source_url).toMatch(/^https:\/\/data\.water\.vic\.gov\.au\/WMIS\/cgi\/webservice\.exe\?/);
  });

  it("Queensland: Brisbane River level, with the logger's own health signals", async () => {
    const provider = new AustralianWaterProvider(fakeFetch().fetch, () => RECORDED_NOW);
    const a = await provider.query("143001C", "gauge height");

    expect(a).toMatchObject({
      value: 1.609,
      unit: "m",
      observed_at: "2026-12-29T06:00:00.000Z",
      station: { name: "Brisbane River at Savages Crossing", state: "Queensland" },
      quality: { code: 130, description: "Not coded value" },
      integrity: { telemetry_overdue: false, logger_battery_v: 13.9 },
    });
  });

  it("Victoria: water temperature in °C", async () => {
    const provider = new AustralianWaterProvider(fakeFetch().fetch, () => RECORDED_NOW);
    expect(await provider.query("Victoria 405200", "water temperature")).toMatchObject({ value: 24.9, unit: "°C" });
  });
});

describe("refuses instead of guessing", () => {
  const now = () => RECORDED_NOW;

  it("a reading older than three hours", async () => {
    const provider = new AustralianWaterProvider(fakeFetch().fetch, () => new Date("2026-12-29T10:30:00Z"));
    expect((await refusal(provider.query("VIC 405200", "water level"))).code).toBe("telemetry_stale");
  });

  it("a reading dated in the future", async () => {
    const provider = new AustralianWaterProvider(fakeFetch().fetch, () => new Date("2026-12-29T05:00:00Z"));
    expect((await refusal(provider.query("VIC 405200", "water level"))).code).toBe("telemetry_from_future");
  });

  it("when the agency's Telemetry Overdue flag is set", async () => {
    const { fetch } = fakeFetch((key, body) => {
      if (key.endsWith("|905.00")) body.return.traces[0].trace.at(-1).v = "1.0";
      return body;
    });
    const provider = new AustralianWaterProvider(fetch, now);
    expect((await refusal(provider.query("QLD 143001C", "water level"))).code).toBe("telemetry_overdue");
  });

  it("when the agency's quality code disowns the value", async () => {
    const { fetch } = fakeFetch((key, body) => {
      if (key.endsWith("|100.00")) body.return.traces[0].quality_codes = { "3": "Missing data - estimated" };
      return body;
    });
    const provider = new AustralianWaterProvider(fetch, now);
    expect((await refusal(provider.query("VIC 405200", "water level"))).code).toBe("reading_flagged");
  });

  it("when Queensland's licence stamp is missing", async () => {
    const { fetch } = fakeFetch((_key, body) => ({ ...body, licence: undefined }));
    const provider = new AustralianWaterProvider(fetch, now);
    expect((await refusal(provider.query("QLD 143001C", "water level"))).code).toBe("licence_not_confirmed");
  });

  it("an unknown site", async () => {
    const provider = new AustralianWaterProvider(fakeFetch().fetch, now);
    const error = await refusal(provider.query("QLD 999999Z", "water level"));
    expect([error.status, error.code]).toEqual([404, "site_unknown"]);
  });

  it("a sensor outside Australia, without calling anyone", async () => {
    const { fetch, calls } = fakeFetch();
    const provider = new AustralianWaterProvider(fetch, now);
    const error = await refusal(provider.query("USGS 01646500", "gage height"));
    expect([error.status, error.code, calls.length]).toEqual([404, "sensor_not_served", 0]);
  });

  it("a metric the site does not measure, naming what it does", async () => {
    const provider = new AustralianWaterProvider(fakeFetch().fetch, now);
    const error = await refusal(provider.query("QLD 143001C", "dissolved oxygen"));
    expect(error.code).toBe("metric_not_at_site");
    expect(error.message).toContain("water level, water temperature, electrical conductivity");
  });

  it("a metric the agency has no data for (Hydstra error 125)", async () => {
    const { fetch } = fakeFetch((key, body) =>
      key.startsWith("QLD|get_ts_traces|143001C|2080") ? { error_num: 125, error_msg: "No data for specified variable in file", licence: "CC_40_BY" } : body,
    );
    const provider = new AustralianWaterProvider(fetch, now);
    expect((await refusal(provider.query("QLD 143001C", "water temperature"))).code).toBe("metric_not_at_site");
  });

  it("serves a repeated question from one cached agency response", async () => {
    const { fetch, calls } = fakeFetch();
    let clock = RECORDED_NOW.getTime();
    const provider = new AustralianWaterProvider(fetch, () => new Date(clock));
    await provider.query("VIC 405200", "water level");
    clock += 20_000;
    await provider.query("VIC 405200", "water level");
    expect(calls.filter((c) => c.endsWith("|100.00"))).toHaveLength(1);
  });

  it("an unknown metric", async () => {
    const provider = new AustralianWaterProvider(fakeFetch().fetch, now);
    expect((await refusal(provider.query("VIC 405200", "air temperature"))).code).toBe("metric_not_supported");
  });

  it("reports an unreachable agency as 503, not as data", async () => {
    const provider = new AustralianWaterProvider(async () => {
      throw new TypeError("fetch failed");
    }, now);
    const error = await refusal(provider.query("VIC 405200", "water level"));
    expect([error.status, error.code]).toEqual([503, "publisher_unavailable"]);
  });
});

describe("identifiers, units and time", () => {
  it.each([
    ["VIC 405200", "VIC", "405200"],
    ["wmis-405200", "VIC", "405200"],
    ["405200", "VIC", "405200"],
    ["Queensland station 143001C", "QLD", "143001C"],
    ["143001c", "QLD", "143001C"],
  ])("%s", (input, agency, site) => {
    expect(parseSensor(input)).toMatchObject({ agency: { key: agency }, site });
  });

  it("rejects non-Australian and malformed identifiers", () => {
    for (const s of ["USGS 01646500", "NDBC 46026", "40520", "VIC 405200 extra", ""]) expect(parseSensor(s)).toBeUndefined();
  });

  it("maps metric names and published units", () => {
    expect(findMetric("Gage_Height")?.key).toBe("water level");
    expect(findMetric("temperature")).toBeUndefined(); // air or water? refuse to guess
    expect(canonicalUnit("Metres")).toBe("m");
    expect(canonicalUnit("Degrees celcius")).toBe("°C");
    expect(canonicalUnit("Cumecs")).toBe("m^3/s");
    expect(canonicalUnit("furlongs")).toBeUndefined();
  });

  it("converts Hydstra local times with the site's offset", () => {
    expect(hydstraTime(20261229160000, 10).toISOString()).toBe("2026-12-29T06:00:00.000Z");
    expect(toHydstraTime(new Date("2026-12-29T06:00:00Z"), 10)).toBe("20261229160000");
  });
});
