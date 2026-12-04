/**
 * Configuration: an optional JSON file (`--config <path>` or QE_CONFIG) overlaid by environment variables.
 * Secrets (the session phrase, the optional gas-wallet key) are only ever read from FILES, never from argv or env
 * values, and are never logged. Relative paths in the JSON file resolve against the file's own directory.
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { getAddress, parseEther, type Address } from "viem";

export interface Limits {
  /** Local per-call HYPE cap (decimal string). The effective cap is min(this, on-chain maxValuePerCall). */
  maxValuePerCallHype?: string;
  /** If set, buy/sell only these tokens (addresses). */
  allowedTokens?: Address[];
  /** If set, send_hype only to these recipients. (The on-chain target whitelist applies regardless.) */
  allowedRecipients?: Address[];
  /** Default and maximum slippage for swaps, in basis points. */
  defaultSlippageBps: number;
  maxSlippageBps: number;
  /** "required": every action returns a preview and needs confirm_action; "off": actions execute directly. */
  confirm: "required" | "off";
  /** How long a preview can be confirmed, in seconds. */
  confirmTtlSec: number;
}

export interface Config {
  rpcUrl: string;
  chainId: number;
  deploymentFile: string;
  /** Optional <tag>-token.json (token, poolId, staking) for flywheel/staking stats. */
  tokenDeploymentFile?: string;
  relayerUrl: string;
  submit: "relayer" | "direct";
  /** Direct mode only: file holding a 0x private key of a wallet that ONLY pays gas (handleOps). */
  gasKeyFile?: string;
  /** The Quantum Account the session belongs to. */
  account?: Address;
  /** File holding the 24-word SESSION phrase (never the owner's phrase). */
  sessionPhraseFile?: string;
  sessionHeight: number;
  /** Where used session leaves and the public tree cache are persisted. */
  stateDir: string;
  /** First block to scan for SessionAdded logs in account_info. Default: the phase-1 deployment block on Elysium. */
  logsFromBlock: bigint;
  limits: Limits;
}

const DEFAULTS = {
  rpcUrl: "https://rpc.elysium.kinetiq.xyz",
  chainId: 99901,
  relayerUrl: "https://relayer.anyonyx.com",
  submit: "relayer" as const,
  sessionHeight: 10,
  stateDir: join(homedir(), ".quantum-elysium-mcp"),
};

/** Block of the phase-1 Elysium deployment (QuantumAccountFactory): no account can predate it. */
const PHASE1_BLOCK = 16_279_900;

const DEFAULT_DEPLOYMENT = resolve(dirname(fileURLToPath(import.meta.url)), "../../contracts/deployments/99901.json");

function list(v: unknown): Address[] | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const arr = Array.isArray(v) ? v : String(v).split(",");
  const out = arr.map((x) => String(x).trim()).filter(Boolean).map((x) => getAddress(x));
  return out.length ? out : undefined;
}

export function loadConfig(argv = process.argv.slice(2), env = process.env): Config {
  const i = argv.indexOf("--config");
  const file = i >= 0 ? argv[i + 1] : env.QE_CONFIG;
  let j: Record<string, any> = {};
  let base = process.cwd();
  if (file) {
    if (!existsSync(file)) throw new Error(`config file not found: ${file}`);
    j = JSON.parse(readFileSync(file, "utf8"));
    base = dirname(resolve(file));
  }
  const p = (v: string | undefined) => (v ? resolve(base, v) : undefined);
  const e = (k: string) => (env[k] === undefined || env[k] === "" ? undefined : env[k]);
  const jl = j.limits ?? {};

  const submit = (e("QE_SUBMIT") ?? j.submit ?? DEFAULTS.submit) as Config["submit"];
  if (submit !== "relayer" && submit !== "direct") throw new Error(`submit must be "relayer" or "direct"`);
  const confirm = (e("QE_CONFIRM") ?? jl.confirm ?? "required") as Limits["confirm"];
  if (confirm !== "required" && confirm !== "off") throw new Error(`limits.confirm must be "required" or "off"`);

  const cfg: Config = {
    rpcUrl: e("QE_RPC_URL") ?? j.rpcUrl ?? DEFAULTS.rpcUrl,
    chainId: Number(e("QE_CHAIN_ID") ?? j.chainId ?? DEFAULTS.chainId),
    deploymentFile: e("QE_DEPLOYMENT") ? resolve(e("QE_DEPLOYMENT")!) : (p(j.deploymentFile) ?? DEFAULT_DEPLOYMENT),
    tokenDeploymentFile: e("QE_TOKEN_DEPLOYMENT") ? resolve(e("QE_TOKEN_DEPLOYMENT")!) : p(j.tokenDeploymentFile),
    relayerUrl: e("QE_RELAYER_URL") ?? j.relayerUrl ?? DEFAULTS.relayerUrl,
    submit,
    gasKeyFile: e("QE_GAS_KEY_FILE") ? resolve(e("QE_GAS_KEY_FILE")!) : p(j.gasKeyFile),
    account: e("QE_ACCOUNT") ?? j.account ? getAddress(e("QE_ACCOUNT") ?? j.account) : undefined,
    sessionPhraseFile: e("QE_SESSION_PHRASE_FILE") ? resolve(e("QE_SESSION_PHRASE_FILE")!) : p(j.sessionPhraseFile),
    sessionHeight: Number(e("QE_SESSION_HEIGHT") ?? j.sessionHeight ?? DEFAULTS.sessionHeight),
    stateDir: e("QE_STATE_DIR") ? resolve(e("QE_STATE_DIR")!) : (p(j.stateDir) ?? DEFAULTS.stateDir),
    logsFromBlock: BigInt(e("QE_LOGS_FROM_BLOCK") ?? j.logsFromBlock ?? PHASE1_BLOCK),
    limits: {
      maxValuePerCallHype: e("QE_MAX_PER_CALL_HYPE") ?? jl.maxValuePerCallHype,
      allowedTokens: list(e("QE_ALLOWED_TOKENS") ?? jl.allowedTokens),
      allowedRecipients: list(e("QE_ALLOWED_RECIPIENTS") ?? jl.allowedRecipients),
      defaultSlippageBps: Number(e("QE_DEFAULT_SLIPPAGE_BPS") ?? jl.defaultSlippageBps ?? 100),
      maxSlippageBps: Number(e("QE_MAX_SLIPPAGE_BPS") ?? jl.maxSlippageBps ?? 500),
      confirm,
      confirmTtlSec: Number(e("QE_CONFIRM_TTL_SEC") ?? jl.confirmTtlSec ?? 300),
    },
  };
  if (cfg.limits.maxValuePerCallHype !== undefined) parseEther(cfg.limits.maxValuePerCallHype); // validates
  if (!(cfg.sessionHeight >= 4 && cfg.sessionHeight <= 20)) throw new Error("sessionHeight must be 4..20");
  if (cfg.limits.defaultSlippageBps > cfg.limits.maxSlippageBps) throw new Error("defaultSlippageBps > maxSlippageBps");
  if (cfg.submit === "direct" && !cfg.gasKeyFile) throw new Error('submit "direct" needs gasKeyFile');
  return cfg;
}

/** Reads a secret file (trimmed). The content is returned to the caller only and never logged. */
export function readSecretFile(path: string, what: string): string {
  if (!existsSync(path)) throw new Error(`${what} file not found: ${path}`);
  const s = readFileSync(path, "utf8").trim();
  if (!s) throw new Error(`${what} file is empty: ${path}`);
  return s;
}

/** A copy safe to show to the agent or in logs (no secret contents, only whether files are configured). */
export function publicConfig(c: Config) {
  return {
    rpcUrl: c.rpcUrl,
    chainId: c.chainId,
    deploymentFile: c.deploymentFile,
    relayerUrl: c.relayerUrl,
    submit: c.submit,
    gasWallet: c.gasKeyFile ? "configured (file)" : "none",
    account: c.account ?? null,
    sessionKey: c.sessionPhraseFile ? "configured (file)" : "none (read-only mode)",
    limits: c.limits,
  };
}
