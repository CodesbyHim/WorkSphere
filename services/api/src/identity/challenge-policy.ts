import { z } from "zod";

export type IdentityPurpose = "registration" | "password_reset" | "verify_existing_email";

const limit = (fallback: number, max = 100_000) => z.number().int().min(1).max(max).default(fallback);
const policy = z.strictObject({
  registrationTtlSeconds: limit(3600, 86_400),
  resetTtlSeconds: limit(1800, 86_400),
  verificationTtlSeconds: limit(3600, 86_400),
  intakeTtlSeconds: limit(600, 3600),
  resendCooldownSeconds: limit(90, 86_400),
  livePerPurpose: limit(3, 100),
  reservationsPerRecipientHour: limit(3),
  reservationsPerRecipientDay: limit(6),
  intakePerPeerMinute: limit(10),
  intakePerPeerHour: limit(30),
  intakePerDeploymentMinute: limit(120),
  intakePerRecipientHour: limit(6),
  reservationsPerDeploymentMinute: limit(30),
  reservationsPerDeploymentDay: limit(500),
  proofPerPeerMinute: limit(20),
  completionsPerTokenQuarterHour: limit(5),
  proofPerSubjectQuarterHour: limit(6),
  passwordWorkPerDeploymentMinute: limit(20),
  passwordChangesPerPeerMinute: limit(10),
  confirmationsPerAccountQuarterHour: limit(5),
});

export type IdentityChallengePolicy = z.infer<typeof policy>;
export function createIdentityChallengePolicy(overrides: Partial<IdentityChallengePolicy> = {}) {
  return policy.parse(overrides);
}
