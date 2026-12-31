import { IdentityEmailProof, IdentityEmailRequest } from "../identity-email-forms";

export function RegistrationRequest({ restricted = false }: { restricted?: boolean } = {}) {
  return <IdentityEmailRequest flow="registration" restricted={restricted} />;
}

export function RegistrationProof({ restricted = false }: { restricted?: boolean } = {}) {
  return <IdentityEmailProof flow="registration" restricted={restricted} />;
}
