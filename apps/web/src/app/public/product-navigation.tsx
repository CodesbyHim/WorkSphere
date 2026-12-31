"use client";

import Link from "next/link";
import { useRef, useState } from "react";

const sections = [["#product", "Product"], ["#preview", "Preview"], ["#how-it-works", "How it works"]] as const;

export function PublicNavigation({ registrationEnabled, registrationLabel = "Get started" }: { registrationEnabled: boolean; registrationLabel?: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <div className="public-navigation" onKeyDown={event => {
    if (event.key !== "Escape" || !open) return;
    setOpen(false);
    trigger.current?.focus();
  }}>
    <button ref={trigger} type="button" className="public-menu" aria-controls="public-navigation" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "Close menu" : "Menu"}</button>
    <nav id="public-navigation" aria-label="Main navigation" data-open={open}>
      <div className="public-nav-sections">{sections.map(([href, label]) => <a key={href} href={href} onClick={() => setOpen(false)}>{label}</a>)}</div>
      <div className="public-nav-account">
        <Link className="public-nav-signin" href="/login">Sign in</Link>
        {registrationEnabled && <Link className="public-button" href="/register">{registrationLabel}<span aria-hidden="true">↗</span></Link>}
      </div>
    </nav>
  </div>;
}
