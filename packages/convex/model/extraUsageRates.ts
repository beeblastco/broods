import type { ResourceCaps } from "./planLimits";

// What a Pro owner pays per hour or GB past the plan's included amounts, in euros. An hour is
// the meter's default-size hour, as the caps are. The one place a price change is made.
// Once extra usage is charged, change a price only between months: a month is worked out whole
// at the prices of the day.
export const EXTRA_USAGE_RATES_EUR: ResourceCaps = {
  sandboxHours: 0.1,
  hostedMcpHours: 0.05,
  storageGb: 0.05,
  egressGb: 0.06,
};
