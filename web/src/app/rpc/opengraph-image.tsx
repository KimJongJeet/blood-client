import { ImageResponse } from "next/og";

export const alt = "Blood RPC — 0.01ms Bare-metal Solana NVMe State, Prophet QUIC & Jito Dual-Rail";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const STATS = [
  { value: "0.37ms", label: "500-Token Whale", accent: false },
  { value: "48 RPC · gRPC", label: "Yellowstone + WS", accent: false },
  { value: "1.25B", label: "Blood-first NVMe", accent: true },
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

        {/* Restrained crimson depth glow */}
        <div
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            display: "flex",
            width: 780,
            height: 440,
            backgroundImage:
              "radial-gradient(circle at 22% 38%, rgba(211, 32, 43, 0.16) 0%, rgba(211, 32, 43, 0.04) 42%, rgba(5, 5, 5, 0) 74%)",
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
                  color: "#d3202b",
                }}
              >
                BLOOD RPC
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
              rpc.bloodclient.app
            </div>
          </div>

          {/* Center massive crimson stat + bare hairline latency ruler */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              justifyContent: "center",
              flex: 1,
              paddingTop: 10,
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
                    marginBottom: 8,
                  }}
                >
                  HOT NVME ACCOUNT READ
                </div>
                <div
                  style={{
                    display: "flex",
                    fontSize: 132,
                    lineHeight: 0.94,
                    letterSpacing: "-0.055em",
                    color: "#d3202b",
                  }}
                >
                  0.01ms
                </div>
              </div>

              {/* Minimal precision latency scale bars (bare hairlines, zero pills) */}
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  width: 410,
                  paddingLeft: 32,
                  paddingBottom: 10,
                  borderLeft: "1px solid rgba(247, 244, 243, 0.12)",
                  gap: 18,
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "row",
                      justifyContent: "space-between",
                      fontSize: 14,
                      letterSpacing: "0.08em",
                      color: "#f7f4f3",
                    }}
                  >
                    <span>NVME LOCAL READ</span>
                    <span style={{ color: "#d3202b" }}>0.01ms</span>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      width: "100%",
                      height: 4,
                      backgroundColor: "rgba(247, 244, 243, 0.08)",
                    }}
                  >
                    <div style={{ display: "flex", width: 12, height: 4, backgroundColor: "#d3202b" }} />
                  </div>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "row",
                      justifyContent: "space-between",
                      fontSize: 14,
                      letterSpacing: "0.08em",
                      color: "rgba(247, 244, 243, 0.72)",
                    }}
                  >
                    <span>500-TOKEN WHALE SCAN</span>
                    <span>0.37ms</span>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      width: "100%",
                      height: 4,
                      backgroundColor: "rgba(247, 244, 243, 0.08)",
                    }}
                  >
                    <div style={{ display: "flex", width: 44, height: 4, backgroundColor: "#f7f4f3" }} />
                  </div>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "row",
                      justifyContent: "space-between",
                      fontSize: 14,
                      letterSpacing: "0.08em",
                      color: "rgba(247, 244, 243, 0.44)",
                    }}
                  >
                    <span>EXTERNAL HTTPS RPC</span>
                    <span>80-240ms</span>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      width: "100%",
                      height: 4,
                      backgroundColor: "rgba(247, 244, 243, 0.08)",
                    }}
                  >
                    <div style={{ display: "flex", width: "92%", height: 4, backgroundColor: "rgba(247, 244, 243, 0.24)" }} />
                  </div>
                </div>
              </div>
            </div>

            <div
              style={{
                display: "flex",
                marginTop: 26,
                fontSize: 24,
                lineHeight: 1.38,
                letterSpacing: "-0.01em",
                color: "rgba(247, 244, 243, 0.76)",
                maxWidth: 1020,
              }}
            >
              Blood RPC — Bare-metal Solana NVMe State, Prophet QUIC &amp; Jito Dual-Rail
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
                    fontSize: 38,
                    lineHeight: 1.08,
                    letterSpacing: "-0.03em",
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
