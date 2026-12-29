import { ImageResponse } from "next/og";

export const alt = "Blood Screener — Bare-Metal SVM Terminal";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const STATS = [
  { value: "0%", label: "Swap Fee", accent: true },
  { value: "BTAP v2", label: "Shred Stream", accent: false },
  { value: "Prophet", label: "Direct QUIC", accent: false },
] as const;

function sanitizeMint(raw: string | undefined): {
  prefix: string;
  suffix: string;
  isShortened: boolean;
  fullValid: string | null;
} {
  let decoded = "";
  if (typeof raw === "string") {
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = raw.replace(/%[0-9A-Fa-f]{0,2}/g, "");
    }
  }
  const clean = decoded
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();

  if (BASE58_RE.test(clean)) {
    return {
      prefix: clean.slice(0, 4),
      suffix: clean.slice(-4),
      isShortened: true,
      fullValid: clean,
    };
  }

  const safe = clean.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 24);
  if (!safe) {
    return {
      prefix: "SOLANA MINT",
      suffix: "",
      isShortened: false,
      fullValid: null,
    };
  }
  if (safe.length > 12) {
    return {
      prefix: safe.slice(0, 4),
      suffix: safe.slice(-4),
      isShortened: true,
      fullValid: null,
    };
  }
  return {
    prefix: safe,
    suffix: "",
    isShortened: false,
    fullValid: null,
  };
}

export default async function Image({
  params,
}: {
  params: Promise<{ mint: string }>;
}) {
  const resolved = await params;
  const target = sanitizeMint(resolved?.mint);
  const headlineSize = !target.isShortened && target.prefix.length > 9 ? 64 : 92;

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
            right: 0,
            display: "flex",
            width: 720,
            height: 460,
            backgroundImage:
              "radial-gradient(circle at 84% 24%, rgba(211, 32, 43, 0.15) 0%, rgba(211, 32, 43, 0.04) 40%, rgba(5, 5, 5, 0) 72%)",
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
                BLOOD SCREENER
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
              bloodclient.app/screener
            </div>
          </div>

          {/* Center live-terminal preview band */}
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
              <div style={{ display: "flex", flexDirection: "column", maxWidth: 640 }}>
                <div
                  style={{
                    display: "flex",
                    fontSize: 15,
                    letterSpacing: "0.16em",
                    textTransform: "uppercase",
                    color: "rgba(247, 244, 243, 0.48)",
                    marginBottom: 10,
                  }}
                >
                  TOKEN MINT · LIVE TERMINAL
                </div>

                <div
                  style={{
                    display: "flex",
                    flexDirection: "row",
                    alignItems: "baseline",
                    fontSize: headlineSize,
                    lineHeight: 1.0,
                    letterSpacing: "-0.04em",
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                  }}
                >
                  <span style={{ color: "#f7f4f3" }}>{target.prefix}</span>
                  {target.isShortened ? <span style={{ color: "#d3202b" }}>...</span> : null}
                  {target.isShortened ? <span style={{ color: "#f7f4f3" }}>{target.suffix}</span> : null}
                </div>

                {target.fullValid ? (
                  <div
                    style={{
                      display: "flex",
                      marginTop: 12,
                      fontSize: 16,
                      letterSpacing: "0.02em",
                      color: "rgba(247, 244, 243, 0.42)",
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                    }}
                  >
                    {target.fullValid}
                  </div>
                ) : null}
              </div>

              {/* Minimal hairline SVM tape / candle terminal graphic */}
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  width: 364,
                  height: 178,
                  borderLeft: "1px solid rgba(247, 244, 243, 0.12)",
                  paddingLeft: 32,
                  justifyContent: "space-between",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    flexDirection: "row",
                    justifyContent: "space-between",
                    fontSize: 13,
                    letterSpacing: "0.14em",
                    color: "rgba(247, 244, 243, 0.46)",
                  }}
                >
                  <span>SHRED FEED</span>
                  <span style={{ color: "#d3202b" }}>UDP DIRECT</span>
                </div>

                <svg width="332" height="122" viewBox="0 0 332 122" xmlns="http://www.w3.org/2000/svg">
                  <line x1="0" y1="18" x2="332" y2="18" stroke="rgba(247,244,243,0.08)" strokeWidth="1" />
                  <line x1="0" y1="58" x2="332" y2="58" stroke="rgba(247,244,243,0.08)" strokeWidth="1" />
                  <line x1="0" y1="98" x2="332" y2="98" stroke="rgba(247,244,243,0.08)" strokeWidth="1" />

                  <line x1="20" y1="74" x2="20" y2="112" stroke="rgba(247,244,243,0.34)" strokeWidth="1.5" />
                  <rect x="14" y="82" width="12" height="20" fill="rgba(247,244,243,0.22)" />

                  <line x1="56" y1="62" x2="56" y2="102" stroke="rgba(247,244,243,0.45)" strokeWidth="1.5" />
                  <rect x="50" y="68" width="12" height="22" fill="rgba(247,244,243,0.34)" />

                  <line x1="92" y1="68" x2="92" y2="106" stroke="#d3202b" strokeWidth="1.5" />
                  <rect x="86" y="76" width="12" height="18" fill="#d3202b" />

                  <line x1="128" y1="52" x2="128" y2="92" stroke="rgba(247,244,243,0.58)" strokeWidth="1.5" />
                  <rect x="122" y="60" width="12" height="22" fill="rgba(247,244,243,0.52)" />

                  <line x1="164" y1="38" x2="164" y2="82" stroke="rgba(247,244,243,0.72)" strokeWidth="1.5" />
                  <rect x="158" y="46" width="12" height="24" fill="rgba(247,244,243,0.68)" />

                  <line x1="200" y1="46" x2="200" y2="80" stroke="#d3202b" strokeWidth="1.5" />
                  <rect x="194" y="52" width="12" height="18" fill="#d3202b" />

                  <line x1="236" y1="26" x2="236" y2="70" stroke="#f7f4f3" strokeWidth="1.5" />
                  <rect x="230" y="34" width="12" height="26" fill="#f7f4f3" />

                  <line x1="272" y1="14" x2="272" y2="58" stroke="#f7f4f3" strokeWidth="1.5" />
                  <rect x="266" y="22" width="12" height="24" fill="#f7f4f3" />

                  <line x1="308" y1="6" x2="308" y2="48" stroke="#ff6f68" strokeWidth="1.5" />
                  <rect x="302" y="14" width="12" height="22" fill="#d3202b" />

                  <polyline
                    points="20,92 56,79 92,85 128,70 164,58 200,61 236,46 272,33 308,24"
                    fill="none"
                    stroke="#ff6f68"
                    strokeWidth="1.5"
                  />
                </svg>

                <div
                  style={{
                    display: "flex",
                    flexDirection: "row",
                    justifyContent: "space-between",
                    fontSize: 13,
                    letterSpacing: "0.08em",
                    color: "rgba(247, 244, 243, 0.38)",
                  }}
                >
                  <span>ZERO-FEE ROUTER</span>
                  <span>SUB-SLOT</span>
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
                color: "rgba(247, 244, 243, 0.78)",
              }}
            >
              Blood Screener — Bare-Metal SVM Terminal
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
                    fontSize: 40,
                    lineHeight: 1.05,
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
