import { ImageResponse } from "next/og";

export const alt = "Blood Client — Direct P2P Solana Client & NVMe State";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const STATS = [
  { value: "0.01ms", label: "Hot RPC", accent: true },
  { value: "1.25B", label: "NVMe Accounts", accent: false },
  { value: "Blood-first", label: "NVMe + P2P State", accent: false },
] as const;

export default function Image() {
  return new ImageResponse(
    (
      <div
        style={{
          position: "relative",
          display: "flex",
          flexDirection: "column",
          width: "100%",
          height: "100%",
          backgroundColor: "#050505",
          color: "#f7f4f3",
          fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif",
          overflow: "hidden",
        }}
      >
        {/* Top surgical crimson rule */}
        <div
          style={{
            display: "flex",
            width: "100%",
            height: 4,
            backgroundColor: "#d3202b",
          }}
        />

        {/* Restrained crimson atmospheric corner depth */}
        <div
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            display: "flex",
            width: 720,
            height: 460,
            backgroundImage:
              "radial-gradient(circle at 86% 18%, rgba(211, 32, 43, 0.16) 0%, rgba(211, 32, 43, 0.05) 38%, rgba(5, 5, 5, 0) 72%)",
          }}
        />

        {/* Main padded frame */}
        <div
          style={{
            position: "relative",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            flex: 1,
            padding: "40px 64px 48px 64px",
          }}
        >
          {/* Top hairline header */}
          <div
            style={{
              display: "flex",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingBottom: 22,
              borderBottom: "1px solid rgba(247, 244, 243, 0.14)",
            }}
          >
            <div style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 14 }}>
              <svg width="20" height="26" viewBox="0 0 10 13" xmlns="http://www.w3.org/2000/svg">
                <rect x="4" y="0" width="2" height="2" fill="#d3202b" />
                <rect x="3" y="2" width="4" height="2" fill="#d3202b" />
                <rect x="2" y="4" width="6" height="2" fill="#d3202b" />
                <rect x="1" y="6" width="8" height="4" fill="#d3202b" />
                <rect x="2" y="10" width="6" height="2" fill="#a81620" />
                <rect x="3" y="12" width="4" height="1" fill="#7c1018" />
                <rect x="3" y="5" width="1" height="3" fill="#ff6f68" />
              </svg>
              <div
                style={{
                  display: "flex",
                  fontSize: 20,
                  letterSpacing: "0.14em",
                  color: "#f7f4f3",
                }}
              >
                BLOOD CLIENT
              </div>
              <div
                style={{
                  display: "flex",
                  fontSize: 18,
                  color: "rgba(247, 244, 243, 0.28)",
                }}
              >
                /
              </div>
              <div
                style={{
                  display: "flex",
                  fontSize: 16,
                  letterSpacing: "0.12em",
                  color: "rgba(247, 244, 243, 0.52)",
                }}
              >
                SOLANA MAINNET-BETA
              </div>
            </div>

            <div
              style={{
                display: "flex",
                fontSize: 18,
                letterSpacing: "0.02em",
                color: "rgba(247, 244, 243, 0.72)",
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
              }}
            >
              bloodclient.app
            </div>
          </div>

          {/* Center hero statement + separated right shred pulse */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              justifyContent: "center",
              flex: 1,
              paddingTop: 12,
              paddingBottom: 14,
            }}
          >
            <div
              style={{
                display: "flex",
                flexDirection: "row",
                alignItems: "flex-end",
                justifyContent: "space-between",
                width: "100%",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column" }}>
                <div
                  style={{
                    display: "flex",
                    fontSize: 15,
                    letterSpacing: "0.16em",
                    textTransform: "uppercase",
                    color: "rgba(247, 244, 243, 0.48)",
                    marginBottom: 14,
                  }}
                >
                  DIRECT UDP SHREDS · ED25519 VERIFIED
                </div>
                <div
                  style={{
                    display: "flex",
                    flexDirection: "row",
                    alignItems: "baseline",
                    gap: 20,
                    fontSize: 84,
                    lineHeight: 1.0,
                    letterSpacing: "-0.045em",
                  }}
                >
                  <span style={{ color: "#f7f4f3" }}>Every block.</span>
                  <span style={{ color: "#d3202b" }}>Direct P2P.</span>
                </div>
              </div>

              {/* Cleanly separated right-hand shred pulse telemetry */}
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  width: 248,
                  paddingLeft: 28,
                  paddingBottom: 6,
                  borderLeft: "1px solid rgba(247, 244, 243, 0.12)",
                  gap: 10,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    flexDirection: "row",
                    justifyContent: "space-between",
                    fontSize: 12,
                    letterSpacing: "0.14em",
                    color: "rgba(247, 244, 243, 0.46)",
                  }}
                >
                  <span>SHRED PULSE</span>
                  <span style={{ color: "#d3202b" }}>LIVE</span>
                </div>
                <svg width="220" height="84" viewBox="0 0 220 84" xmlns="http://www.w3.org/2000/svg">
                  <line x1="0" y1="14" x2="220" y2="14" stroke="rgba(247,244,243,0.08)" strokeWidth="1" />
                  <line x1="0" y1="46" x2="220" y2="46" stroke="rgba(247,244,243,0.08)" strokeWidth="1" />
                  <line x1="0" y1="74" x2="220" y2="74" stroke="rgba(247,244,243,0.08)" strokeWidth="1" />
                  <polyline
                    points="0,46 30,46 42,46 54,18 66,62 78,38 92,46 122,46 134,10 146,70 158,34 172,46 220,46"
                    fill="none"
                    stroke="#d3202b"
                    strokeWidth="2.5"
                  />
                  <rect x="131" y="7" width="6" height="6" fill="#ff6f68" />
                  <rect x="51" y="15" width="6" height="6" fill="#d3202b" />
                </svg>
                <div
                  style={{
                    display: "flex",
                    flexDirection: "row",
                    justifyContent: "space-between",
                    fontSize: 12,
                    letterSpacing: "0.08em",
                    color: "rgba(247, 244, 243, 0.36)",
                  }}
                >
                  <span>BLOOD LANG</span>
                  <span>BARE METAL</span>
                </div>
              </div>
            </div>

            <div
              style={{
                display: "flex",
                marginTop: 28,
                fontSize: 24,
                lineHeight: 1.38,
                letterSpacing: "-0.01em",
                color: "rgba(247, 244, 243, 0.76)",
              }}
            >
              Bare-metal Solana client written in Blood · 0.01ms NVMe RPC · 0%-fee swaps
            </div>
          </div>

          {/* Bottom 3-column hairline telemetry strip */}
          <div
            style={{
              display: "flex",
              flexDirection: "row",
              width: "100%",
              paddingTop: 26,
              borderTop: "1px solid rgba(247, 244, 243, 0.16)",
            }}
          >
            {STATS.map((stat, idx) => (
              <div
                key={stat.label}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  flex: 1,
                  paddingLeft: idx === 0 ? 0 : 32,
                  paddingRight: 20,
                  borderLeft: idx === 0 ? "none" : "1px solid rgba(247, 244, 243, 0.12)",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    fontSize: 42,
                    lineHeight: 1.05,
                    letterSpacing: "-0.035em",
                    color: stat.accent ? "#d3202b" : "#f7f4f3",
                  }}
                >
                  {stat.value}
                </div>
                <div
                  style={{
                    display: "flex",
                    marginTop: 8,
                    fontSize: 16,
                    letterSpacing: "0.06em",
                    textTransform: "uppercase",
                    color: "rgba(247, 244, 243, 0.52)",
                  }}
                >
                  {stat.label}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    ),
    { ...size },
  );
}
