import type { Metadata, Viewport } from "next";
import { Bricolage_Grotesque, Instrument_Sans, Jersey_10, Red_Hat_Mono } from "next/font/google";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { WalletTrackerDock } from "@/components/WalletTrackerDock";
import { WalletXRayDrawer } from "@/components/WalletXRayDrawer";
import "./globals.css";

const headline = Bricolage_Grotesque({ subsets: ["latin"], axes: ["opsz"], variable: "--font-headline" });
const text = Instrument_Sans({ subsets: ["latin"], variable: "--font-text" });
const bytes = Red_Hat_Mono({ subsets: ["latin"], variable: "--font-bytes" });
const eight = Jersey_10({ weight: "400", subsets: ["latin"], variable: "--font-eight" });

export const metadata: Metadata = {
  metadataBase: new URL("https://bloodclient.app"),
  title: "Blood Client",
  description: "A Solana node and an AMM, written in Blood.",
  openGraph: {
    siteName: "Blood Client",
    type: "website",
    // The same picture that the preview bots get from `proxy.ts`.
    images: [{ url: "/og.jpg?v=9", width: 1200, height: 630 }],
  },
  twitter: {
    card: "summary_large_image",
  },
};

export const viewport: Viewport = { themeColor: "#050505" };

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${headline.variable} ${text.variable} ${bytes.variable} ${eight.variable}`}>
      <head>
        <link rel="preconnect" href="https://node.bloodclient.app" crossOrigin="anonymous" />
        <link rel="dns-prefetch" href="https://node.bloodclient.app" />
      </head>
      <body className="overflow-x-clip">
        <Header />
        {children}
        <Footer />
        <WalletXRayDrawer />
        <WalletTrackerDock />
      </body>
    </html>
  );
}
