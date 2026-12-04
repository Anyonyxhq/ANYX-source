import { createWalletClient, custom, numberToHex, type Address, type WalletClient } from "viem";
import { chain, RPC_URL } from "../config";

/**
 * An injected browser wallet (window.ethereum) used ONLY to pay gas: it sends handleOps for a signed Quantum
 * Account operation (and is repaid by the EntryPoint), or calls permissionless flywheel functions.
 * It never controls a Quantum Account.
 */
export const hasInjectedWallet = () => typeof window !== "undefined" && !!window.ethereum;

export async function connectBrowserWallet(): Promise<{ client: WalletClient; address: Address }> {
  const eth = window.ethereum;
  if (!eth) throw new Error("No browser wallet found. Install one (for example Rabby or MetaMask) to pay gas.");
  const bare = createWalletClient({ chain, transport: custom(eth) });
  const [address] = await bare.requestAddresses();
  if (!address) throw new Error("The wallet did not share an address.");
  const current = await bare.getChainId();
  if (current !== chain.id) {
    try {
      await bare.switchChain({ id: chain.id });
    } catch (e) {
      const code = (e as { code?: number; cause?: { code?: number } }).code ?? (e as { cause?: { code?: number } }).cause?.code;
      if (code === 4902 || /unrecognized|not added|4902/i.test(String(e))) {
        await eth.request({
          method: "wallet_addEthereumChain",
          params: [
            {
              chainId: numberToHex(chain.id),
              chainName: chain.name,
              nativeCurrency: chain.nativeCurrency,
              rpcUrls: [RPC_URL],
              blockExplorerUrls: [chain.blockExplorers.default.url],
            },
          ],
        });
      } else throw e;
    }
  }
  const client = createWalletClient({ account: address, chain, transport: custom(eth) });
  return { client, address };
}
