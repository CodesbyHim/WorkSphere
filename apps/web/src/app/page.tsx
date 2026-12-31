import type { Viewport } from "next";
import Link from "next/link";
import { BrandLockup } from "./brand";
import { demoAccess } from "./public/demo-access";
import { PublicNavigation } from "./public/product-navigation";
import { WorkSphereOrbit } from "./public/workflow-orbit";
import { ProductPreview } from "./public/product-preview";
import { WorkspaceDemo } from "./public/workspace-demo";
import "./public/public.css";

export const dynamic = "force-dynamic";
export const viewport: Viewport = { themeColor: "#080d0b" };

const capabilities = [
  { title: "Give every project a clear path", description: "Break a project into milestones, tasks and subtasks. Set priorities, assign owners and follow due dates as the work moves forward.", details: ["Projects and milestones", "Tasks and subtasks"] },
  { title: "Keep the team close to the work", description: "Discuss decisions in task comments and attach the files people need. Organization roles and explicit project grants govern who can open each project.", details: ["Comments and attachments", "Scoped project access"] },
  { title: "Follow changes as they happen", description: "Use workflow rules to notify teammates when task status changes. Review project analytics, task activity and audit history within the access you have.", details: ["Workflow rules and live notifications", "Analytics and audit history"] },
];

const journey = [
  { title: "Create an organization", description: "Set up a workspace for your team once you have an account." },
  { title: "Invite your teammates", description: "Invite people by email and assign their organization roles." },
  { title: "Create projects and grant access", description: "Add milestones and give each teammate access to the projects they need." },
  { title: "Assign and track work", description: "Assign tasks, follow changes and review delivery as the work progresses." },
];

export default function HomePage() {
  const registrationEnabled = process.env.REGISTRATION_ENABLED === "true";
  const { registrationRestricted, emailRestricted } = demoAccess();
  const start = registrationEnabled ? { href: "/register", label: registrationRestricted ? "Demo registration" : "Get started" } : { href: "/login", label: "Sign in" };

  return <div className="public-site">
    <a className="public-skip" href="#public-main">Skip to main content</a>
    <header className="public-header" id="top"><div className="public-container public-header-inner">
      <BrandLockup />
      <PublicNavigation registrationEnabled={registrationEnabled} registrationLabel={start.label} />
    </div></header>
    <WorkspaceDemo><main id="public-main" tabIndex={-1}>
      <section className="public-hero public-container" aria-labelledby="hero-title">
        <div className="public-hero-copy">
          <h1 id="hero-title">Everything connected.<br /> Work moves forward.</h1>
          <p>Bring projects, people and progress into one workspace. Plan the work, give teammates the right access and see what moves next.</p>
          <div className="public-actions">
            <Link className="public-button" href={start.href}>{start.label}<span aria-hidden="true">↗</span></Link>
            <a className="public-secondary" href="#preview">Explore the workspace<span aria-hidden="true">↓</span></a>
          </div>
        </div>
        <WorkSphereOrbit />
      </section>
      <section id="product" tabIndex={-1} className="public-section public-capabilities" aria-labelledby="product-heading">
        <div className="public-container">
          <h2 id="product-heading" className="public-title">The work and the people behind it.</h2>
          <div className="public-feature-list">{capabilities.map(capability => <article key={capability.title} className="public-feature">
            <h3>{capability.title}</h3><div><p>{capability.description}</p>
              <ul>{capability.details.map(detail => <li key={detail}>{detail}</li>)}</ul>
            </div>
          </article>)}</div>
        </div>
      </section>
      <section id="preview" tabIndex={-1} className="public-section public-preview" aria-labelledby="preview-heading">
        <div className="public-container">
          <div className="public-section-heading"><h2 id="preview-heading" className="public-title">Inside the workspace.</h2><p>Explore a sample project from task planning to delivery, with illustrative data.</p></div>
          <ProductPreview />
        </div>
      </section>
      <section id="how-it-works" tabIndex={-1} className="public-section" aria-labelledby="journey-heading">
        <div className="public-container public-journey">
          <div><h2 id="journey-heading" className="public-title">From first sign-in to first delivery.</h2>
            <p>{registrationEnabled && registrationRestricted ? "Demo registration requires an approved email address. Use Sign in if you have a demo account." : emailRestricted ? "Sign in with an existing demo account. Email delivery is limited during the demonstration." : registrationEnabled ? "Create an account with an email verification link, or join through an invitation from your team." : "Sign in with an existing account or open the invitation link sent by your organization."}</p>
          </div>
          <ol>{journey.map((step, index) => <li key={step.title}><span className="public-step-number" aria-hidden="true">{index + 1}</span>
            <div><h3>{step.title}</h3><p>{emailRestricted && index === 1 ? "Assign organization roles to teammates as they join. Email invitations are limited during the demonstration." : step.description}</p></div>
          </li>)}</ol>
        </div>
      </section>
      <section className="public-finish" aria-labelledby="finish-title"><div className="public-container">
        <h2 id="finish-title" className="public-title">Bring your next project together.</h2>
        <Link className="public-button" href={start.href}>{start.label}<span aria-hidden="true">↗</span></Link>
      </div></section>
    </main></WorkspaceDemo>
    <footer className="public-footer"><div className="public-container public-footer-inner">
      <BrandLockup href="#top" />
      <nav aria-label="Footer"><a href="#product">Product</a><a href="#preview">Preview</a><Link href="/login">Sign in</Link></nav>
    </div></footer>
  </div>;
}
