import {
  canonicalUnit,
  findMetric,
  LOGGER_BATTERY,
  METRICS,
  parseSensor,
  REFUSED_QUALITY,
  TELEMETRY_OVERDUE,
  type Agency,
} from "./agencies.ts";

/**
 * Answers SENSOR_TELEMETRY_VERIFY_GENERAL for Australian river gauges, straight
 * from the state agency that operates them. A value is returned only when the
 * agency dated it, it is recent, the agency's own quality code and overdue flag
 * do not disown it, and the licence is confirmed. Otherwise the request is
 * refused with a reason. Nothing is estimated, interpolated or generated.
 */

export class ProviderError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface TelemetryAnswer {
  sensor: string;
  metric: string;
  value: number;
  unit: string;
  observed_at: string;
  source: string;
  station: { id: string; name: string; state: string; utc_offset_hours: number };
  quality: { code: number; description: string; audited: false };
  integrity: { telemetry_overdue: boolean | null; logger_battery_v: number | null };
  age_seconds: number;
  licence: string;
  attribution: string;
  source_url: string;
  served_at: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

interface Point {
  value: number;
  observedAt: Date;
  quality: number;
  qualityText: string;
}

type TraceResult =
  | { kind: "ok"; url: string; name: string; tzHours: number; units: string; point: Point | null }
  | { kind: "no_site" }
  | { kind: "no_variable" };

const NO_DATA_FOR_VARIABLE = 125;

export const POLICY = {
  maxAgeSeconds: 3 * 3600, // telemetry arrives every 15–60 minutes
  futureToleranceSeconds: 120,
  timeoutMs: 25_000,
  siteCacheMs: 6 * 3_600_000,
  readingCacheMs: 60_000,
  maxInFlight: 16,
  maxBytes: 2_000_000,
} as const;

export function hydstraUrl(agency: Agency, request: object): string {
  return `${agency.endpoint}?${encodeURIComponent(JSON.stringify(request))}`;
}

/** Hydstra times are YYYYMMDDhhmmss in the site's fixed UTC offset. */
export function hydstraTime(t: number | string, tzHours: number): Date {
  const s = String(t);
  if (!/^\d{14}$/.test(s)) throw new Error(`bad Hydstra time ${s}`);
  const asUtc = Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12), +s.slice(12, 14));
  return new Date(asUtc - tzHours * 3_600_000);
}

export function toHydstraTime(date: Date, tzHours: number): string {
  return new Date(date.getTime() + tzHours * 3_600_000).toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

export class AustralianWaterProvider {
  private readonly fetchImpl: FetchLike;
  private readonly now: () => Date;
  private readonly cache = new Map<string, { at: number; value: Promise<unknown> }>();
  private inFlight = 0;

  constructor(fetchImpl: FetchLike = fetch, now: () => Date = () => new Date()) {
    this.fetchImpl = fetchImpl;
    this.now = now;
  }

  async query(sensor: string, metric: string): Promise<TelemetryAnswer> {
    const parsed = parseSensor(sensor);
    if (!parsed) {
      throw new ProviderError(
        404,
        "sensor_not_served",
        "Serves Australian river gauges only: Victoria (e.g. 'VIC 405200') and Queensland (e.g. 'QLD 143001C')",
      );
    }

    const wanted = findMetric(metric);
    if (!wanted) {
      throw new ProviderError(422, "metric_not_supported", `Metrics served: ${METRICS.map((m) => m.key).join(", ")}`);
    }

    const { agency, site } = parsed;
    const now = this.now();
    // Logger health is read in parallel; it never blocks or fails an answer by itself.
    const health = (variable: string) =>
      agency.healthVariables ? this.trace(agency, site, variable, now).catch(() => null) : Promise.resolve(null);
    const overduePromise = health(TELEMETRY_OVERDUE);
    const batteryPromise = health(LOGGER_BATTERY);

    let found: Extract<TraceResult, { kind: "ok" }> | undefined;
    let sawEmpty = false;
    for (const variable of wanted.variables[agency.key] ?? []) {
      const result = await this.trace(agency, site, variable, now);
      if (result.kind === "no_site") {
        throw new ProviderError(404, "site_unknown", `${agency.state} publishes no live telemetry for site ${site}`);
      }
      if (result.kind === "ok" && result.point) {
        found = result;
        break;
      }
      if (result.kind === "ok") sawEmpty = true;
    }

    if (!found || !found.point) {
      if (sawEmpty) {
        throw new ProviderError(409, "telemetry_stale", `No ${wanted.key} reading from ${agency.state} site ${site} in the last day`);
      }
      throw new ProviderError(422, "metric_not_at_site", `${agency.state} site ${site} has no live ${wanted.key}${await this.served(agency, site)}`);
    }

    const point = found.point;
    const unit = canonicalUnit(found.units);
    if (!unit) {
      throw new ProviderError(409, "unit_unrecognised", `Published unit '${found.units}' is not one this Provider can state safely`);
    }

    const age = (now.getTime() - point.observedAt.getTime()) / 1000;
    if (age < -POLICY.futureToleranceSeconds) {
      throw new ProviderError(409, "telemetry_from_future", "The agency's timestamp is in the future");
    }
    if (age > POLICY.maxAgeSeconds) {
      throw new ProviderError(
        409,
        "telemetry_stale",
        `Latest reading is ${Math.round(age / 60)} minutes old; this Provider serves readings up to ${POLICY.maxAgeSeconds / 60} minutes old`,
      );
    }
    if (REFUSED_QUALITY.test(point.qualityText)) {
      throw new ProviderError(409, "reading_flagged", `The agency flags this reading: quality ${point.quality} (${point.qualityText})`);
    }

    const fresh = (r: TraceResult | null) =>
      r && r.kind === "ok" && r.point && now.getTime() - r.point.observedAt.getTime() < POLICY.maxAgeSeconds * 1000 ? r.point : null;
    const [overdue, battery] = await Promise.all([overduePromise, batteryPromise]);
    const overdueFlag = fresh(overdue);
    if (overdueFlag && overdueFlag.value !== 0) {
      throw new ProviderError(409, "telemetry_overdue", "The agency's own Telemetry Overdue flag is set for this site");
    }
    const batteryReading = fresh(battery);

    return {
      sensor,
      metric,
      value: point.value,
      unit,
      observed_at: point.observedAt.toISOString(),
      source: agency.publisher,
      station: { id: site, name: found.name, state: agency.state, utc_offset_hours: found.tzHours },
      quality: { code: point.quality, description: point.qualityText, audited: false },
      integrity: {
        telemetry_overdue: overdueFlag ? false : null,
        logger_battery_v: batteryReading ? batteryReading.value : null,
      },
      age_seconds: Math.max(0, Math.round(age)),
      licence: agency.licence,
      attribution: agency.attribution,
      source_url: found.url,
      served_at: now.toISOString(),
    };
  }

  /** Best-effort list of the metrics a site does report, for a helpful refusal. */
  private async served(agency: Agency, site: string): Promise<string> {
    try {
      const url = hydstraUrl(agency, {
        function: "get_variable_list",
        version: "1",
        params: { site_list: site, datasource: agency.datasource },
      });
      const body = (await this.json(agency, url, POLICY.siteCacheMs)) as {
        return?: { sites?: { variables?: { variable: string }[] }[] };
      };
      const have = new Set((body.return?.sites?.[0]?.variables ?? []).map((v) => v.variable));
      const names = METRICS.filter((m) => (m.variables[agency.key] ?? []).some((v) => have.has(v))).map((m) => m.key);
      return `; it reports: ${names.join(", ") || "none of the metrics this Provider serves"}`;
    } catch {
      return "";
    }
  }

  /** The newest numeric point of one variable within the last day. */
  private async trace(agency: Agency, site: string, variable: string, now: Date): Promise<TraceResult> {
    // The window is 27 hours wide, so the agency's usual offset is close enough to
    // choose it; each point is converted with the offset the response states.
    // Anchored to 5-minute steps so repeated questions share one cached agency response.
    const anchor = Math.floor(now.getTime() / 300_000) * 300_000;
    const url = hydstraUrl(agency, {
      function: "get_ts_traces",
      version: "2",
      params: {
        site_list: site,
        datasource: agency.datasource,
        varfrom: variable,
        varto: variable,
        start_time: toHydstraTime(new Date(anchor - 26 * 3_600_000), agency.tzHours),
        end_time: toHydstraTime(new Date(anchor + 3_900_000), agency.tzHours),
        data_type: "point",
        interval: "hour",
        multiplier: "1",
      },
    });
    const body = (await this.json(agency, url, POLICY.readingCacheMs)) as {
      error_num?: number;
      return?: {
        traces?: {
          error_num?: number;
          error_msg?: string;
          site_details?: { name?: string; timezone?: string };
          varto_details?: { units?: string };
          trace?: { v: string; t: number; q: number }[];
          quality_codes?: Record<string, string>;
        }[];
      };
    };
    if (body.error_num === NO_DATA_FOR_VARIABLE) return { kind: "no_variable" };
    const trace = body.return?.traces?.[0];

    if (!trace) return { kind: "no_variable" };
    if (trace.error_num && /station|site/i.test(trace.error_msg ?? "")) return { kind: "no_site" };
    if (trace.error_num) return { kind: "no_variable" };
    if (!trace.site_details?.name) return { kind: "no_site" };

    const tzHours = Number(trace.site_details.timezone);
    if (!Number.isFinite(tzHours)) throw new ProviderError(502, "publisher_malformed", "Site has no time zone");

    const points = (trace.trace ?? []).filter((p) => p.v !== "" && Number.isFinite(Number(p.v)));
    const last = points[points.length - 1];

    return {
      kind: "ok",
      url,
      name: trace.site_details.name,
      tzHours,
      units: trace.varto_details?.units ?? "",
      point: last
        ? {
            value: Number(last.v),
            observedAt: hydstraTime(last.t, tzHours),
            quality: last.q,
            qualityText: trace.quality_codes?.[String(last.q)] ?? "unknown quality code",
          }
        : null,
    };
  }

  private json(agency: Agency, url: string, ttl: number): Promise<unknown> {
    const now = Date.now();
    const hit = this.cache.get(url);
    if (hit && now - hit.at < ttl) return hit.value;

    if (this.inFlight >= POLICY.maxInFlight) {
      throw new ProviderError(503, "provider_busy", "Provider is busy, try again shortly");
    }

    this.inFlight += 1;
    const value = this.download(agency, url).finally(() => {
      this.inFlight -= 1;
    });
    this.cache.set(url, { at: now, value });
    value.catch(() => {
      if (this.cache.get(url)?.value === value) this.cache.delete(url);
    });
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  private async download(agency: Agency, url: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: { "User-Agent": "latch-au-water/1.0 (+https://github.com/Alike001/latch-au-water)" },
        signal: AbortSignal.timeout(POLICY.timeoutMs),
      });
    } catch {
      throw new ProviderError(503, "publisher_unavailable", `${agency.publisher} could not be reached`);
    }

    const text = await response.text();
    if (!response.ok) throw new ProviderError(503, "publisher_unavailable", `${agency.publisher} answered HTTP ${response.status}`);
    if (text.length > POLICY.maxBytes) throw new ProviderError(502, "publisher_malformed", "Publisher response is too large");

    let body: { error_num?: number; error_msg?: string; licence?: string };
    try {
      body = JSON.parse(text);
    } catch {
      throw new ProviderError(502, "publisher_malformed", `${agency.publisher} did not return JSON`);
    }

    // 125 = "No data for specified variable": the site does not measure it. The caller decides.
    if (body.error_num && body.error_num !== 0 && body.error_num !== NO_DATA_FOR_VARIABLE) {
      throw new ProviderError(502, "publisher_error", `${agency.publisher} reported error ${body.error_num}`);
    }
    if (agency.licenceStamp && body.licence !== agency.licenceStamp) {
      throw new ProviderError(409, "licence_not_confirmed", `Expected licence ${agency.licenceStamp} on the response, got ${body.licence ?? "none"}`);
    }
    return body;
  }
}
