import type { Redis } from "ioredis";
import { allowAuthBudgets, type AuthBudget } from "./attempt-limit.js";
import type { IdentityChallengePolicy } from "./challenge-policy.js";
import { canonicalIdentityRecipient, isCanonicalIdentityToken, type IdentityChallengeSecrets } from "./challenge-secrets.js";

export class IdentityAdmissionUnavailableError extends Error {
  constructor() { super("Identity admission temporarily unavailable."); }
}

const minute = 60, quarterHour = 900, hour = 3600, day = 86_400;
const budget = (key: string, max: number, windowSeconds: number): AuthBudget =>
  ({ key: `identity:{identity}:${key}:${windowSeconds}`, max, windowSeconds });

export function createIdentityAdmission(redis: Redis, ensureReady: () => Promise<void>,
  policy: IdentityChallengePolicy, secrets: Pick<IdentityChallengeSecrets, "admissionFingerprint">) {
  const peerKey = (remoteAddress: string | undefined) => secrets.admissionFingerprint("peer", remoteAddress ?? "unknown");
  const accountKey = (userId: string) => secrets.admissionFingerprint("account", userId.toLowerCase());
  const intakeIngress = (remoteAddress: string | undefined) => {
    const peer = peerKey(remoteAddress);
    return [
      budget(`intake:peer:${peer}`, policy.intakePerPeerMinute, minute),
      budget(`intake:peer:${peer}`, policy.intakePerPeerHour, hour),
      budget("intake:deployment", policy.intakePerDeploymentMinute, minute),
    ];
  };
  const intakeRecipient = (email: string) =>
    budget(`intake:recipient:${secrets.admissionFingerprint("recipient", email)}`, policy.intakePerRecipientHour, hour);
  async function allow(budgets: AuthBudget[]) {
    try {
      return await allowAuthBudgets(redis, ensureReady, budgets);
    } catch {
      throw new IdentityAdmissionUnavailableError();
    }
  }
  return {
    async admitPublicIntake(remoteAddress: string | undefined, canonicalEmail: string) {
      if (!await allow(intakeIngress(remoteAddress))) return "limited";
      return await allow([intakeRecipient(canonicalEmail)]) ? "admitted" : "suppressed";
    },
    admitIntake(remoteAddress: string | undefined, email: string) {
      const recipient = canonicalIdentityRecipient(email);
      if (!recipient) return Promise.resolve(false);
      return allow([...intakeIngress(remoteAddress), intakeRecipient(recipient)]);
    },
    admitProof(remoteAddress: string | undefined, completionToken?: string) {
      const budgets = [budget(`proof:peer:${peerKey(remoteAddress)}`, policy.proofPerPeerMinute, minute)];
      if (completionToken && isCanonicalIdentityToken(completionToken)) {
        budgets.push(budget(`proof:token:${secrets.admissionFingerprint("token", completionToken)}`,
          policy.completionsPerTokenQuarterHour, quarterHour));
      }
      return allow(budgets);
    },
    admitProofSubject(subject: { userId: string } | { email: string }) {
      if ("userId" in subject) return allow([
        budget(`proof:account:${accountKey(subject.userId)}`, policy.proofPerSubjectQuarterHour, quarterHour),
      ]);
      const recipient = canonicalIdentityRecipient(subject.email);
      if (!recipient) return Promise.resolve(false);
      return allow([budget(`proof:recipient:${secrets.admissionFingerprint("recipient", recipient)}`,
        policy.proofPerSubjectQuarterHour, quarterHour)]);
    },
    admitPasswordWork(confirmationUserId?: string, changePeer?: { remoteAddress: string | undefined }) {
      const budgets = [budget("password:deployment", policy.passwordWorkPerDeploymentMinute, minute)];
      if (confirmationUserId) budgets.push(budget(`password:account:${accountKey(confirmationUserId)}`,
        policy.confirmationsPerAccountQuarterHour, quarterHour));
      if (changePeer) budgets.push(budget(`password:peer:${peerKey(changePeer.remoteAddress)}`,
        policy.passwordChangesPerPeerMinute, minute));
      return allow(budgets);
    },
    admitDeliveryReservation() {
      return allow([
        budget("reservation:deployment", policy.reservationsPerDeploymentMinute, minute),
        budget("reservation:deployment", policy.reservationsPerDeploymentDay, day),
      ]);
    },
  };
}
