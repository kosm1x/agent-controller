/**
 * Stand-in values for every key of the private settings catalogue
 * (src/lib/private-settings.ts). Under the test runner the getter answers
 * only from what a test passes to `setPrivateSettingsForTest` (this set, or
 * its own); the host file is never read.
 */
import type { PrivateSettingKey } from "../lib/private-settings.js";

export const PRIVATE_SETTINGS_FIXTURE = {
  "operator.name": "Testoperatorname",
  "operator.mail": "operator@example.com",
} as const satisfies Record<PrivateSettingKey, string>;
