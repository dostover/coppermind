import type { Metadata } from "next";
import { Inter, Source_Serif_4 } from "next/font/google";
import { Suspense } from "react";
import { Nav } from "@/components/Nav";
import { foldersRepo } from "@/lib/db";
import "./globals.css";

// Serif for the user's writing and headings, sans for controls. next/font
// self-hosts both at build time, so the running app makes no font requests.
const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const sourceSerif = Source_Serif_4({ subsets: ["latin"], variable: "--font-source-serif", display: "swap" });

export const metadata: Metadata = {
  title: "Inkwell",
  description: "Turn handwritten pages into a searchable, corrected knowledge library.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${inter.variable} ${sourceSerif.variable}`}>
      <body>
        <div className="app-shell">
          <Suspense>
            <Nav projects={foldersRepo.listAll().map((f) => ({ id: f.id, name: f.name }))} />
          </Suspense>
          <main>
            <div className="main-inner">{children}</div>
          </main>
        </div>
      </body>
    </html>
  );
}
