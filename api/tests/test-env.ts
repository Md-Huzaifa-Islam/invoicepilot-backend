/** Test infrastructure: the compose Postgres (or the CI service) on the default host port. */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgresql://invoicepilot:invoicepilot@localhost:5450/invoicepilot_test';
