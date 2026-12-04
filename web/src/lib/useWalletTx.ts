import { useCallback, useState } from "react";
import type { Abi, Address, Hex, TransactionReceipt } from "viem";
import { useApp } from "../state";
import { publicClient } from "./clients";
import { errMsg } from "./format";

export interface WalletTxRequest {
  address: Address;
  abi: Abi | readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
  value?: bigint;
}

export interface WalletTxState {
  busy?: string;
  hash?: Hex;
  done?: string;
  error?: string;
}

/**
 * Sends a plain contract call from the connected browser wallet (used for permissionless calls: it only pays gas).
 * Simulates first so a revert shows its reason before the wallet pops up.
 */
export function useWalletTx() {
  const { gas } = useApp();
  const [state, setState] = useState<WalletTxState>({});

  const run = useCallback(
    async (label: string, req: WalletTxRequest): Promise<TransactionReceipt | undefined> => {
      setState({ busy: label });
      try {
        const client = gas.client ?? (await gas.connect());
        const account = client.account!;
        const { request } = await publicClient.simulateContract({ ...req, account } as never);
        const hash = await client.writeContract(request as never);
        setState({ busy: label, hash });
        const rc = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
        if (rc.status !== "success") throw new Error(`${label}: the transaction reverted.`);
        setState({ done: `${label}: confirmed in block ${rc.blockNumber}.`, hash });
        return rc;
      } catch (e) {
        setState((s) => ({ error: `${label} failed. ${errMsg(e)}`, hash: s.hash }));
        return undefined;
      }
    },
    [gas],
  );

  return { state, run, reset: () => setState({}) };
}
