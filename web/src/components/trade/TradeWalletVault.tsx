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
  ShieldWarning,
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
  unlockTradeWallet,
} from "@/lib/trade-wallet";
import { enableInstantWallet } from "@/lib/wallet";

type VaultMode = "default" | "create" | "import";

export interface TradeWalletVaultProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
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
 * Self-custodial AES-256-GCM Trade Wallet security panel:
 * - Surfaces blocking red storage failure alerts (never lets users deposit blindly).
 * - Detects legacy v1 plaintext keys and prompts immediate passcode encryption & wipe.
 * - Handles passcode unlock/lock, encrypted creation, one-click encrypted backup copy/import,
 *   and explicit origin-scoped storage guidance (`bloodclient.app` vs `screener.bloodclient.app`).
 */
export function TradeWalletVault({ open, onOpenChange, disabled = false }: TradeWalletVaultProps) {
  const vault = useSyncExternalStore(
    subscribeTradeWallet,
    getTradeWalletState,
    () => SERVER_TRADE_WALLET_STATE,
  );

  const [mode, setMode] = useState<VaultMode>("default");
  const [passcode, setPasscode] = useState("");
  const [confirmPasscode, setConfirmPasscode] = useState("");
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
      await enableInstantWallet();
      void readHoldings();
      clearForms();
      setMode("default");
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not unlock trade wallet.");
    } finally {
      setBusy(false);
    }
  };

  const handleMigrateLegacy = async (event: React.FormEvent) => {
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
      await migrateLegacyPlaintextWallet(passcode);
      await enableInstantWallet();
      void readHoldings();
      clearForms();
      setMode("default");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not encrypt legacy wallet.");
    } finally {
      setBusy(false);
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
      await enableInstantWallet();
      void readHoldings();
      clearForms();
      setMode("default");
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
      setError("Paste a Base58 private key, 64-byte JSON array, or encrypted v2 backup JSON.");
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
      await enableInstantWallet();
      void readHoldings();
      clearForms();
      setMode("default");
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

  const mustForceOpen = vault.storageError !== null || vault.status === "legacy_unencrypted";
  const showPanel = open || mustForceOpen;

  if (!showPanel) return null;

  return (
    <div className="mt-2.5 grid gap-2.5 rounded-[14px] border border-white/12 bg-well/90 p-3 text-[13px]">
      {/* 1. Blocking red alert whenever browser storage fails or read-back verification fails */}
      {vault.storageError && (
        <div
          role="alert"
          className="rounded-[11px] border border-down/70 bg-down/15 p-3 text-white"
        >
          <div className="flex items-start gap-2">
            <WarningCircle size={18} weight="fill" aria-hidden className="mt-0.5 shrink-0 text-down" />
            <div className="min-w-0 flex-1">
              <p className="text-[13.5px] font-semibold leading-snug text-white">
                Storage failed — do not deposit funds
              </p>
              <p className="mt-1 text-[12.5px] leading-snug text-white/85">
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
                {vault.envelopeVersion === 2 && (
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

      {/* 2. Immediate migration prompt for legacy unencrypted v1 keys */}
      {vault.status === "legacy_unencrypted" && (
        <form
          onSubmit={(event) => void handleMigrateLegacy(event)}
          className="rounded-[11px] border border-accent/60 bg-[#2a0b0f]/90 p-3"
        >
          <div className="flex items-start gap-2">
            <ShieldWarning size={18} weight="fill" aria-hidden className="mt-0.5 shrink-0 text-accent" />
            <div className="min-w-0 flex-1">
              <p className="text-[13.5px] font-semibold text-white">
                Unencrypted legacy wallet detected
              </p>
              <p className="mt-1 text-[12.5px] leading-snug text-white/80">
                Wallet{" "}
                <span className="font-mono text-[12px] text-bone">
                  {vault.publicKey ? short(vault.publicKey, 4) : "v1"}
                </span>{" "}
                is stored in plaintext. Set a passcode now to encrypt it with AES-256-GCM (PBKDF2{" "}
                {PBKDF2_ITERATIONS.toLocaleString("en-US")} rounds) and wipe the legacy entry.
              </p>
            </div>
          </div>

          <div className="mt-2.5 grid gap-2">
            <div className="relative">
              <input
                type={showPasscode ? "text" : "password"}
                value={passcode}
                onChange={(event) => {
                  setPasscode(event.target.value);
                  if (error) setError(null);
                }}
                placeholder={`New passcode (min ${MIN_PASSCODE_LENGTH} chars)`}
                aria-label="New wallet passcode"
                autoComplete="new-password"
                className="h-10 w-full rounded-[9px] border border-white/15 bg-ink pl-3 pr-10 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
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
              className="h-10 w-full rounded-[9px] border border-white/15 bg-ink px-3 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
            />
            {error && (
              <p className="flex items-start gap-1.5 text-[12.5px] text-down">
                <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
                <span>{error}</span>
              </p>
            )}
            <button
              type="submit"
              disabled={busy || disabled}
              className="flex h-10 w-full items-center justify-center gap-2 rounded-[9px] bg-blood px-3 text-[13.5px] font-semibold text-white transition-colors hover:bg-[#e12733] disabled:opacity-50"
            >
              {busy ? (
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

      {/* 3. Locked v2 encrypted vault unlock form */}
      {vault.status === "locked" && mode !== "import" && (
        <form onSubmit={(event) => void handleUnlock(event)} className="grid gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-white">
              <Lock size={15} weight="bold" className="text-accent" />
              Unlock Trade Wallet
            </span>
            {vault.publicKey && (
              <span className="font-mono text-[12px] text-white/60">{short(vault.publicKey, 4)}</span>
            )}
          </div>
          <div className="relative">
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
              className="h-10 w-full rounded-[9px] border border-white/15 bg-ink pl-3 pr-10 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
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
            <p className="flex items-start gap-1.5 text-[12.5px] text-down">
              <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
              <span>{error}</span>
            </p>
          )}
          <div className="grid grid-cols-2 gap-2">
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
                  Unlock
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => void handleCopyBackup()}
              className="flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-white/15 bg-ink px-3 text-[13px] font-semibold text-white/85 transition-colors hover:border-white/35 hover:text-white"
            >
              {copiedBackup ? <Check size={14} weight="bold" className="text-up" /> : <Copy size={14} />}
              {copiedBackup ? "Copied" : "Copy backup"}
            </button>
          </div>
        </form>
      )}

      {/* 4. Unlocked v2 encrypted vault controls */}
      {vault.status === "unlocked" && mode !== "import" && (
        <div className="grid gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-up">
              <LockOpen size={15} weight="bold" />
              AES-256-GCM unlocked
            </span>
            {vault.publicKey && (
              <span className="font-mono text-[12px] text-white/65">{short(vault.publicKey, 4)}</span>
            )}
          </div>
          <p className="text-[12px] leading-snug text-white/65">
            Decrypted key stays only in memory while unlocked. Lock clears it immediately.
          </p>
          {error && (
            <p className="flex items-start gap-1.5 text-[12.5px] text-down">
              <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
              <span>{error}</span>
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
              className="flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-white/15 bg-ink px-3 text-[13px] font-semibold text-white transition-colors hover:border-accent/60 hover:bg-[#2a0b0f] disabled:opacity-50"
            >
              <Lock size={14} weight="bold" />
              Lock wallet
            </button>
            <button
              type="button"
              onClick={() => void handleCopyBackup()}
              className="flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-white/15 bg-ink px-3 text-[13px] font-semibold text-white transition-colors hover:border-white/35"
            >
              {copiedBackup ? <Check size={14} weight="bold" className="text-up" /> : <Copy size={14} />}
              {copiedBackup ? "Copied backup" : "Copy encrypted backup"}
            </button>
          </div>
        </div>
      )}

      {/* 5. Empty state: Create encrypted wallet or Import key/backup */}
      {vault.status === "empty" && mode !== "import" && (
        <form onSubmit={(event) => void handleCreate(event)} className="grid gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-white">
              <Key size={15} weight="bold" className="text-up" />
              Create encrypted Trade Wallet
            </span>
          </div>
          <p className="text-[12px] leading-snug text-white/65">
            Protected at rest with AES-256-GCM and PBKDF2-SHA256 ({PBKDF2_ITERATIONS.toLocaleString("en-US")}{" "}
            iterations). Never stored in plaintext.
          </p>
          <div className="relative">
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
              className="h-10 w-full rounded-[9px] border border-white/15 bg-ink pl-3 pr-10 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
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
            className="h-10 w-full rounded-[9px] border border-white/15 bg-ink px-3 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
          />
          {error && (
            <p className="flex items-start gap-1.5 text-[12.5px] text-down">
              <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
              <span>{error}</span>
            </p>
          )}
          <button
            type="submit"
            disabled={busy || disabled}
            className="flex h-10 w-full items-center justify-center gap-1.5 rounded-[9px] bg-blood px-3 text-[13.5px] font-semibold text-white transition-colors hover:bg-[#e12733] disabled:opacity-50"
          >
            {busy ? (
              <>
                <CircleNotch size={15} weight="bold" className="animate-spin" />
                Creating encrypted vault…
              </>
            ) : (
              <>
                <Lock size={15} weight="bold" />
                Create encrypted wallet
              </>
            )}
          </button>
        </form>
      )}

      {/* 6. Import encrypted backup JSON or raw private key */}
      {mode === "import" && vault.status !== "legacy_unencrypted" && (
        <form onSubmit={(event) => void handleImport(event)} className="grid gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-white">
              <DownloadSimple size={15} weight="bold" className="text-accent" />
              Import encrypted backup or private key
            </span>
          </div>
          <div className="relative">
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
              className="h-10 w-full rounded-[9px] border border-white/15 bg-ink pl-3 pr-10 font-mono text-[12px] text-bone outline-none placeholder:font-sans placeholder:text-white/45 focus:border-accent"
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
            className="h-10 w-full rounded-[9px] border border-white/15 bg-ink px-3 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
          />
          {error && (
            <p className="flex items-start gap-1.5 text-[12.5px] text-down">
              <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
              <span>{error}</span>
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

      {/* 7. Explicit origin-scoped storage notice + cross-origin backup transfer */}
      <div className="border-t border-white/10 pt-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <span className="inline-flex items-center gap-1.5 text-white/75">
            <Globe size={14} weight="bold" aria-hidden className="shrink-0 text-white/55" />
            <span>Origin</span>
            <span className="font-mono text-[12px] text-bone">{originHost}</span>
          </span>
          {vault.status !== "legacy_unencrypted" && (
            <div className="flex items-center gap-2.5">
              {vault.envelopeVersion === 2 && (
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
                {mode === "import" ? "Close import" : "Import backup"}
              </button>
            </div>
          )}
        </div>
        <p className="mt-1 text-[12px] leading-snug text-white/55">
          Browser storage is origin-scoped: <span className="font-mono text-white/75">{originHost}</span> and{" "}
          <span className="font-mono text-white/75">{peerOrigin}</span> keep separate vaults. Copy your encrypted
          backup to share the same wallet across origins.
        </p>
      </div>
    </div>
  );
}
