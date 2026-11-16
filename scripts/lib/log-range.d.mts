export declare function logsInChunks<T>(
  contract: { queryFilter(filter: unknown, fromBlock: number, toBlock: number): Promise<T[]> },
  filter: unknown,
  fromBlock: number,
  toBlock: number,
  options?: { chunk?: number; pause?: (ms: number) => Promise<void> },
): Promise<T[]>;
export declare function describe(error: unknown): string;
