import type { IntegrationEnvironment } from "../config/integrations.js";
import { canonicalIdentityRecipient } from "../identity/challenge-secrets.js";

export function permitsEmailDelivery(config: IntegrationEnvironment, email: string) {
  return !config.RESEND_TEST_SENDER_RECIPIENT || canonicalIdentityRecipient(email) === config.RESEND_TEST_SENDER_RECIPIENT;
}

export function permitsRegistration(config: IntegrationEnvironment, email: string) {
  return permitsEmailDelivery(config, email) &&
    (!config.REGISTRATION_ALLOWED_RECIPIENTS || config.REGISTRATION_ALLOWED_RECIPIENTS.has(email));
}
