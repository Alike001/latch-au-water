/**
 * Australian state water agencies that publish live gauge telemetry through a
 * Kisters Hydstra web service under CC BY 4.0, and the metrics we serve from them.
 */

export type AgencyKey = "VIC" | "QLD";

export interface Agency {
  key: AgencyKey;
  state: string;
  publisher: string;
  endpoint: string;
  /** The Hydstra datasource holding live (telemetered, not yet audited) readings. */
  datasource: string;
  /** Fixed UTC offset the agency's Hydstra times use (each response states its own). */
  tzHours: number;
  /** Whether sites publish logger health (Telemetry Overdue flag, battery voltage). */
  healthVariables: boolean;
  licence: "CC BY 4.0";
  /** Licence code the service stamps into every response, when it does. */
  licenceStamp?: string;
  attribution: string;
  copyrightUrl: string;
}

export const AGENCIES: Record<AgencyKey, Agency> = {
  VIC: {
    key: "VIC",
    state: "Victoria",
    publisher: "Victorian Water Measurement Information System (DEECA)",
    endpoint: "https://data.water.vic.gov.au/WMIS/cgi/webservice.exe",
    datasource: "TELEM",
    tzHours: 10,
    healthVariables: false,
    licence: "CC BY 4.0",
    attribution: "© State of Victoria (Department of Energy, Environment and Climate Action), CC BY 4.0",
    copyrightUrl: "https://data.water.vic.gov.au/copyright",
  },
  QLD: {
    key: "QLD",
    state: "Queensland",
    publisher: "Queensland Government Water Monitoring Information Portal",
    endpoint: "https://water-monitoring.information.qld.gov.au/cgi/webservice.exe",
    datasource: "TE",
    tzHours: 10,
    healthVariables: true,
    licence: "CC BY 4.0",
    licenceStamp: "CC_40_BY",
    attribution: "© The State of Queensland, CC BY 4.0",
    copyrightUrl: "https://www.qld.gov.au/legal/copyright/",
  },
};

export interface Metric {
  key: string;
  aliases: string[];
  /** Hydstra variable numbers to try, in order, per agency. */
  variables: Partial<Record<AgencyKey, string[]>>;
}

export const METRICS: Metric[] = [
  {
    key: "water level",
    aliases: ["water level", "stream water level", "river level", "gage height", "gauge height", "stage", "level", "water height"],
    variables: { VIC: ["100.00"], QLD: ["100.00"] },
  },
  {
    key: "discharge",
    aliases: ["discharge", "stream discharge", "streamflow", "stream flow", "flow", "flow rate"],
    variables: { VIC: ["140.00", "141.00"], QLD: ["140.00"] },
  },
  {
    key: "water temperature",
    aliases: ["water temperature", "stream temperature", "river temperature"],
    variables: { VIC: ["450.00"], QLD: ["2080.00"] },
  },
  {
    key: "electrical conductivity",
    aliases: ["electrical conductivity", "conductivity", "ec", "specific conductance"],
    variables: { VIC: ["820.00", "821.00"], QLD: ["2010.00"] },
  },
  {
    key: "dissolved oxygen",
    aliases: ["dissolved oxygen", "do"],
    variables: { VIC: ["215.00"] },
  },
];

/** Logger health variables, read alongside a reading when the site has them. */
export const TELEMETRY_OVERDUE = "905.00";
export const LOGGER_BATTERY = "300.00";

export function findMetric(metric: string): Metric | undefined {
  const wanted = metric.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  return METRICS.find((m) => m.aliases.includes(wanted));
}

/**
 * Sensor identifiers: an explicit state prefix always wins ("VIC 405200",
 * "Queensland 143001C", "WMIS-405200"). A bare 6-digit number is a Victorian
 * site; 6 digits and a letter is a Queensland site.
 */
export function parseSensor(sensor: string): { agency: Agency; site: string } | undefined {
  const s = sensor.trim().toUpperCase().replace(/\s+/g, " ");
  const prefixed = /^(VIC|VICTORIA|WMIS|QLD|QUEENSLAND)[ :/_-]+(?:(?:SITE|STATION|GAUGE|GAGE) )?([0-9]{6}[A-Z]?)$/.exec(s);

  if (prefixed) {
    const key: AgencyKey = /^(VIC|VICTORIA|WMIS)$/.test(prefixed[1]!) ? "VIC" : "QLD";
    return { agency: AGENCIES[key], site: prefixed[2]! };
  }
  if (/^[0-9]{6}$/.test(s)) return { agency: AGENCIES.VIC, site: s };
  if (/^[0-9]{6}[A-Z]$/.test(s)) return { agency: AGENCIES.QLD, site: s };
  return undefined;
}

/** Canonical unit for the unit text an agency publishes; undefined when unknown. */
export function canonicalUnit(published: string): string | undefined {
  const u = published.trim().toLowerCase();
  if (/^(m|metres?|meters?)$/.test(u)) return "m";
  if (/degrees? cel[cs]ius|^°c$|^deg ?c$/.test(u)) return "°C";
  if (/^cumecs$|^m3\/s$|^m\^3\/s$|cubic met(re|er)s? per second/.test(u)) return "m^3/s";
  if (/^ml\/d(ay)?$|megalitres? per day/.test(u)) return "ML/d";
  if (/microsiemens ?\/ ?cm|^us\/cm$|^µs\/cm$/.test(u)) return "µS/cm";
  if (/^ppm$|^mg\/l$/.test(u)) return "mg/L";
  if (/^volts?$/.test(u)) return "V";
  return undefined;
}

/** Quality descriptions that mean the agency itself does not stand behind the value. */
export const REFUSED_QUALITY = /missing|no data|not available|bad|unreliable|suspect|deleted|estimat|unusable|faulty|failed|erroneous/i;
