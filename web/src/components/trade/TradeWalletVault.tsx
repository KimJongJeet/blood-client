"use client";

import {
  CircleNotch,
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
import { short } from "@/lib/format";
import { readHoldings } from "@/lib/holdings";
import {
  checkTradeWalletStorage,
  createEncryptedTradeWallet,
  exportEncryptedBackup,
  exportLegacySecretKey,
  exportStoredText,
  getTradeWalletState,
  importEncryptedTradeWallet,
  type InstantWalletRecord,
  lockTradeWallet,
  migrateLegacyPlaintextWallet,
  MIN_PASSCODE_LENGTH,
  noteBackedUp,
  readBackup,
  saveOpenTradeWallet,
  SERVER_TRADE_WALLET_STATE,
  subscribeTradeWallet,
  switchTradeWallet,
  unlockTradeWallet,
} from "@/lib/trade-wallet";
import { enableInstantWallet } from "@/lib/wallet";
import { CopyOut } from "../wallet/CopyOut";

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

const SMALL_BUTTON =
  "inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-white/25 bg-ink px-2.5 text-[12.5px] font-semibold text-white transition-colors hover:border-white/50";
const SIDE_BUTTON =
  "flex h-9 min-w-0 items-center justify-center gap-1.5 rounded-[9px] border border-white/15 bg-ink px-2.5 text-[13px] font-semibold text-white/85 transition-colors hover:border-white/35 hover:text-white disabled:opacity-50";
const MAIN_BUTTON =
  "flex h-9 min-w-0 items-center justify-center gap-1.5 rounded-[9px] bg-blood px-3 text-[13px] font-semibold text-white transition-colors hover:bg-[#e12733] disabled:opacity-50";

/** A field for a passcode. With `shown` its letters can be read, and with `onShow` it has the button for that. */
function Passcode({
  value,
  onChange,
  label,
  name,
  fresh = false,
  shown,
  onShow,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  /** What it is called for somebody who cannot see the form around it. */
  name: string;
  /** Whether it is a new passcode, not one the browser may have saved. */
  fresh?: boolean;
  shown: boolean;
  onShow?: () => void;
}) {
  return (
    <div className="relative min-w-0">
      <input
        type={shown ? "text" : "password"}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={label}
        aria-label={name}
        autoComplete={fresh ? "new-password" : "current-password"}
        className="h-10 w-full min-w-0 rounded-[9px] border border-white/15 bg-ink pl-3 pr-10 text-[13px] text-white outline-none placeholder:text-white/45 focus:border-accent"
      />
      {onShow && (
        <button
          type="button"
          onClick={onShow}
          aria-label={shown ? "Hide passcode" : "Show passcode"}
          className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center text-white/60 hover:text-white"
        >
          {shown ? <EyeSlash size={15} /> : <Eye size={15} />}
        </button>
      )}
    </div>
  );
}

function Problem({ children }: { children: string | null }) {
  if (!children) return null;
  return (
    <p role="alert" className="flex min-w-0 items-start gap-1.5 whitespace-normal break-words text-[12.5px] text-down">
      <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{children}</span>
    </p>
  );
}

const Note = ({ children }: { children: React.ReactNode }) => (
  <p className="whitespace-normal break-words text-[12px] leading-snug text-white/70">{children}</p>
);

/**
 * The Instant Wallets that are stored in this browser: to create, unlock, back up, switch, import and lock them. It says
 * so when the browser does not save, when a wallet is no longer saved, and when one is there that this page cannot read,
 * and it stays open until that is settled.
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
  const [legacyError, setLegacyError] = useState<string | null>(null);
  const [importPayload, setImportPayload] = useState("");
  const [showPasscode, setShowPasscode] = useState(false);
  const [showImportSecret, setShowImportSecret] = useState(false);
  const [busy, setBusy] = useState<VaultActivationKind | null>(null);
  const [error, setError] = useState<string | null>(null);

  const hasEncryptedVault = vault.wallets.length > 0;
  const hasLegacy = vault.legacyPublicKey !== null;
  const unreadable = vault.status === "unreadable";
  const showPanel = open || vault.storageError !== null || hasLegacy;

  /** Forgets everything that was typed. */
  const clearForms = () => {
    setPasscode("");
    setConfirmPasscode("");
    setLegacyPasscode("");
    setLegacyConfirmPasscode("");
    setImportPayload("");
    setShowPasscode(false);
    setShowImportSecret(false);
    setSwitchTarget(null);
    setError(null);
    setLegacyError(null);
  };

  const show = (next: VaultMode) => {
    clearForms();
    setMode(next);
  };

  // A passcode or a key that somebody typed and left does not wait in a panel that is out of sight.
  useEffect(() => {
    if (!showPanel) show("default");
  }, [showPanel]);

  /** Opens a wallet in one way or another. What was typed for that is forgotten once it has worked. */
  const activate = async (kind: VaultActivationKind, openWallet: () => Promise<InstantWalletRecord>) => {
    const tell = kind === "migrated" ? setLegacyError : setError;
    setBusy(kind);
    tell(null);
    try {
      // This copy of the key is nobody's: the open wallet has its own, which locking wipes.
      (await openWallet()).secret.fill(0);
      const address = await enableInstantWallet();
      void readHoldings();
      show("default");
      onActivated?.(address, kind);
      if (kind === "unlocked" && !embedded) onOpenChange(false);
    } catch (err) {
      tell(err instanceof Error ? err.message : "That did not work. Try again.");
    } finally {
      setBusy(null);
    }
  };

  /** What is wrong with a passcode that is typed twice, if anything is. */
  const unfit = (first: string, second: string) =>
    first.length < MIN_PASSCODE_LENGTH
      ? `Choose a passcode of at least ${MIN_PASSCODE_LENGTH} characters.`
      : first !== second
        ? "The two passcodes are not the same."
        : null;

  const handleUnlock = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || disabled) return;
    if (!passcode) return setError("Enter your passcode.");
    void activate("unlocked", () => unlockTradeWallet(passcode));
  };

  const handleSwitchWallet = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || disabled || !switchTarget) return;
    if (!passcode) return setError(`Enter the passcode of ${short(switchTarget, 4)}.`);
    void activate("switched", () => switchTradeWallet(switchTarget, passcode));
  };

  const handleMigrateLegacy = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || disabled) return;
    const problem = unfit(legacyPasscode, legacyConfirmPasscode);
    if (problem) return setLegacyError(problem);
    void activate("migrated", () => migrateLegacyPlaintextWallet(legacyPasscode));
  };

  const handleCreate = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || disabled) return;
    const problem = unfit(passcode, confirmPasscode);
    if (problem) return setError(problem);
    void activate("created", () => createEncryptedTradeWallet(passcode));
  };

  // A backup opens with the passcode it was made with. A private key gets a new one, which is typed twice.
  const pasted = importPayload.trim();
  const isKey = pasted !== "" && !pasted.startsWith("{");
  const backup = isKey ? null : readBackup(pasted);

  const handleImport = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || disabled) return;
    if (!pasted) return setError("Paste a backup or a private key.");
    const problem = isKey ? unfit(passcode, confirmPasscode) : passcode ? null : "Enter the passcode of this backup.";
    if (problem) return setError(problem);
    void activate("imported", () => importEncryptedTradeWallet(pasted, passcode));
  };

  const typed = (set: (value: string) => void) => (value: string) => {
    set(value);
    setError(null);
    setLegacyError(null);
  };

  if (!showPanel) return null;

  const originHost = formatOriginLabel(vault.origin);
  const peerOrigin = originHost.startsWith("screener.")
    ? originHost.slice("screener.".length)
    : `screener.${originHost}`;

  const copyBackup = (className: string, size = 14) => (
    <CopyOut
      read={exportEncryptedBackup}
      label="Copy backup"
      size={size}
      className={className}
      onCopied={() =>
        noteBackedUp(vault.unsaved && vault.publicKey ? [vault.publicKey] : vault.wallets.map(({ publicKey }) => publicKey))
      }
    />
  );
  const eye = { shown: showPasscode, onShow: () => setShowPasscode((prev) => !prev) };

  return (
    <div
      className={`${embedded ? "" : "mt-2.5"} grid min-w-0 max-w-full gap-2.5 overflow-x-hidden rounded-[14px] border border-white/12 bg-well/90 p-3 text-[13px]`}
    >
      {/* 1. The browser does not save, has lost the open wallet, or holds one that this page cannot read */}
      {vault.storageError && (
        <div role="alert" className="min-w-0 rounded-[11px] border border-down/70 bg-down/15 p-3 text-white">
          <div className="flex min-w-0 items-start gap-2">
            <WarningCircle size={18} weight="fill" aria-hidden className="mt-0.5 shrink-0 text-down" />
            <div className="min-w-0 flex-1">
              <p className="whitespace-normal break-words text-[13.5px] font-semibold leading-snug text-white">
                {vault.unsaved
                  ? "This wallet is no longer saved"
                  : unreadable
                    ? "The stored wallet cannot be read"
                    : "Do not deposit yet"}
              </p>
              <p className="mt-1 whitespace-normal break-words text-[12.5px] leading-snug text-white/85">
                {vault.storageError}
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {vault.unsaved ? (
                  <button
                    type="button"
                    onClick={() => {
                      setError(null);
                      try {
                        saveOpenTradeWallet();
                      } catch (err) {
                        setError(err instanceof Error ? err.message : "That did not work. Try again.");
                      }
                    }}
                    className={SMALL_BUTTON}
                  >
                    Save it again
                  </button>
                ) : unreadable ? (
                  <>
                    <CopyOut read={exportStoredText} label="Copy stored text" className={SMALL_BUTTON} />
                    {vault.newer && (
                      <button type="button" onClick={() => location.reload()} className={SMALL_BUTTON}>
                        Reload page
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      const check = checkTradeWalletStorage();
                      setError(check.ok ? null : check.error);
                    }}
                    className={SMALL_BUTTON}
                  >
                    Try again
                  </button>
                )}
                {(hasEncryptedVault || vault.unsaved) && copyBackup(SMALL_BUTTON)}
              </div>
            </div>
          </div>
        </div>
      )}
      {vault.unreadable > 0 && !unreadable && (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-[11px] border border-white/10 bg-ink/60 p-2.5">
          <p className="min-w-0 flex-1 basis-[200px] whitespace-normal break-words text-[12.5px] leading-snug text-white/80">
            {vault.unreadable === 1 ? "1 stored wallet" : `${vault.unreadable} stored wallets`} cannot be read by this page.
            Nothing is lost: {vault.unreadable === 1 ? "it stays" : "they stay"} in this browser.
          </p>
          <CopyOut read={exportStoredText} label="Copy stored text" className={SMALL_BUTTON} />
        </div>
      )}

      {/* 2. A key of the first version, which was stored without a passcode */}
      {hasLegacy && (
        <form
          onSubmit={handleMigrateLegacy}
          className="min-w-0 rounded-[11px] border border-accent/60 bg-[#2a0b0f]/90 p-3"
        >
          <div className="flex min-w-0 items-start gap-2">
            <ShieldWarning size={18} weight="fill" aria-hidden className="mt-0.5 shrink-0 text-accent" />
            <div className="min-w-0 flex-1">
              <p className="whitespace-normal break-words text-[13.5px] font-semibold text-white">
                Your wallet is not encrypted yet
              </p>
              <p className="mt-1 whitespace-normal break-words text-[12.5px] leading-snug text-white/80">
                Set a passcode for{" "}
                <span className="font-mono text-[12px] text-bone">{short(vault.legacyPublicKey ?? "", 4)}</span>. Its key
                is then stored encrypted, and the unencrypted copy is deleted.
              </p>
            </div>
          </div>

          <div className="mt-2.5 grid min-w-0 gap-2">
            <Passcode
              value={legacyPasscode}
              onChange={typed(setLegacyPasscode)}
              label={`New passcode (min ${MIN_PASSCODE_LENGTH} characters)`}
              name="New passcode for the unencrypted wallet"
              fresh
              {...eye}
            />
            <Passcode
              value={legacyConfirmPasscode}
              onChange={typed(setLegacyConfirmPasscode)}
              label="Repeat passcode"
              name="Repeat the passcode for the unencrypted wallet"
              fresh
              shown={showPasscode}
            />
            <Note>{PASSCODE_LOSS_WARNING}</Note>
            <Problem>{legacyError}</Problem>
            <div className="grid grid-cols-2 gap-2">
              <button type="submit" disabled={busy !== null || disabled} className={MAIN_BUTTON}>
                {busy === "migrated" ? (
                  <CircleNotch size={15} weight="bold" className="animate-spin" />
                ) : (
                  <Lock size={15} weight="bold" />
                )}
                {busy === "migrated" ? "Encrypting…" : "Encrypt wallet"}
              </button>
              <CopyOut read={exportLegacySecretKey} label="Copy key" className={SIDE_BUTTON} />
            </div>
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
                    disabled={busy !== null || disabled || (item.isActive && item.isUnlocked)}
                    onClick={() => {
                      show(item.isActive ? "default" : "switch");
                      if (!item.isActive) setSwitchTarget(item.publicKey);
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
        <form onSubmit={handleSwitchWallet} className="grid min-w-0 gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-white">
              <Swap size={15} weight="bold" className="shrink-0 text-accent" />
              <span className="truncate">Switch wallet</span>
            </span>
            <span className="shrink-0 font-mono text-[12px] text-white/65">{short(switchTarget, 4)}</span>
          </div>
          <Passcode
            value={passcode}
            onChange={typed(setPasscode)}
            label="Passcode of this wallet"
            name="Passcode of the wallet to switch to"
            {...eye}
          />
          <Problem>{error}</Problem>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => show("default")} className={SIDE_BUTTON}>
              Cancel
            </button>
            <button type="submit" disabled={busy !== null || disabled} className={MAIN_BUTTON}>
              {busy === "switched" ? (
                <CircleNotch size={14} weight="bold" className="animate-spin" />
              ) : (
                <LockOpen size={14} weight="bold" />
              )}
              {busy === "switched" ? "Unlocking…" : "Unlock & switch"}
            </button>
          </div>
        </form>
      )}

      {/* 5. Locked encrypted vault unlock form */}
      {vault.status === "locked" && mode === "default" && (
        <form onSubmit={handleUnlock} className="grid min-w-0 gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-white">
              <Lock size={15} weight="bold" className="shrink-0 text-accent" />
              <span className="truncate">Unlock your wallet</span>
            </span>
            {vault.publicKey && (
              <span className="shrink-0 font-mono text-[12px] text-white/60">{short(vault.publicKey, 4)}</span>
            )}
          </div>
          <Passcode value={passcode} onChange={typed(setPasscode)} label="Passcode" name="Trade wallet passcode" {...eye} />
          <Problem>{error}</Problem>
          <div className="grid grid-cols-2 gap-2">
            <button type="submit" disabled={busy !== null || disabled} className={MAIN_BUTTON}>
              {busy === "unlocked" ? (
                <CircleNotch size={14} weight="bold" className="animate-spin" />
              ) : (
                <LockOpen size={14} weight="bold" />
              )}
              {busy === "unlocked" ? "Unlocking…" : "Unlock"}
            </button>
            {copyBackup(SIDE_BUTTON)}
          </div>
          <Note>Lost the passcode? Import the private key of this wallet and set a new one.</Note>
        </form>
      )}

      {/* 6. Unlocked encrypted vault controls */}
      {vault.status === "unlocked" && mode === "default" && (
        <div className="grid min-w-0 gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-up">
              <LockOpen size={15} weight="bold" className="shrink-0" />
              <span className="truncate">Unlocked</span>
            </span>
            {vault.publicKey && (
              <span className="shrink-0 font-mono text-[12px] text-white/65">{short(vault.publicKey, 4)}</span>
            )}
          </div>
          <Problem>{error}</Problem>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                lockTradeWallet();
                clearForms();
              }}
              className={SIDE_BUTTON}
            >
              <Lock size={14} weight="bold" className="shrink-0" />
              <span className="truncate">Lock wallet</span>
            </button>
            {copyBackup(SIDE_BUTTON)}
          </div>
          <Note>{PASSCODE_LOSS_WARNING}</Note>
        </div>
      )}

      {/* 7. Create encrypted wallet (shown when empty or when user explicitly adds a new wallet) */}
      {((vault.status === "empty" && mode === "default") || mode === "create") && (
        <form onSubmit={handleCreate} className="grid min-w-0 gap-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-white">
            <Key size={15} weight="bold" className="shrink-0 text-up" />
            <span className="truncate">{hasEncryptedVault ? "Add a wallet" : "Create your wallet"}</span>
          </span>
          <Note>
            {hasEncryptedVault
              ? "Your other wallets stay as they are."
              : "Your key is encrypted with this passcode and stays in this browser."}
          </Note>
          <Passcode
            value={passcode}
            onChange={typed(setPasscode)}
            label={`New passcode (min ${MIN_PASSCODE_LENGTH} characters)`}
            name="New wallet passcode"
            fresh
            {...eye}
          />
          <Passcode
            value={confirmPasscode}
            onChange={typed(setConfirmPasscode)}
            label="Repeat passcode"
            name="Repeat wallet passcode"
            fresh
            shown={showPasscode}
          />
          <Note>{PASSCODE_LOSS_WARNING}</Note>
          <Problem>{error}</Problem>
          <div className={mode === "create" ? "grid grid-cols-2 gap-2" : "grid"}>
            {mode === "create" && (
              <button type="button" onClick={() => show("default")} className={SIDE_BUTTON}>
                Back
              </button>
            )}
            <button type="submit" disabled={busy !== null || disabled} className={MAIN_BUTTON}>
              {busy === "created" ? (
                <CircleNotch size={15} weight="bold" className="animate-spin" />
              ) : (
                <Lock size={15} weight="bold" />
              )}
              {busy === "created" ? "Creating…" : "Create wallet"}
            </button>
          </div>
        </form>
      )}

      {/* 8. Import encrypted backup JSON or raw private key */}
      {mode === "import" && (
        <form onSubmit={handleImport} className="grid min-w-0 gap-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-white">
            <DownloadSimple size={15} weight="bold" className="shrink-0 text-accent" />
            <span className="truncate">Import a backup or a private key</span>
          </span>
          {hasEncryptedVault && <Note>Your other wallets stay as they are.</Note>}
          <div className="relative min-w-0">
            <input
              type={showImportSecret ? "text" : "password"}
              value={importPayload}
              onChange={(event) => typed(setImportPayload)(event.target.value)}
              placeholder="Paste a backup or a private key"
              aria-label="Backup or private key"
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
          {backup && (
            <Note>
              {backup.wallets === 1 ? "1 wallet" : `${backup.wallets} wallets`} in this backup.
              {backup.unreadable > 0 && ` ${backup.unreadable} more cannot be read by this page: keep the backup.`}
            </Note>
          )}
          <Passcode
            value={passcode}
            onChange={typed(setPasscode)}
            label={isKey ? `New passcode (min ${MIN_PASSCODE_LENGTH} characters)` : "Passcode of the backup"}
            name="Encryption or backup passcode"
            fresh={isKey}
            {...eye}
          />
          {isKey && (
            <Passcode
              value={confirmPasscode}
              onChange={typed(setConfirmPasscode)}
              label="Repeat passcode"
              name="Repeat the passcode for this key"
              fresh
              shown={showPasscode}
            />
          )}
          <Problem>{error}</Problem>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => show("default")} className={SIDE_BUTTON}>
              Back
            </button>
            <button type="submit" disabled={busy !== null || disabled} className={MAIN_BUTTON}>
              {busy === "imported" && <CircleNotch size={14} weight="bold" className="animate-spin" />}
              {busy === "imported" ? "Importing…" : "Import & unlock"}
            </button>
          </div>
        </form>
      )}

      {/* 9. Where the wallets are, and how to add one */}
      <div className="min-w-0 border-t border-white/10 pt-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-white/75">
            <Globe size={14} weight="bold" aria-hidden className="shrink-0 text-white/55" />
            <span>Saved on</span>
            <span className="truncate font-mono text-[12px] text-bone">{originHost}</span>
          </span>
          {!unreadable && (
            <div className="flex flex-wrap items-center gap-2.5">
              {hasEncryptedVault && (
                <button
                  type="button"
                  onClick={() => show(mode === "create" ? "default" : "create")}
                  className="inline-flex items-center gap-1 font-semibold text-white/80 transition-colors hover:text-white"
                >
                  <Plus size={12} weight="bold" aria-hidden />
                  {mode === "create" ? "Close new" : "New wallet"}
                </button>
              )}
              <button
                type="button"
                onClick={() => show(mode === "import" ? "default" : "import")}
                className="font-semibold text-accent transition-colors hover:text-white"
              >
                {mode === "import" ? "Close import" : "Import"}
              </button>
            </div>
          )}
        </div>
        <p className="mt-1 whitespace-normal break-words text-[12px] leading-snug text-white/55">
          Only here, in this browser. To use a wallet on <span className="font-mono text-white/75">{peerOrigin}</span> or on
          another device, copy its backup and import it there.
        </p>
      </div>
    </div>
  );
}
