/**
 * Deterministic 5×5 mirrored pattern drawn from an address, so the same vault or signer always
 * looks the same on every platform and look-alike addresses are easy to tell apart.
 */
export function identiconPattern(address: string): { fg: string; bg: string; cells: [number, number][] } {
  const hex = address.toLowerCase().replace(/^0x/, "").padEnd(40, "0");
  const byte = (i: number) => parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0;
  const hue = Math.round((((byte(0) << 8) | byte(1)) / 65_535) * 360);
  const cells: [number, number][] = [];
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 3; col++) {
      if (byte(2 + row * 3 + col) % 2 === 0) continue;
      cells.push([col, row]);
      if (col < 2) cells.push([4 - col, row]);
    }
  }
  return { fg: `hsl(${hue}, 70%, 58%)`, bg: `hsl(${(hue + 180) % 360}, 35%, 18%)`, cells };
}
