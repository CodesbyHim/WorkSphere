import type { ReactNode } from "react";
import { BrandLockup, BrandSymbol } from "./brand";
import "./auth.css";

export const authInput = "auth-input";
export const authButton = "auth-button";
export const authLink = "auth-link";

export function AuthFrame({ title, children, description }: { title: string; children: ReactNode; description?: string }) {
  return <main className="auth-layout">
    <div className="auth-aside">
      <BrandLockup />
      <div className="auth-art" aria-hidden="true"><BrandSymbol /></div>
      <p>Projects, people and progress in one workspace.</p>
    </div>
    <div className="auth-area">
      <div className="auth-mobile-brand"><BrandLockup variant="light" /></div>
      <section className="auth-form" aria-labelledby="auth-title">
        <div className="auth-heading"><h1 id="auth-title">{title}</h1>{description && <p>{description}</p>}</div>
        {children}
      </section>
    </div>
  </main>;
}
