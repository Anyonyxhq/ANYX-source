/**
 * Read-only smoke test against the configured network (default: Elysium mainnet RPC). No session key is configured,
 * so the server exposes only read tools and cannot sign or send anything.
 *   npx tsx test/readonly-smoke.ts [montraTokenAddress]
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const MCP = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const token = process.argv[2] ?? "0x5dc40ed2bfc50edaea60f46e725d2105b8e1193b";
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("QE_"))) as Record<string, string>;

const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", "src/server.ts"], cwd: MCP, env, stderr: "inherit" });
const c = new Client({ name: "readonly-smoke", version: "0.1.0" });
await c.connect(transport);
const tools = (await c.listTools()).tools.map((t) => t.name);
console.log("tools:", tools.join(", "));
if (tools.includes("send_hype")) throw new Error("read-only server must not expose action tools");
for (const [name, args] of [
  ["canary_status", {}],
  ["flywheel_stats", {}],
  ["relayer_health", {}],
  ["token_info", { token }],
  ["token_quote", { token, side: "buy", amount: "1" }],
  ["account_info", { address: "0x2C4E369f9104B8b62A79c09F04A9136Ed201516f" }],
] as const) {
  const r = (await c.callTool({ name, arguments: args })) as any;
  console.log(`\n== ${name}${r.isError ? " (ERROR)" : ""}\n${r.content[0].text.slice(0, 900)}`);
}
await c.close();
