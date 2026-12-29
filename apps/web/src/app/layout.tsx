import type { Metadata } from "next";
import localFont from "next/font/local";
import type { ReactNode } from "react";
import { brand } from "@/lib/brand";
import "@/app/globals.css";

const geist = localFont({ src: "./fonts/geist.woff2", weight: "100 900", variable: "--type-geist", display: "swap" });
const manrope = localFont({ src: "./fonts/manrope.woff2", weight: "200 800", variable: "--type-manrope", display: "swap" });

export const metadata: Metadata = {
  title: brand.name,
  description: brand.description,
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${geist.variable} ${manrope.variable}`}>
      <body className="bg-stone-100 font-sans text-stone-950 antialiased">
        {children}
      </body>
    </html>
  );
}
