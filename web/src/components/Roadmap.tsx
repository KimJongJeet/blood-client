"use client";

import { ArrowRight, ArrowUpRight } from "@phosphor-icons/react";
import Link from "next/link";
import type { CSSProperties } from "react";
import {
  paintRoad,
  ROADMAP_METRICS,
  ROADMAP_PHASES,
  type RoadmapMetricTone,
  type RoadmapStatus,
  STEPS,
} from "@/lib/road";
import { usePixels } from "@/lib/use-pixels";
import { ButtonLink } from "./Button";

const METRIC_TONE: Record<RoadmapMetricTone, string> = {
  bone: "text-bone",
  up: "text-bone",
  accent: "text-accent",
};

const STATUS_META: Record<RoadmapStatus, { label: string; textClass: string; barClass: string }> = {
  shipped: { label: "Shipped", textClass: "text-up", barClass: "bg-up" },
  active: { label: "In progress", textClass: "text-accent", barClass: "bg-accent" },
  next: { label: "Planned", textClass: "text-white/60", barClass: "bg-white/25" },
};

/** What is shipped and what comes next along the Blood vein. `full` renders the complete technical roadmap page. */
export function Roadmap({ full = false }: { full?: boolean }) {
  // Station centers align to each step's start edge on desktop (`xl:px-11` = 44px) and to each step's first line on mobile (`py-7` = 28px, midpoint 14px).
  const canvas = usePixels(3, 14, (field, seconds, size) => {
    const down = field.height > field.width;
    const [edge, line, long, parts] = down
      ? [28, 14, field.height * size, STEPS.length]
      : [44, 0, field.width * size, STEPS.length + 0.5];
    paintRoad(
      field,
      seconds,
      STEPS.map((_, i) => Math.round((edge + line + (i * (long - 2 * edge)) / parts) / size)),
    );
  });

  const doneCount = STEPS.filter((step) => step.done).length;
  const activeStep = STEPS[doneCount];

  const veinCard = (
    <div className={`card relative overflow-hidden ${full ? "mt-4" : "mt-5"}`}>
      <div
        aria-hidden
        className="absolute inset-y-0 left-3 w-[63px] xl:inset-x-0 xl:inset-y-auto xl:top-1/2 xl:h-[63px] xl:w-auto xl:-translate-y-1/2"
      >
        <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />
      </div>
      <ol className="relative grid auto-rows-fr py-7 pl-[90px] pr-5 xl:auto-rows-auto xl:grid-cols-[repeat(8,minmax(0,2fr))_minmax(0,3fr)] xl:grid-rows-[1fr_64px_1fr] xl:px-11 xl:py-9">
        {STEPS.map(({ name, says, done }, i) => {
          const isFrontier = !done && i === doneCount;
          const indexLabel = String(i + 1).padStart(2, "0");
          return (
            <li
              key={name}
              style={{ "--at": `${i + 1} / span ${i + 1 < STEPS.length ? 2 : 1}` } as CSSProperties}
              className={`min-w-0 max-xl:pb-6 last:max-xl:pb-0 xl:border-l xl:pl-3.5 xl:[grid-column:var(--at)] ${
                done ? "xl:border-accent/65" : isFrontier ? "xl:border-accent/35" : "xl:border-white/15"
              } ${i % 2 ? "xl:row-start-3 xl:pt-3.5" : "xl:row-start-1 xl:pb-3.5"}`}
            >
              <div className="flex items-baseline gap-2 xl:flex-col xl:gap-0.5">
                <span
                  className={`shrink-0 font-mono text-[12px] font-semibold tabular-nums leading-none ${
                    done ? "text-up/90" : isFrontier ? "text-accent" : "text-white/55"
                  }`}
                >
                  {indexLabel}
                </span>
                <h3
                  className={`font-display text-[20px] leading-[28px] xl:text-[18px] xl:leading-[1.2] ${
                    done ? "text-bone" : isFrontier ? "text-bone/90" : "text-white/70"
                  }`}
                >
                  {name}{" "}
                  <span className="sr-only">
                    {done ? "(shipped)" : isFrontier ? "(in progress)" : "(planned)"}
                  </span>
                </h3>
              </div>
              <p
                className={`mt-1.5 break-words text-pretty text-[14.5px] leading-[1.48] xl:text-[13.5px] xl:leading-[1.46] ${
                  done ? "text-white/72" : isFrontier ? "text-white/65" : "text-white/52"
                } ${i + 1 < STEPS.length ? "xl:pr-4" : ""}`}
              >
                {says}
              </p>
            </li>
          );
        })}
      </ol>
    </div>
  );

  if (!full) {
    return (
      <section id="roadmap" className="mt-14 scroll-mt-24">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <h2 className="font-display text-[34px] leading-[1.13]">Roadmap</h2>
          <Link
            href="/roadmap"
            className="group inline-flex items-center gap-2 text-[17px] font-semibold text-accent transition-colors hover:text-white"
          >
            Full technical roadmap
            <ArrowRight size={18} weight="bold" className="transition-transform group-hover:translate-x-1" />
          </Link>
        </div>
        {veinCard}
      </section>
    );
  }

  return (
    <div id="roadmap" className="scroll-mt-24 space-y-12">
      {/* 1. Live Engineering Metrics Bar */}
      <section aria-label="Engineering metrics">
        <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[16px] border border-white/10 bg-white/10 lg:grid-cols-5">
          {ROADMAP_METRICS.map((metric, idx) => (
            <div
              key={metric.label}
              className={`flex min-w-0 flex-col justify-start bg-panel px-4 py-4 sm:px-5 sm:py-4.5 ${
                idx === 0 ? "max-lg:col-span-2" : ""
              }`}
            >
              <dt className="text-[12.5px] font-medium leading-tight text-white/60">{metric.label}</dt>
              <dd className={`mt-2 figures text-[20px] leading-[1.15] sm:text-[23px] xl:text-[24px] ${METRIC_TONE[metric.tone]}`}>
                {metric.value}
              </dd>
              <p className="mt-1.5 text-[12.5px] leading-snug text-white/60">{metric.sub}</p>
            </div>
          ))}
        </dl>
      </section>

      {/* 2. Animated Pixel-Vein Timeline */}
      <section aria-labelledby="milestone-arc-heading">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
          <h2 id="milestone-arc-heading" className="font-display text-[26px] leading-[1.15] sm:text-[30px]">
            Milestone arc
          </h2>
          <p className="font-mono text-[12.5px] tabular-nums text-white/55">
            <span className="text-up">
              {doneCount} / {STEPS.length} shipped
            </span>
            {activeStep && (
              <>
                <span aria-hidden className="mx-2 text-white/25">
                  ·
                </span>
                Active frontier: <span className="text-accent">{activeStep.name}</span>
              </>
            )}
          </p>
        </div>
        {veinCard}
      </section>

      {/* 3. Detailed Phase Matrix */}
      <section aria-labelledby="engineering-phases-heading">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-3">
          <div>
            <h2 id="engineering-phases-heading" className="font-display text-[26px] leading-[1.15] sm:text-[30px]">
              Engineering phases
            </h2>
            <p className="mt-1.5 text-[15.5px] leading-[1.5] text-white/65">
              Subsystem delivery ledger from zero-dependency P2P gossip to independent consensus verification.
            </p>
          </div>
          <nav aria-label="Jump to phase" className="flex flex-wrap items-center gap-x-5 gap-y-1.5 font-mono text-[13px]">
            {ROADMAP_PHASES.map((phase) => (
              <a
                key={phase.id}
                href={`#${phase.id}`}
                className="text-white/70 underline decoration-white/20 underline-offset-4 transition-colors hover:text-accent hover:decoration-accent"
              >
                {phase.code}
              </a>
            ))}
          </nav>
        </div>

        <div className="mt-6 space-y-6">
          {ROADMAP_PHASES.map((phase) => {
            const shippedInPhase = phase.deliverables.filter((item) => item.status === "shipped").length;
            const activeInPhase = phase.deliverables.filter((item) => item.status === "active").length;
            const totalInPhase = phase.deliverables.length;
            const displayStatus: RoadmapStatus =
              phase.status === "next" && activeInPhase > 0 ? "active" : phase.status;
            const phaseMeta = STATUS_META[displayStatus];
            const shippedPct = (shippedInPhase / totalInPhase) * 100;
            const activePct = (activeInPhase / totalInPhase) * 100;

            return (
              <article key={phase.id} id={phase.id} className="card scroll-mt-24 overflow-hidden">
                <header className="border-b border-white/10 bg-white/[0.025] px-5 py-5 sm:px-7 sm:py-6">
                  <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[13px]">
                      <span className="text-white/65">{phase.code}</span>
                      <span aria-hidden className="text-white/25">
                        ·
                      </span>
                      <span className={`font-semibold ${phaseMeta.textClass}`}>{phaseMeta.label}</span>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-[12.5px] tabular-nums text-white/65">
                        {shippedInPhase === totalInPhase
                          ? `${shippedInPhase} / ${totalInPhase} live`
                          : `${activeInPhase} active · ${totalInPhase - shippedInPhase - activeInPhase} planned`}
                      </span>
                      <span
                        aria-hidden
                        className="flex h-[3px] w-16 overflow-hidden bg-white/12"
                      >
                        {shippedPct > 0 && (
                          <span className="h-full bg-up" style={{ width: `${shippedPct}%` }} />
                        )}
                        {activePct > 0 && (
                          <span className="h-full bg-accent" style={{ width: `${activePct}%` }} />
                        )}
                      </span>
                    </div>
                  </div>
                  <h3 className="mt-2 font-display text-[22px] leading-[1.18] text-bone sm:text-[26px]">
                    {phase.title}
                  </h3>
                  <p className="mt-1.5 max-w-[78ch] text-[15px] leading-[1.55] text-white/65">
                    {phase.summary}
                  </p>
                </header>

                <ul className="divide-y divide-white/10">
                  {phase.deliverables.map((item) => {
                    const itemMeta = STATUS_META[item.status];
                    const isPlannedTarget = item.status !== "shipped";
                    return (
                      <li
                        key={item.id}
                        className="grid gap-4 px-5 py-5 transition-colors hover:bg-white/[0.018] sm:px-7 sm:py-5.5 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1.65fr)_minmax(152px,auto)] lg:items-start lg:gap-x-8"
                      >
                        {/* Left column: deliverable name, optional active/planned state, and subsystem code paths */}
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                            <h4 className="font-display text-[19px] leading-[1.25] text-bone">
                              {item.title}
                            </h4>
                            {isPlannedTarget && (
                              <span className={`font-mono text-[12px] font-medium ${itemMeta.textClass}`}>
                                {itemMeta.label}
                              </span>
                            )}
                          </div>
                          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[12.5px] leading-relaxed text-[#ffc9a8]">
                            {isPlannedTarget && (
                              <span className="text-white/60">
                                Target:
                              </span>
                            )}
                            {item.subsystems.map((path, pathIdx) => (
                              <span key={path} className="inline-flex items-center gap-2 [overflow-wrap:anywhere]">
                                {pathIdx > 0 && (
                                  <span aria-hidden className="text-white/25">
                                    ·
                                  </span>
                                )}
                                <code>{path}</code>
                              </span>
                            ))}
                          </div>
                        </div>

                        {/* Middle column: concise technical spec & verified invariants */}
                        <div className="min-w-0">
                          <p className="text-[15px] leading-[1.58] text-white/78">{item.summary}</p>
                          <p className="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[12.5px] tabular-nums text-white/60">
                            {item.specs.map((spec, specIdx) => (
                              <span key={spec} className="inline-flex items-center gap-2.5">
                                {specIdx > 0 && (
                                  <span aria-hidden className="text-white/25">
                                    ·
                                  </span>
                                )}
                                <span>{spec}</span>
                              </span>
                            ))}
                          </p>
                        </div>

                        {/* Right column: matching docs chapters & live routes */}
                        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 lg:flex-col lg:items-end lg:gap-y-2 lg:pt-0.5">
                          {item.links.map((link) => (
                            <Link
                              key={`${item.id}-${link.href}`}
                              href={link.href}
                              className={`group inline-flex items-center gap-1.5 whitespace-nowrap text-[14px] font-semibold transition-colors ${
                                link.kind === "docs"
                                  ? "text-accent hover:text-white"
                                  : "text-white/75 hover:text-white"
                              }`}
                            >
                              <span>{link.label}</span>
                              {link.kind === "docs" ? (
                                <ArrowUpRight
                                  size={15}
                                  weight="bold"
                                  aria-hidden
                                  className="shrink-0 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5"
                                />
                              ) : (
                                <ArrowRight
                                  size={14}
                                  weight="bold"
                                  aria-hidden
                                  className="shrink-0 transition-transform group-hover:translate-x-0.5"
                                />
                              )}
                            </Link>
                          ))}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </article>
            );
          })}
        </div>
      </section>

      {/* 4. Architecture Verification Footer Note */}
      <section
        aria-labelledby="roadmap-verification-heading"
        className="card flex flex-col gap-6 bg-[radial-gradient(ellipse_640px_320px_at_8%_0%,#320911,transparent)] px-5 py-6 sm:px-7 sm:py-7 lg:flex-row lg:items-center lg:justify-between"
      >
        <div className="min-w-0">
          <p className="font-mono text-[12.5px] text-white/60">
            Architecture verification
          </p>
          <h2
            id="roadmap-verification-heading"
            className="mt-1.5 font-display text-[22px] leading-tight text-bone sm:text-[25px]"
          >
            Inspect every shipped subsystem in code and live on mainnet
          </h2>
          <p className="mt-2 max-w-[66ch] text-[15px] leading-[1.58] text-white/70">
            All seven shipped milestones run in production on Blood-first NVMe state and direct P2P ingestion,
            with automatic upstream fallback on cold or edge paths.
            Trace wire layouts and state internals in the documentation, benchmark endpoints live on Blood RPC,
            or audit the Blood and Rust source tree directly.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3 sm:flex-nowrap">
          <ButtonLink href="/docs" after={ArrowRight}>
            Technical docs
          </ButtonLink>
          <ButtonLink href="/rpc" look="quiet">
            Blood RPC
          </ButtonLink>
          <ButtonLink href="/source" look="quiet">
            Source tree
          </ButtonLink>
        </div>
      </section>
    </div>
  );
}
