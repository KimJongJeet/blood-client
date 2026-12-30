"use client";

import {
  Check,
  CircleNotch,
  Copy,
  DownloadSimple,
  Eye,
  EyeSlash,
  Globe,
  Key,
  Lock,
  LockOpen,
  Plus,
  ShieldWarning,
  Swap,
  WarningCircle,
} from "@phosphor-icons/react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { toClipboard } from "@/lib/clipboard";
import { short } from "@/lib/format";
import { readHoldings } from "@/lib/holdings";
import {
  checkTradeWalletStorage,
  createEncryptedTradeWallet,
  exportEncryptedBackup,
  getTradeWalletState,
  importEncryptedTradeWallet,
  lockTradeWallet,
  migrateLegacyPlaintextWallet,
  MIN_PASSCODE_LENGTH,
  PBKDF2_ITERATIONS,
  refreshTradeWalletState,
  SERVER_TRADE_WALLET_STATE,
  subscribeTradeWallet,
  switchTradeWallet,
  unlockTradeWallet,
} from "@/lib/trade-wallet";
import { enableInstantWallet } from "@/lib/wallet";

const PASSCODE_LOSS_WARNING =
  "A lost passcode cannot be recovered — save your backup before depositing.";

type VaultMode = "default" | "create" | "import" | "switch";

export type VaultActivationKind = "created" | "unlocked" | "imported" | "migrated" | "switched";

export interface TradeWalletVaultProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
  /** Renders flush inside modals and panels without outer top margin. */
  embedded?: boolean;
  /** Called immediately after unlock, create, import, switch, or legacy migration activates a wallet. */
  onActivated?: (address: string, kind: VaultActivationKind) => void;
}

function formatOriginLabel(origin: string | null): string {
  if (!origin) return "bloodclient.app";
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

/**
 * Self-custodial AES-256-GCM multi-wallet Trade Wallet vault:
 * - Surfaces blocking red storage failure alerts (never lets users deposit blindly).
 * - Detects legacy v1 plaintext keys and prompts immediate passcode encryption & verified wipe.
 * - Handles passcode unlock/lock, multi-wallet switching, encrypted creation, encrypted backup copy/import,
 *   unrecoverable passcode warning, and explicit origin-scoped storage guidance.
 */
export function TradeWalletVault({
  open,
  onOpenChange,
  disabled = false,
  embedded = false,
  onActivated,
}: TradeWalletVaultProps) {
  const vault = useSyncExternalStore(
    subscribeTradeWallet,
    getTradeWalletState,
    () => SERVER_TRADE_WALLET_STATE,
  );

  const [mode, setMode] = useState<VaultMode>("default");
  const [switchTarget, setSwitchTarget] = useState<string | null>(null);
  const [passcode, setPasscode] = useState("");
  const [confirmPasscode, setConfirmPasscode] = useState("");
  const [legacyPasscode, setLegacyPasscode] = useState("");
  const [legacyConfirmPasscode, setLegacyConfirmPasscode] = useState("");
  const [legacyBusy, setLegacyBusy] = useState(false);
  const [legacyError, setLegacyError] = useState<string | null>(null);
  const [importPayload, setImportPayload] = useState("");
  const [showPasscode, setShowPasscode] = useState(false);
  const [showImportSecret, setShowImportSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedBackup, setCopiedBackup] = useState(false);

  // Sync cross-tab storage updates cleanly.
  useEffect(() => {
    const onStorage = () => refreshTradeWalletState();
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Reset copy feedback indicator.
  useEffect(() => {
    if (!copiedBackup) return;
    const timer = setTimeout(() => setCopiedBackup(false), 1_800);
    return () => clearTimeout(timer);
  }, [copiedBackup]);

  const clearForms = () => {
    setPasscode("");
    setConfirmPasscode("");
    setImportPayload("");
    setSwitchTarget(null);
    setError(null);
  };

  const handleCopyBackup = async () => {
    const backup = exportEncryptedBackup();
    if (!backup) {
      setError("No encrypted backup is stored on this origin yet.");
      return;
    }
    const ok = await toClipboard(backup);
    if (ok) {
      setCopiedBackup(true);
      setError(null);
    } else {
      setError("Clipboard access was blocked by this browser.");
    }
  };

  const handleUnlock = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || disabled) return;
    if (passcode.length < MIN_PASSCODE_LENGTH) {
      setError(`Enter your passcode (at least ${MIN_PASSCODE_LENGTH} characters).`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await unlockTradeWallet(passcode);
      const addr = await enableInstantWallet();
      void readHoldings();
      clearForms();
      setMode("default");
      onActivated?.(addr, "unlocked");
      if (!embedded) onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not unlock trade wallet.");
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchWallet = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || disabled || !switchTarget) return;
    if (passcode.length < MIN_PASSCODE_LENGTH) {
      setError(`Enter the passcode for ${short(switchTarget, 4)} (at least ${MIN_PASSCODE_LENGTH} characters).`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await switchTradeWallet(switchTarget, passcode);
      const addr = await enableInstantWallet();
      void readHoldings();
      clearForms();
      setMode("default");
      onActivated?.(addr, "switched");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not unlock selected wallet.");
    } finally {
      setBusy(false);
    }
  };

  const handleMigrateLegacy = async (event: React.FormEvent) => {
    event.preventDefault();
    if (legacyBusy || disabled) return;
    if (legacyPasscode.length < MIN_PASSCODE_LENGTH) {
      setLegacyError(`Choose a passcode of at least ${MIN_PASSCODE_LENGTH} characters.`);
      return;
    }
    if (legacyPasscode !== legacyConfirmPasscode) {
      setLegacyError("Passcodes do not match.");
      return;
    }
    setLegacyBusy(true);
    setLegacyError(null);
    try {
      await migrateLegacyPlaintextWallet(legacyPasscode);
      const addr = await enableInstantWallet();
      void readHoldings();
      setLegacyPasscode("");
      setLegacyConfirmPasscode("");
      setLegacyError(null);
      clearForms();
      setMode("default");
      onActivated?.(addr, "migrated");
    } catch (err) {
      setLegacyError(err instanceof Error ? err.message : "Could not encrypt legacy wallet.");
    } finally {
      setLegacyBusy(false);
    }
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || disabled) return;
    if (passcode.length < MIN_PASSCODE_LENGTH) {
      setError(`Choose a passcode of at least ${MIN_PASSCODE_LENGTH} characters.`);
      return;
    }
    if (passcode !== confirmPasscode) {
      setError("Passcodes do not match.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await createEncryptedTradeWallet(passcode);
      const addr = await enableInstantWallet();
      void readHoldings();
      clearForms();
      setMode("default");
      onActivated?.(addr, "created");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create encrypted wallet.");
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || disabled) return;
    const trimmed = importPayload.trim();
    if (!trimmed) {
      setError("Paste a Base58 private key, 64-byte JSON array, or encrypted backup JSON.");
      return;
    }
    if (passcode.length < MIN_PASSCODE_LENGTH) {
      setError(`Enter a passcode of at least ${MIN_PASSCODE_LENGTH} characters.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await importEncryptedTradeWallet(trimmed, passcode);
      const addr = await enableInstantWallet();
      void readHoldings();
      clearForms();
      setMode("default");
      onActivated?.(addr, "imported");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not import wallet.");
    } finally {
      setBusy(false);
    }
  };

  const originHost = formatOriginLabel(vault.origin);
  const peerOrigin = originHost.startsWith("screener.")
    ? originHost.slice("screener.".length)
    : `screener.${originHost}`;

  const hasEncryptedVault = vault.wallets.length > 0;
  const hasLegacy = vault.legacyPublicKey !== null;
  const mustForceOpen = vault.storageError !== null || hasLegacy;
  const showPanel = open || mustForceOpen;

  if (!showPanel) return null;

  return (
    <div
      className={`${embedded ? "" : "mt-2.5"} grid min-w-0 max-w-full gap-2.5 overflow-x-hidden rounded-[14px] border border-white/12 bg-well/90 p-3 text-[13px]`}
    >
      {/* 1. Blocking red alert whenever browser storage fails or read-back verification fails */}
      {vault.storageError && (
        <div
          role="alert"
          className="min-w-0 rounded-[11px] border border-down/70 bg-down/15 p-3 text-white"
        >
          <div className="flex min-w-0 items-start gap-2">
            <WarningCircle size={18} weight="fill" aria-hidden className="mt-0.5 shrink-0 text-down" />
            <div className="min-w-0 flex-1">
              <p className="whitespace-normal break-words text-[13.5px] font-semibold leading-snug text-white">
                Storage failed — do not deposit funds
              </p>
              <p className="mt-1 whitespace-normal break-words text-[12.5px] leading-snug text-white/85">
                {vault.storageError}
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const check = checkTradeWalletStorage();
                    if (!check.ok) setError(check.error);
                    else setError(null);
                  }}
                  className="inline-flex h-8 items-center rounded-[8px] border border-white/25 bg-ink px-2.5 text-[12.5px] font-semibold text-white transition-colors hover:border-white/50"
                >
                  Retry storage check
                </button>
                {hasEncryptedVault && (
                  <button
                    type="button"
                    onClick={() => void handleCopyBackup()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-white/25 bg-ink px-2.5 text-[12.5px] font-semibold text-white transition-colors hover:border-white/50"
                  >
                    {copiedBackup ? <Check size={14} weight="bold" className="text-up" /> : <Copy size={14} />}
                    {copiedBackup ? "Backup copied" : "Copy encrypted backup"}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 2. Immediate migration prompt for any detected legacy unencrypted v1 key */}
      {hasLegacy && (
        <form
          onSubmit={(event) => void handleMigrateLegacy(event)}
          className="min-w-0 rounded-[11px] border border-accent/60 bg-[#2a0b0f]/90 p-3"
        >
          <div className="flex min-w-0 items-start gap-2">
            <ShieldWarning size={18} weight="fill" aria-hidden className="mt-0.5 shrink-0 text-accent" />
            <div className="min-w-0 flex-1">
              <p className="whitespace-normal break-words text-[13.5px] font-semibold text-white">
                Unencrypted legacy wallet detected
              </p>
              <p className="mt-1 whitespace-normal break-words text-[12.5px] leading-snug text-white/80">
                Wallet{" "}
                <span className="font-mono text-[12px] text-bone">
                  {vault.legacyPublicKey ? short(vault.legacyPublicKey, 4) : "v1"}
                </span>{" "}
                is stored in plaintext. Set a passcode now to encrypt it with AES-256-GCM (PBKDF2{" "}
                {PBKDF2_ITERATIONS.toLocaleString("en-US")} rounds) and wipe the legacy entry.
              </p>
            </div>
          </div>

          <div className="mt-2.5 grid min-w-0 gap-2">
            <div className="relative min-w-0">
              <input
                type={showPasscode ? "text" : "password"}
                value={legacyPasscode}
                onChange={(event) => {
                  setLegacyPasscode(event.target.value);
                  if (legacyError) setLegacyError(null);
                }}
                placeholder={`New passcode (min ${MIN_PASSCODE_LENGTH} chars)`}
                aria-label="Legacy wallet encryption passcode"
                autoComplete="new-password"
                className="h-10 w-full min-w-0 rounded-[9px] border border-white/15 bg-ink pl-3 pr-10 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
              />
              <button
                type="button"
                onClick={() => setShowPasscode((prev) => !prev)}
                aria-label={showPasscode ? "Hide passcode" : "Show passcode"}
                className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center text-white/60 hover:text-white"
              >
                {showPasscode ? <EyeSlash size={15} /> : <Eye size={15} />}
              </button>
            </div>
            <input
              type={showPasscode ? "text" : "password"}
              value={legacyConfirmPasscode}
              onChange={(event) => {
                setLegacyConfirmPasscode(event.target.value);
                if (legacyError) setLegacyError(null);
              }}
              placeholder="Confirm passcode"
              aria-label="Confirm legacy wallet passcode"
              autoComplete="new-password"
              className="h-10 w-full min-w-0 rounded-[9px] border border-white/15 bg-ink px-3 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
            />
            <p className="whitespace-normal break-words text-[12px] leading-snug text-white/75">
              {PASSCODE_LOSS_WARNING}
            </p>
            {legacyError && (
              <p className="flex min-w-0 items-start gap-1.5 whitespace-normal break-words text-[12.5px] text-down">
                <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
                <span className="min-w-0 flex-1 break-words">{legacyError}</span>
              </p>
            )}
            <button
              type="submit"
              disabled={legacyBusy || disabled}
              className="flex h-10 w-full items-center justify-center gap-2 rounded-[9px] bg-blood px-3 text-[13.5px] font-semibold text-white transition-colors hover:bg-[#e12733] disabled:opacity-50"
            >
              {legacyBusy ? (
                <>
                  <CircleNotch size={15} weight="bold" className="animate-spin" />
                  Encrypting vault…
                </>
              ) : (
                <>
                  <Lock size={15} weight="bold" />
                  Encrypt & wipe plaintext
                </>
              )}
            </button>
          </div>
        </form>
      )}

      {/* 3. Multi-wallet vault switcher (always preserves every wallet, never silently overwrites) */}
      {vault.wallets.length > 1 && mode !== "create" && mode !== "import" && (
        <div className="min-w-0 rounded-[11px] border border-white/10 bg-ink/60 p-2.5">
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="inline-flex items-center gap-1.5 font-semibold text-white/85">
              <Swap size={14} weight="bold" aria-hidden className="shrink-0 text-white/60" />
              Saved wallets ({vault.wallets.length})
            </span>
            <span className="text-white/50">Select to switch</span>
          </div>
          <ul className="mt-2 grid min-w-0 gap-1.5">
            {vault.wallets.map((item) => {
              const selectedForSwitch = mode === "switch" && switchTarget === item.publicKey;
              return (
                <li key={item.publicKey} className="min-w-0">
                  <button
                    type="button"
                    disabled={busy || disabled || (item.isActive && item.isUnlocked)}
                    onClick={() => {
                      clearForms();
                      if (item.isActive && !item.isUnlocked) {
                        setMode("default");
                      } else if (!item.isActive) {
                        setSwitchTarget(item.publicKey);
                        setMode("switch");
                      }
                    }}
                    className={`flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-[8px] border px-2.5 text-left text-[12.5px] transition-colors ${
                      item.isActive && item.isUnlocked
                        ? "border-up/40 bg-[#102018] text-white"
                        : selectedForSwitch
                          ? "border-accent/60 bg-[#2a0b0f] text-white"
                          : "border-white/10 bg-well/70 text-white/80 hover:border-white/30 hover:text-white"
                    }`}
                  >
                    <span className="truncate font-mono text-[12px] text-bone">{short(item.publicKey, 6)}</span>
                    <span
                      className={`shrink-0 text-[12px] font-semibold ${
                        item.isActive && item.isUnlocked
                          ? "text-up"
                          : item.isActive
                            ? "text-accent"
                            : "text-white/55"
                      }`}
                    >
                      {item.isActive && item.isUnlocked
                        ? "Active"
                        : item.isActive
                          ? "Locked"
                          : "Switch"}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* 4. Switch to another saved wallet with its passcode */}
      {mode === "switch" && switchTarget && (
        <form onSubmit={(event) => void handleSwitchWallet(event)} className="grid min-w-0 gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-white">
              <Swap size={15} weight="bold" className="shrink-0 text-accent" />
              <span className="truncate">Switch wallet</span>
            </span>
            <span className="shrink-0 font-mono text-[12px] text-white/65">{short(switchTarget, 4)}</span>
          </div>
          <div className="relative min-w-0">
            <input
              type={showPasscode ? "text" : "password"}
              value={passcode}
              onChange={(event) => {
                setPasscode(event.target.value);
                if (error) setError(null);
              }}
              placeholder="Enter passcode for this wallet"
              aria-label="Selected wallet passcode"
              autoComplete="current-password"
              className="h-10 w-full min-w-0 rounded-[9px] border border-white/15 bg-ink pl-3 pr-10 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
            />
            <button
              type="button"
              onClick={() => setShowPasscode((prev) => !prev)}
              aria-label={showPasscode ? "Hide passcode" : "Show passcode"}
              className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center text-white/60 hover:text-white"
            >
              {showPasscode ? <EyeSlash size={15} /> : <Eye size={15} />}
            </button>
          </div>
          {error && (
            <p className="flex min-w-0 items-start gap-1.5 whitespace-normal break-words text-[12.5px] text-down">
              <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{error}</span>
            </p>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                clearForms();
                setMode("default");
              }}
              className="h-9 rounded-[9px] border border-white/15 bg-ink text-[13px] font-semibold text-white/80 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy || disabled}
              className="flex h-9 items-center justify-center gap-1.5 rounded-[9px] bg-blood px-3 text-[13px] font-semibold text-white transition-colors hover:bg-[#e12733] disabled:opacity-50"
            >
              {busy ? (
                <>
                  <CircleNotch size={14} weight="bold" className="animate-spin" />
                  Unlocking…
                </>
              ) : (
                <>
                  <LockOpen size={14} weight="bold" />
                  Unlock & switch
                </>
              )}
            </button>
          </div>
        </form>
      )}

      {/* 5. Locked encrypted vault unlock form */}
      {vault.status === "locked" && mode === "default" && (
        <form onSubmit={(event) => void handleUnlock(event)} className="grid min-w-0 gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-white">
              <Lock size={15} weight="bold" className="shrink-0 text-accent" />
              <span className="truncate">Unlock Trade Wallet</span>
            </span>
            {vault.publicKey && (
              <span className="shrink-0 font-mono text-[12px] text-white/60">{short(vault.publicKey, 4)}</span>
            )}
          </div>
          <div className="relative min-w-0">
            <input
              type={showPasscode ? "text" : "password"}
              value={passcode}
              onChange={(event) => {
                setPasscode(event.target.value);
                if (error) setError(null);
              }}
              placeholder="Enter vault passcode"
              aria-label="Trade wallet passcode"
              autoComplete="current-password"
              className="h-10 w-full min-w-0 rounded-[9px] border border-white/15 bg-ink pl-3 pr-10 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
            />
            <button
              type="button"
              onClick={() => setShowPasscode((prev) => !prev)}
              aria-label={showPasscode ? "Hide passcode" : "Show passcode"}
              className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center text-white/60 hover:text-white"
            >
              {showPasscode ? <EyeSlash size={15} /> : <Eye size={15} />}
            </button>
          </div>
          {error && (
            <p className="flex min-w-0 items-start gap-1.5 whitespace-normal break-words text-[12.5px] text-down">
              <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{error}</span>
            </p>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="submit"
              disabled={busy || disabled}
              className="flex h-9 min-w-0 items-center justify-center gap-1.5 rounded-[9px] bg-blood px-3 text-[13px] font-semibold text-white transition-colors hover:bg-[#e12733] disabled:opacity-50"
            >
              {busy ? (
                <>
                  <CircleNotch size={14} weight="bold" className="animate-spin" />
                  Unlocking…
                </>
              ) : (
                <>
                  <LockOpen size={14} weight="bold" />
                  Unlock
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => void handleCopyBackup()}
              className="flex h-9 min-w-0 items-center justify-center gap-1.5 rounded-[9px] border border-white/15 bg-ink px-3 text-[13px] font-semibold text-white/85 transition-colors hover:border-white/35 hover:text-white"
            >
              {copiedBackup ? <Check size={14} weight="bold" className="text-up" /> : <Copy size={14} />}
              {copiedBackup ? "Copied" : "Copy backup"}
            </button>
          </div>
          <p className="whitespace-normal break-words text-[12px] leading-snug text-white/65">
            {PASSCODE_LOSS_WARNING}
          </p>
        </form>
      )}

      {/* 6. Unlocked encrypted vault controls */}
      {vault.status === "unlocked" && mode === "default" && (
        <div className="grid min-w-0 gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-up">
              <LockOpen size={15} weight="bold" className="shrink-0" />
              <span className="truncate">AES-256-GCM unlocked</span>
            </span>
            {vault.publicKey && (
              <span className="shrink-0 font-mono text-[12px] text-white/65">{short(vault.publicKey, 4)}</span>
            )}
          </div>
          <p className="whitespace-normal break-words text-[12px] leading-snug text-white/65">
            Decrypted key stays only in memory while unlocked. Lock clears it immediately.
          </p>
          {error && (
            <p className="flex min-w-0 items-start gap-1.5 whitespace-normal break-words text-[12.5px] text-down">
              <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{error}</span>
            </p>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                lockTradeWallet();
                clearForms();
              }}
              className="flex h-9 min-w-0 items-center justify-center gap-1.5 rounded-[9px] border border-white/15 bg-ink px-2.5 text-[13px] font-semibold text-white transition-colors hover:border-accent/60 hover:bg-[#2a0b0f] disabled:opacity-50"
            >
              <Lock size={14} weight="bold" className="shrink-0" />
              <span className="truncate">Lock wallet</span>
            </button>
            <button
              type="button"
              onClick={() => void handleCopyBackup()}
              className="flex h-9 min-w-0 items-center justify-center gap-1.5 rounded-[9px] border border-white/15 bg-ink px-2.5 text-[13px] font-semibold text-white transition-colors hover:border-white/35"
            >
              {copiedBackup ? <Check size={14} weight="bold" className="shrink-0 text-up" /> : <Copy size={14} className="shrink-0" />}
              <span className="truncate">{copiedBackup ? "Copied backup" : "Copy backup"}</span>
            </button>
          </div>
          <p className="whitespace-normal break-words text-[12px] leading-snug text-white/70">
            {PASSCODE_LOSS_WARNING}
          </p>
        </div>
      )}

      {/* 7. Create encrypted wallet (shown when empty or when user explicitly adds a new wallet) */}
      {((vault.status === "empty" && mode === "default") || mode === "create") && (
        <form onSubmit={(event) => void handleCreate(event)} className="grid min-w-0 gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-white">
              <Key size={15} weight="bold" className="shrink-0 text-up" />
              <span className="truncate">
                {hasEncryptedVault ? "Add encrypted Trade Wallet" : "Create encrypted Trade Wallet"}
              </span>
            </span>
          </div>
          <p className="whitespace-normal break-words text-[12px] leading-snug text-white/65">
            {hasEncryptedVault
              ? "Existing saved wallets stay intact in your vault and are never overwritten."
              : `Protected at rest with AES-256-GCM and PBKDF2-SHA256 (${PBKDF2_ITERATIONS.toLocaleString("en-US")} iterations). Never stored in plaintext.`}
          </p>
          <div className="relative min-w-0">
            <input
              type={showPasscode ? "text" : "password"}
              value={passcode}
              onChange={(event) => {
                setPasscode(event.target.value);
                if (error) setError(null);
              }}
              placeholder={`Set passcode (min ${MIN_PASSCODE_LENGTH} chars)`}
              aria-label="New wallet passcode"
              autoComplete="new-password"
              className="h-10 w-full min-w-0 rounded-[9px] border border-white/15 bg-ink pl-3 pr-10 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
            />
            <button
              type="button"
              onClick={() => setShowPasscode((prev) => !prev)}
              aria-label={showPasscode ? "Hide passcode" : "Show passcode"}
              className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center text-white/60 hover:text-white"
            >
              {showPasscode ? <EyeSlash size={15} /> : <Eye size={15} />}
            </button>
          </div>
          <input
            type={showPasscode ? "text" : "password"}
            value={confirmPasscode}
            onChange={(event) => {
              setConfirmPasscode(event.target.value);
              if (error) setError(null);
            }}
            placeholder="Confirm passcode"
            aria-label="Confirm wallet passcode"
            autoComplete="new-password"
            className="h-10 w-full min-w-0 rounded-[9px] border border-white/15 bg-ink px-3 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
          />
          <p className="whitespace-normal break-words text-[12px] leading-snug text-white/75">
            {PASSCODE_LOSS_WARNING}
          </p>
          {error && (
            <p className="flex min-w-0 items-start gap-1.5 whitespace-normal break-words text-[12.5px] text-down">
              <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{error}</span>
            </p>
          )}
          <div className={mode === "create" ? "grid grid-cols-2 gap-2" : "grid"}>
            {mode === "create" && (
              <button
                type="button"
                onClick={() => {
                  clearForms();
                  setMode("default");
                }}
                className="h-10 rounded-[9px] border border-white/15 bg-ink text-[13px] font-semibold text-white/80 hover:text-white"
              >
                Back
              </button>
            )}
            <button
              type="submit"
              disabled={busy || disabled}
              className="flex h-10 w-full items-center justify-center gap-1.5 rounded-[9px] bg-blood px-3 text-[13.5px] font-semibold text-white transition-colors hover:bg-[#e12733] disabled:opacity-50"
            >
              {busy ? (
                <>
                  <CircleNotch size={15} weight="bold" className="animate-spin" />
                  Creating vault…
                </>
              ) : (
                <>
                  <Lock size={15} weight="bold" />
                  Create encrypted wallet
                </>
              )}
            </button>
          </div>
        </form>
      )}

      {/* 8. Import encrypted backup JSON or raw private key */}
      {mode === "import" && (
        <form onSubmit={(event) => void handleImport(event)} className="grid min-w-0 gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-white">
              <DownloadSimple size={15} weight="bold" className="shrink-0 text-accent" />
              <span className="truncate">Import encrypted backup or private key</span>
            </span>
          </div>
          {hasEncryptedVault && (
            <p className="whitespace-normal break-words text-[12px] leading-snug text-white/65">
              Adds this wallet to your encrypted vault without overwriting existing saved wallets.
            </p>
          )}
          <div className="relative min-w-0">
            <input
              type={showImportSecret ? "text" : "password"}
              value={importPayload}
              onChange={(event) => {
                setImportPayload(event.target.value);
                if (error) setError(null);
              }}
              placeholder="Encrypted backup JSON, Base58 key, or 64-byte array"
              aria-label="Encrypted backup JSON or Solana private key"
              autoComplete="off"
              spellCheck={false}
              className="h-10 w-full min-w-0 rounded-[9px] border border-white/15 bg-ink pl-3 pr-10 font-mono text-[12px] text-bone outline-none placeholder:font-sans placeholder:text-white/45 focus:border-accent"
            />
            <button
              type="button"
              onClick={() => setShowImportSecret((prev) => !prev)}
              aria-label={showImportSecret ? "Hide key input" : "Show key input"}
              className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center text-white/60 hover:text-white"
            >
              {showImportSecret ? <EyeSlash size={15} /> : <Eye size={15} />}
            </button>
          </div>
          <div className="relative min-w-0">
            <input
              type={showPasscode ? "text" : "password"}
              value={passcode}
              onChange={(event) => {
                setPasscode(event.target.value);
                if (error) setError(null);
              }}
              placeholder={`Passcode (min ${MIN_PASSCODE_LENGTH} chars)`}
              aria-label="Encryption or backup passcode"
              autoComplete="current-password"
              className="h-10 w-full min-w-0 rounded-[9px] border border-white/15 bg-ink pl-3 pr-10 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
            />
            <button
              type="button"
              onClick={() => setShowPasscode((prev) => !prev)}
              aria-label={showPasscode ? "Hide passcode" : "Show passcode"}
              className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center text-white/60 hover:text-white"
            >
              {showPasscode ? <EyeSlash size={15} /> : <Eye size={15} />}
            </button>
          </div>
          <p className="whitespace-normal break-words text-[12px] leading-snug text-white/75">
            {PASSCODE_LOSS_WARNING}
          </p>
          {error && (
            <p className="flex min-w-0 items-start gap-1.5 whitespace-normal break-words text-[12.5px] text-down">
              <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{error}</span>
            </p>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                clearForms();
                setMode("default");
              }}
              className="h-9 rounded-[9px] border border-white/15 bg-ink text-[13px] font-semibold text-white/80 hover:text-white"
            >
              Back
            </button>
            <button
              type="submit"
              disabled={busy || disabled}
              className="flex h-9 items-center justify-center gap-1.5 rounded-[9px] bg-blood px-3 text-[13px] font-semibold text-white transition-colors hover:bg-[#e12733] disabled:opacity-50"
            >
              {busy ? (
                <>
                  <CircleNotch size={14} weight="bold" className="animate-spin" />
                  Importing…
                </>
              ) : (
                "Import & unlock"
              )}
            </button>
          </div>
        </form>
      )}

      {/* 9. Explicit origin-scoped storage notice + multi-wallet & backup actions */}
      <div className="min-w-0 border-t border-white/10 pt-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-white/75">
            <Globe size={14} weight="bold" aria-hidden className="shrink-0 text-white/55" />
            <span>Origin</span>
            <span className="truncate font-mono text-[12px] text-bone">{originHost}</span>
          </span>
          <div className="flex flex-wrap items-center gap-2.5">
            {hasEncryptedVault && (
              <button
                type="button"
                onClick={() => {
                  clearForms();
                  setMode((cur) => (cur === "create" ? "default" : "create"));
                }}
                className="inline-flex items-center gap-1 font-semibold text-white/80 transition-colors hover:text-white"
              >
                <Plus size={12} weight="bold" aria-hidden />
                {mode === "create" ? "Close new" : "New wallet"}
              </button>
            )}
            {hasEncryptedVault && (
              <button
                type="button"
                onClick={() => void handleCopyBackup()}
                className="font-semibold text-white/80 transition-colors hover:text-white"
              >
                {copiedBackup ? "Copied backup" : "Copy backup"}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                clearForms();
                setMode((cur) => (cur === "import" ? "default" : "import"));
              }}
              className="font-semibold text-accent transition-colors hover:text-white"
            >
              {mode === "import" ? "Close import" : "Import key / backup"}
            </button>
          </div>
        </div>
        <p className="mt-1 whitespace-normal break-words text-[12px] leading-snug text-white/55">
          Browser storage is origin-scoped: <span className="font-mono text-white/75">{originHost}</span> and{" "}
          <span className="font-mono text-white/75">{peerOrigin}</span> keep separate vaults. Copy your encrypted
          backup to share the same wallet across origins.
        </p>
      </div>
    </div>
  );
}
