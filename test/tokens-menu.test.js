import { test } from "node:test";
import assert from "node:assert/strict";
import { pickTokens, tokensText, MIN_TOKEN_USD } from "../bot/tokens-menu.js";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

test("tokens: only >= $0.3, no SOL / USDC, biggest first", () => {
  assert.equal(MIN_TOKEN_USD, 0.3);
  const got = pickTokens([
    { mint: "A", raw: 5n, usd: 0.29, symbol: "DUST" },
    { mint: "B", raw: 5n, usd: 0.3, symbol: "EDGE" },
    { mint: "C", raw: 5n, usd: 12.5, symbol: "BIG" },
    { mint: "D", raw: 5n, usd: NaN, symbol: "NOPRICE" },
    { mint: SOL, raw: 5n, usd: 99, symbol: "SOL" },
    { mint: USDC, raw: 5n, usd: 99, symbol: "USDC" },
    { mint: "E", raw: 0n, usd: 50, symbol: "EMPTY" },
  ]);
  assert.deepEqual(got.map((t) => t.symbol), ["BIG", "EDGE"]);
});

test("tokens screen: rows + total, escaped, empty state", () => {
  const html = tokensText([{ symbol: "A<b>", amount: 1234.5, usd: 2.5 }, { symbol: "X", amount: 0.5, usd: 0.4 }]);
  assert.match(html, /🪙 <b>Wallet Tokens<\/b> · min \$0\.30/);
  assert.match(html, /1\. <b>A&lt;b&gt;<\/b>  1\.23K  \$2\.50/);
  assert.match(html, /Total     <b>\$2\.90<\/b>/);
  assert.match(tokensText([]), /✨ Wallet clean · no tokens above \$0\.30/);
});
