import type { Prisma } from "../generated/prisma/client.js";

// The credential mutation holds the account lock throughout proof and delivery retirement.
export async function retireCredentialProofs(tx: Prisma.TransactionClient, userId: string, now: Date) {
  await tx.identityChallenge.updateMany({
    where: { userId, consumedAt: null, invalidatedAt: null },
    data: { invalidatedAt: now, tokenDigest: null },
  });
  await tx.$executeRaw`UPDATE identity_email_requests SET status=CASE WHEN expires_at<=${now} THEN 'expired' ELSE 'suppressed' END,
    resolved_at=${now},fingerprint_key_version=NULL,recipient_fingerprint=NULL,recipient_ciphertext=NULL,
    recipient_nonce=NULL,encryption_key_version=NULL,user_id=NULL,credential_version=NULL
    WHERE user_id=${userId}::uuid AND status='pending'`;
  // Anonymous reset intake is fenced by credentialChangedAt at issuance. Leave reserved sends
  // under their existing lease so the provider outcome can still reconcile.
  const cancelled = await tx.emailDelivery.updateManyAndReturn({
    where: { scope: "identity", state: "pending", challenge: { userId } },
    data: { state: "cancelled", errorCode: "credential_changed", terminalAt: now },
    select: { id: true },
  });
  const ids = cancelled.map(row => row.id);
  if (ids.length) {
    await tx.identityDeliverySecret.deleteMany({ where: { deliveryId: { in: ids } } });
    await tx.outboxEvent.updateMany({
      where: { scope: "identity", identityDeliveryId: { in: ids }, state: { notIn: ["completed", "failed"] } },
      data: { state: "completed", completedAt: now, leaseToken: null, leaseUntil: null, errorCode: null },
    });
  }
}
