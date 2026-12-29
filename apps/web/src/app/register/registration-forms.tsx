import { IdentityEmailProof, IdentityEmailRequest } from "../identity-email-forms";

export function RegistrationRequest() {
  return <IdentityEmailRequest flow="registration" />;
}

export function RegistrationProof() {
  return <IdentityEmailProof flow="registration" />;
}
