import Image from "next/image";
import Link from "next/link";
import { brand } from "@/lib/brand";
import darkLockup from "./brand-assets/lockup-dark.svg";
import lightLockup from "./brand-assets/lockup-light.svg";
import symbol from "./brand-assets/symbol.svg";
import illuminated from "./brand-assets/hero.svg";

export function BrandLockup({ href = "/", variant = "dark", onNavigate }: {
  href?: string; variant?: "dark" | "light"; onNavigate?: React.ComponentProps<typeof Link>["onNavigate"];
}) {
  return <Link href={href} className="brand-lockup" translate="no" onNavigate={onNavigate}>
    <Image src={variant === "light" ? lightLockup : darkLockup} width={173} height={38} unoptimized alt={brand.name} />
  </Link>;
}

export function BrandSymbol({ hero = false, className }: { hero?: boolean; className?: string }) {
  return <Image src={hero ? illuminated : symbol} width={hero ? 630 : 532} height={hero ? 580 : 482}
    unoptimized alt="" className={className} loading={hero ? "eager" : "lazy"} fetchPriority={hero ? "high" : undefined} />;
}
