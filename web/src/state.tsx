import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Address, WalletClient } from "viem";
import { QuantumWallet } from "@sdk/account.js";
import { masterFromMnemonic } from "@sdk/seed.js";
import { readCanary, type CanaryState } from "./lib/reads";
import { useAsync, type AsyncState } from "./lib/hooks";
import { connectBrowserWallet } from "./lib/browserWallet";
import { errMsg } from "./lib/format";
import { hasVault, openVault, removeVault, saveVault } from "./lib/vault";
import { keepStorage, keyStore, NO_WEB_LOCKS, tabLock } from "./lib/keystore";
import { ensureTree, TREE_HEIGHT } from "./lib/trees";
import { publicClient } from "./lib/clients";
import { ACCOUNTS_LIVE, DEPLOYMENT } from "./config";

const ZERO = "0x0000000000000000000000000000000000000000" as const;
const IDLE_LOCK_MS = 15 * 60 * 1000;
const SESSION_LOCK = "qe/account-session";
export const OPEN_ELSEWHERE =
  "This account is already open in another tab of this browser. Use that tab, or lock it there first. Two tabs at once could pick the same one-time key.";

/**
 * Holds a Web Lock for as long as the account is unlocked in this tab, so a second tab of the same browser cannot unlock
 * at the same time (both could otherwise pick the same one-time key). Resolves with the release function, or rejects if
 * another tab holds the lock. The browser drops the lock by itself when the tab closes or crashes.
 */
function claimSession(): Promise<() => void> {
  if (!("locks" in navigator) || !navigator.locks) return Promise.reject(new Error(NO_WEB_LOCKS));
  return new Promise((resolve, reject) => {
    navigator.locks
      .request(SESSION_LOCK, { ifAvailable: true }, (held) => {
        if (!held) {
          reject(new Error(OPEN_ELSEWHERE));
          return;
        }
        return new Promise<void>((release) => resolve(() => release()));
      })
      .catch(reject);
  });
}

// ───────────────────────────── app-wide: canary status, theme, gas wallet ─────────────────────────────

interface GasWallet {
  address?: Address;
  client?: WalletClient;
  connecting: boolean;
  error?: string;
  connect: () => Promise<WalletClient>;
  disconnect: () => void;
}

interface AppCtx {
  canary: AsyncState<CanaryState>;
  qday: boolean;
  previewQDay: boolean;
  setPreviewQDay: (v: boolean) => void;
  gas: GasWallet;
}

const App = createContext<AppCtx | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const canary = useAsync(readCanary, [], { interval: 30_000 });
  const [previewQDay, setPreview] = useState(() => sessionStorage.getItem("qe/preview-qday") === "1");
  const qday = !!canary.data?.contract?.isQDay || previewQDay;

  useEffect(() => {
    document.documentElement.dataset.theme = qday ? "qday" : "null";
  }, [qday]);

  const setPreviewQDay = useCallback((v: boolean) => {
    sessionStorage.setItem("qe/preview-qday", v ? "1" : "0");
    setPreview(v);
  }, []);

  const [gasState, setGasState] = useState<{ address?: Address; client?: WalletClient; connecting: boolean; error?: string }>({
    connecting: false,
  });
  const connect = useCallback(async () => {
    setGasState((s) => ({ ...s, connecting: true, error: undefined }));
    try {
      const { client, address } = await connectBrowserWallet();
      setGasState({ client, address, connecting: false });
      return client;
    } catch (e) {
      setGasState({ connecting: false, error: errMsg(e) });
      throw e;
    }
  }, []);
  const disconnect = useCallback(() => setGasState({ connecting: false }), []);

  useEffect(() => {
    const eth = window.ethereum;
    if (!eth?.on) return;
    const onAccounts = () => setGasState({ connecting: false });
    eth.on("accountsChanged", onAccounts);
    eth.on("chainChanged", onAccounts);
    return () => {
      eth.removeListener?.("accountsChanged", onAccounts);
      eth.removeListener?.("chainChanged", onAccounts);
    };
  }, []);

  const value = useMemo<AppCtx>(
    () => ({ canary, qday, previewQDay, setPreviewQDay, gas: { ...gasState, connect, disconnect } }),
    [canary, qday, previewQDay, setPreviewQDay, gasState, connect, disconnect],
  );
  return <App.Provider value={value}>{children}</App.Provider>;
}

export function useApp(): AppCtx {
  const v = useContext(App);
  if (!v) throw new Error("AppProvider missing");
  return v;
}

// ───────────────────────────── the Quantum Account session (memory only) ─────────────────────────────

export type VaultStatus = "none" | "locked" | "preparing" | "unlocked";

interface AccountCtx {
  status: VaultStatus;
  master?: Uint8Array;
  wallet?: QuantumWallet;
  walletError?: string;
  progress?: { done: number; total: number; label: string };
  /** Bumped after every operation so views re-read chain state. */
  version: number;
  bump: () => void;
  /** `generated`: the phrase was made in this browser just now (not imported), so no key of it can be spent yet. */
  create: (phrase: string, passphrase: string, generated: boolean) => Promise<void>;
  unlock: (passphrase: string) => Promise<void>;
  lock: () => void;
  forget: () => void;
  retryWallet: () => Promise<void>;
  /** Makes sure tree #epoch is cached, generating it in the worker with a visible progress bar if needed. */
  prepareEpoch: (epoch: number) => Promise<void>;
}

const Account = createContext<AccountCtx | null>(null);

export function AccountProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<VaultStatus>(() => (hasVault() ? "locked" : "none"));
  const [master, setMaster] = useState<Uint8Array>();
  const [wallet, setWallet] = useState<QuantumWallet>();
  const [walletError, setWalletError] = useState<string>();
  const [progress, setProgress] = useState<AccountCtx["progress"]>();
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);

  const prepare = useCallback(async (m: Uint8Array, epoch: number) => {
    const label = epoch === 0 ? "Generating your 1024 one-time keys" : `Generating key tree for epoch ${epoch}`;
    await ensureTree(keyStore, m, epoch, (done, total) => setProgress({ done, total, label }));
    setProgress(undefined);
  }, []);

  const openWallet = useCallback(
    async (m: Uint8Array, newPhrase = false) => {
      setWalletError(undefined);
      if (!ACCOUNTS_LIVE || !DEPLOYMENT.factory) {
        setWallet(undefined);
        return;
      }
      try {
        const w = await QuantumWallet.create(m, {
          client: publicClient,
          deployment: { factory: DEPLOYMENT.factory, paymaster: DEPLOYMENT.paymaster ?? ZERO },
          store: keyStore,
          lock: tabLock,
          height: TREE_HEIGHT,
          newPhrase,
        });
        const e = await w.epoch();
        if (e > 0) await prepare(m, e);
        setWallet(w);
      } catch (e) {
        setWallet(undefined);
        setWalletError(errMsg(e));
      }
    },
    [prepare],
  );

  // One unlocked tab per browser: the session lock is taken before the vault is touched and released on lock.
  const releaseSession = useRef<(() => void) | undefined>(undefined);
  const claim = useCallback(async () => {
    if (!releaseSession.current) releaseSession.current = await claimSession();
  }, []);
  const release = useCallback(() => {
    releaseSession.current?.();
    releaseSession.current = undefined;
  }, []);

  const start = useCallback(
    async (phrase: string, generated = false) => {
      keepStorage();
      const m = masterFromMnemonic(phrase);
      setStatus("preparing");
      try {
        await prepare(m, 0);
      } catch (e) {
        setStatus(hasVault() ? "locked" : "none");
        setProgress(undefined);
        throw e;
      }
      setMaster(m);
      await openWallet(m, generated);
      setStatus("unlocked");
    },
    [prepare, openWallet],
  );

  const create = useCallback(
    async (phrase: string, passphrase: string, generated: boolean) => {
      await claim();
      try {
        await saveVault(phrase, passphrase);
        await start(phrase, generated);
      } catch (e) {
        release();
        throw e;
      }
    },
    [claim, release, start],
  );

  const unlock = useCallback(
    async (passphrase: string) => {
      await claim();
      try {
        const phrase = await openVault(passphrase);
        await start(phrase);
      } catch (e) {
        release();
        throw e;
      }
    },
    [claim, release, start],
  );

  const lock = useCallback(() => {
    release();
    if (master) master.fill(0);
    setMaster(undefined);
    setWallet(undefined);
    setWalletError(undefined);
    setStatus(hasVault() ? "locked" : "none");
  }, [master, release]);

  const forget = useCallback(() => {
    release();
    removeVault();
    setMaster(undefined);
    setWallet(undefined);
    setStatus("none");
  }, [release]);

  const retryWallet = useCallback(async () => {
    if (master) await openWallet(master);
  }, [master, openWallet]);

  const prepareEpoch = useCallback(
    async (epoch: number) => {
      if (master) await prepare(master, epoch);
    },
    [master, prepare],
  );

  // Lock after 15 minutes without interaction.
  const lastActive = useRef(Date.now());
  useEffect(() => {
    if (status !== "unlocked") return;
    const mark = () => (lastActive.current = Date.now());
    const evs = ["pointerdown", "keydown", "scroll"] as const;
    evs.forEach((e) => window.addEventListener(e, mark, { passive: true }));
    const t = setInterval(() => {
      if (Date.now() - lastActive.current > IDLE_LOCK_MS) lock();
    }, 30_000);
    return () => {
      evs.forEach((e) => window.removeEventListener(e, mark));
      clearInterval(t);
    };
  }, [status, lock]);

  const value = useMemo<AccountCtx>(
    () => ({
      status,
      master,
      wallet,
      walletError,
      progress,
      version,
      bump,
      create,
      unlock,
      lock,
      forget,
      retryWallet,
      prepareEpoch,
    }),
    [status, master, wallet, walletError, progress, version, bump, create, unlock, lock, forget, retryWallet, prepareEpoch],
  );
  return <Account.Provider value={value}>{children}</Account.Provider>;
}

/** True while another tab of this browser holds the unlocked session (checked every 2 s; only call where this tab is locked). */
export function useOpenElsewhere(): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!("locks" in navigator) || !navigator.locks?.query) return;
    let live = true;
    const check = () =>
      navigator.locks
        .query()
        .then((s) => live && setHeld(!!s.held?.some((l) => l.name === SESSION_LOCK)))
        .catch(() => {});
    check();
    const t = setInterval(check, 2000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  return held;
}

export function useAccount(): AccountCtx {
  const v = useContext(Account);
  if (!v) throw new Error("AccountProvider missing");
  return v;
}
