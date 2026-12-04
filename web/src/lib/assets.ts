import { getAddress, zeroAddress, type Address } from "viem";

/**
 * Assets that can be traded over Sealed OTC on Elysium. Every address here was read on-chain (name, symbol,
 * decimals) on 2026-12-04. Sources: the Elysium and Kinetiq contract pages for the core tokens; for tokens
 * bridged from HyperEVM, the DepositFinalized events of the Elysium canonical ERC-20 gateway
 * (0x5DC84e4Cb0F9082246E92a5585C5395592B1aF1f) and its calculateL2TokenAddress. Launchpad tokens come live from
 * the index file.
 *
 * Look-alike tokens exist on Elysium: the picker only offers these addresses, and a pasted address is shown with
 * its on-chain symbol and flagged as unlisted.
 */

export type AssetKind = "native" | "crypto" | "stock" | "launchpad";

export interface Asset {
  address: Address;
  symbol: string;
  name: string;
  kind: AssetKind;
  /** One short line under the name. */
  note?: string;
}

const a = (address: string, symbol: string, name: string, kind: AssetKind, note?: string): Asset => ({
  address: getAddress(address),
  symbol,
  name,
  kind,
  note,
});

export const NATIVE: Asset = { address: zeroAddress, symbol: "HYPE", name: "Hyperliquid", kind: "native", note: "Native" };

export const CORE_ASSETS: Asset[] = [
  NATIVE,
  a("0xbA876237B0F021A6c6D852d6c26E107997cC5E81", "WHYPE", "Wrapped HYPE", "crypto", "Canonical"),
  a("0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65", "USDC", "USD Coin", "crypto", "Canonical"),
  a("0x248888D396A546A69A188f3Deb476964e581E9d0", "kHYPE", "Kinetiq Staked HYPE", "crypto", "Kinetiq"),
  a("0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0", "KNTQ", "Kinetiq Governance Token", "crypto", "Kinetiq"),
  a("0xF2012a08B042c6a555880025A2e36bBAe7F8AECd", "sKNTQ", "Staked KNTQ", "crypto", "Kinetiq"),
  // bridged from HyperEVM through the canonical ERC-20 gateway (HyperEVM originals' name and symbol read on chain)
  a("0x3BdE42a1dA8F1D95564f2c4a51a0cF73a725674C", "USD₮0", "USDT0", "crypto", "Bridged"),
  a("0x87E904A076fb98eEd283AE3e3410507ce95A9326", "USDH", "USDH", "crypto", "Bridged"),
  a("0xE9C29585EAe4B9a55b02a9605AEa892B40d972E8", "UBTC", "Unit Bitcoin", "crypto", "Unit"),
  a("0x7A66A75fe41Bc26867C17fe1bc7D1C076EBd4eCd", "UETH", "Unit Ethereum", "crypto", "Unit"),
  a("0xd78eC40Ac7412069cA0f223413c7E5E1d18f4315", "USOL", "Unit Solana", "crypto", "Unit"),
  a("0x46b131573Ca7c2674b652BbeB7FC16D530396aEC", "PURR", "Purr", "crypto", "Bridged"),
];

/**
 * Tokenized stocks and ETFs on Elysium: the canonical-gateway representations of two HyperEVM families, checked
 * 2026-12-04. "xStocks": every HyperEVM original is the same proxy with the same implementation
 * (0x9f5b00929db749a65481b7bfd14bd26d7596ed77). "EQX": the same check, implementation
 * 0xdf0d35d27f40e2f978e730d9a2f716cfefc14a99. Ones with a balance on Elysium come first.
 */
const s = (address: string, symbol: string, name: string, note: string): Asset => a(address, symbol, name, "stock", note);

export const STOCK_ASSETS: Asset[] = [
  s("0x11265018bF2d5a99fb71EFaE73aD670203C1dF44", "wNVDAx", "NVIDIA xStock", "xStocks"),
  s("0x5CeFf5C7316067b81B537a9aE011d6882f0A558A", "EQNVDA", "NVDA (EQX)", "EQX"),
  s("0x529F5B123D6782f0A09f59587Bc87D86aDC65652", "EQANT", "ANT (EQX)", "EQX"),
  s("0x85854E22a602FFF395240d0739D42E51f542018a", "EQMU", "MU (EQX)", "EQX"),
  s("0x8264c91CedFE6CC078116083d5a3e198c16B1898", "EQSPCX", "SPCX (EQX)", "EQX"),
  s("0x437c847644ff22Cbcf0eA56896aA25504Aad93b4", "wSPYx", "SP500 xStock", "xStocks"),
  s("0x9039Ebd84eE2a0e198EB265E692390762995872C", "wQQQx", "Nasdaq xStock", "xStocks"),
  s("0xD4012d8b8095345cF3a83a7C118BbCf58F617079", "wMUx", "Micron Technology xStock", "xStocks"),
  s("0x455dD9857DfC2CD599DA185bE0203ba8Bb456603", "wSKHYx", "SK hynix xStock", "xStocks"),
  s("0x7559191F12413d122493Fe43dE6d0B4544C6579F", "EQTSLA", "TSLA (EQX)", "EQX"),
  s("0x05a297057bC92CeA0259D87901a65284E2E32026", "EQMSFT", "MSFT (EQX)", "EQX"),
  s("0x6c4a8a4712c8dEB7d14b97A35c6e96d2e83aE1b7", "EQQQQ", "QQQ (EQX)", "EQX"),
  s("0xA98485140Bc6d87C74B5fd59D11F086221Cef0bC", "EQAMZN", "AMZN (EQX)", "EQX"),
  s("0x3ADb8e7a4EDa0A1581b59AA168Aa5dbCB2880f51", "EQGOOG", "GOOGL (EQX)", "EQX"),
  s("0xacC8303c19a7D686339304405E0519fC14f90b87", "EQSPY", "SPY (EQX)", "EQX"),
  s("0x60F8bf68d4B85CB9079FE68742edAd328d35f004", "EQAAPL", "AAPL (EQX)", "EQX"),
  s("0x6a62E27ea23a933990e3B444cC23809314E9991B", "EQMETA", "META (EQX)", "EQX"),
  s("0x2d0f8E791A0b4847Ca4650010508e97876F68430", "wAMZNx", "Amazon.com xStock", "xStocks"),
  s("0xEd847f2aD780AB2396954864eab2314669178BdF", "wAPPx", "AppLovin xStock", "xStocks"),
  s("0x7F101BECDF331cdbf491f6D20368a2d3898f992c", "wAVGOx", "Broadcom xStock", "xStocks"),
  s("0x0D229968ce59d38f2b6836Df4eDdFE140b8dBAEd", "wCOINx", "Coinbase xStock", "xStocks"),
  s("0x04eD000CF422F614fBFF54Ab7f79816A4d5796Fd", "wCRCLx", "Circle xStock", "xStocks"),
  s("0x5426f1143F73362E778C63D0c4775bb1c2D98C64", "wCVXx", "Chevron xStock", "xStocks"),
  s("0x7Cb853fb121E9558D3A692F04803536A24c83443", "wGLDx", "Gold xStock", "xStocks"),
  s("0x433a26CEfcD351c2e138D0A3B6517374a413f279", "wGMEx", "Gamestop xStock", "xStocks"),
  s("0xEc5C41610b5Bb3209c1AF74ce92f183542b6ADA3", "wGSx", "Goldman Sachs xStock", "xStocks"),
  s("0x486f0889203209637206B405bC14191A4c2F3D31", "wHOODx", "Robinhood xStock", "xStocks"),
  s("0xBFfDF8c00a1195da74e66EDe00eD46EC75eE0FFB", "wINTCx", "Intel xStock", "xStocks"),
  s("0xCcC85758B134b8439aa56A5D2e35026B8ec17338", "wJNJx", "Johnson & Johnson xStock", "xStocks"),
  s("0x3cdb2aa4E36111338f2ec907968Fa5889ae96Ba9", "wJPMx", "JPMorgan Chase xStock", "xStocks"),
  s("0xA86A9929EeF7F74aaD7f88EAA9098013D001F792", "wKOx", "Coca-Cola xStock", "xStocks"),
  s("0x2D927738c9eD56F1FF5A2B78633c82B1441E94Aa", "wLLYx", "Eli Lilly xStock", "xStocks"),
  s("0xa419a31C12D47362A6AD8312Cea469Cea6ae2184", "wMCDx", "McDonald's xStock", "xStocks"),
  s("0x7324C8a4C77BA92C770a2f55E2b9b56161cEDcd2", "wMETAx", "Meta xStock", "xStocks"),
  s("0x14fdd2d54Cc9Df1a1dD265bbf5B6Ab3E8b59f5ed", "wMSFTx", "Microsoft xStock", "xStocks"),
  s("0xC9804B834FAa5525e28691f1c2Bb5009BE4860bC", "wMSTRx", "MicroStrategy xStock", "xStocks"),
  s("0x2A189D8CF8a87DA783FC85dbc1C3519952B6e639", "wNFLXx", "Netflix xStock", "xStocks"),
  s("0x0A81deBE8d71FaF6076E261f84c929255E37DaF7", "wNVOx", "Novo Nordisk xStock", "xStocks"),
  s("0x9196FF93FC3db969D1a8F54e12acfA10799AEb45", "wORCLx", "Oracle xStock", "xStocks"),
  s("0xB3D00AeC0f265C21D60DDdCC8f3182446F0C6587", "wPEPx", "PepsiCo xStock", "xStocks"),
  s("0x5db482995AdF22D829c1898d1cFDaC85AFb792C4", "wPFEx", "Pfizer xStock", "xStocks"),
  s("0x6f9B26C5F630074f9e394A1042758aC413B27F9D", "wPGx", "Procter & Gamble xStock", "xStocks"),
  s("0xfCB1dbf93D552B48f14A145d5f982300518732d3", "wPLTRx", "Palantir xStock", "xStocks"),
  s("0x80b032Ff3Fc6EcE91c652a9b75E6Ad037d7773ba", "wSNDKx", "Sandisk Corporation xStock", "xStocks"),
  s("0xDcEcCa1afe320141B67bFaCEE6C27B20EEf1Ac5A", "wSTRCx", "Strategy PP Variable xStock", "xStocks"),
  s("0xe50c2919e5f5012628652345B527e21994A9F2e8", "wTBLLx", "TBLL xStock", "xStocks"),
  s("0xd05028BdC401177405eD6Bc0439FE74013668519", "wTQQQx", "TQQQ xStock", "xStocks"),
  s("0x2E8eE3CAF55135f8B92AF0aDB9Cde5fdF2D6d335", "wTSLAx", "Tesla xStock", "xStocks"),
  s("0xCcaf8E8016Ef25C22FE2eBF6C5154546ec523307", "wUNHx", "UnitedHealth xStock", "xStocks"),
  s("0xa993c9A1A110013C1179747cbf317e40B38dCdbE", "wVTIx", "Vanguard xStock", "xStocks"),
  s("0x79c2A1c976A5961f344B7AECa0B7BbF250Cd0452", "wVTx", "Vanguard Total World xStock", "xStocks"),
  s("0x26d04dD7ecFB4E24B07fec0B98c8bdE4D65bd2c0", "wVx", "Visa xStock", "xStocks"),
  s("0x21c54282B2577124119cB43c0FE5722C5FA5027E", "wXOMx", "Exxon Mobil xStock", "xStocks"),
  s("0xeac116FA804E1549808B8b26Ed5DbE9A68104A39", "wBRK.Bx", "Berkshire Hathaway xStock", "xStocks"),
  s("0xB556868DD98993d109cc4D25823D421bE23ba4F4", "wA5Gx", "AIB xStock", "xStocks"),
  s("0x2a5cd64861bb8CBb392a206008edcBE3c266B46a", "wAAFx", "Airtel Africa xStock", "xStocks"),
  s("0x02F3A2C9503A4986A23A0Af02A595e7f4Db408d6", "wABDNx", "Aberdeen xStock", "xStocks"),
  s("0xd9539F5C1C614F9d0fcB6d9Ff2D4e1b1fDB2a7FA", "wABFx", "Associated British Foods xStock", "xStocks"),
  s("0xb1631915e8C29c1332abf2394723Cc31715c52D5", "wABI.BEx", "Anheuser-Busch InBev SA/NV xStock", "xStocks"),
  s("0xa6EAfdc97D979f9DeC49Ac8E74bAa1f835736195", "wABNx", "ABN AMRO Bank xStock", "xStocks"),
  s("0xa967AAb08CF4E79f454217a2157c4C7148ec5ACE", "wACA.FRx", "Credit Agricole xStock", "xStocks"),
  s("0x2d94A5140477a455f06112bBeD05c9e5dEC0857C", "wACS.ESx", "ACS Actividades de Construccion y Servicios xStock", "xStocks"),
  s("0xd5250EC1a49AFDa78EFa572B54833410A82A6aB9", "wAD.NLx", "Koninklijke Ahold Delhaize xStock", "xStocks"),
  s("0x7019BEbaeD509eCB1F3CaB876396b9C5EE353342", "wADM.GBx", "Admiral xStock", "xStocks"),
  s("0xE836A59D6a65B938969d5bC1a9429dDfDcb93fEE", "wADSx", "adidas xStock", "xStocks"),
  s("0x0fe81D5AF1662A153E95630fCE89c2f946A36cB4", "wADYENx", "Adyen xStock", "xStocks"),
  s("0x0Da4DE71AE102A4EB2023145B003D01Ac360fB2D", "wAENAx", "Aena SME xStock", "xStocks"),
  s("0x78dE043E9C2ee69Bd71cF067eE9B7Fcbf9fF3a17", "wAI.FRx", "Air Liquide xStock", "xStocks"),
  s("0xfE9FcC1701590323aeD75e692C4127384F57fcF8", "wAIAGRx", "AIA xStock", "xStocks"),
  s("0x8aa1d3DEe4c2F23789b506Ba2777b7245F579366", "wAIR.FRx", "Airbus xStock", "xStocks"),
  s("0x072BF1962F99a44AA119134F039b3221a4CcBb37", "wAJBx", "AJ Bell xStock", "xStocks"),
  s("0x4c3CB799ac28D98Ed721Ee9534a0B2eEd879da8B", "wAMS.ESx", "Amadeus IT xStock", "xStocks"),
  s("0x3829E1443f480F4737C798E2e162886Ef3c4F659", "wANTASx", "ANTA Sports Products xStock", "xStocks"),
  s("0x7f74228b1c28fF0d975e9B2c94a238794D841048", "wANTOx", "Antofagasta xStock", "xStocks"),
  s("0x1a62C1d51D4E1Fb47777815f644E629a4A7bF0ad", "wASM.NLx", "ASM International xStock", "xStocks"),
  s("0x2Df14c6D764356b9474768A8da1D63F20c59cAB7", "wASMPTx", "ASMPT xStock", "xStocks"),
  s("0x2818919Cf1956e2F9D64d358264fE210B38178ca", "wAUTO.GBx", "Auto Trader xStock", "xStocks"),
  s("0x783cc7A0306202795D97548Be486488Db24efAc8", "wAV.GBx", "Aviva xStock", "xStocks"),
  s("0xEdDC0F47F4F03f6b743543d6078b1327A615B3FB", "wBA.GBx", "BAE Systems xStock", "xStocks"),
  s("0xb7F1cA19B07F1583A1D0A534Ff971BE629e0204B", "wBAB.GBx", "Babcock International xStock", "xStocks"),
  s("0x409388baB47286D773862A4D010262cB1437f060", "wBAMIx", "Banco BPM xStock", "xStocks"),
  s("0x849867c242fE6FfF7bDE716090cD83C3E87Db629", "wBANKCx", "Bank Of China xStock", "xStocks"),
  s("0xAe0c3562650A2Dc8B07d2d27e0b08C2786406510", "wBARCx", "Barclays xStock", "xStocks"),
  s("0xB1Fc7eF22eDC09d88789abB30D366D9f2430D3e6", "wBASx", "Basf xStock", "xStocks"),
  s("0x5d4987A659bf3E6D4AF0C7D513D15edEBCe88662", "wBATSx", "British American Tobacco xStock", "xStocks"),
  s("0x525cA2b411566790ad5118cC0B8089B2eFA1301D", "wBAYNx", "Bayer xStock", "xStocks"),
  s("0x9836312Da83e22b890Dcc381913d33cD1ac073dE", "wBBVAx", "Banco Bilbao Vizcaya Argentaria xStock", "xStocks"),
  s("0xe634E991B2197385a741DD6594d9Da1486F32F1d", "wBBY.GBx", "Balfour Beatty xStock", "xStocks"),
  s("0x6C858EF2163417A250ce1a1D8dE62f335843F6FB", "wBDWAPx", "Budweiser Brewing Co APAC xStock", "xStocks"),
  s("0xeF1b39A70B8F0E46ae72B241936B0378EaB45f26", "wBEIx", "Beiersdorf xStock", "xStocks"),
  s("0x6b28ECe65A866E1cAAF540Ca99D552ca7b9f66C1", "wBEZ.GBx", "Beazley xStock", "xStocks"),
  s("0xb27E4dee1b37B3DFe412f81AA43Ae582fBFAFBf5", "wBGEOx", "Lion Finance xStock", "xStocks"),
  s("0x997c3323D193052afe0a0D92f35944B233824c70", "wBKG.GBx", "Berkeley xStock", "xStocks"),
  s("0xC85Fcb279B697C3383260482a8FfD1e08132B805", "wBMWx", "Bayerische Motoren Werke xStock", "xStocks"),
  s("0x7ddbF08c834e930cE176545d7183AE248411925a", "wBN.FRx", "Danone xStock", "xStocks"),
  s("0xe6991358BEFA659976481E77343cA589766c648E", "wBNPx", "BNP Paribas xStock", "xStocks"),
  s("0x6C6013c6BCB636dB5D3DB15203D11Dbd1BbD0176", "wBNR.DEx", "Brenntag xStock", "xStocks"),
  s("0x74f77cDF0D23bb555CB772acd874Dec4856f2b21", "wBNZLx", "Bunzl xStock", "xStocks"),
  s("0xC91d9C3d211741FCD909Ba82bB2043ae85e8ed00", "wBOCHKx", "BOC Hong Kong xStock", "xStocks"),
];

export const KIND_LABEL: Record<AssetKind, string> = {
  native: "Crypto",
  crypto: "Crypto",
  stock: "Stocks and ETFs",
  launchpad: "Launchpad tokens",
};

/** The full list: core assets first, then launchpad tokens (deduplicated by address). */
export function assetList(launchpad: { address: string; symbol: string; name: string }[] = []): Asset[] {
  const out = [...CORE_ASSETS, ...STOCK_ASSETS];
  const seen = new Set(out.map((x) => x.address.toLowerCase()));
  for (const t of launchpad) {
    const k = t.address.toLowerCase();
    if (seen.has(k) || !/^0x[0-9a-fA-F]{40}$/.test(t.address)) continue;
    seen.add(k);
    out.push(a(t.address, t.symbol, t.name, "launchpad", "Montra"));
  }
  return out;
}

export function findAsset(list: Asset[], address: string | undefined): Asset | undefined {
  if (!address) return undefined;
  const k = address.toLowerCase();
  return list.find((x) => x.address.toLowerCase() === k);
}
