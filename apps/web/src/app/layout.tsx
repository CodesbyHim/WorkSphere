import type { Metadata } from "next";
import type { ReactNode } from "react";
import "@/app/globals.css";

export const metadata: Metadata = {
  title: "WorkSphere",
  description:
    "WorkSphere is a platform for project management and workflow automation.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-stone-100 font-sans text-stone-950 antialiased">
        {children}
      </body>
    </html>
  );
}
