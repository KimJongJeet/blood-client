"use client";

import { ArrowElbowDownRight, ChartLineUp, Check, Eye } from "@phosphor-icons/react";
import { motion } from "motion/react";
import Link from "next/link";
import { type CSSProperties, type ReactNode, useEffect, useMemo, useState } from "react";
import { Button, ButtonLink } from "@/components/Button";
import { Panorama } from "@/components/Panorama";
import { Face } from "@/components/Picture";
import type { ExplorerAddressData } from "@/lib/explorer-read";
import { about, coinName, since, sol, treasures, won, worth } from "@/lib/explorer-words";
import { count } from "@/lib/format";
import { amount, dollars, price } from "@/lib/money";
import { terminalMeta } from "@/lib/trade-origin";
import { useWalletTracker } from "@/lib/use-wallet-tracker";
import { Vault } from "@/lib/vault";
import { AddressLists } from "./AddressLists";
import { ExplorerSearch } from "./ExplorerSearch";
import { Glyph, Mask } from "./Mask";
import { Facts, Hash, Strip, TIME, useRead } from "./Rows";

const at = (address: string) => `/explorer/address/${address}`;

/** One address: a chest as full as the wallet is rich, a coin as large as a wheel, or the cogs of a program. */
export function ExplorerAddressView({ address }: { address: string }) {
  const { data, gone } = useRead<ExplorerAddressData>(`/api/explorer/address/${address}`);
  const [vault] = useState(() => new Vault());
  const [spots, setSpots] = useState<CSSProperties[]>([]);
  const coin = data?.mintInfo ?? null;
  const faces = useMemo(() => (!data || data.kind === "program" ? [] : data.kind === "mint" ? [address] : treasures(data)), [data, address]);

  useEffect(() => {
    vault.built = () => {
      const { width, height } = vault;
      setSpots(vault.spots.map(({ x, y, r }) => ({ left: `${((x - r) / width) * 100}%`, top: `${((y - r) / height) * 100}%`, width: `${((2 * r + 1) / width) * 100}%`, height: `${((2 * r + 1) / height) * 100}%` })));
    };
    vault.stale = true;
  }, [vault]);
  useEffect(() => {
    if (data) vault.hold(data.kind === "program" ? "program" : data.kind === "mint" ? "coin" : "wallet", coin ? coin.mcapUsd : worth(data), faces.length);
  }, [vault, data, coin, faces]);

  const { title, lead } = data ? about(data) : { title: "Address", lead: gone ?? "One address on Solana." };
  // Of USDC and SOL we only know the name. Coins that our books follow have a pool there, or what their mint allows.
  const traded = (coin?.pool || coin?.safety ? coin.mint : undefined) ?? (data?.kind === "pool" ? data.nvmeTokens?.find(coinName)?.mint : undefined);

  return (
    <main className="wrap pt-6 sm:pt-7">
      <div className="relative">
        <Panorama title={title} lead={lead} show={vault} high="lg:min-h-[420px]">
          <ExplorerSearch />
          <div className="mt-4 min-h-[46px]">
            {traded && <ButtonLink look="bone" icon={ChartLineUp} href={`/screener/${traded}`}>See its chart</ButtonLink>}
            {data?.kind === "wallet" && <Track address={address} name={data.label ?? undefined} />}
          </div>
        </Panorama>
        {data && spots.map((spot, i) => faces[i] && (
          <motion.span key={faces[i]} className="absolute" style={spot} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.3, delay: data.kind === "mint" ? 0 : vault.settles }}>
            {faces[i] === address ? <Face mint={address} className="size-full rounded-full" /> : <Link href={at(faces[i])} prefetch={false} aria-label="See this coin" className="block size-full"><Face mint={faces[i]} className="size-full rounded-full" /></Link>}
          </motion.span>
        ))}
      </div>

      {!gone && data?.kind !== "program" && <Strip items={data ? figures(data) : ["SOL", "Coins", "Worth"].map((label) => ["…", label])} />}
      {data?.maskEvents.map(({ real, decoy, maskKind, count: times }) => <Mask key={`${real} ${decoy} ${maskKind}`} real={real} decoy={decoy} maskKind={maskKind} times={times} />)}
      <Facts two items={[["Address", <Hash key="a" value={address} />, "long"], ...(data ? facts(data) : [])]} />
      {!gone && <AddressLists address={address} data={data} />}
    </main>
  );
}

/** Keeps an eye on a wallet: the site tells its visitor whenever it trades. */
function Track({ address, name }: { address: string; name?: string }) {
  const { isTracked, track, untrack } = useWalletTracker();
  const [notice, setNotice] = useState<string | null>(null);
  const tracked = isTracked(address);
  const turn = () => {
    if (tracked) untrack(address);
    setNotice(tracked ? null : (track(address, name).reason ?? null));
  };
  return (
    <>
      <Button look={tracked ? "quiet" : "bone"} icon={tracked ? Check : Eye} onClick={turn}>{tracked ? "Tracked" : "Track it"}</Button>
      {notice && <p className="mt-3 text-[17px] text-white/80">{notice}</p>}
    </>
  );
}

/** The numbers that say the most about this kind of address, each with what stands behind it. */
function figures(data: ExplorerAddressData): [ReactNode, string, ReactNode?][] {
  const { kind, mintInfo: coin, solBalance, solPrice, nvmeTokens, nvmeTokensComplete, stats } = data;
  const known = (all: [ReactNode, string, ReactNode?][]) => all.filter(([value]) => value !== null && value !== undefined);
  if (kind === "mint") return known([[coin?.mcapUsd ? dollars(coin.mcapUsd) : null, "Market cap"], [coin?.priceUsd ? price(coin.priceUsd) : null, "Price"], [coin?.holders ? count(coin.holders) : null, "Holders"], [coin?.supply ? amount(coin.supply) : null, "Supply"]]);
  if (kind === "pool" && nvmeTokens?.length) return [...nvmeTokens.slice(0, 3).map((one): [ReactNode, string, ReactNode?] => [amount(one.uiAmount), coinName(one) ?? "SOL", one.valueUsd ? dollars(one.valueUsd) : null]), [dollars(worth(data)), "Worth"]];
  const [gain, trades, all] = [won(data), stats.buys + stats.sells, worth(data)];
  const inSol = (solBalance ?? 0) * (solPrice ?? 0);
  return known([
    [solBalance === null ? null : sol(solBalance), "SOL", inSol ? dollars(inSol) : null],
    [`${count(nvmeTokens?.length ?? stats.holdingsCount)}${nvmeTokensComplete === false ? "+" : ""}`, "Coins", all - inSol >= 0.01 ? dollars(all - inSol) : null],
    [dollars(all), "Worth"],
    [trades ? count(trades) : null, "Trades", `${count(stats.buys)} bought, ${count(stats.sells)} sold`],
    [gain === null ? null : <span key="g" className={gain < 0 ? "text-down" : "text-up"}>{dollars(Math.abs(gain))}</span>, gain !== null && gain < 0 ? "Lost" : "Won"],
  ]);
}

/** Everything that proves that it is real. */
function facts({ kind, account, mintInfo: coin, fundingChain, maker, terminals }: ExplorerAddressData): [string, ReactNode][] {
  const safety = coin?.safety;
  const risks = safety && [safety.permanentDelegate && "a permanent delegate", safety.transferHook && "a transfer hook", safety.defaultFrozen && "accounts that start frozen", safety.closeAuthority && "a close authority"].filter(Boolean).join(", ");
  return [
    ["Name", coin?.name],
    ["Creator", coin?.maker && <Hash brief value={coin.maker} href={at(coin.maker)} />],
    ["Created", coin?.made && new Date(coin.made).toLocaleString("en-US", TIME)],
    ["In block", coin?.slot && <Link href={`/explorer/block/${coin.slot}`} prefetch={false} className="transition-colors hover:text-accent">{count(coin.slot)}</Link>],
    ["Pool", coin?.pool && <Hash brief value={coin.pool} href={at(coin.pool)} />],
    ["Liquidity", safety?.lockKind && `${count(Math.round(safety.locked ?? 100))}% ${safety.lockKind === "burned" ? "burned" : "locked in the curve"}`],
    ["LP mint", safety?.lpMint && <Hash brief value={safety.lpMint} href={at(safety.lpMint)} />],
    ["Mint authority", safety && (safety.mintable ? <span className="text-down">Can make more coins</span> : "None")],
    ["Freeze authority", safety && (safety.freezable ? <span className="text-down">Can freeze wallets</span> : "None")],
    ["Name, picture", safety && safety.mutable !== null && (safety.mutable ? "Can still change" : "Can never change")],
    ["Transfer fee", safety?.transferFeePct && `${safety.transferFeePct}%`],
    ["It also has", risks && <span className="text-down">{risks}</span>],
    ["Funded by", fundingChain.length > 0 && (
      <ol>
        {fundingChain.map(({ funder, funderLabel, sol: sent, at: when }, i) => (
          <li key={funder} className="flex items-start gap-2.5 py-0.5">
            {i > 0 && <ArrowElbowDownRight size={20} className="mt-2 shrink-0 text-white/45" style={{ marginLeft: (i - 1) * 16 }} />}
            <span className="min-w-0"><Hash brief value={funder} href={at(funder)} /><span className="text-white/65">{[funderLabel, `${sol(sent)} SOL`, since(when)].filter(Boolean).join(", ")}</span></span>
          </li>
        ))}
      </ol>
    )],
    ["Coins launched", maker && maker.made > 0 && `${count(maker.made)}${maker.bonded ? `, ${count(maker.bonded)} of them graduated` : ""}`],
    ["Trades with", terminals.length > 0 && <span className="flex flex-wrap gap-x-6 gap-y-1">{terminals.map(({ code, count: times }) => <span key={code} className="inline-flex items-center gap-2"><Glyph code={code} /> {terminalMeta(code)?.name ?? "Something else"} <span className="text-white/65">{count(times)}</span></span>)}</span>],
    ["Owner program", account && kind !== "wallet" && <Hash brief value={account.owner} href={at(account.owner)} note={account.ownerName} />],
    ["Balance", account && `${count(account.lamports)} lamports`],
    ["Data", account && kind !== "wallet" && `${count(account.dataLen)} bytes${account.executable ? ", executable" : ""}`],
  ];
}
