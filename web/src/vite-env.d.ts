/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_RPC_URL?: string;
  readonly VITE_EXPLORER_URL?: string;
  readonly VITE_RELAYER_URL?: string;
  readonly VITE_LOGS_FROM_BLOCK?: string;
  readonly VITE_DATA_URL?: string;
  readonly VITE_HUB?: string;
  readonly VITE_FACTORY?: string;
  readonly VITE_CANARY?: string;
  readonly VITE_FEE_COLLECTOR?: string;
  readonly VITE_PAYMASTER?: string;
  readonly VITE_MAILBOX?: string;
  readonly VITE_STAKING?: string;
  readonly VITE_TOKEN?: string;
  readonly VITE_POOL_ID?: string;
  readonly VITE_INHERITANCE?: string;
  readonly VITE_SEALED_OTC?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface Window {
  ethereum?: import("viem").EIP1193Provider;
}
