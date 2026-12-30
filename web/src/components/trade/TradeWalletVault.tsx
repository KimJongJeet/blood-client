"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { CARE, LOCKED, SHIELD } from "@/lib/art-swap";
import { EYE, INTO, MORE, OPENED, SECRET, SHUT } from "@/lib/art-wallet";
import { short } from "@/lib/format";
import { GLYPHS } from "@/lib/glyphs";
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
import { Pixels } from "../Pixels";
import { Drops, KEY, LIT } from "../swap/Key";
import { CopyOut } from "../wallet/CopyOut";
import { ALARM, BOX, HEAD, LETTERS, MAIN, SHORT, SIDE, SMALL, TEXT, WRONG } from "../wallet/look";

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

/** The eye in a field, which shows what was typed. */
const LOOK = "absolute right-1.5 top-1/2 grid size-9 -translate-y-1/2 place-items-center opacity-75 transition-opacity hover:opacity-100";
/** A heading with a sign. */
const TITLE = `${HEAD} inline-flex min-w-0 items-center gap-2.5`;
const Sign = ({ art }: { art: string }) => <Pixels art={art} className="h-[20px] shrink-0" />;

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
        className={`${LETTERS} ${onShow ? "pr-12" : ""}`}
      />
      {onShow && (
        <button
          type="button"
          onClick={onShow}
          aria-label={shown ? "Hide passcode" : "Show passcode"}
          className={LOOK}
        >
          <Pixels art={shown ? SHUT : EYE} className="w-[24px]" />
        </button>
      )}
    </div>
  );
}

function Problem({ children }: { children: string | null }) {
  if (!children) return null;
  return (
    <p role="alert" className={`${WRONG} flex min-w-0 items-start gap-2.5`}>
      <Pixels art={CARE} className="mt-0.5 size-[18px] shrink-0" />
      <span className="min-w-0 flex-1 break-words">{children}</span>
    </p>
  );
}

const Note = ({ children }: { children: React.ReactNode }) => (
  <p className={TEXT}>{children}</p>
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

  const copyBackup = (className: string) => (
    <CopyOut
      read={exportEncryptedBackup}
      label="Copy backup"
      className={className}
      onCopied={() =>
        noteBackedUp(vault.unsaved && vault.publicKey ? [vault.publicKey] : vault.wallets.map(({ publicKey }) => publicKey))
      }
    />
  );
  const eye = { shown: showPasscode, onShow: () => setShowPasscode((prev) => !prev) };

  return (
    <div
      className={`${embedded ? "" : "mt-2.5"} ${BOX} grid max-w-full gap-3.5 overflow-x-hidden`}
    >
      {/* 1. The browser does not save, has lost the open wallet, or holds one that this page cannot read */}
      {vault.storageError && (
        <div role="alert" className={`${ALARM} -mx-1.5`}>
          <div className="flex min-w-0 items-start gap-3">
            <Pixels art={CARE} className="mt-0.5 size-[24px] shrink-0" />
            <div className="min-w-0 flex-1">
              <p className={`${HEAD} whitespace-normal break-words`}>
                {vault.unsaved
                  ? "This wallet is no longer saved"
                  : unreadable
                    ? "The stored wallet cannot be read"
                    : "Do not deposit yet"}
              </p>
              <p className="mt-1.5 whitespace-normal break-words text-[15px] leading-snug text-white/85">
                {vault.storageError}
              </p>
              <div className="mt-2.5 flex flex-wrap items-center gap-2.5 p-0.5">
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
                    className={SMALL}
                  >
                    Save it again
                  </button>
                ) : unreadable ? (
                  <>
                    <CopyOut read={exportStoredText} label="Copy stored text" className={SMALL} />
                    {vault.newer && (
                      <button type="button" onClick={() => location.reload()} className={SMALL}>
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
                    className={SMALL}
                  >
                    Try again
                  </button>
                )}
                {(hasEncryptedVault || vault.unsaved) && copyBackup(SMALL)}
              </div>
            </div>
          </div>
        </div>
      )}
      {vault.unreadable > 0 && !unreadable && (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2.5">
          <p className={`${TEXT} min-w-0 flex-1 basis-[200px]`}>
            {vault.unreadable === 1 ? "1 stored wallet" : `${vault.unreadable} stored wallets`} cannot be read by this page.
            Nothing is lost: {vault.unreadable === 1 ? "it stays" : "they stay"} in this browser.
          </p>
          <CopyOut read={exportStoredText} label="Copy stored text" className={SMALL} />
        </div>
      )}

      {/* 2. A key of the first version, which was stored without a passcode */}
      {hasLegacy && (
        <form
          onSubmit={handleMigrateLegacy}
          className={`${ALARM} -mx-1.5`}
        >
          <div className="flex min-w-0 items-start gap-3">
            <Pixels art={SHIELD} className="mt-0.5 size-[24px] shrink-0" />
            <div className="min-w-0 flex-1">
              <p className={`${HEAD} whitespace-normal break-words`}>
                Your wallet is not encrypted yet
              </p>
              <p className="mt-1.5 whitespace-normal break-words text-[15px] leading-snug text-white/85">
                Set a passcode for{" "}
                <span className="font-mono text-[14px] text-white">{short(vault.legacyPublicKey ?? "", 4)}</span>. Its key
                is then stored encrypted, and the unencrypted copy is deleted.
              </p>
            </div>
          </div>

          <div className="mt-3 grid min-w-0 gap-2.5 p-0.5">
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
            <div className="grid grid-cols-2 gap-2.5">
              <button type="submit" aria-busy={busy === "migrated"} disabled={busy !== null || disabled} className={MAIN}>
                {busy === "migrated" && <Drops className="h-[18px]" />}
                {busy === "migrated" ? "Encrypting…" : "Encrypt wallet"}
              </button>
              <CopyOut read={exportLegacySecretKey} label="Copy key" className={SIDE} />
            </div>
          </div>
        </form>
      )}

      {/* 3. Multi-wallet vault switcher (always preserves every wallet, never silently overwrites) */}
      {vault.wallets.length > 1 && mode !== "create" && mode !== "import" && (
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className={HEAD}>Saved wallets ({vault.wallets.length})</span>
            <span className={`${SHORT} text-white/65`}>Select to switch</span>
          </div>
          <ul className="mt-2.5 grid min-w-0 gap-2.5 p-0.5">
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
                    className={`${KEY} h-11 w-full min-w-0 justify-between! px-3 text-[22px] tabular-nums ${
                      (item.isActive && item.isUnlocked) || selectedForSwitch ? LIT : "text-white/85 hover:text-white"
                    }`}
                  >
                    <span className="truncate">{short(item.publicKey, 6)}</span>
                    <span className={`shrink-0 text-[21px] ${item.isActive ? "" : "text-white/65"}`}>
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
        <form onSubmit={handleSwitchWallet} className="grid min-w-0 gap-2.5 p-0.5">
          <div className="flex items-center justify-between gap-2">
            <span className={TITLE}>
              <Sign art={GLYPHS["/"]} />
              <span className="truncate">Switch wallet</span>
            </span>
            <span className={`${SHORT} shrink-0 text-white/75`}>{short(switchTarget, 4)}</span>
          </div>
          <Passcode
            value={passcode}
            onChange={typed(setPasscode)}
            label="Passcode of this wallet"
            name="Passcode of the wallet to switch to"
            {...eye}
          />
          <Problem>{error}</Problem>
          <div className="grid grid-cols-2 gap-2.5">
            <button type="button" onClick={() => show("default")} className={SIDE}>
              Cancel
            </button>
            <button type="submit" aria-busy={busy === "switched"} disabled={busy !== null || disabled} className={MAIN}>
              {busy === "switched" && <Drops className="h-[18px]" />}
              {busy === "switched" ? "Unlocking…" : "Unlock & switch"}
            </button>
          </div>
        </form>
      )}

      {/* 5. Locked encrypted vault unlock form */}
      {vault.status === "locked" && mode === "default" && (
        <form onSubmit={handleUnlock} className="grid min-w-0 gap-2.5 p-0.5">
          <div className="flex items-center justify-between gap-2">
            <span className={TITLE}>
              <Sign art={LOCKED} />
              <span className="truncate">Unlock your wallet</span>
            </span>
            {vault.publicKey && (
              <span className={`${SHORT} shrink-0 text-white/75`}>{short(vault.publicKey, 4)}</span>
            )}
          </div>
          <Passcode value={passcode} onChange={typed(setPasscode)} label="Passcode" name="Trade wallet passcode" {...eye} />
          <Problem>{error}</Problem>
          <div className="grid grid-cols-2 gap-2.5">
            <button type="submit" aria-busy={busy === "unlocked"} disabled={busy !== null || disabled} className={MAIN}>
              {busy === "unlocked" && <Drops className="h-[18px]" />}
              {busy === "unlocked" ? "Unlocking…" : "Unlock"}
            </button>
            {copyBackup(SIDE)}
          </div>
          <Note>Lost the passcode? Import the private key of this wallet and set a new one.</Note>
        </form>
      )}

      {/* 6. Unlocked encrypted vault controls */}
      {vault.status === "unlocked" && mode === "default" && (
        <div className="grid min-w-0 gap-2.5 p-0.5">
          <div className="flex items-center justify-between gap-2">
            <span className={TITLE}>
              <Sign art={OPENED} />
              <span className="truncate">Unlocked</span>
            </span>
            {vault.publicKey && (
              <span className={`${SHORT} shrink-0 text-white/75`}>{short(vault.publicKey, 4)}</span>
            )}
          </div>
          <Problem>{error}</Problem>
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                lockTradeWallet();
                clearForms();
              }}
              className={SIDE}
            >
              <Pixels art={LOCKED} className="size-[18px] shrink-0" />
              <span className="truncate">Lock wallet</span>
            </button>
            {copyBackup(SIDE)}
          </div>
          <Note>{PASSCODE_LOSS_WARNING}</Note>
        </div>
      )}

      {/* 7. Create encrypted wallet (shown when empty or when user explicitly adds a new wallet) */}
      {((vault.status === "empty" && mode === "default") || mode === "create") && (
        <form onSubmit={handleCreate} className="grid min-w-0 gap-2.5 p-0.5">
          <span className={TITLE}>
            <Sign art={SECRET} />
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
          <div className={mode === "create" ? "grid grid-cols-2 gap-2.5" : "grid"}>
            {mode === "create" && (
              <button type="button" onClick={() => show("default")} className={SIDE}>
                Back
              </button>
            )}
            <button type="submit" aria-busy={busy === "created"} disabled={busy !== null || disabled} className={MAIN}>
              {busy === "created" && <Drops className="h-[18px]" />}
              {busy === "created" ? "Creating…" : "Create wallet"}
            </button>
          </div>
        </form>
      )}

      {/* 8. Import encrypted backup JSON or raw private key */}
      {mode === "import" && (
        <form onSubmit={handleImport} className="grid min-w-0 gap-2.5 p-0.5">
          <span className={TITLE}>
            <Sign art={INTO} />
            <span className="truncate max-sm:text-[21px]">Import a backup or a private key</span>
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
              className={`${LETTERS} pr-12`}
            />
            <button
              type="button"
              onClick={() => setShowImportSecret((prev) => !prev)}
              aria-label={showImportSecret ? "Hide key input" : "Show key input"}
              className={LOOK}
            >
              <Pixels art={showImportSecret ? SHUT : EYE} className="w-[24px]" />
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
          <div className="grid grid-cols-2 gap-2.5">
            <button type="button" onClick={() => show("default")} className={SIDE}>
              Back
            </button>
            <button type="submit" aria-busy={busy === "imported"} disabled={busy !== null || disabled} className={MAIN}>
              {busy === "imported" && <Drops className="h-[18px]" />}
              {busy === "imported" ? "Importing…" : "Import & unlock"}
            </button>
          </div>
        </form>
      )}

      {/* 9. Where the wallets are, and how to add one */}
      <div className="min-w-0 border-t-2 border-[#4d0d1a] pt-1.5">
        <div className={`${SHORT} flex flex-wrap items-center justify-between gap-x-3`}>
          <span className="inline-flex min-h-8 min-w-0 items-center gap-2 text-white/75">
            <span>Saved on</span>
            <span className="truncate text-white">{originHost}</span>
          </span>
          {!unreadable && (
            <div className="flex flex-wrap items-center gap-4">
              {hasEncryptedVault && (
                <button
                  type="button"
                  onClick={() => show(mode === "create" ? "default" : "create")}
                  className="inline-flex min-h-8 items-center gap-2 text-white/85 transition-colors hover:text-white"
                >
                  {mode !== "create" && <Pixels art={MORE} className="size-[13px]" />}
                  {mode === "create" ? "Close new" : "New wallet"}
                </button>
              )}
              <button
                type="button"
                onClick={() => show(mode === "import" ? "default" : "import")}
                className="min-h-8 text-accent transition-colors hover:text-white"
              >
                {mode === "import" ? "Close import" : "Import"}
              </button>
            </div>
          )}
        </div>
        <p className={`${TEXT} mt-1`}>
          Only here, in this browser. To use a wallet on <span className="text-white">{peerOrigin}</span> or on
          another device, copy its backup and import it there.
        </p>
      </div>
    </div>
  );
}
